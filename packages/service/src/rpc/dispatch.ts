import type { Db } from '../store/sqlite.js';
import { METHODS, WRITE_METHODS, ERROR_CODES, VaultError, type HealthCheck, type MethodName } from '@hypersynapse/protocol';
import { describe } from '../store/stored.js';
import { isDamage } from '../repair/damage.js';
import type { OpenVault } from '../store/db.js';

export interface Ctx {
  db: Db;
  readOnly: boolean;
  /** Why, when it is. */
  readOnlyReason?: 'newer_format' | 'repeated_damage';
  appId: string;
  formatVersion: number;
  /** Repair the vault, once however many ask, after which `db` is another one. Set by the running service. */
  repair?: () => Promise<void>;
  /** Set while a repair is going: calls wait for it. */
  repairing?: Promise<void>;
  /** Damage found and not repaired yet. It is kept here, as the file cannot be trusted with it. */
  unsound?: { check: HealthCheck; failed?: { at: string; message: string } };
  now(): Date;
  /** The open vault behind `db`, for housekeeping that needs its file (backups, restore). */
  vault?: OpenVault;
  /** The protocol of the first client that said hello; recall answers an older client in the shape it knows. */
  clientProtocol?: string;
}

export type Handler = (params: any, ctx: Ctx) => unknown;
export type Handlers = Partial<Record<MethodName, Handler>>;

export type JsonRpcId = string | number | null;
export interface JsonRpcError { code: number; message: string; data?: unknown }
export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: JsonRpcId; result: unknown }
  | { jsonrpc: '2.0'; id: JsonRpcId; error: JsonRpcError };

export function errorResponse(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
  const error: JsonRpcError = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id, error };
}

// Shutdown changes no data, so a read-only vault still accepts it; reflection.next answers `read_only` itself.
const GATED = new Set<string>(WRITE_METHODS.filter((name) => name !== 'shutdown' && name !== 'reflection.next'));

function readId(req: any): JsonRpcId {
  const id = req?.id;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

export function createDispatcher(handlers: Handlers, ctx: Ctx): (req: unknown) => Promise<JsonRpcResponse> {
  return async (req: any) => {
    const id = readId(req);
    if (!req || typeof req !== 'object' || req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      return errorResponse(id, ERROR_CODES.INVALID_REQUEST, 'not a JSON-RPC 2.0 request');
    }
    const method = req.method as MethodName;
    if (!Object.prototype.hasOwnProperty.call(METHODS, method)) {
      return errorResponse(id, ERROR_CODES.METHOD_NOT_FOUND, `unknown method: ${req.method}`);
    }

    const parsed = METHODS[method].params.safeParse(req.params ?? {});
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => ({ path: i.path.map(String), code: i.code, message: i.message }));
      return errorResponse(id, ERROR_CODES.INVALID_PARAMS, 'invalid params', { issues });
    }
    const handler = handlers[method];

    const run = async (): Promise<JsonRpcResponse> => {
      if (ctx.readOnly && GATED.has(method)) {
        const again = ctx.readOnlyReason === 'repeated_damage';
        // Putting a backup in place is the way out of a vault that keeps getting damaged.
        if (!(again && method === 'backup.restore')) {
          return errorResponse(id, ERROR_CODES.VAULT_READ_ONLY, again
            ? 'the vault is read-only: it was damaged again after two repairs in a week'
            : 'the vault is read-only (written by a newer format)', { reason: ctx.readOnlyReason ?? 'newer_format' });
        }
      }
      if (!handler) return errorResponse(id, ERROR_CODES.METHOD_NOT_FOUND, `method not available: ${method}`);
      const result = await handler(parsed.data, ctx);
      return { jsonrpc: '2.0', id, result: result ?? null };
    };
    try {
      await ctx.repairing?.catch(() => { /* told to the call that started it */ });
      try {
        return await run();
      } catch (error) {
        if (!isDamage(error) || !ctx.repair || ctx.readOnly) throw error;
        await ctx.repair();
        return await run();
      }
    } catch (error) {
      if (isDamage(error) && !(error instanceof VaultError)) {
        return errorResponse(id, ERROR_CODES.INTERNAL, 'the vault file is damaged', { reason: 'damaged' });
      }
      if (error instanceof VaultError) return errorResponse(id, error.code, error.message, error.data);
      process.stderr.write(`[hypersynapse] internal error in ${method}: ${describe(error)}\n`);
      return errorResponse(id, ERROR_CODES.INTERNAL, 'internal error');
    }
  };
}
