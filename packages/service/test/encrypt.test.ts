import { test, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { openVault } from '../src/store/db.js';
import { Db } from '../src/store/sqlite.js';
import { encryptVault, type EncryptStep } from '../src/vault/encrypt.js';
import { writeMemory } from '../src/memory/memories.js';
import { recall } from '../src/recall/recall.js';
import { takeBackup, restoreBackup, backupDir } from '../src/backup/backups.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import { catchErr } from './memHarness.js';
import { freshDir } from './helpers.js';

const KEY = 'a1'.repeat(32);
const OTHER = 'b2'.repeat(32);
const T = '2026-01-01T00:00:00.000Z';
const open = (path: string, key?: string, appId = 'vy') => {
  const vault = openVault(path, appId, { key });
  const ctx: Ctx = { db: vault.db, readOnly: vault.readOnly, appId, formatVersion: vault.formatVersion, now: () => new Date(), vault };
  return { vault, ctx };
};

/** One row at least in every table, whatever its columns: a table added later is covered without touching this. */
function fillEmptyTables(db: Db): void {
  db.exec('PRAGMA foreign_keys=OFF; PRAGMA ignore_check_constraints=ON');
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'memories_fts%' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
  for (const { name } of tables) {
    if (db.prepare(`SELECT 1 FROM "${name}" LIMIT 1`).get()) continue;
    const cols = db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string; type: string }>;
    const value = (type: string) => (/INT/i.test(type) ? 7 : /REAL/i.test(type) ? 0.1 : /BLOB/i.test(type) ? new Uint8Array([0, 1, 255]) : 'seven');
    try {
      db.prepare(`INSERT INTO "${name}"(${cols.map((c) => c.name).join(',')}) VALUES(${cols.map(() => '?').join(',')})`).run(...cols.map((c) => value(c.type)));
    } catch (error) {
      throw new Error(`the test cannot fill ${name}: ${(error as Error).message}`);
    }
  }
}

function contents(path: string, key?: string): Record<string, unknown[]> {
  const db = new Db(path, { readOnly: true, key });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name").all() as Array<{ name: string }>;
    return Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY 1, 2`).all()]));
  } finally { db.close(); }
}

/** A copy made the way HyperSynapse makes its own: a plain file copy would still be in write-log mode. */
function copyVault(from: string, to: string, key?: string): void {
  const db = new Db(from, { key });
  db.prepare('VACUUM INTO ?').run(to);
  db.close();
}

function plainVault(): string {
  const path = join(freshDir('encrypt'), 'vault.db');
  const { vault, ctx } = open(path);
  for (const title of ['zebracrossing', 'köttbullar 🎉']) writeMemory(ctx, { kind: 'knowledge', title, body: `about ${title}`, origin: 'user', trust: 'trusted' });
  fillEmptyTables(vault.db);
  vault.close();
  return path;
}

test('an existing vault is encrypted with everything in it', () => {
  const path = plainVault();
  const before = contents(path);
  for (const [table, rows] of Object.entries(before)) expect(rows.length, `${table} has something to lose`).toBeGreaterThan(0);
  writeFileSync(`${path}.encrypting`, 'left by an attempt that died');
  expect(encryptVault(path, 'vy', KEY)).toEqual({ encrypted: true, plainBackups: [], removed: [] });
  expect(contents(path, KEY)).toEqual(before);
  expect(readFileSync(path).includes('zebra')).toBe(false);
  expect(readdirSync(dirname(path))).toEqual([basename(path), `${basename(path)}.head`]);
  const { vault, ctx } = open(path, KEY);
  expect(recall(ctx, { query: 'zebracrossing' }).memories[0].title).toBe('zebracrossing');
  vault.close();
});

test('what a crashed service left in the write log is encrypted too', () => {
  const path = plainVault();
  const { vault, ctx } = open(path);
  writeMemory(ctx, { kind: 'knowledge', title: 'only in the log', body: 'x', origin: 'user', trust: 'trusted' });
  const crashed = join(freshDir('encrypt'), 'vault.db');
  for (const s of ['', '-wal']) copyFileSync(path + s, crashed + s);
  vault.close();
  encryptVault(crashed, 'vy', KEY);
  const again = open(crashed, KEY);
  expect(recall(again.ctx, { query: 'only in the log' }).memories[0].title).toBe('only in the log');
  again.vault.close();
});

test('a failure at any step leaves the original', () => {
  const path = plainVault();
  const before = contents(path);
  for (const step of ['copied', 'encrypted', 'checked'] as EncryptStep[]) {
    const e = catchErr(() => encryptVault(path, 'vy', KEY, { onStep: (s) => { if (s === step) throw new Error('disk full'); } }));
    expect(e.message).toBe('disk full');
    expect(readdirSync(dirname(path)), step).toEqual([basename(path), `${basename(path)}.head`]);
    expect(contents(path), step).toEqual(before);
    open(path).vault.close();
  }
  encryptVault(path, 'vy', KEY);
  expect(contents(path, KEY)).toBeTruthy();
});

test('a copy that differs in one value is never swapped in', () => {
  const path = plainVault();
  const before = readFileSync(path);
  for (const sql of ["UPDATE memories SET title='zebracrossinG' WHERE title='zebracrossing'", 'DELETE FROM associations', 'UPDATE embeddings SET vector=zeroblob(length(vector))', 'CREATE TABLE extra(a)']) {
    const e = catchErr(() => encryptVault(path, 'vy', KEY, {
      onStep: (s) => {
        if (s !== 'encrypted') return;
        const copy = new Db(`${path}.encrypting`, { key: KEY });
        copy.exec(sql);
        copy.close();
      }
    }));
    expect(e.message, sql).toContain('does not match');
    expect(readFileSync(path).equals(before)).toBe(true);
  }
});

test('an open vault, another app\'s, an encrypted one and anything else are refused unchanged', () => {
  const path = plainVault();
  const held = open(path);
  expect(catchErr(() => encryptVault(path, 'vy', KEY)).code).toBe(1004);
  held.vault.close();

  const other = join(dirname(path), 'other.db');
  new Db(other).exec('CREATE TABLE t(a)');
  const text = join(dirname(path), 'notes.txt');
  writeFileSync(text, '');
  const locked = join(dirname(path), 'locked.db');
  open(locked, KEY).vault.close();
  const cases = [[path, 'kindred', KEY, /belongs to "vy"/], [locked, 'vy', KEY, /already encrypted/], [locked, 'vy', OTHER, /does not open/], [other, 'vy', KEY, /not a HyperSynapse vault/], [text, 'vy', KEY, /not a HyperSynapse vault/]] as const;
  for (const [file, app, key, message] of cases) {
    const before = readFileSync(file);
    const e = catchErr(() => encryptVault(file, app, key));
    expect(e.message).toMatch(message);
    expect(e.message).not.toContain(key);
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(existsSync(`${file}.lock`)).toBe(false);
  }
  const missing = join(dirname(path), 'nowhere', 'vault.db');
  expect(catchErr(() => encryptVault(missing, 'vy', KEY)).message).toMatch(/no vault/);
  expect(existsSync(dirname(missing))).toBe(false);
});

test('plain backups are listed, and removed only when asked', () => {
  const path = plainVault();
  const dir = dirname(path);
  const { vault, ctx } = open(path);
  const { file } = takeBackup(ctx, new Date(Date.UTC(2026, 0, 1)));
  const { savedCurrentAs } = restoreBackup(ctx, file, new Date(Date.UTC(2026, 0, 2)));
  vault.close();
  copyVault(path, `${path}.bak-2-20260101000000`);
  const mine = [join(backupDir(path), file), join(backupDir(path), savedCurrentAs), `${path}.bak-2-20260101000000`].sort();

  // Names that look close, another app's vault under a matching name, and an encrypted backup.
  open(join(dir, 'theirs.db'), undefined, 'kindred').vault.close();
  copyVault(join(dir, 'theirs.db'), join(backupDir(path), 'vault-20260103000000.db'));
  open(join(dir, 'locked.db'), KEY).vault.close();
  copyVault(join(dir, 'locked.db'), join(backupDir(path), 'vault-20260104000000.db'), KEY);
  for (const near of [join(backupDir(path), 'vault-notes.db'), join(dir, 'myvault.db.bak-2-20260101000000'), join(dir, 'vault.db.bak-mine')]) copyVault(path, near);
  mkdirSync(join(dir, 'vault.db.bak-1-20260101000000'));
  // Damaged: it may still hold readable text, so it is named, but not known to be ours, so it stays.
  const damaged = join(backupDir(path), 'vault-20260105000000.db');
  writeFileSync(damaged, 'SQLite format 3\0 and then nonsense');

  const again = join(freshDir('encrypt'), 'vault.db');
  mkdirSync(backupDir(again));
  copyVault(path, again);
  copyVault(join(backupDir(path), file), join(backupDir(again), file));

  const kept = encryptVault(again, 'vy', KEY);
  expect(kept).toEqual({ encrypted: true, plainBackups: [join(backupDir(again), file)], removed: [] });
  expect(existsSync(kept.plainBackups[0])).toBe(true);

  const count = readdirSync(dir).length + readdirSync(backupDir(path)).length;
  const r = encryptVault(path, 'vy', KEY, { removePlainBackups: true });
  expect(r.plainBackups).toEqual([...mine, damaged].sort());
  expect(r.removed).toEqual(mine);
  expect(mine.some((f) => existsSync(f))).toBe(false);
  expect(readdirSync(dir).length + readdirSync(backupDir(path)).length).toBe(count - 3);
});

test('an old backup that cannot be read does not turn a finished encryption into a failure', (t) => {
  const path = plainVault();
  const { vault, ctx } = open(path);
  const locked = join(backupDir(path), takeBackup(ctx, new Date(Date.UTC(2026, 0, 1))).file);
  vault.close();
  // Gone by the time it is looked at: a link to nothing.
  symlinkSync(join(dirname(path), 'nowhere'), join(backupDir(path), 'vault-20260102000000.db'), 'junction');
  const icacls = (...args: string[]) => execFileSync('icacls', [locked, ...args], { stdio: 'ignore', windowsHide: true });
  if (process.platform === 'win32') icacls('/deny', '*S-1-1-0:(RD)'); else chmodSync(locked, 0);
  try {
    // An administrator may read it anyway (GitHub's Windows machines do): then there is nothing to test.
    let readable = true;
    try { readFileSync(locked); } catch { readable = false; }
    t.skip(readable, 'this account can read every file');
    expect(encryptVault(path, 'vy', KEY, { removePlainBackups: true })).toEqual({ encrypted: true, plainBackups: [locked], removed: [] });
  } finally {
    if (process.platform === 'win32') icacls('/remove:d', '*S-1-1-0'); else chmodSync(locked, 0o600);
  }
  expect(existsSync(locked)).toBe(true);
  open(path, KEY).vault.close();
});

test('a plain vault file set aside earlier is listed among the plain copies', () => {
  const dir = freshDir('encaside');
  const path = join(dir, 'vault.db');
  open(path).vault.close();
  mkdirSync(join(dir, 'damaged'));
  const aside = join(dir, 'damaged', 'vault-20260101000000.db');
  copyFileSync(path, aside);
  expect(encryptVault(path, 'vy', KEY).plainBackups).toEqual([aside]);
});
