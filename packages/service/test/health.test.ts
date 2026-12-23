import { test, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { freshDir } from './helpers.js';
import { APP, count, ctxOf, DAMAGE_KEY, hurt, put, seeded, PAGE } from './damage.js';
import { createVault } from '../../client-ts/src/index.js';
import { backupDir, takeBackup } from '../src/backup/backups.js';
import { healthHandlers, healthStatus, runCheck } from '../src/health/health.js';
import { runHousekeeping } from '../src/housekeeping/housekeeping.js';
import { memoryHash } from '../src/memory/hash.js';
import { getMemory, memoryHistory, reviseMemory } from '../src/memory/memories.js';
import { recall } from '../src/recall/recall.js';
import { readHead } from '../src/repair/head.js';
import { openVault } from '../src/store/db.js';
import { encryptVault } from '../src/vault/encrypt.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const DAY = 86_400_000;

function open(n = 300, key?: string) {
  const s = seeded(freshDir('health'), n, { key });
  const v = openVault(s.path, APP, { key });
  return { s, v, ctx: ctxOf(v, () => NOW) };
}
/** Change stored text behind the vault's back. */
const scramble = (ctx: ReturnType<typeof ctxOf>, id: string) => ctx.db.prepare("UPDATE memories SET body = 'qqq ' || substr(body, 5) WHERE id = ?").run(id);

test('housekeeping checks first, and a healthy vault says so', async () => {
  const { v, ctx } = open();
  expect(healthStatus(ctx)).toEqual({ lastCheck: null, damaged: [], repairs: [], damagedFolder: expect.stringMatching(/damaged$/), blocked: null, notRepaired: null });
  expect((await runHousekeeping(ctx, NOW)).warnings).toEqual([]);
  expect(healthStatus(ctx).lastCheck).toEqual({ at: NOW.toISOString(), ok: true, problems: [] });
  v.close();
});

for (const key of [undefined, DAMAGE_KEY]) {
  test(`changed text is put back from the newest backup that has it right (${key ? 'encrypted' : 'plain'})`, async () => {
    const { s, v, ctx } = open(300, key);
    const id = s.ids[7];
    const { body } = getMemory(ctx, { id });
    takeBackup(ctx, new Date(NOW.getTime() - 2 * DAY));
    scramble(ctx, id);
    takeBackup(ctx, new Date(NOW.getTime() - DAY)); // the damage is in this one too
    expect((await runCheck(ctx, NOW)).ok).toBe(true);
    expect(getMemory(ctx, { id })).toMatchObject({ body });
    expect(healthStatus(ctx).damaged).toEqual([]);
    expect(memoryHistory(ctx, { id }).items[0]).toMatchObject({ actor: 'policy', reason: 'text restored from a backup' });
    expect(recall(ctx, { query: 'number 7' }).memories.map((m) => m.id)).toContain(id);
    expect(recall(ctx, { query: 'qqq' }).memories).toEqual([]);
    v.close();
  });
}

test('changed text without a good copy is marked, not removed', async () => {
  const { s, v, ctx } = open();
  scramble(ctx, s.ids[3]);
  const r = await runCheck(ctx, NOW);
  expect(r).toEqual({ at: NOW.toISOString(), ok: false, problems: [] });
  expect(healthStatus(ctx).damaged).toEqual([s.ids[3]]);
  expect(getMemory(ctx, { id: s.ids[3] }).damaged).toBe(true);
  expect(count(ctx.db)).toBe(300);
  v.close();
});

test('a memory changed since the backup is marked, not put back to its old text', async () => {
  const { s, v, ctx } = open();
  const id = s.ids[3];
  takeBackup(ctx, new Date(NOW.getTime() - DAY));
  reviseMemory(ctx, { id, body: 'the new text', actor: 'user', reason: 'test' });
  scramble(ctx, id);
  await runCheck(ctx, NOW);
  expect(getMemory(ctx, { id })).toMatchObject({ body: 'qqq new text', damaged: true });
  v.close();
});

test('a damaged fingerprint is put right when a backup bears out the text', async () => {
  const { s, v, ctx } = open();
  const id = s.ids[3];
  takeBackup(ctx, new Date(NOW.getTime() - DAY));
  ctx.db.prepare("UPDATE memories SET content_hash = 'x' WHERE id = ?").run(id);
  expect((await runCheck(ctx, NOW)).ok).toBe(true);
  const r = ctx.db.prepare('SELECT kind, title, body, tags, content_hash AS hash, damaged FROM memories WHERE id = ?').get(id) as any;
  expect([r.hash, r.damaged]).toEqual([memoryHash(r), 0]);
  v.close();
});

test('damage to the file is reported, takes no backup and changes nothing', async () => {
  const { s, v, ctx } = open(2000);
  v.close();
  hurt.tablePage(s);
  const w = openVault(s.path, APP);
  const c = ctxOf(w, () => NOW);
  expect((await runCheck(c, NOW)).ok).toBe(false);
  expect((await runHousekeeping(c, NOW)).warnings).toContain('check: the vault file is damaged');
  expect(existsSync(backupDir(s.path))).toBe(false);
  void ctx;
  w.close();
});

for (const key of [undefined, DAMAGE_KEY]) {
  test(`a clean close and a healthy check leave a copy of the first page (${key ? 'encrypted' : 'plain'})`, async () => {
    const s = seeded(freshDir('health'), 50, { key });
    const v = openVault(s.path, APP, { key });
    await runCheck(ctxOf(v), NOW);
    expect(readHead(s.path)).toEqual(readFileSync(s.path).subarray(0, PAGE));
    v.db.exec('CREATE TABLE another(x)');
    v.close();
    expect(readHead(s.path)).toEqual(readFileSync(s.path).subarray(0, PAGE));
  });

  test(`a first page wiped while the vault is open never replaces the good copy (${key ? 'encrypted' : 'plain'})`, () => {
    const s = seeded(freshDir('health'), 50, { key });
    openVault(s.path, APP, { key }).close();
    const good = readHead(s.path);
    const v = openVault(s.path, APP, { key });
    put(s.path, 0, Buffer.alloc(PAGE));
    try { v.close(); } catch { /* it may notice */ }
    expect(good).not.toBeNull();
    expect(readHead(s.path)!.equals(Buffer.alloc(PAGE))).toBe(false);
  });
}

test('encrypting a vault replaces the plain copy of its first page', () => {
  const s = seeded(freshDir('health'), 50);
  openVault(s.path, APP).close();
  expect(readHead(s.path)!.toString('latin1')).toContain('SQLite format 3');
  encryptVault(s.path, APP, DAMAGE_KEY);
  expect(readHead(s.path)).toEqual(readFileSync(s.path).subarray(0, PAGE));
  expect(readHead(s.path)!.toString('latin1')).not.toContain('SQLite');
});

test('dismissing a repair keeps it in the list, and an unknown one is refused', async () => {
  const { v, ctx } = open(5);
  const summary = { id: '01R', at: NOW.toISOString(), kept: 5, lost: 0, lostAtLeast: false, fromBackup: [], fromBackupCount: 0, maybeDeleted: [], maybeDeletedCount: 0, backup: null, damagedFile: 'vault-1.db' };
  ctx.db.prepare('INSERT INTO repairs(id, at, summary_json) VALUES(?, ?, ?)').run('01R', summary.at, JSON.stringify(summary));
  expect(healthStatus(ctx).repairs).toEqual([{ ...summary, damagedFile: null, dismissed: false }]);
  await healthHandlers()['health.dismiss']!({ id: '01R' }, ctx);
  expect(healthStatus(ctx).repairs).toEqual([{ ...summary, damagedFile: null, dismissed: true }]);
  await expect(healthHandlers()['health.dismiss']!({ id: '01X' }, ctx)).rejects.toMatchObject({ code: 1003 });
  v.close();
});

test('userApi can check the vault; modelApi has no health methods', async () => {
  const root = join(import.meta.dirname, '..', '..', '..');
  const vault = await createVault({
    command: process.execPath, args: ['--import', 'tsx', join(root, 'packages', 'service', 'src', 'main.ts')], vaultPath: join(freshDir('health'), 'vault.db'), appId: 'vy'
  });
  expect((await vault.userApi.checkHealth({})).ok).toBe(true);
  expect((await vault.userApi.healthStatus({})).lastCheck!.ok).toBe(true);
  expect(Object.keys(vault.modelApi).filter((k) => /health|repair/i.test(k))).toEqual([]);
  await vault.close();
}, 30_000);
