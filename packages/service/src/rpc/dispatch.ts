import type { Db } from '../store/sqlite.js';
import { METHODS, WRITE_METHODS, ERROR_CODES, VaultError, type MethodName } from '@hypersynapse/protocol';
import type { OpenVault } from '../store/db.js';

export interface Ctx {
  db: Db;
  readOnly: boolean;
  /** Why, when it is. */
  readOnlyReason?: 'newer_format' | 'repeated_damage';
  appId: string;
  formatVersion: number;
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
    if (ctx.readOnly && GATED.has(method)) {
      return errorResponse(id, ERROR_CODES.VAULT_READ_ONLY, 'the vault is read-only (written by a newer format)');
    }
    const handler = handlers[method];
    if (!handler) {
      return errorResponse(id, ERROR_CODES.METHOD_NOT_FOUND, `method not available: ${method}`);
    }

    try {
      const result = await handler(parsed.data, ctx);
      return { jsonrpc: '2.0', id, result: result ?? null };
    } catch (error) {
      if (error instanceof VaultError) return errorResponse(id, error.code, error.message, error.data);
      process.stderr.write(`[hypersynapse] internal error in ${method}: ${(error as Error)?.message ?? error}\n`);
      return errorResponse(id, ERROR_CODES.INTERNAL, 'internal error');
    }
  };
}
