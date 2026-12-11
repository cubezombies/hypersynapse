import type { Handlers } from './rpc/dispatch.js';
import { memoryHandlers } from './memory/memories.js';
import { linkHandlers } from './memory/links.js';
import { embeddingHandlers } from './embeddings/embeddings.js';
import { recallHandlers } from './recall/recall.js';
import { ruleHandlers } from './rules/rules.js';

/** Every vault method handler beyond hello/shutdown. */
export function registerHandlers(): Handlers {
  return {
    ...memoryHandlers(),
    ...linkHandlers(),
    ...embeddingHandlers(),
    ...recallHandlers(),
    ...ruleHandlers()
  };
}
