import { listRepairs } from '../health/health.js';
import { PROTOCOL_VERSION, ERROR_CODES, VaultError } from '@hypersynapse/protocol';
import type { Ctx, Handlers } from './dispatch.js';

export const SERVICE_VERSION = '0.11.0';

function major(version: string): string {
  return version.split('.')[0] ?? '';
}

/** The newest repair the user has not dismissed. Counts only: a model's code may read this. */
function lastRepair(ctx: Ctx): { at: string; kept: number; lost: number } | null {
  const r = listRepairs(ctx).find((x) => !x.dismissed);
  return r ? { at: r.at, kept: r.kept, lost: r.lost } : null;
}

/** hello and shutdown. `requestShutdown` runs after the shutdown response has been written. */
export function createCoreHandlers({ requestShutdown }: { requestShutdown: () => void }): Handlers {
  return {
    hello: ({ clientProtocol }: { clientProtocol: string }, ctx) => {
      if (major(clientProtocol) !== major(PROTOCOL_VERSION)) {
        throw new VaultError(ERROR_CODES.PROTOCOL_MISMATCH, `client protocol ${clientProtocol} is not compatible with ${PROTOCOL_VERSION}`, {
          clientProtocol,
          protocolVersion: PROTOCOL_VERSION
        });
      }
      ctx.clientProtocol ??= clientProtocol;
      return {
        serviceVersion: SERVICE_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        formatVersion: ctx.formatVersion,
        appId: ctx.appId,
        readOnly: ctx.readOnly,
        encrypted: ctx.vault?.key !== undefined,
        repaired: lastRepair(ctx)
      };
    },
    shutdown: () => {
      requestShutdown();
      return { ok: true };
    }
  };
}
