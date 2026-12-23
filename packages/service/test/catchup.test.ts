import { test, expect, beforeEach, afterEach } from 'vitest';
import { ERROR_CODES } from '@hypersynapse/protocol';
import { vaultCtx } from './memHarness.js';
import { writeMemory, deleteMemory } from '../src/memory/memories.js';
import { writeExperience } from '../src/learning/experiences.js';
import { appendEvent } from '../src/events/events.js';
import { recall } from '../src/recall/recall.js';
import { compactRecalls } from '../src/retention/compact.js';
import { runArchiveSweep, runDeletionSweep, undoSweep } from '../src/retention/sweep.js';
import { setSettings } from '../src/settings/settings.js';
import { writeMeta } from '../src/store/db.js';
import { catchUp, catchUpSeen, catchUpHandlers } from '../src/catchup/catchup.js';
import { createDispatcher, type Ctx } from '../src/rpc/dispatch.js';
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
const w = (over: any = {}) => writeMemory(ctx, { kind: 'lesson', title: `lesson ${++n}`, body: `body ${n}`, origin: 'model', trust: 'untrusted', ...over }).memory;
const iso = (offset = 0) => new Date(clock + offset).toISOString();
const get = (p: any = {}) => catchUp(ctx, p);
const section = (id: string, p: any = {}) => get(p).sections.find((s) => s.id === id);

test('a vault never looked at covers the last 7 days', () => {
  expect(get()).toEqual({ since: iso(-7 * DAY), until: iso(), sections: [] });
});

test('proposed rules need you even when they are old', () => {
  const r = w({ kind: 'rule', title: 'Ask first' });
  clock += 60 * DAY;
  expect(section('needs_you')).toEqual({ id: 'needs_you', total: 1, items: [{ type: 'rule_proposed', at: r.createdAt, memoryIds: [r.id], count: 1 }] });
});

test('learned lists new memories and lesson changes, not deleted ones', () => {
  const kept = w(), gone = w();
  clock += 1000;
  const skill = w({ kind: 'skill' });
  w({ kind: 'preference' });
  w({ kind: 'episode' }); // an app may write one per turn; only recorded experiences are news
  clock += 1000;
  const { memory: experience } = writeExperience(ctx, { situation: 'The build failed', approach: 'Cleared the cache', worked: 'Clearing it', outcome: 'success' } as any);
  clock += 1000;
  appendEvent(ctx.db, { type: 'lesson_promoted', memoryId: kept.id, at: ctx.now() });
  deleteMemory(ctx, { id: gone.id });
  const s = section('learned')!;
  expect(s.items.map((i) => [i.type, i.memoryIds[0]])).toEqual([
    ['lesson_promoted', kept.id], ['written', experience.id], ['written', skill.id], ['written', kept.id]]);
  expect(s.total).toBe(4);
});

test('used counts live and compacted recalls', async () => {
  const often = w({ title: 'zebra one' }), once = w({ title: 'walrus two' });
  const ask = (query: string) => recall(ctx, { query, tokenBudget: 1000 });
  ask('zebra'); ask('zebra'); ask('walrus');
  clock += 40 * DAY;
  expect((await compactRecalls(ctx, ctx.now())).removed).toBe(3);
  ask('zebra'); ask('zebra');
  const s = section('used', { since: iso(-50 * DAY) })!;
  expect(s.total).toBe(5);
  expect(s.items).toEqual([{ type: 'recalls', at: iso(), memoryIds: [often.id, once.id], count: 5 }]);
});

test('an archive sweep can be undone from its item, and then no longer offers undo', async () => {
  const old = [w({ kind: 'episode' }), w({ kind: 'episode' })].map((m) => m.id);
  clock += 100 * DAY;
  await runArchiveSweep(ctx, ctx.now());
  const item = section('tidied')!.items[0];
  expect(item).toMatchObject({ type: 'archived', count: 2 });
  expect(new Set(item.memoryIds)).toEqual(new Set(old));
  expect(undoSweep(ctx, item.undo!.sweepId)).toEqual({ restored: 2 });
  expect(section('tidied')!.items[0]).not.toHaveProperty('undo');
});

test('a deletion sweep has a count, no ids and no undo', async () => {
  w({ kind: 'episode' });
  setSettings(ctx, { values: { 'deletion.enabled': true } });
  clock += 100 * DAY;
  await runArchiveSweep(ctx, ctx.now());
  clock += 200 * DAY;
  await runDeletionSweep(ctx, ctx.now());
  expect(section('tidied')!.items).toEqual([{ type: 'deleted', at: iso(), memoryIds: [], count: 1 }]);
});

test('60 lessons give 50 items and a total of 60', () => {
  for (let i = 0; i < 60; i += 1) w();
  const s = section('learned')!;
  expect([s.items.length, s.total]).toEqual([50, 60]);
});

test('seen never moves back or past now', () => {
  catchUpSeen(ctx, { until: iso(DAY) });
  expect(get().since).toBe(iso());
  catchUpSeen(ctx, { until: iso(-DAY) });
  expect(get().since).toBe(iso());
  const before = iso();
  clock += DAY;
  w();
  expect(get()).toMatchObject({ since: before, sections: [{ id: 'learned', total: 1 }] });
  catchUpSeen(ctx, { until: get().until });
  expect(get().sections).toEqual([]);
});

test('a stored time in the future falls back to 7 days', () => {
  writeMeta(ctx.db, 'catchup_seen_at', iso(3 * DAY));
  expect(get().since).toBe(iso(-7 * DAY));
  // and looking repairs it
  catchUpSeen(ctx, { until: iso() });
  expect(get().since).toBe(iso());
});

test('a read-only vault answers get and refuses seen', async () => {
  const call = createDispatcher(catchUpHandlers(), { ...ctx, readOnly: true });
  const ask = (method: string, params: unknown): Promise<any> => call({ jsonrpc: '2.0', id: 1, method, params });
  expect((await ask('catchup.get', {})).result.sections).toEqual([]);
  expect((await ask('catchup.seen', { until: iso() })).error.code).toBe(ERROR_CODES.VAULT_READ_ONLY);
});

test('100,000 recalls in 30 days are added up without a long wait', () => {
  const insert = ctx.db.prepare("INSERT INTO events(id, at, type, memory_id, data_json) VALUES(?, ?, 'recalled', NULL, ?)");
  const ids = Array.from({ length: 10 }, (_, i) => `01K${String(i).padStart(23, '0')}`);
  const often = JSON.stringify({ ids, searchMode: 'fts' }), once = JSON.stringify({ ids: ids.slice(0, 1), searchMode: 'fts' });
  ctx.db.exec('BEGIN');
  for (let i = 0; i < 100_000; i += 1) insert.run(`01J${String(i).padStart(23, '0')}`, iso(-(100_000 - i) * 25_000), i % 2 ? often : once);
  ctx.db.exec('COMMIT');
  const took = [1, 2, 3].map(() => {
    const start = performance.now();
    const s = section('used', { since: iso(-30 * DAY) })!;
    expect(s.total).toBe(100_000);
    expect(s.items[0].memoryIds[0]).toBe(ids[0]);
    expect(s.items[0].at).toBe(iso(-25_000));
    return performance.now() - start;
  });
  expect(Math.min(...took)).toBeLessThan(200);
});
