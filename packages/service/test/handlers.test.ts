import { test, expect } from 'vitest';
import { METHOD_NAMES } from '@hypersynapse/protocol';
import { registerHandlers } from '../src/handlers.js';
import { createCoreHandlers } from '../src/rpc/core.js';

test('every protocol method has a handler', () => {
  const handlers = { ...createCoreHandlers({ requestShutdown: () => {} }), ...registerHandlers() };
  expect(METHOD_NAMES.filter((m) => !(m in handlers))).toEqual([]);
});

// Review 2026-12-22, item 18: hello reports the version the repo is released as.
test('SERVICE_VERSION matches the package version', async () => {
  const { readFileSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const { SERVICE_VERSION } = await import('../src/rpc/core.js');
  const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, '..', '..', '..', 'package.json'), 'utf8'));
  expect(SERVICE_VERSION).toBe(pkg.version);
});
