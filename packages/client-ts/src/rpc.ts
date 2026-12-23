import { VaultError, ERROR_CODES, LIMITS } from '@hypersynapse/protocol';

interface Pending { resolve(v: unknown): void; reject(e: unknown): void; method: string; timer?: NodeJS.Timeout }

/** A repair of the vault that takes longer than this no longer holds up a call's timeout. */
const REPAIR_MOST_MS = 15 * 60_000;

/** JSON-RPC request/response matching by id, with a per-call timeout. */
export class RpcChannel {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  /** Set while the clocks are stopped. */
  private paused: NodeJS.Timeout | undefined;

  constructor(private write: (line: string) => void, private timeoutMs: number) {}

  call(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    const line = JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} });
    // The service refuses lines over the limit; say so now rather than send megabytes to be discarded.
    const bytes = Buffer.byteLength(line, 'utf8');
    if (bytes > LIMITS.lineMaxBytes) {
      return Promise.reject(new VaultError(ERROR_CODES.REQUEST_TOO_LARGE,
        `${method} request is ${bytes} bytes, over the ${LIMITS.lineMaxBytes}-byte limit; send fewer items per call`, { bytes, limit: LIMITS.lineMaxBytes }));
    }
    return new Promise((resolve, reject) => {
      const p: Pending = { resolve, reject, method };
      this.pending.set(id, p);
      if (!this.paused) this.arm(id, p);
      try {
        this.write(line + '\n');
      } catch (error) {
        clearTimeout(p.timer);
        this.pending.delete(id);
        reject(new VaultError(ERROR_CODES.INTERNAL, 'the request could not be sent', { reason: 'write failed', detail: String(error) }));
      }
    });
  }

  private arm(id: number, p: Pending): void {
    clearTimeout(p.timer);
    p.timer = setTimeout(() => {
      this.pending.delete(id);
      p.reject(new VaultError(ERROR_CODES.INTERNAL, `${p.method} timed out after ${this.timeoutMs} ms`, { reason: 'timeout' }));
    }, this.timeoutMs);
  }

  /** The service repairs its vault and answers nothing meanwhile: no call times out until `resume`, or for 15 minutes. */
  pause(): void {
    clearTimeout(this.paused);
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.paused = setTimeout(() => this.resume(), REPAIR_MOST_MS);
  }

  /** Every waiting call gets its full time again. */
  resume(): void {
    if (!this.paused) return;
    clearTimeout(this.paused);
    this.paused = undefined;
    for (const [id, p] of this.pending) this.arm(id, p);
  }

  /** Feed one parsed response. Unknown ids are ignored. */
  handle(msg: any): void {
    if (typeof msg?.id !== 'number') return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new VaultError(msg.error.code, msg.error.message, msg.error.data));
    else p.resolve(msg.result);
  }

  failAll(make: () => VaultError): void {
    clearTimeout(this.paused);
    this.paused = undefined;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(make());
    }
    this.pending.clear();
  }
}
