import { test, expect, vi } from 'vitest';
import { LIMITS } from '@hypersynapse/protocol';
import { RpcChannel } from '../src/rpc.js';

// Review 2026-12-22, item 5: a request the service would refuse for size fails at once, with its own code.
test('a request over the line limit rejects at once with REQUEST_TOO_LARGE and is not sent', async () => {
  const sent: string[] = [];
  const ch = new RpcChannel((line) => sent.push(line), 30_000);
  const started = Date.now();
  const err = await ch.call('embeddings.put', { items: [{ body: 'x'.repeat(LIMITS.lineMaxBytes) }] }).catch((e) => e);
  expect(err).toMatchObject({ code: 1008 });
  expect(Date.now() - started).toBeLessThan(1000);
  expect(sent).toEqual([]);
});

test('a repair that never ends stops the clocks for 15 minutes at most', async () => {
  vi.useFakeTimers();
  try {
    const ch = new RpcChannel(() => {}, 30_000);
    const outcome: string[] = [];
    ch.call('ping', {}).catch((e) => outcome.push(e.message));
    ch.pause();
    ch.call('ping', {}).catch((e) => outcome.push(e.message));
    await vi.advanceTimersByTimeAsync(15 * 60_000 + 29_000);
    expect(outcome).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(outcome).toHaveLength(2);
  } finally { vi.useRealTimers(); }
});
