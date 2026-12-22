import { test, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { readdirSync } from 'node:fs';
import { Db } from '../src/store/sqlite.js';
import { TEST_KEY } from './helpers.js';
import { vaultCtx } from './memHarness.js';
import { writeMemory } from '../src/memory/memories.js';
import { appendEvent } from '../src/events/events.js';
import { setSettings } from '../src/settings/settings.js';
import { recall } from '../src/recall/recall.js';
import { backupDir, takeBackup, backupHandlers } from '../src/backup/backups.js';
import { runHousekeeping, housekeepingStatus } from '../src/housekeeping/housekeeping.js';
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
const ep = () => writeMemory(ctx, { kind: 'episode', title: `ep ${++n}`, body: `episode body ${n}`, origin: 'model', trust: 'untrusted' }).memory;
const backups = () => readdirSync(backupDir(vault.path)).filter((f) => /^vault-\d{14}\.db$/.test(f));

test('order is backup, archive, delete, compact, and results are stored', async () => {
  const a = ep();
  appendEvent(ctx.db, { type: 'recalled', data: { ids: [a.id] }, at: new Date(clock) });
  setSettings(ctx, { values: { 'deletion.enabled': true } });
  clock += 91 * DAY;
  const r = await runHousekeeping(ctx, new Date(clock));
  expect(r).toMatchObject({ skipped: false, archived: 1, deleted: 0, compactedDays: 1, warnings: [] });
  // The backup was taken before the sweep: in it, the episode is still active.
  const copy = new Db(join(backupDir(vault.path), (r.backup as { file: string }).file), { readOnly: true, key: TEST_KEY });
  expect(copy.prepare('SELECT status FROM memories WHERE id = ?').get(a.id)).toEqual({ status: 'active' });
  copy.close();
  expect(housekeepingStatus(ctx)).toMatchObject({ lastRun: { at: new Date(clock).toISOString(), archived: 1 }, nextRunAt: new Date(clock + DAY).toISOString() });
  clock += 181 * DAY;
  expect((await runHousekeeping(ctx, new Date(clock))).deleted).toBe(1);
});

test('a host that restarts every few minutes gets one run and one backup a day', async () => {
  ep();
  clock += 91 * DAY;
  for (let i = 0; i < 5; i += 1) {
    await runHousekeeping(ctx, new Date(clock));
    clock += 10 * 60_000;
  }
  expect(backups()).toHaveLength(1);
  expect((ctx.db.prepare("SELECT count(*) AS c FROM events WHERE type = 'swept'").get() as any).c).toBe(1);
  expect((await runHousekeeping(ctx, new Date(clock))).skipped).toBe(true);
  expect((await runHousekeeping(ctx, new Date(clock), { force: true })).skipped).toBe(false);
});

test('read-only vault: backup only, no writes', async () => {
  const a = ep();
  clock += 91 * DAY;
  ctx.readOnly = true;
  const r = await runHousekeeping(ctx, new Date(clock));
  expect(r).toMatchObject({ archived: 0, deleted: 0, compactedDays: 0 });
  expect(backups()).toHaveLength(1);
  expect(ctx.db.prepare('SELECT status FROM memories WHERE id = ?').get(a.id)).toEqual({ status: 'active' });
});

test('a failed backup is a warning; the sweeps still run', async () => {
  ep();
  clock += 91 * DAY;
  const { writeFileSync } = await import('node:fs');
  writeFileSync(backupDir(vault.path), 'not a folder');
  const r = await runHousekeeping(ctx, new Date(clock));
  expect(r.backup).toMatchObject({ error: expect.stringContaining('backup could not be written') });
  expect(r.warnings).toHaveLength(1);
  expect(r.archived).toBe(1);
  expect(housekeepingStatus(ctx).warnings).toHaveLength(1);
});

test('a 50,000-memory vault sweeps while recall keeps answering within 100 ms', async () => {
  setSettings(ctx, { values: { 'backup.enabled': false } });
  const old = new Date(clock - 200 * DAY).toISOString();
  ctx.db.exec('BEGIN');
  const ins = ctx.db.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, priority, created_at, updated_at, app_id, last_used_at)
    VALUES(?, 'episode', ?, ?, '[]', 'active', 'model', 'untrusted', 0.4, NULL, ?, ?, 'vy', ?)`);
  for (let i = 0; i < 50_000; i += 1) ins.run(`01SEED${String(i).padStart(8, '0')}`, `seed ${i}`, `seeded memory ${i}`, old, old, old);
  ctx.db.exec('COMMIT');
  writeMemory(ctx, { kind: 'knowledge', title: 'needle', body: 'zebra crossing', origin: 'user', trust: 'trusted' });

  const pauses: number[] = [];
  const recalls: number[] = [];
  let last = Date.now();
  let running = true;
  let timer: NodeJS.Timeout | undefined;
  const tick = () => {
    const started = Date.now();
    pauses.push(started - last - 20);
    recall(ctx, { query: 'zebra', tokenBudget: 500 });
    recalls.push(Date.now() - started);
    last = Date.now();
    if (running) timer = setTimeout(tick, 20);
  };
  timer = setTimeout(tick, 20);
  const r = await runHousekeeping(ctx, new Date(clock));
  running = false;
  clearTimeout(timer);
  expect(r.archived).toBe(50_000);
  expect(pauses.length).toBeGreaterThan(100);
  expect(Math.max(...recalls)).toBeLessThan(100);
  // A busy machine can stretch one pause; 99 in 100 must stay short, and none may become a real stall.
  pauses.sort((a, b) => a - b);
  expect(pauses[Math.floor(pauses.length * 0.99)]).toBeLessThan(100);
  expect(pauses.at(-1)).toBeLessThan(300);
}, 120_000);

test('a run recorded in the future does not switch housekeeping off', async () => {
  await runHousekeeping(ctx, new Date(clock + 10 * DAY));
  expect((await runHousekeeping(ctx, new Date(clock))).skipped).toBe(false);
});

test('the daily timer firing a moment early still runs', async () => {
  await runHousekeeping(ctx, new Date(clock));
  expect((await runHousekeeping(ctx, new Date(clock + DAY - 1000))).skipped).toBe(false);
});

test('a restore waits for a running housekeeping run instead of swapping the vault under it', async () => {
  const { file } = takeBackup(ctx, new Date(clock));
  ctx.db.exec('BEGIN');
  for (let i = 0; i < 300; i += 1) ep();
  ctx.db.exec('COMMIT');
  clock += 91 * DAY;
  const order: string[] = [];
  const run = runHousekeeping(ctx, new Date(clock), { force: true }).then((r) => { order.push('run'); return r; });
  const restore = Promise.resolve(backupHandlers()['backup.restore']!({ file } as never, ctx)).then(() => order.push('restore'));
  const r = await run;
  await restore;
  expect(order).toEqual(['run', 'restore']);
  expect(r.warnings).toEqual([]);
  expect(r.archived).toBe(300);
});
