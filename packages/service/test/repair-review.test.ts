import { test, expect, vi } from 'vitest';
import { FORMAT_VERSION } from '@hypersynapse/protocol';
import { copyFileSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { freshDir } from './helpers.js';
import { APP, count, ctxOf, DAMAGE_KEY, fill, PAGE, put, seeded, type Seeded } from './damage.js';
import { backupHandlers, restoreBackup, takeBackup } from '../src/backup/backups.js';
import { healthStatus, runCheck } from '../src/health/health.js';
import { housekeepingStatus, runHousekeeping } from '../src/housekeeping/housekeeping.js';
import { registerHandlers } from '../src/handlers.js';
import { reviseMemory } from '../src/memory/memories.js';
import { archiveCandidates } from '../src/retention/eligibility.js';
import { openOrRepair, repairOpen } from '../src/repair/repair.js';
import { usableMemory } from '../src/repair/salvage.js';
import { damagedDir, damagedFiles, finishSwap, swapIn, swapPending } from '../src/repair/swap.js';
import { createDispatcher, type Ctx } from '../src/rpc/dispatch.js';
import { getSetting, getSettings, setSettings } from '../src/settings/settings.js';
import { openVault, writeMeta } from '../src/store/db.js';

// What the review of the whole branch found (2026-12-23).

const NOW = new Date('2026-06-10T12:00:00.000Z');
const o = { now: NOW, notice: async () => {} };
const noRoom = { ...o, freeBytes: () => 10 };

/** 60 memories in a backup, 20 more only in the write log, one page of memories damaged, and the vault open. */
function hurtOpen(key?: string): { s: Seeded; ctx: Ctx; backup: string } {
  const made = seeded(freshDir('review'), 60, { key });
  let v = openVault(made.path, APP, { key });
  const backup = takeBackup(ctxOf(v), new Date(NOW.getTime() - 86_400_000)).file;
  fill(ctxOf(v), 20, 60);
  const files = ['', '-wal'].map((suffix) => [suffix, readFileSync(made.path + suffix)] as const);
  v.close();
  for (const suffix of ['', '-wal', '-shm', '.head']) rmSync(made.path + suffix, { force: true });
  for (const [suffix, bytes] of files) writeFileSync(made.path + suffix, bytes);
  put(made.path, (made.layout.tablePage - 1) * PAGE, Buffer.alloc(PAGE));
  v = openVault(made.path, APP, { key });
  return { s: made, ctx: ctxOf(v, () => NOW), backup };
}
const filesOf = (path: string) => [readFileSync(path), readFileSync(`${path}-wal`)];

test.each([undefined, DAMAGE_KEY])('a restore by hand sets the damaged file and its log aside as they were (key %s)', (key) => {
  const { s, ctx, backup } = hurtOpen(key);
  const [file, log] = filesOf(s.path);
  expect(log.length).toBeGreaterThan(0);
  const { savedCurrentAs } = restoreBackup(ctx, backup, NOW);
  const kept = join(damagedDir(s.path), savedCurrentAs);
  expect(readFileSync(kept).equals(file)).toBe(true);
  expect(readFileSync(`${kept}-wal`).equals(log)).toBe(true);
  ctx.vault!.close();
});

test('a vault that could not be repaired is closed as it is', async () => {
  const { s, ctx } = hurtOpen();
  const [file, log] = filesOf(s.path);
  await expect(repairOpen(ctx, noRoom)).rejects.toThrow('free space');
  ctx.vault!.close(ctx.unsound !== undefined);
  expect(filesOf(s.path)[0].equals(file)).toBe(true);
  expect(filesOf(s.path)[1].equals(log)).toBe(true);
});

test('a repair that failed is told, and nothing says healthy until it is', async () => {
  const s = seeded(freshDir('told'), 60);
  const ctx = ctxOf(openVault(s.path, APP), () => NOW);
  await runHousekeeping(ctx, NOW, { force: true });
  expect(healthStatus(ctx)).toMatchObject({ lastCheck: { ok: true }, notRepaired: null });
  ctx.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  put(s.path, (s.layout.tablePage - 1) * PAGE, Buffer.alloc(PAGE));
  let room = false;
  ctx.repair = () => repairOpen(ctx, room ? o : noRoom);
  await runHousekeeping(ctx, NOW, { force: true });
  const { lastCheck, notRepaired } = healthStatus(ctx);
  expect(lastCheck).toMatchObject({ ok: false, at: NOW.toISOString() });
  expect(lastCheck!.problems.length).toBeGreaterThan(0);
  expect(notRepaired).toEqual({ at: NOW.toISOString(), message: expect.stringContaining('free space') });
  expect(housekeepingStatus(ctx).warnings.join()).toContain('damaged');
  room = true;
  await runHousekeeping(ctx, NOW, { force: true });
  expect(healthStatus(ctx)).toMatchObject({ lastCheck: { ok: true }, notRepaired: null });
  expect(housekeepingStatus(ctx).warnings).toEqual([]);
  ctx.vault!.close();
});

test('a restore waits for a repair that started after it was asked for', async () => {
  const { s, ctx, backup } = hurtOpen();
  ctx.repair = () => (ctx.repairing ??= repairOpen(ctx, o).finally(() => { ctx.repairing = undefined; }));
  const restore = backupHandlers()['backup.restore']!({ file: backup }, ctx) as Promise<{ savedCurrentAs: string }>;
  const [done] = await Promise.all([restore, ctx.repair()]);
  // The repair took the damaged file; the restore then kept a whole copy of the repaired vault.
  expect(done.savedCurrentAs).toContain('before-restore');
  expect(damagedFiles(s.path)).toHaveLength(1);
  expect(count(ctx.db)).toBe(60);
  ctx.vault!.close();
});

/** Fails as Windows does while another program holds the file. */
const held = (which: string, until: number) => (path: string) => {
  if (path.endsWith(which) && Date.now() < until) throw Object.assign(new Error(`EPERM: ${path}`), { code: 'EPERM' });
  rmSync(path, { force: true });
};
function waiting() {
  const s = seeded(freshDir('held'), 5);
  const fresh = `${s.path}.fresh`;
  copyFileSync(seeded(freshDir('heldnew'), 8).path, fresh);
  return { ...s, fresh, bytes: readFileSync(fresh) };
}

test.each(['.head', '.swap.json', '-shm'])('a small file held for a moment is waited for: %s', (which) => {
  const s = waiting();
  swapIn(s.path, s.fresh, NOW, { remove: held(which, Date.now() + 300) });
  expect(readFileSync(s.path).equals(s.bytes)).toBe(true);
  expect(swapPending(s.path)).toBe(false);
});

test.each(['.head', '.swap.json'])('once the new file is in place, a small file that stays held does not fail the swap: %s', (which) => {
  const s = waiting();
  swapIn(s.path, s.fresh, NOW, { remove: held(which, Infinity), waitMs: 100 });
  expect(readFileSync(s.path).equals(s.bytes)).toBe(true);
  expect(swapPending(s.path)).toBe(true); // the next start finishes it
  expect(finishSwap(s.path)).toBe(true);
  expect(swapPending(s.path)).toBe(false);
  expect(readFileSync(s.path).equals(s.bytes)).toBe(true);
  expect(readFileSync(`${s.path}.head`).equals(s.bytes.subarray(0, PAGE))).toBe(true);
});

test('a vault file held by another program says so', async () => {
  const { s, ctx } = hurtOpen();
  const rename = (from: string, to: string) => { if (from === s.path) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); renameSync(from, to); };
  await expect(repairOpen(ctx, { ...o, swap: { rename, waitMs: 50 } })).rejects.toMatchObject({ data: { reason: 'file in use' } });
  expect(healthStatus(ctx).notRepaired!.message).toContain('another program');
  ctx.vault!.close();
});

/** Overwrite bytes of a plain file at every place where `text` stands. */
function scratch(path: string, text: string, offset: number, bytes: Buffer): void {
  const b = readFileSync(path);
  let n = 0;
  for (let i = b.indexOf(text); i >= 0; i = b.indexOf(text, i + 1)) { put(path, i + offset, bytes); n += 1; }
  expect(n).toBeGreaterThan(0);
}
function plain(backup = true): Seeded {
  const s = seeded(freshDir('meta'), 40);
  const v = openVault(s.path, APP);
  if (backup) takeBackup(ctxOf(v), new Date(NOW.getTime() - 86_400_000));
  v.close();
  return s;
}

test.each([
  ['the format version', `formatVersion${FORMAT_VERSION}`, 13, Buffer.from([0xc3])],
  ['the owner', `appId${APP}`, 5, Buffer.from('x')],
  ['the owner, as noise', `appId${APP}`, 5, Buffer.from([0xc3, 0x11])]
])('a damaged byte in %s is repaired', async (_what, text, offset, bytes) => {
  const s = plain();
  scratch(s.path, text, offset, bytes);
  const v = await openOrRepair(s.path, APP, o);
  expect(v.readOnly).toBe(false);
  expect(count(v.db)).toBe(40);
  expect(healthStatus(ctxOf(v)).repairs).toHaveLength(1);
  v.close();
  openVault(s.path, APP).close();
});

test('the format version is repaired without a backup, and another app\'s vault stays refused', async () => {
  const s = plain(false);
  scratch(s.path, `formatVersion${FORMAT_VERSION}`, 13, Buffer.from([0xc3]));
  const v = await openOrRepair(s.path, APP, o);
  expect(count(v.db)).toBe(40);
  v.close();
  // Another app's vault, put where this app has its backups.
  const mine = plain();
  const other = seeded(freshDir('other'), 3);
  const w = openVault(other.path, APP);
  writeMeta(w.db, 'appId', 'other');
  writeMeta(w.db, 'createdAt', '2020-01-01T00:00:00.000Z');
  w.close();
  copyFileSync(other.path, mine.path);
  const before = readFileSync(mine.path);
  await expect(openOrRepair(mine.path, APP, o)).rejects.toMatchObject({ data: { reason: 'appId mismatch' } });
  expect(readFileSync(mine.path).equals(before)).toBe(true);
});

test('a setting, or a stored result, that cannot be read counts as not set', async () => {
  const ctx = ctxOf(openVault(plain().path, APP), () => NOW);
  setSettings(ctx, { values: { 'backup.enabled': false, 'backup.keepDaily': 3 } });
  ctx.db.prepare("UPDATE settings SET value_json = 'fXlse' WHERE key = 'backup.enabled'").run();
  ctx.db.prepare("UPDATE settings SET value_json = '\"3\"' WHERE key = 'backup.keepDaily'").run();
  expect(getSetting(ctx.db, 'backup.enabled')).toBe(true);
  expect(getSetting(ctx.db, 'backup.keepDaily')).toBe(7);
  expect(getSettings(ctx.db).items.find((i) => i.key === 'backup.enabled')).toEqual({ key: 'backup.enabled', value: true, source: 'builtin' });
  for (const key of ['housekeeping.lastResult', 'health.last', 'backup.checked']) writeMeta(ctx.db, key, '{"at":X');
  expect(healthStatus(ctx).lastCheck).toBeNull();
  expect((await runHousekeeping(ctx, NOW, { force: true })).warnings).toEqual([]);
  expect((await runCheck(ctx, NOW)).ok).toBe(true);
  ctx.vault!.close();
});

test('a stored text that cannot be read never reaches the log', async () => {
  const s = plain();
  const ctx = ctxOf(openVault(s.path, APP), () => NOW);
  const first = (ctx.db.prepare('SELECT id FROM memories LIMIT 1').get() as { id: string }).id;
  reviseMemory(ctx, { id: first, body: 'changed', reason: 'test', actor: 'user' });
  ctx.db.prepare('UPDATE revisions SET changes_json = ?').run('{"body":{"from":XSECRET words"}}');
  const lines: string[] = [];
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation((line) => { lines.push(String(line)); return true; });
  try {
    const answer = await createDispatcher(registerHandlers(), ctx)({ jsonrpc: '2.0', id: 1, method: 'memory.history', params: { id: first } });
    expect(answer).toMatchObject({ error: { message: 'internal error' } });
  } finally { spy.mockRestore(); }
  expect(lines.join('')).toContain('memory.history');
  expect(lines.join('')).not.toMatch(/SECRET|from/);
  ctx.vault!.close();
});

test('a rule whose status is damaged waits for approval, and a damaged memory is never archived by the policy', () => {
  const row = { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', title: 't', body: 'b', tags: '[]', status: '?', origin: 'user', trust: 'trusted' };
  expect(usableMemory({ ...row, kind: 'rule' })!.row.status).toBe('proposed');
  expect(usableMemory({ ...row, kind: 'knowledge' })!.row.status).toBe('active');
  const ctx = ctxOf(openVault(plain().path, APP), () => NOW);
  ctx.db.exec("UPDATE memories SET kind = 'episode', origin = 'model', trust = 'untrusted', last_used_at = '2020-01-01T00:00:00.000Z'");
  const all = archiveCandidates(ctx.db, NOW, 1000);
  expect(all.length).toBeGreaterThan(1);
  ctx.db.prepare('UPDATE memories SET damaged = 1 WHERE id = ?').run(all[0]);
  expect(archiveCandidates(ctx.db, NOW, 1000)).not.toContain(all[0]);
  ctx.vault!.close();
});
