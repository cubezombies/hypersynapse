import { randomBytes } from 'node:crypto';
import { connect, type Socket } from 'node:net';
import { ERROR_CODES, LIMITS, VaultError, type MethodName, type ParamsOf, type ResultOf } from '@hypersynapse/protocol';
import { addressOf, tokenOf } from './home.js';
import { isNonce, parse, proofOf, readLines, sameProof } from './lines.js';
import type { Project } from './projects.js';
import type { At, ToolResult } from './tasks.js';

export interface HubClientOptions {
  home: string;
  /** Starts a hub. Called when none answers; it may be called although another window is starting one, too. */
  launch: () => void;
  /** Of this program. An older hub is asked to make room for the one `launch` starts. */
  version?: string;
  /** How long to look for a hub. */
  waitMs?: number;
  timeoutMs?: number;
}

/** One vault: a project's, or the one for everywhere. */
export interface HubVault {
  call<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>>;
}

export interface HubClient {
  /** `vault` is a project's id or `everywhere`. It has to be named each time: nothing lands everywhere by accident. */
  of(vault: string): HubVault;
  /** The project a folder belongs to; a new one is added. */
  project(folder: string): Promise<Project>;
  projects(): Promise<Project[]>;
  setProject(change: { id: string; name?: string; excluded?: boolean }): Promise<Project>;
  /** What happens in a window. `request` answers with the memories that fit, ready for the model; with `later`, the first `result` does so again. */
  task: {
    request(p: At & { text: string; later?: boolean }): Promise<{ text: string; lessons: number }>;
    result(p: At & ToolResult): Promise<{ text: string }>;
    stopped(p: At): Promise<void>;
    end(p: At): Promise<void>;
  };
  close(): void;
}

const TRY_AGAIN_MS = 60;
/** A hub that was asked for and has not come by then has probably failed: ask once more. */
const LAUNCH_AGAIN_MS = 5000;
const LEAVES_MS = 5000;

interface Pending { done(value: any): void; fail(error: Error): void; timer: NodeJS.Timeout }
interface Line { socket: Socket; pending: Map<number, Pending>; version?: string }

const newer = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true }) > 0;
/** Asks an older hub to end, and waits until it has. */
const dismiss = ({ socket }: Line) => new Promise<void>((done) => {
  const late = setTimeout(() => socket.destroy(), LEAVES_MS);
  socket.once('close', () => { clearTimeout(late); done(); });
  socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'hub.leave' })}\n`);
});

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
      if (msg?.ready && greeted) { clearTimeout(late); line.version = typeof msg.version === 'string' ? msg.version : undefined; return done(line); }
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
      try {
        const found = await open(opts.home, Math.max(100, end - Date.now()));
        if (!opts.version || !found.version || !newer(opts.version, found.version)) return found;
        await dismiss(found);
      } catch (error) { why = (error as Error).message; }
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
  const ask = async (method: string, params: unknown, vault?: string): Promise<any> => {
    const id = nextId++;
    const text = JSON.stringify({ jsonrpc: '2.0', id, vault, method, params: params ?? {} });
    if (Buffer.byteLength(text) > LIMITS.lineMaxBytes) throw new VaultError(ERROR_CODES.REQUEST_TOO_LARGE, `${method} request is over the ${LIMITS.lineMaxBytes}-byte limit`);
    const { socket, pending } = await current();
    return new Promise((done, fail) => {
      const timer = setTimeout(() => { pending.delete(id); fail(new VaultError(ERROR_CODES.INTERNAL, `${method} took too long`, { reason: 'timeout' })); }, opts.timeoutMs ?? 30_000);
      pending.set(id, { done, fail, timer });
      if (socket.destroyed) { pending.delete(id); clearTimeout(timer); fail(gone('hub gone')); } else socket.write(`${text}\n`);
    });
  };
  return {
    of: (vault) => ({ call: (method, params) => ask(method, params, vault) }),
    project: (folder) => ask('hub.project', { folder }),
    projects: () => ask('hub.projects', {}),
    setProject: (change) => ask('hub.setProject', change),
    task: { request: (p) => ask('task.request', p), result: (p) => ask('task.result', p), stopped: (p) => ask('task.stopped', p), end: (p) => ask('task.end', p) },
    close() {
      closed = true;
      void line?.then((l) => l.socket.destroy(), () => {});
    }
  };
}
