import { randomBytes } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { createVault, type Vault } from '@hypersynapse/client';
import { ERROR_CODES, LIMITS, METHODS, PROTOCOL_VERSION, VaultError, type MethodName } from '@hypersynapse/protocol';
import { addressOf, tokenOf } from './home.js';
import { isNonce, parse, proofOf, readLines, sameProof } from './lines.js';

export const APP_ID = 'coding-tools';
const IDLE_MS = 5 * 60_000;
const GREETING_MS = 5000;
const STILL_CLOSING_MS = 8000;
/** The hub alone opens and closes the vault. */
const NOT_FOR_CLIENTS = new Set<string>(['hello', 'shutdown', 'settings.defaults']);

export interface HubOptions {
  home: string;
  /** The service program, and arguments before its own. */
  command: string;
  args?: string[];
  /** Ends after this long without a client. */
  idleMs?: number;
  onLog?: (line: string) => void;
}

export interface Hub {
  close(): Promise<void>;
  /** Settles once it has ended, for whatever reason. */
  closed: Promise<void>;
}

const listen = (server: Server, address: string) => new Promise<boolean>((done, fail) => {
  const failed = (error: NodeJS.ErrnoException) => (error.code === 'EADDRINUSE' ? done(false) : fail(error));
  server.once('error', failed);
  server.listen(address, () => { server.off('error', failed); done(true); });
});

const answers = (address: string) => new Promise<boolean>((done) => {
  const s = connect(address, () => { s.destroy(); done(true); });
  s.on('error', () => done(false));
});

/** The service of a hub that was killed may still be closing the vault: that is waited for. */
async function openVault(opts: HubOptions): Promise<Vault> {
  for (const end = Date.now() + STILL_CLOSING_MS; ;) {
    try {
      return await createVault({ command: opts.command, args: opts.args, vaultPath: join(opts.home, 'vault.db'), appId: APP_ID, onLog: opts.onLog });
    } catch (error) {
      if (!(error instanceof VaultError && error.code === ERROR_CODES.VAULT_IN_USE) || Date.now() >= end) throw error;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

/** Owns the shared vault and serves it to every window of every tool. Null when another hub already does. */
export async function startHub(opts: HubOptions): Promise<Hub | null> {
  const token = tokenOf(opts.home);
  const address = addressOf(opts.home);
  const clients = new Set<Socket>();
  const server = createServer((socket) => greet(socket));
  if (!await listen(server, address)) {
    // On Linux and macOS the file of a hub that was killed stays behind.
    if (process.platform === 'win32' || await answers(address)) return null;
    try { unlinkSync(address); } catch { /* another one was quicker */ }
    if (!await listen(server, address)) return null;
  }

  let ended!: () => void;
  const closed = new Promise<void>((r) => { ended = r; });
  let closing: Promise<void> | undefined;
  let idle: NodeJS.Timeout | undefined;
  // Callers wait for the vault rather than find no hub and start another one.
  const vault = openVault(opts);
  vault.catch((error) => {
    opts.onLog?.(`[hub] the vault did not open: ${(error as Error).message}`);
    setTimeout(() => void close(), 1000); // time to tell those who ask
  });

  const close = () => closing ??= (async () => {
    clearTimeout(idle);
    server.close();
    for (const s of clients) s.destroy();
    await vault.then((v) => v.close(), () => {});
    ended();
  })();
  const rest = () => {
    clearTimeout(idle);
    if (!clients.size && !closing) idle = setTimeout(() => void close(), opts.idleMs ?? IDLE_MS);
  };

  function greet(socket: Socket): void {
    const mine = randomBytes(16).toString('hex');
    let theirs: string | undefined;
    let known = false;
    const late = setTimeout(() => socket.destroy(), GREETING_MS);
    socket.on('error', () => {});
    socket.on('close', () => { clearTimeout(late); clients.delete(socket); rest(); });
    readLines(socket, LIMITS.lineMaxBytes, (text) => {
      const msg = parse(text);
      if (known) return void answer(socket, msg);
      if (!theirs) {
        if (!isNonce(msg?.nonce)) return void socket.destroy();
        theirs = msg.nonce as string;
        return void socket.write(`${JSON.stringify({ nonce: mine, proof: proofOf(token, 'hub', mine, theirs) })}\n`);
      }
      if (!sameProof(msg?.proof, proofOf(token, 'client', theirs, mine))) return void socket.destroy();
      known = true;
      clearTimeout(late);
      clearTimeout(idle);
      clients.add(socket);
      socket.write(`${JSON.stringify({ ready: true, protocol: PROTOCOL_VERSION })}\n`);
    });
  }

  async function answer(socket: Socket, msg: any): Promise<void> {
    const id = typeof msg?.id === 'number' ? msg.id : null;
    let reply: object;
    try {
      const method = msg?.method;
      if (id === null || typeof method !== 'string' || !Object.hasOwn(METHODS, method) || NOT_FOR_CLIENTS.has(method)) {
        throw new VaultError(ERROR_CODES.METHOD_NOT_FOUND, `not a method of the hub: ${String(method).slice(0, 80)}`);
      }
      reply = { result: await (await vault).userApi.call(method as MethodName, msg.params ?? {}) };
    } catch (error) {
      const e = error instanceof VaultError ? error : new VaultError(ERROR_CODES.INTERNAL, 'the hub could not do this');
      reply = { error: { code: e.code, message: e.message, data: e.data } };
    }
    if (!socket.destroyed) socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...reply })}\n`);
  }

  rest();
  return { close, closed };
}
