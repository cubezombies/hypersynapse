import { test, expect, beforeEach, afterEach } from 'vitest';
import { vaultCtx } from './memHarness.js';
import { writeMemory, archiveMemory, getMemory, memoryHistory, setStatus } from '../src/memory/memories.js';
import { setSettings } from '../src/settings/settings.js';
import { runArchiveSweep, undoSweep, runDeletionSweep, previewDeletion } from '../src/retention/sweep.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import type { OpenVault } from '../src/store/db.js';

const DAY = 86_400_000;
let vault: OpenVault;
let ctx: Ctx;
let clock: number;
beforeEach(() => {
  ({ vault, ctx } = vaultCtx());
  clock = Date.parse('2026-06-01T00:00:00.000Z');
  ctx.now = () => new Date(clock);
});
afterEach(() => vault.close());

let n = 0;
const w = (over: any = {}) => writeMemory(ctx, { kind: 'episode', title: `ep ${++n}`, body: `episode body ${n}`, origin: 'model', trust: 'untrusted', ...over }).memory;
const events = (type: string) => (ctx.db.prepare('SELECT data_json FROM events WHERE type = ? ORDER BY id').all(type) as any[]).map((e) => JSON.parse(e.data_json));
const status = (id: string) => getMemory(ctx, { id }).status;
const later = (days: number) => new Date(clock + days * DAY);
const seed = (count: number) => {
  ctx.db.exec('BEGIN');
  const ids = Array.from({ length: count }, () => w().id);
  ctx.db.exec('COMMIT');
  return ids;
};

// ---- Task 3: archive sweep ----

test('archives eligible memories with a policy revision and one swept event', async () => {
  const eligible = [w(), w(), w()];
  w({ kind: 'lesson' });
  const r = await runArchiveSweep(ctx, later(91));
  clock += 91 * DAY;
  w(); // recent, written after the sweep's view of time
  expect(r.archived).toBe(3);
  for (const m of eligible) {
    expect(status(m.id)).toBe('archived');
    expect(memoryHistory(ctx, { id: m.id }).items[0]).toMatchObject({ actor: 'policy', reason: 'archived by retention policy: unused for 90 days' });
  }
  const swept = events('swept');
  expect(swept).toHaveLength(1);
  expect(swept[0]).toMatchObject({ kind: 'archive', count: 3, sweepId: r.sweepId });
  expect(swept[0].ids.sort()).toEqual(eligible.map((m) => m.id).sort());
  expect(ctx.db.prepare('SELECT count(*) AS c FROM sweeps').get()).toEqual({ c: 1 });
});

test('a sweep writes no per-memory archived events, only its one swept event', async () => {
  w(); w(); w();
  await runArchiveSweep(ctx, later(91));
  expect(events('archived')).toHaveLength(0);
  expect(events('swept')).toHaveLength(1);
});

test('nothing eligible: no event and no sweep id', async () => {
  w();
  expect(await runArchiveSweep(ctx, later(10))).toEqual({ sweepId: null, archived: 0 });
  expect(events('swept')).toHaveLength(0);
});

test('1,200 eligible are archived in batches, letting other work run in between', async () => {
  seed(1200);
  const seen: number[] = [];
  let watching = true;
  const watch = () => {
    seen.push((ctx.db.prepare("SELECT count(*) AS c FROM memories WHERE status = 'archived'").get() as any).c);
    if (watching) setImmediate(watch);
  };
  setImmediate(watch);
  const r = await runArchiveSweep(ctx, later(91));
  watching = false;
  expect(r.archived).toBe(1200);
  expect(seen.some((c) => c > 0 && c < 1200)).toBe(true);
  expect(events('swept')).toHaveLength(1);
});

test("undo restores exactly that sweep's still-archived memories", async () => {
  const [a, b, c] = [w(), w(), w()];
  const first = await runArchiveSweep(ctx, later(91));
  clock += 100 * DAY;
  const d = w();
  const second = await runArchiveSweep(ctx, later(91));
  setStatus(ctx, a.id, 'active', { actor: 'user', reason: 'restored', event: 'revised' });
  expect(undoSweep(ctx, first.sweepId!)).toEqual({ restored: 2 });
  for (const m of [a, b, c]) expect(status(m.id)).toBe('active');
  expect(memoryHistory(ctx, { id: b.id }).items[0]).toMatchObject({ actor: 'user', reason: 'undo retention sweep' });
  expect(status(d.id)).toBe('archived');
  expect(second.archived).toBe(1);
  expect(() => undoSweep(ctx, 'NOSUCH')).toThrow(expect.objectContaining({ code: 1003 }));
});

// ---- Task 4: deletion sweep ----

async function policyArchived(count: number) {
  const ids = Array.from({ length: count }, () => w().id);
  clock += 91 * DAY; // the sweep runs at the vault's own clock, as housekeeping does
  await runArchiveSweep(ctx, new Date(clock));
  return ids;
}

test('deletion is off by default: nothing deleted', async () => {
  await policyArchived(2);
  expect(await runDeletionSweep(ctx, later(181))).toEqual({ sweepId: null, deleted: 0 });
});

test('on: deletes only policy-archived memories unused for 180 days, leaving tombstones', async () => {
  const ids = await policyArchived(2);
  const byHand = w();
  archiveMemory(ctx, { id: byHand.id });
  setSettings(ctx, { values: { 'deletion.enabled': true } });
  expect((await runDeletionSweep(ctx, later(179))).deleted).toBe(0);
  const r = await runDeletionSweep(ctx, later(181));
  expect(r.deleted).toBe(2);
  expect(ctx.db.prepare('SELECT count(*) AS c FROM memories WHERE id IN (?, ?)').get(ids[0], ids[1])).toEqual({ c: 0 });
  const tombstones = ctx.db.prepare("SELECT memory_id, data_json FROM events WHERE type = 'deleted'").all() as any[];
  expect(tombstones.map((t) => t.memory_id).sort()).toEqual([...ids].sort());
  for (const t of tombstones) expect(JSON.parse(t.data_json)).toEqual({ kind: 'episode', reason: 'retention policy' });
  const swept = events('swept').filter((e) => e.kind === 'delete');
  expect(swept).toEqual([expect.objectContaining({ kind: 'delete', count: 2, ids: expect.arrayContaining(ids) })]);
  expect(JSON.stringify(swept)).not.toContain('episode body');
  expect(status(byHand.id)).toBe('archived');
});

test('preview count equals what the next run deletes, even before deletion is on', async () => {
  await policyArchived(3);
  expect(previewDeletion(ctx, later(181))).toEqual({ count: 3 });
  setSettings(ctx, { values: { 'deletion.enabled': true } });
  expect((await runDeletionSweep(ctx, later(181))).deleted).toBe(3);
  expect(previewDeletion(ctx, later(181))).toEqual({ count: 0 });
});

test('undo sticks: the next sweep does not take the restored memories again', async () => {
  w(); w();
  const r = await runArchiveSweep(ctx, later(91));
  clock += 91 * DAY;
  expect(undoSweep(ctx, r.sweepId!).restored).toBe(2);
  expect((await runArchiveSweep(ctx, new Date(clock))).archived).toBe(0);
});
