import { test, expect, beforeEach, afterEach } from 'vitest';
import { writeFileSync, readdirSync, mkdirSync, rmSync, existsSync, copyFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { Db } from '../src/store/sqlite.js';
import { TEST_KEY } from './helpers.js';
import { vaultCtx } from './memHarness.js';
import { writeMemory, listMemories } from '../src/memory/memories.js';
import { recall } from '../src/recall/recall.js';
import { openVault } from '../src/store/db.js';
import { backupDir, backupHandlers, newestGoodBackup, takeBackup, backupDue, rotateBackups, listBackups, restoreBackup } from '../src/backup/backups.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import type { OpenVault } from '../src/store/db.js';
import { freshDir } from './helpers.js';
import { damagedFiles } from '../src/repair/swap.js';
import { APP, count, ctxOf, DAMAGE_KEY, hurt, seeded } from './damage.js';

const HOUR = 3_600_000;
let vault: OpenVault;
let ctx: Ctx;
beforeEach(() => ({ vault, ctx } = vaultCtx()));
afterEach(() => vault.close());

const w = (title: string) => writeMemory(ctx, { kind: 'knowledge', title, body: `${title} body`, origin: 'user', trust: 'trusted' }).memory;
const titles = () => listMemories(ctx, {}).items.map((m) => m.title).sort();
const NOW = new Date('2026-06-01T12:00:00.000Z');

test('takeBackup writes a consistent copy into backups/', () => {
  w('alpha'); w('beta');
  const { file, bytes } = takeBackup(ctx, NOW);
  expect(file).toBe('vault-20260601120000.db');
  expect(bytes).toBeGreaterThan(0);
  const copy = new Db(join(backupDir(vault.path), file), { readOnly: true, key: TEST_KEY });
  expect(copy.prepare('SELECT count(*) AS c FROM memories').get()).toEqual({ c: 2 });
  copy.close();
});

test('due only when the newest scheduled backup is over 24 h old', () => {
  expect(backupDue(vault.path, NOW)).toBe(true);
  takeBackup(ctx, NOW);
  expect(backupDue(vault.path, new Date(NOW.getTime() + 23 * HOUR))).toBe(false);
  expect(backupDue(vault.path, new Date(NOW.getTime() + 25 * HOUR))).toBe(true);
});

test('rotation keeps 7 daily and the newest of each of 4 ISO weeks, never other files', () => {
  const dir = backupDir(vault.path);
  mkdirSync(dir, { recursive: true });
  const day = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, '');
  for (let t = Date.parse('2026-04-20T03:00:00Z'); t <= Date.parse('2026-05-31T03:00:00Z'); t += 24 * HOUR) {
    writeFileSync(join(dir, `vault-${day(new Date(t))}030000.db`), 'x');
  }
  writeFileSync(join(dir, 'vault-before-restore-20260401000000.db'), 'x');
  writeFileSync(join(dirname(vault.path), 'vault.db.bak-1-20260101000000'), 'x');
  const { removed } = rotateBackups(vault.path, 7, 4);
  const kept = readdirSync(dir).filter((f) => /^vault-\d{14}\.db$/.test(f)).sort();
  expect(kept).toEqual([
    '20260510', '20260517', '20260524', '20260525', '20260526', '20260527', '20260528', '20260529', '20260530', '20260531'
  ].map((d) => `vault-${d}030000.db`));
  expect(removed).toHaveLength(42 - 10);
  expect(readdirSync(dir)).toContain('vault-before-restore-20260401000000.db');
  expect(existsSync(join(dirname(vault.path), 'vault.db.bak-1-20260101000000'))).toBe(true);
});

test('listBackups names each file with its kind, newest first', () => {
  takeBackup(ctx, NOW);
  takeBackup(ctx, new Date(NOW.getTime() + 25 * HOUR));
  writeFileSync(join(backupDir(vault.path), 'vault-before-restore-20260101000000.db'), 'x');
  expect(listBackups(vault.path).map((b) => [b.file, b.kind])).toEqual([
    ['vault-20260602130000.db', 'scheduled'],
    ['vault-20260601120000.db', 'scheduled'],
    ['vault-before-restore-20260101000000.db', 'before-restore']
  ]);
});

test('an unwritable backups folder fails the backup, not the vault', () => {
  writeFileSync(backupDir(vault.path), 'a file where the folder should be');
  expect(() => takeBackup(ctx, NOW)).toThrow(expect.objectContaining({ code: -32603 }));
  w('still works');
  expect(recall(ctx, { query: 'still', tokenBudget: 1000 }).memories).toHaveLength(1);
  rmSync(backupDir(vault.path));
});

test('restore round trip keeps a before-restore copy and leaves a working vault', () => {
  w('A');
  const { file } = takeBackup(ctx, NOW);
  w('B');
  const r = restoreBackup(ctx, file, new Date(NOW.getTime() + HOUR));
  expect(r.restoredFrom).toBe(file);
  expect(r.savedCurrentAs).toBe('vault-before-restore-20260601130000.db');
  expect(titles()).toEqual(['A']);
  const saved = new Db(join(backupDir(vault.path), r.savedCurrentAs), { readOnly: true, key: TEST_KEY });
  expect((saved.prepare('SELECT title FROM memories ORDER BY title').all() as any[]).map((m) => m.title)).toEqual(['A', 'B']);
  saved.close();
  expect(ctx.db.prepare("SELECT count(*) AS c FROM events WHERE type = 'restored'").get()).toEqual({ c: 1 });
  w('C');
  expect(titles()).toEqual(['A', 'C']);
});

test('restore refuses path-like names, non-vaults, other apps and newer formats, changing nothing', () => {
  w('keep');
  const dir = backupDir(vault.path);
  mkdirSync(dir, { recursive: true });
  expect(() => restoreBackup(ctx, '../vault.db', NOW)).toThrow(expect.objectContaining({ code: -32602 }));
  expect(() => restoreBackup(ctx, 'vault-missing.db', NOW)).toThrow(expect.objectContaining({ code: -32602 }));
  writeFileSync(join(dir, 'vault-20260101000000.db'), 'not sqlite at all');
  expect(() => restoreBackup(ctx, 'vault-20260101000000.db', NOW)).toThrow(expect.objectContaining({ code: 1010 }));
  const other = openVault(join(dir, 'vault-20260102000000.db'), 'kindred');
  other.close();
  expect(() => restoreBackup(ctx, 'vault-20260102000000.db', NOW)).toThrow(expect.objectContaining({ code: 1010 }));
  const newer = openVault(join(dir, 'vault-20260103000000.db'), 'vy');
  newer.db.exec("UPDATE meta SET value = '99' WHERE key = 'formatVersion'");
  newer.close();
  expect(() => restoreBackup(ctx, 'vault-20260103000000.db', NOW)).toThrow(expect.objectContaining({ code: 1010 }));
  expect(titles()).toEqual(['keep']);
  expect(readdirSync(dir).some((f) => f.includes('before-restore'))).toBe(false);
});

test('restore refuses a backup with no format version', () => {
  w('keep');
  const dir = backupDir(vault.path);
  mkdirSync(dir, { recursive: true });
  const bad = openVault(join(dir, 'vault-20260105000000.db'), 'vy');
  bad.db.exec("DELETE FROM meta WHERE key = 'formatVersion'");
  bad.close();
  expect(() => restoreBackup(ctx, 'vault-20260105000000.db', NOW)).toThrow(expect.objectContaining({ code: 1010 }));
  expect(titles()).toEqual(['keep']);
});

test('a restore that fails after the swap puts the vault back and keeps serving', () => {
  w('keep');
  const dir = backupDir(vault.path);
  mkdirSync(dir, { recursive: true });
  // Passes the checks (right app, older format, has a memories relation) but cannot be migrated.
  const raw = new Db(join(dir, 'vault-20260104000000.db'), { key: TEST_KEY });
  raw.exec("CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES('formatVersion','1'), ('appId','vy'); CREATE VIEW memories AS SELECT 1 AS id");
  raw.close();
  expect(() => restoreBackup(ctx, 'vault-20260104000000.db', NOW)).toThrow();
  expect(titles()).toEqual(['keep']);
  w('still writable');
  expect(titles()).toEqual(['keep', 'still writable']);
});

test('a backup stamped in the future does not stop daily backups', () => {
  const dir = backupDir(vault.path);
  mkdirSync(dir, { recursive: true });
  copyFileSync(vault.path, join(dir, 'vault-20270101000000.db'));
  expect(backupDue(vault.path, NOW)).toBe(true);
});

test('rotation ignores a backup stamped in the future: it neither counts nor is removed', () => {
  const dir = backupDir(vault.path);
  mkdirSync(dir, { recursive: true });
  for (let d = 1; d <= 3; d += 1) writeFileSync(join(dir, `vault-2026050${d}030000.db`), 'x');
  writeFileSync(join(dir, 'vault-20990101030000.db'), 'x');
  rotateBackups(vault.path, 3, 0, new Date('2026-05-03T12:00:00Z'));
  expect(readdirSync(dir).sort()).toEqual(['vault-20260501030000.db', 'vault-20260502030000.db', 'vault-20260503030000.db', 'vault-20990101030000.db']);
});

test('a restore keeps the vault lock the whole time', () => {
  w('keep');
  const { file } = takeBackup(ctx, NOW);
  const lock = () => readFileSync(`${vault.path}.lock`, 'utf8');
  const before = lock();
  restoreBackup(ctx, file, new Date(NOW.getTime() + HOUR));
  expect(lock()).toBe(before);
});

test('two backups in the same second both succeed, and so does a restore after them', () => {
  const first = takeBackup(ctx, NOW).file;
  const second = takeBackup(ctx, NOW).file;
  expect(second).not.toBe(first);
  expect(listBackups(vault.path).map((b) => b.file)).toEqual([second, first]);
  const saved = [restoreBackup(ctx, first, NOW).savedCurrentAs, restoreBackup(ctx, second, NOW).savedCurrentAs];
  expect(new Set(saved).size).toBe(2);
});

for (const kind of ['tablePage', 'indexPage'] as const) {
  for (const key of [undefined, DAMAGE_KEY]) {
    test(`a backup can be restored over a vault with damage (${kind}${key ? ', encrypted' : ''})`, () => {
      const s = seeded(freshDir('hurt'), 2000, { key });
      const before = openVault(s.path, APP, { key });
      const { file } = takeBackup(ctxOf(before), NOW);
      before.close();
      hurt[kind](s);
      const v = openVault(s.path, APP, { key });
      const c = ctxOf(v);
      const r = restoreBackup(c, file, new Date(NOW.getTime() + HOUR));
      expect(r).toEqual({ restoredFrom: file, savedCurrentAs: 'vault-20260601130000.db' });
      expect(damagedFiles(s.path).map((d) => d.file)).toEqual([r.savedCurrentAs]);
      expect(count(c.db)).toBe(2000);
      expect(c.db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
      c.vault!.close();
    });
  }
}

test('after a restore, the newest scheduled backup is of the restored vault, and a damaged backup is refused', async () => {
  w('keep');
  const { file } = takeBackup(ctx, new Date(Date.now() - 2 * 24 * HOUR));
  w('turned down');
  const h = backupHandlers();
  await h['backup.restore']!({ file }, ctx);
  const [first] = listBackups(vault.path).filter((b) => b.kind === 'scheduled');
  expect(first.file).not.toBe(file);
  const db = new Db(join(backupDir(vault.path), first.file), { readOnly: true, key: TEST_KEY });
  expect(db.prepare('SELECT title FROM memories').all()).toEqual([{ title: 'keep' }]);
  db.close();
  expect(await newestGoodBackup(vault.path, 'vy', TEST_KEY)).toBe(first.file);
  writeFileSync(join(backupDir(vault.path), file), Buffer.alloc(8192));
  await expect(h['backup.restore']!({ file }, ctx)).rejects.toMatchObject({ code: 1010 });
  expect(titles()).toEqual(['keep']);
});
