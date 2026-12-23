import { test, expect, beforeEach } from 'vitest';
import { spawn } from 'node:child_process';
import { writeFileSync, readdirSync, utimesSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Db } from '../src/store/sqlite.js';
import { openVault, connect, tx } from '../src/store/db.js';
import { CURRENT_FORMAT, MIGRATIONS } from '../src/store/migrations.js';
import { freshDir } from './helpers.js';

let dir: string;
let p: string;
beforeEach(() => {
  dir = freshDir('store');
  p = join(dir, 'vault.db');
});

test('creates v1 vault with appId', () => {
  const v = openVault(p, 'vy');
  expect(v.formatVersion).toBe(CURRENT_FORMAT);
  expect(v.readOnly).toBe(false);
  expect(v.db.prepare("SELECT value FROM meta WHERE key='appId'").get()).toEqual({ value: 'vy' });
  v.close();
});

test('second open while held → VAULT_IN_USE', () => {
  const v = openVault(p, 'vy');
  expect(() => openVault(p, 'vy')).toThrow(expect.objectContaining({ code: 1004 }));
  v.close();
});

test('stale lock from dead pid is replaced', () => {
  writeFileSync(p + '.lock', JSON.stringify({ pid: 999999, startedAt: 'x' }));
  expect(() => openVault(p, 'vy').close()).not.toThrow();
});

// Review 2026-12-22, item 13: lock races and PID reuse.
test('a just-created empty lock is not stolen', () => {
  writeFileSync(p + '.lock', '');
  // Its owner is still writing it, and is another process.
  const script = "setTimeout(() => require('fs').writeFileSync(process.argv[1], JSON.stringify({ pid: process.pid })), 300); setTimeout(() => {}, 8000)";
  const owner = spawn(process.execPath, ['-e', script, p + '.lock'], { windowsHide: true });
  try {
    expect(() => openVault(p, 'vy')).toThrow(expect.objectContaining({ code: 1004, data: { pid: owner.pid } }));
  } finally { owner.kill(); }
});

test('an empty lock left by a process killed while writing it is waited out, not reported', () => {
  writeFileSync(p + '.lock', '');
  expect(() => openVault(p, 'vy').close()).not.toThrow();
}, 15_000);

test('an empty lock older than the grace period is stale', () => {
  writeFileSync(p + '.lock', '');
  const old = new Date(Date.now() - 60_000);
  utimesSync(p + '.lock', old, old);
  expect(() => openVault(p, 'vy').close()).not.toThrow();
});

test('a live pid running a different program is a reused pid, so the lock is stale', () => {
  writeFileSync(p + '.lock', JSON.stringify({ pid: process.pid, exe: 'not-the-hypersynapse-service.exe', startedAt: 'x' }));
  expect(() => openVault(p, 'vy').close()).not.toThrow();
});

// Found by the torture run for 0.10.0. In a container the service often gets the same pid after every start.
test('a lock with our own pid that this process never took is left from an earlier one, so it is stale', () => {
  writeFileSync(p + '.lock', JSON.stringify({ pid: process.pid, exe: basename(process.execPath), startedAt: '2026-01-01T00:00:00.000Z' }));
  expect(() => openVault(p, 'vy').close()).not.toThrow();
});

test('a vault this process has open is not opened again, and can be once it is closed', () => {
  const first = openVault(p, 'vy');
  try {
    expect(() => openVault(p, 'vy')).toThrow(expect.objectContaining({ code: 1004, data: { pid: process.pid } }));
  } finally { first.close(); }
  expect(() => openVault(p, 'vy').close()).not.toThrow();
});

// Review 2026-12-22, item 15: a SQLite file that is not a vault is left untouched.
test('a SQLite file with other tables and no meta is refused, not migrated', () => {
  const raw = new Db(p);
  raw.exec("CREATE TABLE photos(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO photos(name) VALUES('cat')");
  raw.close();
  expect(() => openVault(p, 'vy')).toThrow(expect.objectContaining({ code: 1010 }));
  const check = new Db(p);
  const tables = (check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]).map((t) => t.name);
  check.close();
  expect(tables).toEqual(['photos']);
  expect(readdirSync(dir)).not.toContain('vault.db.lock');
});

test('an existing empty file becomes a new vault', () => {
  writeFileSync(p, '');
  const v = openVault(p, 'vy');
  expect(v.formatVersion).toBe(CURRENT_FORMAT);
  v.close();
});

test('newer format opens read-only', () => {
  openVault(p, 'vy').close();
  const raw = new Db(p);
  raw.exec("UPDATE meta SET value='99' WHERE key='formatVersion'");
  raw.close();
  const v = openVault(p, 'vy');
  expect(v.readOnly).toBe(true);
  expect(v.formatVersion).toBe(99);
  v.close();
});

test('older format is backed up before migrating', () => {
  const raw = new Db(p);
  raw.exec("CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES('formatVersion','0')");
  raw.close();
  const v = openVault(p, 'vy');
  expect(v.formatVersion).toBe(CURRENT_FORMAT);
  v.close();
  expect(readdirSync(dir).some((f) => /\.bak-0-\d{14}$/.test(f))).toBe(true);
});

test('appId mismatch refused', () => {
  openVault(p, 'vy').close();
  expect(() => openVault(p, 'kindred')).toThrow(expect.objectContaining({ code: 1004, data: { reason: 'appId mismatch' } }));
  // The refused open released its lock.
  expect(() => openVault(p, 'vy').close()).not.toThrow();
});

test('tx rolls back on throw', () => {
  const v = openVault(p, 'vy');
  const db = v.db;
  expect(() => tx(db, () => { db.exec("INSERT INTO meta VALUES('k','v')"); throw new Error('boom'); })).toThrow('boom');
  expect(db.prepare("SELECT 1 FROM meta WHERE key='k'").get()).toBeUndefined();
  v.close();
});

test('foreign keys cascade from memories but not to events', () => {
  const v = openVault(p, 'vy');
  const db = v.db;
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, priority, created_at, updated_at, app_id)
    VALUES('m1','knowledge','t','b','[]','active','user','trusted',0.9,NULL,?,?,'vy')`).run(now, now);
  db.prepare("INSERT INTO revisions(id, memory_id, at, actor, changes_json, reason) VALUES('r1','m1',?,'user','{}',NULL)").run(now);
  db.prepare("INSERT INTO events(id, at, type, memory_id, data_json) VALUES('e1',?,'written','m1','{}')").run(now);
  expect(db.prepare("SELECT count(*) AS n FROM memories_fts WHERE memories_fts MATCH 't'").get()).toEqual({ n: 1 });
  db.prepare("DELETE FROM memories WHERE id='m1'").run();
  expect(db.prepare('SELECT count(*) AS n FROM revisions').get()).toEqual({ n: 0 });
  expect(db.prepare('SELECT count(*) AS n FROM events').get()).toEqual({ n: 1 });
  expect(db.prepare("SELECT count(*) AS n FROM memories_fts WHERE memories_fts MATCH 't'").get()).toEqual({ n: 0 });
  v.close();
});

test('opens a vault under a path with spaces and non-ASCII', () => {
  const base = join(freshDir('unicode'), 'My Data', 'Vé');
  const vp = join(base, 'vault.db');
  openVault(vp, 'vy').close();
  const v = openVault(vp, 'vy');
  expect(readdirSync(base)).toContain('vault.db.lock');
  v.close();
  expect(readdirSync(base)).not.toContain('vault.db.lock');

  // An old-format file under the same path is backed up beside it.
  const old = join(base, 'old.db');
  const raw = new Db(old);
  raw.exec("CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES('formatVersion','0')");
  raw.close();
  openVault(old, 'vy').close();
  expect(readdirSync(base).some((f) => /^old\.db\.bak-0-\d{14}$/.test(f))).toBe(true);
});

// Vault hygiene, Task 1.
test('a format-1 vault migrates to the current format with a backup and last_used_at backfilled', () => {
  const raw = new Db(p);
  raw.exec('CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  MIGRATIONS[0](raw);
  raw.exec("INSERT INTO meta VALUES('formatVersion','1'), ('appId','vy')");
  raw.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, priority, created_at, updated_at, app_id, recall_count, last_recalled_at, helpful_count, unhelpful_count)
    VALUES('01A', 'episode', 't', 'b', '[]', 'active', 'model', 'untrusted', 0.4, NULL, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'vy', 1, '2026-03-01T00:00:00.000Z', 0, 0)`).run();
  raw.close();
  const v = openVault(p, 'vy');
  expect(v.formatVersion).toBe(CURRENT_FORMAT);
  expect(v.db.prepare("SELECT last_used_at AS u FROM memories WHERE id = '01A'").get()).toEqual({ u: '2026-03-01T00:00:00.000Z' });
  const tables = (v.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]).map((t) => t.name);
  expect(tables).toEqual(expect.arrayContaining(['settings', 'sweeps']));
  v.close();
  expect(readdirSync(dir).some((f) => /\.bak-1-\d{14}$/.test(f))).toBe(true);
});

test('the format-2 backfill counts a newer link as use', () => {
  const raw = new Db(p);
  raw.exec('CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  MIGRATIONS[0](raw);
  raw.exec("INSERT INTO meta VALUES('formatVersion','1'), ('appId','vy')");
  const ins = raw.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, priority, created_at, updated_at, app_id, recall_count, last_recalled_at, helpful_count, unhelpful_count)
    VALUES(?, 'episode', 't', 'b', '[]', 'active', 'model', 'untrusted', 0.4, NULL, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'vy', 0, NULL, 0, 0)`);
  ins.run('01A');
  ins.run('01B');
  raw.exec("INSERT INTO links(id, from_id, to_id, type, created_at) VALUES('L1', '01B', '01A', 'related', '2026-05-01T00:00:00.000Z')");
  raw.close();
  const v = openVault(p, 'vy');
  const used = (id: string) => (v.db.prepare('SELECT last_used_at AS u FROM memories WHERE id = ?').get(id) as any).u;
  expect(used('01A')).toBe('2026-05-01T00:00:00.000Z');
  expect(used('01B')).toBe('2026-05-01T00:00:00.000Z');
  v.close();
});

test('the format-2 backfill treats a future timestamp as used now, not later', () => {
  const raw = new Db(p);
  raw.exec('CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  MIGRATIONS[0](raw);
  raw.exec("INSERT INTO meta VALUES('formatVersion','1'), ('appId','vy')");
  raw.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, priority, created_at, updated_at, app_id, recall_count, last_recalled_at, helpful_count, unhelpful_count)
    VALUES('01F', 'episode', 't', 'b', '[]', 'active', 'model', 'untrusted', 0.4, NULL, '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', 'vy', 0, NULL, 0, 0)`).run();
  raw.close();
  const v = openVault(p, 'vy');
  const used = (v.db.prepare("SELECT last_used_at AS u FROM memories WHERE id = '01F'").get() as any).u as string;
  expect(Date.parse(used)).toBeLessThanOrEqual(Date.now());
  expect(Date.parse(used)).toBeGreaterThan(Date.now() - 60_000);
  v.close();
});

test('the write log shrinks back after a burst instead of staying at its largest size', () => {
  const v = openVault(p, 'vy');
  v.db.exec('PRAGMA wal_autocheckpoint=0; CREATE TABLE burst(x TEXT)');
  const ins = v.db.prepare('INSERT INTO burst(x) VALUES(?)');
  v.db.exec('BEGIN');
  for (let i = 0; i < 20_000; i += 1) ins.run('x'.repeat(1000));
  v.db.exec('COMMIT');
  v.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
  ins.run('after'); // restarts the log, which is where SQLite trims it
  expect(statSync(`${p}-wal`).size).toBeLessThanOrEqual(8 * 1024 * 1024);
  v.close();
});

test('a format-2 vault migrates to 3 and seeds lesson state', () => {
  const raw = new Db(p);
  raw.exec('CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  MIGRATIONS[0](raw);
  MIGRATIONS[1](raw);
  raw.exec("INSERT INTO meta VALUES('formatVersion','2'), ('appId','vy')");
  const ins = raw.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, priority, created_at, updated_at, app_id, recall_count, last_recalled_at, helpful_count, unhelpful_count)
    VALUES(?, ?, 't', 'b', '[]', 'active', 'model', 'untrusted', 0.4, NULL, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'vy', 0, NULL, 4, 1)`);
  ins.run('01L', 'lesson');
  ins.run('01K', 'knowledge');
  raw.close();
  const v = openVault(p, 'vy');
  expect(v.formatVersion).toBe(CURRENT_FORMAT);
  expect(v.db.prepare('SELECT memory_id, net, proven FROM lesson_state').all()).toEqual([{ memory_id: '01L', net: 3, proven: 0 }]);
  const tables = (v.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]).map((t) => t.name);
  expect(tables).toEqual(expect.arrayContaining(['experiences', 'associations']));
  v.close();
  expect(readdirSync(dir).some((f) => /\.bak-2-\d{14}$/.test(f))).toBe(true);
});

test.each([['plain', undefined], ['encrypted', 'c3'.repeat(32)]])('a format-3 vault migrates to the current format with a backup and keeps its memories and links (%s)', (_name, key) => {
  const raw = connect(p, { key });
  raw.exec('CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const m of MIGRATIONS.slice(0, 3)) m(raw);
  raw.exec("INSERT INTO meta VALUES('formatVersion','3'), ('appId','vy')");
  const ins = raw.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, priority, created_at, updated_at, app_id, recall_count, last_recalled_at, helpful_count, unhelpful_count)
    VALUES(?, 'knowledge', 't', 'b', '[]', 'active', 'model', 'untrusted', 0.4, NULL, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'vy', 0, NULL, 4, 1)`);
  ins.run('01A');
  ins.run('01B');
  raw.exec("INSERT INTO links(id, from_id, to_id, type, created_at) VALUES('01X', '01A', '01B', 'related', '2026-01-01T00:00:00.000Z')");
  const before = raw.prepare('SELECT * FROM memories ORDER BY id').all();
  raw.close();
  const v = openVault(p, 'vy', { key });
  expect(v.formatVersion).toBe(CURRENT_FORMAT);
  expect(v.db.prepare('SELECT * FROM memories ORDER BY id').all()).toMatchObject(before as object[]);
  expect(v.db.prepare('SELECT id, type FROM links').all()).toEqual([{ id: '01X', type: 'related' }]);
  for (const table of ['reflections', 'reflection_members', 'reflected_memories', 'reflected_links']) expect(v.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
  v.close();
  expect(readdirSync(dir).some((f) => /\.bak-3-\d{14}$/.test(f))).toBe(true);
});

test('a format-5 vault opens with everything it had, and with room for proof', () => {
  const raw = connect(p, {});
  raw.exec('CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const m of MIGRATIONS.slice(0, 5)) m(raw);
  raw.exec(`INSERT INTO meta VALUES('formatVersion','5'), ('appId','vy');
    INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, created_at, updated_at, app_id)
      VALUES('01A', 'episode', 't', 'b', '[]', 'active', 'model', 'untrusted', 0.4, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'vy'),
            ('01B', 'lesson', 'l', 'b', '[]', 'active', 'model', 'untrusted', 0.4, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'vy');
    INSERT INTO experiences(memory_id, situation, outcome, data_json) VALUES('01A', 't', 'failure', '{}');
    INSERT INTO lesson_state(memory_id, proven, net) VALUES('01B', 1, 4);`);
  const before = raw.prepare('SELECT * FROM memories ORDER BY id').all();
  raw.close();
  const v = openVault(p, 'vy');
  expect(v.db.prepare('SELECT * FROM memories ORDER BY id').all()).toMatchObject(before as object[]);
  expect(v.db.prepare('SELECT outcome, recalls_known FROM experiences').all()).toEqual([{ outcome: 'failure', recalls_known: 0 }]);
  expect(v.db.prepare('SELECT proven, net, doubt_kept_at FROM lesson_state').all()).toEqual([{ proven: 1, net: 4, doubt_kept_at: null }]);
  for (const table of ['answers', 'task_lessons', 'task_matches', 'wrong_marks', 'held']) expect(v.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
  v.close();
  expect(readdirSync(dir).some((f) => /\.bak-5-\d{14}$/.test(f))).toBe(true);
});
