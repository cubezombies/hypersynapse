import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { PROTOCOL_VERSION, VaultError, ERROR_CODES, type ResultOf, type ParamsOf } from '@hypersynapse/protocol';
import { RpcChannel } from './rpc.js';

export interface VaultProcessOptions {
  command: string;
  args?: string[];
  vaultPath: string;
  appId: string;
  /**
   * Encrypts the vault: 32 bytes, or 64 hex characters. A new vault is created encrypted; an existing one needs the
   * key it was made with. Kept in memory for restarts, and sent only over the service's standard input. A lost key
   * cannot be recovered.
   */
  key?: Uint8Array | string;
  requestTimeoutMs?: number;
  /** Restarts allowed within any 60 s window before the client stays down. */
  maxRestarts?: number;
  onLog?: (line: string) => void;
  /**
   * The vault was damaged and is being repaired, which can take minutes for a large one: calls wait, and do not time out.
   * `finished` follows whether or not it worked; `userApi.healthStatus` says what was kept and what was lost.
   */
  onRepair?: (state: 'started' | 'finished') => void;
  /**
   * The host's defaults for this vault's settings, sent after every hello (start and restart). They replace
   * earlier host defaults but never a value the user chose.
   */
  defaults?: ParamsOf<'settings.defaults'>['values'];
}

type State = 'starting' | 'ready' | 'restarting' | 'down' | 'closed';
const WINDOW_MS = 60_000;

/** The key as the service expects it, or undefined for a vault without one. The error never shows the key. */
export function keyHex(key: Uint8Array | string | undefined): string | undefined {
  if (key === undefined) return undefined;
  const hex = typeof key === 'string' ? key.toLowerCase() : Buffer.from(key).toString('hex');
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new VaultError(ERROR_CODES.INVALID_PARAMS, 'a vault key is 32 bytes, or 64 hex characters');
  return hex;
}

/** Spawns and supervises one service process; restarts it after an unexpected exit. */
export class VaultProcess {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rpc: RpcChannel | null = null;
  private state: State = 'starting';
  private ready: Promise<void> = Promise.resolve();
  private restarts: number[] = [];
  /** Bumped by each scheduled restart, so a failed attempt can tell whether a newer one is already on its way. */
  private generation = 0;
  info!: ResultOf<'hello'>;

  private readonly key: string | undefined;

  constructor(private opts: VaultProcessOptions) {
    this.key = keyHex(opts.key);
  }

  pid(): number | null {
    return this.child?.pid ?? null;
  }

  async start(): Promise<void> {
    this.ready = this.spawnOnce();
    await this.ready;
  }

  private spawnOnce(): Promise<void> {
    const { command, args = [], vaultPath, appId, requestTimeoutMs = 30_000, onLog } = this.opts;
    const child = spawn(command, [...args, '--vault', vaultPath, '--app', appId, ...(this.key ? ['--key-stdin'] : [])], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const rpc = new RpcChannel((line) => child.stdin.write(line), requestTimeoutMs);
    this.child = child;
    this.rpc = rpc;

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let repairing = false;
      const repair = (now: boolean) => {
        if (now === repairing) return;
        repairing = now;
        if (now) rpc.pause(); else rpc.resume();
        try { this.opts.onRepair?.(now ? 'started' : 'finished'); } catch (error) { onLog?.(`[client] onRepair failed: ${String(error)}`); }
      };
      let buffer = '';
      const fail = (error: VaultError) => {
        if (settled) return;
        settled = true;
        // A child that failed its handshake must not linger: nothing will ever talk to it.
        if (child.exitCode === null && child.signalCode === null) child.kill();
        reject(error);
      };

      child.stderr.setEncoding('utf8');
      let errBuf = '';
      child.stderr.on('data', (d: string) => {
        errBuf += d;
        let nl: number;
        while ((nl = errBuf.indexOf('\n')) >= 0) {
          onLog?.(errBuf.slice(0, nl));
          errBuf = errBuf.slice(nl + 1);
        }
      });

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d: string) => {
        buffer += d;
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          let msg: any;
          try { msg = JSON.parse(line); } catch { onLog?.(`unparseable line from service: ${line.slice(0, 200)}`); continue; }
          if (msg && msg.fatal) {
            fail(new VaultError(msg.fatal.code ?? ERROR_CODES.INTERNAL, msg.fatal.message ?? 'the service could not open the vault', msg.fatal.data));
            continue;
          }
          if (msg?.method === 'repair' && msg.id === undefined) {
            repair(msg.params?.state === 'started');
            continue;
          }
          rpc.handle(msg);
        }
      });

      child.stdin.on('error', () => { /* the exit handler reports it */ });
      child.on('error', (error) => fail(new VaultError(ERROR_CODES.INTERNAL, `the service could not be started: ${error.message}`, { reason: 'spawn failed' })));
      child.on('exit', (code) => {
        rpc.failAll(() => new VaultError(ERROR_CODES.INTERNAL, 'the vault service exited', { reason: 'service exited', code }));
        fail(new VaultError(ERROR_CODES.INTERNAL, 'the vault service exited during startup', { reason: 'service exited', code }));
        repair(false);
        if (this.child === child) this.onExit();
      });

      if (this.key) child.stdin.write(`${JSON.stringify({ key: this.key })}\n`);
      rpc.call('hello', { clientProtocol: PROTOCOL_VERSION })
        .then(async (info) => {
          this.info = info as ResultOf<'hello'>;
          // A service from before 1.3.0 ignores the key and would keep the vault readable.
          if (this.key && !this.info.encrypted) {
            throw new VaultError(ERROR_CODES.INTERNAL, `this HyperSynapse service (${this.info.serviceVersion}) cannot encrypt a vault; update it`, { reason: 'no encryption' });
          }
          if (this.opts.defaults && Object.keys(this.opts.defaults).length) {
            // A vault that cannot take them (read-only, say) still opens: the defaults are a preference.
            await rpc.call('settings.defaults', { values: this.opts.defaults })
              .catch((error) => this.opts.onLog?.(`hypersynapse: host defaults were not applied: ${(error as Error).message}`));
          }
          this.state = 'ready';
          if (!settled) { settled = true; resolve(); }
        })
        .catch((error) => fail(error instanceof VaultError ? error : new VaultError(ERROR_CODES.INTERNAL, String(error))));
    });
  }

  private onExit(): void {
    this.child = null;
    if (this.state === 'closed' || this.state === 'starting' || this.state === 'down') return;
    const now = Date.now();
    this.restarts = this.restarts.filter((t) => now - t < WINDOW_MS);
    const max = this.opts.maxRestarts ?? 3;
    if (this.restarts.length >= max) {
      this.state = 'down';
      this.opts.onLog?.('[client] the vault service keeps exiting; it stays down');
      return;
    }
    this.restarts.push(now);
    const attempt = this.restarts.length;
    const gen = ++this.generation;
    this.state = 'restarting';
    this.ready = new Promise<void>((resolve, reject) => {
      setTimeout(() => {
        if (this.state === 'closed') return reject(new VaultError(ERROR_CODES.INTERNAL, 'the vault was closed', { reason: 'closed' }));
        this.spawnOnce().then(resolve, (error) => {
          // The child exited in startup and its exit already scheduled the next restart: wait for that one.
          if (this.generation !== gen) return void this.ready.then(resolve, reject);
          this.state = 'down';
          reject(error);
        });
      }, 250 * attempt);
    });
    this.ready.catch(() => { /* surfaced to the next call */ });
  }

  async call(method: string, params: unknown): Promise<unknown> {
    if (this.state === 'closed') throw new VaultError(ERROR_CODES.INTERNAL, 'the vault is closed', { reason: 'closed' });
    if (this.state === 'down') throw new VaultError(ERROR_CODES.INTERNAL, 'the vault service is down', { reason: 'service down' });
    if (this.state !== 'ready') await this.ready;
    if (!this.rpc || (this.state as State) !== 'ready') throw new VaultError(ERROR_CODES.INTERNAL, 'the vault service is down', { reason: 'service down' });
    return this.rpc.call(method, params);
  }

  /** Ask the service to shut down; kill it if it has not exited after 2 s. */
  async close(): Promise<void> {
    if (this.state === 'closed') return;
    const child = this.child;
    const rpc = this.rpc;
    this.state = 'closed';
    if (!child || child.exitCode !== null) return;
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    rpc?.call('shutdown', {}).catch(() => {});
    const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
    await exited;
    clearTimeout(timer);
  }
}
