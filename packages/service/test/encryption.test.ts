import { test, expect } from 'vitest';
import { FORMAT_VERSION } from '@hypersynapse/protocol';
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { dirname, join } from 'node:path';
import { openVault } from '../src/store/db.js';
import { Db } from '../src/store/sqlite.js';
import { MIGRATIONS } from '../src/store/migrations.js';
import { writeMemory, listMemories } from '../src/memory/memories.js';
import { recall } from '../src/recall/recall.js';
import { takeBackup, restoreBackup, backupDir } from '../src/backup/backups.js';
import { runHousekeeping } from '../src/housekeeping/housekeeping.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import { catchErr } from './memHarness.js';
import { freshDir } from './helpers.js';

const KEY = 'a1'.repeat(32);
const OTHER = 'b2'.repeat(32);
const MARK = 'zebracrossing';
const file = () => join(freshDir('enc'), 'vault.db');
const open = (path: string, key?: string) => {
  const vault = openVault(path, 'vy', { key });
  const ctx: Ctx = { db: vault.db, readOnly: vault.readOnly, appId: 'vy', formatVersion: vault.formatVersion, now: () => new Date(), vault };
  return { vault, ctx };
};
const write = (ctx: Ctx) => writeMemory(ctx, { kind: 'knowledge', title: MARK, body: `about ${MARK}`, origin: 'user', trust: 'trusted' });
const readable = (dir: string) => (readdirSync(dir, { recursive: true }) as string[]).map((f) => join(dir, f))
  .filter((f) => statSync(f).isFile() && [MARK, 'SQLite format 3', KEY].some((s) => readFileSync(f).includes(s)));

test('a keyed vault leaves nothing readable', async () => {
  const path = file();
  const { vault, ctx } = open(path, KEY);
  write(ctx);
  const { file: backup } = takeBackup(ctx, new Date());
  await runHousekeeping(ctx, new Date());
  expect(existsSync(`${path}-wal`)).toBe(true);
  expect(readable(dirname(path))).toEqual([]);
  restoreBackup(ctx, backup, new Date(Date.now() + 5000));
  expect(recall(ctx, { query: MARK }).memories).toHaveLength(1);
  expect(readdirSync(backupDir(path)).length).toBeGreaterThanOrEqual(2);
  expect(readable(dirname(path))).toEqual([]);
  vault.close();
  // The same steps without a key are readable, so the check above can fail.
  const plain = file();
  const p = open(plain);
  write(p.ctx);
  p.vault.close();
  expect(readable(dirname(plain))).toEqual([plain, `${plain}.head`]);
});

test('no key, wrong key and unneeded key are refused and change nothing', () => {
  const locked = file();
  const plain = file();
  open(locked, KEY).vault.close();
  open(plain).vault.close();
  for (const [path, key, code] of [[locked, undefined, 1011], [locked, OTHER, 1012], [plain, KEY, 1013]] as const) {
    const before = readFileSync(path);
    const e = catchErr(() => open(path, key));
    expect(e.code).toBe(code);
    expect(e.message).not.toContain(KEY);
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(existsSync(`${path}.lock`)).toBe(false);
  }
  open(locked, KEY).vault.close();
  open(plain).vault.close();
});

test('an older keyed vault upgrades, and its .bak copy is encrypted', () => {
  const path = file();
  const db = new Db(path, { key: KEY });
  db.exec('CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  MIGRATIONS[0](db);
  db.exec("INSERT INTO meta VALUES('appId', 'vy'), ('formatVersion', '1')");
  db.close();
  const { vault } = open(path, KEY);
  expect(vault.formatVersion).toBe(FORMAT_VERSION);
  vault.close();
  const bak = readdirSync(dirname(path)).find((f) => f.includes('.bak-1-'))!;
  expect(readable(dirname(path))).toEqual([]);
  const copy = new Db(join(dirname(path), bak), { key: KEY, readOnly: true });
  expect(copy.prepare("SELECT value FROM meta WHERE key = 'formatVersion'").get()).toEqual({ value: '1' });
  copy.close();
});

test('restoring a backup that is plain or has another key is refused and the live vault still answers', () => {
  const path = file();
  const { vault, ctx } = open(path, KEY);
  write(ctx);
  takeBackup(ctx, new Date());
  const make = (name: string, key?: string) => {
    const other = open(file(), key);
    other.ctx.db.prepare('VACUUM INTO ?').run(join(backupDir(path), name));
    other.vault.close();
  };
  make('vault-20260101000000.db');
  make('vault-20260102000000.db', OTHER);
  expect(catchErr(() => restoreBackup(ctx, 'vault-20260101000000.db', new Date())).message).toContain('it is not encrypted');
  expect(catchErr(() => restoreBackup(ctx, 'vault-20260102000000.db', new Date())).message).toContain('another key');
  expect(listMemories(ctx, {}).items).toHaveLength(1);
  vault.close();

  const plain = open(file());
  takeBackup(plain.ctx, new Date());
  const target = join(backupDir(plain.vault.path), 'vault-20260103000000.db');
  const src = open(file(), KEY);
  src.ctx.db.prepare('VACUUM INTO ?').run(target);
  src.vault.close();
  expect(catchErr(() => restoreBackup(plain.ctx, 'vault-20260103000000.db', new Date())).message).toContain('it is encrypted');
  plain.vault.close();
});

test('the open vault does not show its key', () => {
  const { vault, ctx } = open(file(), KEY);
  expect(vault.key).toBe(KEY);
  expect(JSON.stringify({ ...vault, db: undefined })).not.toContain(KEY);
  expect(inspect(vault, { depth: 6 })).not.toContain(KEY);
  expect(inspect(ctx, { depth: 6 })).not.toContain(KEY);
  expect(catchErr(() => vault.db.exec('SELECT nope FROM nowhere')).stack).not.toContain(KEY);
  vault.close();
});

test('50,000 memories with a key answer within 100 ms', () => {
  const { vault, ctx } = open(file(), KEY);
  const at = new Date().toISOString();
  ctx.db.exec('BEGIN');
  const ins = ctx.db.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, priority, created_at, updated_at, app_id, last_used_at)
    VALUES(?, 'episode', 'seed', ?, '[]', 'active', 'model', 'untrusted', 0.4, NULL, ?, ?, 'vy', ?)`);
  for (let i = 0; i < 50_000; i += 1) ins.run(`01SEED${String(i).padStart(8, '0')}`, `seeded memory about topic${i % 500}`, at, at, at);
  ctx.db.exec('COMMIT');
  recall(ctx, { query: 'topic7' });
  let worst = 0;
  for (let i = 0; i < 20; i += 1) {
    const started = performance.now();
    recall(ctx, { query: 'topic7' });
    worst = Math.max(worst, performance.now() - started);
  }
  expect(worst).toBeLessThan(100);
  vault.close();
}, 60_000);

test('every commit reaches the disk before it is confirmed, in a new and a reopened vault', () => {
  for (const key of [undefined, KEY]) {
    const path = file();
    for (let i = 0; i < 2; i += 1) {
      const { vault } = open(path, key);
      expect(vault.db.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 2 });
      vault.close();
    }
  }
});

test('a vault file cut down to a few bytes is reported like any other damaged one', () => {
  for (const size of [1, 10, 100, 1000, 4095]) {
    const path = file();
    writeFileSync(path, Buffer.alloc(size, 7));
    expect(catchErr(() => open(path, KEY)).code, `${size} bytes`).toBe(1012);
    // Nothing still holds the file.
    renameSync(path, `${path}.moved`);
  }
});
