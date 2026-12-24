import { randomBytes } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { ERROR_CODES, LIMITS, METHODS, PROTOCOL_VERSION, VaultError, type MethodName } from '@hypersynapse/protocol';
import { addressOf, tokenOf } from './home.js';
import { isNonce, parse, proofOf, readLines, sameProof } from './lines.js';
import { gather, inWords } from './gather.js';
import { projectList } from './projects.js';
import { taskLog, type At, type ToolResult } from './tasks.js';
import { EVERYWHERE, vaults as openVaults, type VaultsOptions } from './vaults.js';

const IDLE_MS = 5 * 60_000;
const GREETING_MS = 5000;
const SWEEP_MS = 60_000;
/** The hub alone opens and closes vaults. */
const NOT_FOR_CLIENTS = new Set<string>(['shutdown', 'settings.defaults']);

export interface HubOptions extends VaultsOptions {
  /** Ends after this long without a client. */
  idleMs?: number;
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

/** Owns the vaults the coding tools share and serves them to every window of every tool. Null when another hub already does. */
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
  const projects = projectList(opts.home);
  const vaults = openVaults(opts);
  const use = (vault: unknown, method: MethodName, params: any): Promise<any> => vaults.use(allowed(vault), async (v) => (method === 'hello' ? v.info : v.userApi.call(method, params)));
  const inside = { of: (vault: string) => ({ call: (method: MethodName, params: any) => use(vault, method, params) }), project: async (folder: string) => projects.of(folder) } as Parameters<typeof gather>[0];
  const tasks = taskLog({
    home: opts.home,
    onLog: opts.onLog,
    allowed: (folder) => !projects.excluded(folder),
    async write(folder, record, recalls) {
      const { id } = projects.of(folder);
      // Another vault's recalls mean nothing in this one.
      await use(id, 'memory.writeExperience', { ...record, recallIds: recalls.filter((r) => r.vault === id).map((r) => r.recallId) });
    }
  });

  const close = () => closing ??= (async () => {
    clearTimeout(idle);
    clearInterval(sweeping);
    server.close();
    for (const s of clients) s.destroy();
    await vaults.closeAll();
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

  const refuse = (message: string, reason: string) => new VaultError(ERROR_CODES.INVALID_REQUEST, message, { reason });
  /** Only names of vaults that are known: what a client sends never becomes a path. */
  function allowed(vault: unknown): string {
    if (vault === EVERYWHERE) return EVERYWHERE;
    const project = typeof vault === 'string' ? projects.get(vault) : undefined;
    if (!project) throw refuse('no such project', 'unknown project');
    if (project.excluded) throw refuse(`the project ${project.name} is left out`, 'excluded');
    return project.id;
  }
  /** Which window, from what a client sends. */
  function at(p: any): At {
    if (![p.session, p.client, p.folder].every((x) => typeof x === 'string' && x && x.length < 5000)) throw refuse('a window is named by session, client and folder', 'no window');
    return { session: p.session, client: p.client.slice(0, 40), folder: p.folder };
  }
  const text = (x: unknown) => (typeof x === 'string' ? x : undefined);
  const own = {
    /** Records what was asked before, and answers with the memories that fit. */
    'task.request': async (p: any) => {
      const [window, asked] = [at(p), text(p.text) ?? ''];
      const found = await gather(inside, tasks.folder(window), asked.slice(0, 4000)).catch((error) => {
        opts.onLog?.(`[hub] nothing recalled: ${inWords(error)}`);
        return { text: '', recalls: [], lessons: 0 };
      });
      // What was asked before is recorded meanwhile: the user is waiting for this answer.
      tasks.request({ ...window, text: asked, recalls: found.recalls, waiting: p.later === true ? found.text : undefined }).catch((error) => opts.onLog?.(`[hub] ${(error as Error).message}`));
      return { text: found.text, lessons: found.lessons };
    },
    'task.result': async (p: any) => {
      const r: ToolResult = { id: text(p.id), tool: text(p.tool) ?? 'a tool', command: text(p.command), output: text(p.output) ?? '', file: text(p.file), failed: p.failed === true, interrupted: p.interrupted === true, denied: p.denied === true };
      return { text: await tasks.result({ ...at(p), ...r }) };
    },
    'task.stopped': async (p: any) => { await tasks.stopped(at(p)); return {}; },
    'task.end': async (p: any) => { await tasks.end(at(p)); return {}; },
    'hub.project': ({ folder }: any) => {
      if (typeof folder !== 'string' || !folder) throw refuse('a folder is needed', 'no folder');
      return projects.of(tasks.follow(folder));
    },
    'hub.projects': () => projects.all(),
    'hub.setProject': (p: any) => {
      const changed = typeof p.id === 'string' ? projects.change({ id: p.id, name: typeof p.name === 'string' ? p.name : undefined, excluded: typeof p.excluded === 'boolean' ? p.excluded : undefined }) : undefined;
      if (!changed) throw refuse('no such project', 'unknown project');
      return changed;
    }
  };

  async function answer(socket: Socket, msg: any): Promise<void> {
    const id = typeof msg?.id === 'number' ? msg.id : null;
    const say = (reply: object) => { if (!socket.destroyed) socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...reply })}\n`); };
    let reply: object;
    try {
      const method = msg?.method;
      if (id !== null && Object.hasOwn(own, method)) return say({ result: await own[method as keyof typeof own](msg.params ?? {}) });
      if (id === null || typeof method !== 'string' || !Object.hasOwn(METHODS, method) || NOT_FOR_CLIENTS.has(method)) {
        throw new VaultError(ERROR_CODES.METHOD_NOT_FOUND, `not a method of the hub: ${String(method).slice(0, 80)}`);
      }
      reply = { result: await use(msg.vault, method as MethodName, msg.params ?? {}) };
    } catch (error) {
      const e = error instanceof VaultError ? error : new VaultError(ERROR_CODES.INTERNAL, 'the hub could not do this');
      reply = { error: { code: e.code, message: e.message, data: e.data } };
    }
    say(reply);
  }

  const sweep = () => void tasks.sweep().catch((error) => opts.onLog?.(`[hub] ${(error as Error).message}`));
  const sweeping = setInterval(sweep, SWEEP_MS);
  sweep();
  rest();
  return { close, closed };
}
