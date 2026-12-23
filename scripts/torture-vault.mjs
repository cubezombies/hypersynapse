// The throwaway vault that every torture round starts from, and the truth about what is in it.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { takeBackup } from '../packages/service/src/backup/backups.ts';
import { deleteMemory, reviseMemory } from '../packages/service/src/memory/memories.ts';
import { openVault } from '../packages/service/src/store/db.ts';
import { ctxOf, fill } from '../packages/service/test/damage.ts';

export const APP = 'vy';
export const PAGE = 4096;
export const KEY = 'a7'.repeat(32);
const DAY = 86_400_000;

export const backupNames = (path) => readdirSync(join(dirname(path), 'backups')).sort();

const made = new Map();

/**
 * 400 memories, a backup of 300 of them, and after it 100 more, 20 changed and 15 deleted. With `log`, the last 40
 * exist only in the write log, as after a crash.
 */
export async function newVault(dir, { key, log = false }) {
  const name = `${key ?? ''}/${log}`;
  if (!made.has(name)) made.set(name, make(join(dir, 'made'), key, log));
  const { files, truth } = made.get(name);
  for (const [file, bytes] of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), bytes);
  }
  return { path: join(dir, 'vault.db'), key, last: truth.last, size: files.find(([f]) => f === 'vault.db')[1].length, live: new Map(truth.live), deleted: new Set(truth.deleted), inBackup: new Set(truth.inBackup), inLog: new Set(truth.inLog), takenOut: [], wrong: new Set() };
}

function make(dir, key, log) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'vault.db');
  let v = openVault(path, APP, { key });
  let ctx = ctxOf(v);
  const inBackup = fill(ctx, 300);
  takeBackup(ctx, new Date(Date.now() - DAY));
  const later = fill(ctx, log ? 60 : 100, 300);
  const deleted = [...inBackup.slice(100, 110), ...later.slice(5, 10)];
  const title = (id) => ctx.db.prepare('SELECT title FROM memories WHERE id = ?').get(id).title;
  for (const id of deleted) deleteMemory(ctx, { id, confirmTitle: title(id) });
  for (const id of inBackup.slice(200, 220)) reviseMemory(ctx, { id, body: `changed after the backup ${id}`, reason: 'torture', actor: 'user' });
  v.close();
  const read = () => new Map(ctx.db.prepare('SELECT id, title, body FROM memories').all().map((m) => [m.id, { title: m.title, body: m.body }]));
  v = openVault(path, APP, { key });
  ctx = ctxOf(v);
  const inLog = log ? fill(ctx, 40, 360) : [];
  const live = read();
  const last = ctx.db.prepare('SELECT max(seq) AS n FROM memories').get().n;
  const files = [];
  const keep = () => { for (const f of ['vault.db', 'vault.db-wal', 'vault.db.head']) try { files.push([f, readFileSync(join(dir, f))]); } catch { /* there is none */ } };
  if (log) keep();
  v.close();
  if (!log) keep();
  for (const f of readdirSync(join(dir, 'backups'))) files.push([join('backups', f), readFileSync(join(dir, 'backups', f))]);
  return { files, truth: { last, live, deleted, inBackup, inLog } };
}
