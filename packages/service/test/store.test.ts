import { test, expect, beforeEach } from 'vitest';
import { writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openVault, tx } from '../src/store/db.js';
import { freshDir } from './helpers.js';

let dir: string;
let p: string;
beforeEach(() => {
  dir = freshDir('store');
  p = join(dir, 'vault.db');
});

test('creates v1 vault with appId', () => {
  const v = openVault(p, 'vy');
  expect(v.formatVersion).toBe(1);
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

test('newer format opens read-only', () => {
  openVault(p, 'vy').close();
  const raw = new DatabaseSync(p);
  raw.exec("UPDATE meta SET value='2' WHERE key='formatVersion'");
  raw.close();
  const v = openVault(p, 'vy');
  expect(v.readOnly).toBe(true);
  expect(v.formatVersion).toBe(2);
  v.close();
});

test('older format is backed up before migrating', () => {
  const raw = new DatabaseSync(p);
  raw.exec("CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES('formatVersion','0')");
  raw.close();
  const v = openVault(p, 'vy');
  expect(v.formatVersion).toBe(1);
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
  const raw = new DatabaseSync(old);
  raw.exec("CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES('formatVersion','0')");
  raw.close();
  openVault(old, 'vy').close();
  expect(readdirSync(base).some((f) => /^old\.db\.bak-0-\d{14}$/.test(f))).toBe(true);
});
