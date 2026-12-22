import { test, expect, beforeEach, afterEach } from 'vitest';
import { vaultCtx } from './memHarness.js';
import { writeMemory, getMemory, archiveMemory, deleteMemory } from '../src/memory/memories.js';
import { recallFeedback } from '../src/recall/recall.js';
import { setSettings } from '../src/settings/settings.js';
import { runHousekeeping } from '../src/housekeeping/housekeeping.js';
import { associationsOf } from '../src/learning/associations.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import type { OpenVault } from '../src/store/db.js';

const DAY = 86_400_000;
let vault: OpenVault;
let ctx: Ctx;
let clock: number;
beforeEach(() => {
  ({ vault, ctx } = vaultCtx());
  clock = Date.parse('2026-06-01T10:00:00.000Z');
  ctx.now = () => new Date(clock);
});
afterEach(() => vault.close());

let n = 0;
const mem = (over: any = {}) => writeMemory(ctx, { kind: 'knowledge', title: `note ${++n}`, body: `body ${n}`, origin: 'model', trust: 'untrusted', ...over }).memory.id;
const together = (ids: string[], helpful = true) => recallFeedback(ctx, { memoryIds: ids, helpful });
const rows = () => ctx.db.prepare('SELECT a, b, strength, uses FROM associations ORDER BY a, b').all() as Array<{ a: string; b: string; strength: number; uses: number }>;
const helpful = (id: string) => getMemory(ctx, { id }).helpfulCount;

test('helpful together strengthens every pair', () => {
  const ids = [mem(), mem(), mem()];
  together(ids);
  expect(rows()).toHaveLength(3);
  for (const r of rows()) { expect(r.strength).toBeCloseTo(0.2); expect(r.uses).toBe(1); }
  together(ids);
  for (const r of rows()) { expect(r.strength).toBeCloseTo(0.36); expect(r.uses).toBe(2); }
  expect(associationsOf(ctx.db, ids[0], 10).map((x) => x.id).sort()).toEqual([ids[1], ids[2]].sort());
});

test('unhelpful weakens existing pairs and never creates one', () => {
  const [a, b, c] = [mem(), mem(), mem()];
  together([a, b]);
  together([a, b, c], false);
  expect(rows()).toHaveLength(1);
  expect(rows()[0].strength).toBeCloseTo(0.16);
});

test('strength fades with time, and the fade is applied before the next step', () => {
  const [a, b] = [mem(), mem()];
  together([a, b]);
  clock += 60 * DAY;
  const faded = 0.2 * Math.exp(-1);
  expect(associationsOf(ctx.db, a, 10)[0].updatedAt).toBe('2026-06-01T10:00:00.000Z');
  together([b, a]);
  expect(rows()[0].strength).toBeCloseTo(faded + 0.2 * (1 - faded));
});

test('more than 10 ids update counts but no associations', () => {
  const ids = Array.from({ length: 11 }, () => mem());
  together(ids);
  expect(rows()).toEqual([]);
  expect(ids.map(helpful)).toEqual(ids.map(() => 1));
  // The limit counts distinct memories.
  together([...ids.slice(0, 10), ...ids.slice(0, 10)]);
  expect(rows()).toHaveLength(45);
});

test('unknown, deleted and duplicate ids are skipped', () => {
  const [a, b, gone] = [mem(), mem(), mem()];
  deleteMemory(ctx, { id: gone });
  together([a, a, 'nope', gone, b]);
  expect(rows()).toHaveLength(1);
  expect([helpful(a), helpful(b)]).toEqual([1, 1]);
});

test('rules never associate', () => {
  const rule = mem({ kind: 'rule', origin: 'user', trust: 'trusted' });
  together([rule, mem()]);
  expect(rows()).toEqual([]);
});

test('associations off learns nothing', () => {
  setSettings(ctx, { values: { 'associations.enabled': false } });
  together([mem(), mem()]);
  expect(rows()).toEqual([]);
});

test('housekeeping prunes pairs under 0.05 or touching an archived memory', async () => {
  setSettings(ctx, { values: { 'backup.enabled': false } });
  const [a, b, c, d] = [mem(), mem(), mem(), mem()];
  together([a, b]);
  clock += 90 * DAY; // 0.2 fades to 0.045
  together([c, d]);
  const [e, f] = [mem(), mem()];
  together([e, f]);
  archiveMemory(ctx, { id: f });
  await runHousekeeping(ctx, new Date(clock));
  expect(rows().map((x) => [x.a, x.b])).toEqual([[c, d].sort()]);
});
