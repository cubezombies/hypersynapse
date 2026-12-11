import type { Handlers } from './rpc/dispatch.js';
import { memoryHandlers } from './memory/memories.js';

/** Every vault method handler beyond hello/shutdown. */
export function registerHandlers(): Handlers {
  return {
    ...memoryHandlers()
  };
}
