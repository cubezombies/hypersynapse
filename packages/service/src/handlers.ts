import type { Handlers } from './rpc/dispatch.js';

/** Every vault method handler beyond hello/shutdown. Later modules add theirs here. */
export function registerHandlers(): Handlers {
  return {};
}
