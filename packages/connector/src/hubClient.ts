import { randomBytes } from 'node:crypto';
import { connect, type Socket } from 'node:net';
import { ERROR_CODES, LIMITS, VaultError, type MethodName, type ParamsOf, type ResultOf } from '@hypersynapse/protocol';
import { addressOf, tokenOf } from './home.js';
import { isNonce, parse, proofOf, readLines, sameProof } from './lines.js';

export interface HubClientOptions {
  home: string;
  /** Starts a hub. Called when none answers; it may be called although another window is starting one, too. */
  launch: () => void;
  /** How long to look for a hub. */
  waitMs?: number;
  timeoutMs?: number;
}

export interface HubClient {
  call<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>>;
  close(): void;
}

const TRY_AGAIN_MS = 60;
/** A hub that was asked for and has not come by then has probably failed: ask once more. */
const LAUNCH_AGAIN_MS = 5000;

interface Pending { done(value: any): void; fail(error: Error): void; timer: NodeJS.Timeout }
interface Line { socket: Socket; pending: Map<number, Pending> }

const gone = (reason: string) => new VaultError(ERROR_CODES.INTERNAL, 'the connection to the hub was lost', { reason });

/** One greeted connection, or the reason why not. */
function open(home: string, timeoutMs: number): Promise<Line> {
  const token = tokenOf(home);
  return new Promise((done, fail) => {
    const socket = connect(addressOf(home));
    const line: Line = { socket, pending: new Map() };
    const mine = randomBytes(16).toString('hex');
    let greeted = false;
    const late = setTimeout(() => { socket.destroy(); fail(new Error('the hub did not answer')); }, timeoutMs);
    socket.on('connect', () => socket.write(`${JSON.stringify({ nonce: mine })}\n`));
    socket.on('error', fail);
    socket.on('close', () => {
      clearTimeout(late);
      fail(new Error('the hub refused'));
      for (const p of line.pending.values()) { clearTimeout(p.timer); p.fail(gone('hub gone')); }
      line.pending.clear();
    });
    readLines(socket, LIMITS.lineMaxBytes * 4, (text) => {
      const msg = parse(text);
      if (msg?.ready && greeted) { clearTimeout(late); return done(line); }
      if (!greeted) {
        // Whoever cannot prove to be the hub learns nothing, and is told nothing.
        if (!isNonce(msg?.nonce) || !sameProof(msg.proof, proofOf(token, 'hub', msg.nonce, mine))) return void socket.destroy();
        greeted = true;
        return void socket.write(`${JSON.stringify({ proof: proofOf(token, 'client', mine, msg.nonce) })}\n`);
      }
      const p = line.pending.get(msg?.id);
      if (!p) return;
      line.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.fail(new VaultError(msg.error.code, msg.error.message, msg.error.data));
      else p.done(msg.result);
    });
  });
}

/** Finds the hub, or has one started. Finds it again when it was gone. */
export async function connectHub(opts: HubClientOptions): Promise<HubClient> {
  const waitMs = opts.waitMs ?? 15_000;
  let closed = false;
  let nextId = 1;
  let line: Promise<Line> | undefined;

  const find = async (): Promise<Line> => {
    const end = Date.now() + waitMs;
    let launched = -Infinity;
    let why = 'nobody answers';
    while (!closed) {
      try { return await open(opts.home, Math.max(100, end - Date.now())); } catch (error) { why = (error as Error).message; }
      if (Date.now() >= end) break;
      if (Date.now() - launched > LAUNCH_AGAIN_MS) { launched = Date.now(); opts.launch(); }
      await new Promise((r) => setTimeout(r, TRY_AGAIN_MS));
    }
    throw new VaultError(ERROR_CODES.INTERNAL, `no hub: ${why}`, { reason: 'no hub' });
  };
  const current = () => {
    if (closed) return Promise.reject(gone('closed'));
    if (!line) {
      const mine = line = find();
      mine.then((l) => {
        if (closed) l.socket.destroy();
        l.socket.once('close', () => { if (line === mine) line = undefined; });
        if (l.socket.destroyed && line === mine) line = undefined;
      }, () => { if (line === mine) line = undefined; });
    }
    return line;
  };

  await current();
  return {
    async call(method, params) {
      const id = nextId++;
      const text = JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} });
      if (Buffer.byteLength(text) > LIMITS.lineMaxBytes) throw new VaultError(ERROR_CODES.REQUEST_TOO_LARGE, `${method} request is over the ${LIMITS.lineMaxBytes}-byte limit`);
      const { socket, pending } = await current();
      return new Promise<any>((done, fail) => {
        const timer = setTimeout(() => { pending.delete(id); fail(new VaultError(ERROR_CODES.INTERNAL, `${method} took too long`, { reason: 'timeout' })); }, opts.timeoutMs ?? 30_000);
        pending.set(id, { done, fail, timer });
        if (socket.destroyed) { pending.delete(id); clearTimeout(timer); fail(gone('hub gone')); } else socket.write(`${text}\n`);
      });
    },
    close() {
      closed = true;
      void line?.then((l) => l.socket.destroy(), () => {});
    }
  };
}
