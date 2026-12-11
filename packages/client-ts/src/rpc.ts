import { VaultError, ERROR_CODES } from '@memory-vault/protocol';

interface Pending { resolve(v: unknown): void; reject(e: unknown): void; timer: NodeJS.Timeout }

/** JSON-RPC request/response matching by id, with a per-call timeout. */
export class RpcChannel {
  private nextId = 1;
  private pending = new Map<number, Pending>();

  constructor(private write: (line: string) => void, private timeoutMs: number) {}

  call(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new VaultError(ERROR_CODES.INTERNAL, `${method} timed out after ${this.timeoutMs} ms`, { reason: 'timeout' }));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} }) + '\n');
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
