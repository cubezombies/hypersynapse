import { PROTOCOL_VERSION, FORMAT_VERSION } from '@hypersynapse/protocol';
import { test, expect, afterEach } from 'vitest';
import { harness, type Harness } from './rpcHarness.js';

let h: Harness;
afterEach(() => h?.close());

test('hello returns versions', async () => {
  h = harness();
  expect(await h.call('hello', { clientProtocol: '1.0.0' })).toMatchObject({ protocolVersion: PROTOCOL_VERSION, formatVersion: FORMAT_VERSION, appId: 'test', readOnly: false });
});

test('a 1.0.0 client passes hello against protocol 1.1', async () => {
  h = harness();
  expect(await h.call('hello', { clientProtocol: '1.0.0' })).toMatchObject({ protocolVersion: PROTOCOL_VERSION });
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

test('pipelined requests resolve by id', async () => {
  // memory.get stands in for a handler whose latency varies: odd ids are slowed by 10 ms.
  h = harness({
    'memory.get': async ({ id }: { id: string }) => {
      if (Number(id) % 2 === 1) await new Promise((r) => setTimeout(r, 10));
      return { echoed: id };
    }
  });
  const lines = Array.from({ length: 20 }, (_, i) =>
    JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'memory.get', params: { id: String(i + 1) } })
  ).join('\n') + '\n';
  h.input.write(lines);
  while (h.responses.length < 20) await new Promise((r) => setTimeout(r, 5));
  const ids = h.responses.map((r) => r.id).sort((a, b) => a - b);
  expect(ids).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  for (const r of h.responses) expect(r.result).toEqual({ echoed: String(r.id) });
  // Slow odd ids finished after fast even ones: the order really was mixed.
  expect(h.responses.map((r) => r.id)).not.toEqual(ids);
});

test('oversized request answers with its own id, so the caller is not left waiting', async () => {
  h = harness();
  const next = h.nextResponse();
  h.input.write('{"jsonrpc":"2.0","id":7,"method":"embeddings.put","params":{"x":"' + 'x'.repeat(1048577) + '"}}\n');
  expect(await next).toMatchObject({ id: 7, error: { code: 1008 } });
});

test('oversized line → REQUEST_TOO_LARGE, then serves next', async () => {
  h = harness();
  const next = h.nextResponse();
  h.input.write('x'.repeat(1048577) + '\n');
  expect(await next).toMatchObject({ id: null, error: { code: 1008 } });
  expect(await h.call('hello', { clientProtocol: '1.0.0' })).toMatchObject({ protocolVersion: PROTOCOL_VERSION });
});

test('the first hello decides which client protocol recall answers for', async () => {
  const h = harness();
  await h.call('hello', { clientProtocol: '1.1.0' });
  await h.call('hello', { clientProtocol: '1.2.0' });
  expect(h.ctx.clientProtocol).toBe('1.1.0');
  h.close();
});
