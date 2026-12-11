import { test, expect, afterEach } from 'vitest';
import { harness, type Harness } from './rpcHarness.js';
import { memoryHandlers } from '../src/memory/memories.js';

let h: Harness;
afterEach(() => h?.close());
const base = { kind: 'knowledge', body: 'b', origin: 'user', trust: 'trusted' };

test('body over 65,536 chars → INVALID_PARAMS', async () => {
  h = harness(memoryHandlers());
  expect(await h.callErr('memory.write', { ...base, title: 't', body: 'x'.repeat(65537) })).toMatchObject({ code: -32602 });
  expect(await h.call('memory.write', { ...base, title: 't', body: 'x'.repeat(65536) })).toHaveProperty('memory');
});

test('title 300 chars accepted, 301 rejected', async () => {
  h = harness(memoryHandlers());
  expect(await h.call('memory.write', { ...base, title: 'x'.repeat(300) })).toHaveProperty('memory');
  expect(await h.callErr('memory.write', { ...base, title: 'x'.repeat(301) })).toMatchObject({ code: -32602 });
});
