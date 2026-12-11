import { test, expect } from 'vitest';
import { METHOD_NAMES } from '@memory-vault/protocol';
import { registerHandlers } from '../src/handlers.js';
import { createCoreHandlers } from '../src/rpc/core.js';

test('every protocol method has a handler', () => {
  const handlers = { ...createCoreHandlers({ requestShutdown: () => {} }), ...registerHandlers() };
  expect(METHOD_NAMES.filter((m) => !(m in handlers))).toEqual([]);
});
