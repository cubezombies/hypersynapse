import { test, expect, afterEach } from 'vitest';
import { harness, type Harness } from './rpcHarness.js';

let h: Harness;
afterEach(() => h?.close());

test('hello returns versions', async () => {
  h = harness();
  expect(await h.call('hello', { clientProtocol: '1.0.0' })).toMatchObject({ protocolVersion: '1.0.0', formatVersion: 1, appId: 'test', readOnly: false });
});

test('major protocol mismatch', async () => {
  h = harness();
  expect(await h.callErr('hello', { clientProtocol: '2.0.0' })).toMatchObject({ code: 1006 });
  expect(await h.call('hello', { clientProtocol: '1.4.2' })).toBeTruthy();
});

test('unknown method', async () => {
  h = harness();
  expect(await h.callErr('nope', {})).toMatchObject({ code: -32601 });
});

test('bad JSON line → PARSE_ERROR, server keeps serving', async () => {
  h = harness();
  const next = h.nextResponse();
  h.input.write('{oops\n');
  expect(await next).toMatchObject({ id: null, error: { code: -32700 } });
  expect(await h.call('hello', { clientProtocol: '1.0.0' })).toBeTruthy();
});

test('write on read-only vault refused', async () => {
  h = harness({}, { readOnly: true });
  expect(await h.callErr('memory.archive', { id: 'x' })).toMatchObject({ code: 1005 });
  // Reads still work on a read-only vault.
  expect(await h.call('hello', { clientProtocol: '1.0.0' })).toMatchObject({ readOnly: true });
});

test('invalid params → INVALID_PARAMS with issues', async () => {
  h = harness();
  const err = await h.callErr('hello', { clientProtocol: 42 });
  expect(err.code).toBe(-32602);
  expect(Array.isArray(err.data.issues)).toBe(true);
});

test('a handler that throws a plain Error → INTERNAL without a stack', async () => {
  h = harness({ 'memory.get': () => { throw new Error('secret internals at C:\\x'); } });
  const err = await h.callErr('memory.get', { id: 'a' });
  expect(err.code).toBe(-32603);
  expect(JSON.stringify(err)).not.toContain('secret internals');
});
