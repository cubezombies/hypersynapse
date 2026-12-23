import { VaultError, ERROR_CODES, LIMITS } from '@hypersynapse/protocol';

interface Pending { resolve(v: unknown): void; reject(e: unknown): void; timer: NodeJS.Timeout }

/** JSON-RPC request/response matching by id, with a per-call timeout. */
export class RpcChannel {
  private nextId = 1;
  private pending = new Map<number, Pending>();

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
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new VaultError(ERROR_CODES.INTERNAL, `${method} timed out after ${this.timeoutMs} ms`, { reason: 'timeout' }));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write(line + '\n');
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new VaultError(ERROR_CODES.INTERNAL, 'the request could not be sent', { reason: 'write failed', detail: String(error) }));
      }
    });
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
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(make());
    }
    this.pending.clear();
  }
}
