import { test, expect, beforeEach, afterEach } from 'vitest';
import { vaultCtx } from './memHarness.js';
import { appendEvent } from '../src/events/events.js';
import { setSettings } from '../src/settings/settings.js';
import { compactRecalls } from '../src/retention/compact.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import type { OpenVault } from '../src/store/db.js';

let vault: OpenVault;
let ctx: Ctx;
beforeEach(() => ({ vault, ctx } = vaultCtx()));
afterEach(() => vault.close());

const NOW = new Date('2026-06-01T12:00:00.000Z');
const recalled = (at: string, ids: string[]) => appendEvent(ctx.db, { type: 'recalled', data: { ids, searchMode: 'text' }, at: new Date(at) });
const rows = (type: string) => (ctx.db.prepare('SELECT at, data_json FROM events WHERE type = ? ORDER BY at').all(type) as any[])
  .map((r) => ({ at: r.at, data: JSON.parse(r.data_json) }));

function seed() {
  for (let i = 0; i < 5; i += 1) recalled(`2026-04-01T0${i}:00:00.000Z`, i % 2 ? ['A', 'B'] : ['A']);
  recalled('2026-04-02T10:00:00.000Z', ['C']);
  recalled('2026-04-02T11:00:00.000Z', ['C', 'D']);
  for (let i = 0; i < 3; i += 1) recalled(`2026-05-25T0${i}:00:00.000Z`, ['E']);
  appendEvent(ctx.db, { type: 'written', memoryId: 'A', data: { kind: 'episode' }, at: new Date('2026-04-01T00:00:00.000Z') });
}

test('recalled events older than 30 days become one recalls_compacted event per day', async () => {
  seed();
  expect(await compactRecalls(ctx, NOW)).toEqual({ days: 2, removed: 7 });
  expect(rows('recalls_compacted')).toEqual([
    { at: '2026-04-01T00:00:00.000Z', data: { day: '2026-04-01', count: 5, ids: ['A', 'B'] } },
    { at: '2026-04-02T00:00:00.000Z', data: { day: '2026-04-02', count: 2, ids: ['C', 'D'] } }
  ]);
  expect(rows('recalled')).toHaveLength(3);
  expect(rows('written')).toHaveLength(1);
});

test('0 disables compaction', async () => {
  seed();
  setSettings(ctx, { values: { 'events.compactRecallsAfterDays': 0 } });
  expect(await compactRecalls(ctx, NOW)).toEqual({ days: 0, removed: 0 });
  expect(rows('recalled')).toHaveLength(10);
});

test('running twice changes nothing the second time', async () => {
  seed();
  await compactRecalls(ctx, NOW);
  expect(await compactRecalls(ctx, NOW)).toEqual({ days: 0, removed: 0 });
  expect(rows('recalls_compacted')).toHaveLength(2);
});
