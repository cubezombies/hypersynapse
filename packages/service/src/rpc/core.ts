import { PROTOCOL_VERSION, ERROR_CODES, VaultError } from '@hypersynapse/protocol';
import type { Handlers } from './dispatch.js';

export const SERVICE_VERSION = '0.8.0';

function major(version: string): string {
  return version.split('.')[0] ?? '';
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
        encrypted: ctx.vault?.key !== undefined
      };
    },
    shutdown: () => {
      requestShutdown();
      return { ok: true };
    }
  };
}
