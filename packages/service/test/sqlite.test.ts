import { test, expect } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Db } from '../src/store/sqlite.js';
import { freshDir } from './helpers.js';

const open = (name = 'v.db') => new Db(join(freshDir('sqlite'), name));

test('binding undefined throws', () => {
  const db = open();
  db.exec('CREATE TABLE t(a)');
  const insert = db.prepare('INSERT INTO t VALUES(?)');
  expect(() => insert.run(undefined)).toThrow(TypeError);
  expect(() => insert.run(['a'])).toThrow(TypeError);
  insert.run(null);
  insert.run(new Uint8Array([1, 2]));
  expect(db.prepare('SELECT count(*) AS c FROM t').get()).toEqual({ c: 2 });
  db.close();
});

test('isTransaction follows BEGIN and COMMIT', () => {
  const db = open();
  expect(db.isTransaction).toBe(false);
  db.exec('BEGIN');
  expect(db.isTransaction).toBe(true);
  db.exec('COMMIT');
  expect(db.isTransaction).toBe(false);
  db.close();
});

test('readOnly refuses a write', () => {
  const path = join(freshDir('sqlite'), 'v.db');
  const w = new Db(path);
  w.exec('CREATE TABLE t(a)');
  w.close();
  const r = new Db(path, { readOnly: true });
  expect(() => r.exec('INSERT INTO t VALUES(1)')).toThrow(/readonly/);
  r.close();
  expect(() => new Db(join(freshDir('sqlite'), 'none.db'), { readOnly: true })).toThrow();
});

test('a vault written by node:sqlite opens and keeps its rows', () => {
  const path = join(freshDir('sqlite'), 'old.db');
  const old = new DatabaseSync(path);
  old.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(a); INSERT INTO t VALUES('kept'); CREATE VIRTUAL TABLE f USING fts5(x); INSERT INTO f VALUES('zebra crossing')");
  old.close();
  const db = new Db(path);
  expect(db.prepare('SELECT a FROM t').all()).toEqual([{ a: 'kept' }]);
  expect(db.prepare("SELECT x FROM f WHERE f MATCH 'zebra'").get()).toEqual({ x: 'zebra crossing' });
  db.close();
});

test('only the adapter loads the engine', () => {
  const src = resolve(import.meta.dirname, '..', 'src');
  const loads = (readdirSync(src, { recursive: true }) as string[]).filter((f) => /\.(ts|cjs)$/.test(f))
    .filter((f) => /from '(node:sqlite|better-sqlite3[^']*)'|require\('(node:sqlite|better-sqlite3[^']*)'\)/.test(readFileSync(join(src, f), 'utf8')))
    .map((f) => f.replace(/\\/g, '/')).sort();
  expect(loads).toEqual(['health/health-worker.cjs', 'store/checkpoint-worker.cjs', 'store/sqlite.ts']);
});
