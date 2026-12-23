import { copyFileSync, rmSync } from 'node:fs';
import type { RepairSummary } from '@hypersynapse/protocol';
import { appendEvent } from '../events/events.js';
import { MOST_IDS } from '../health/health.js';
import { newId } from '../ids.js';
import { memoryHash } from '../memory/hash.js';
import { rebuildSearch } from '../memory/memories.js';
import { openVault, writeMeta } from '../store/db.js';
import { CURRENT_FORMAT, fillHashes } from '../store/migrations.js';
import { Db, type Key, type SqlValue } from '../store/sqlite.js';
import { looksRight, ROWID, usableMemory, type Salvage, type SalvagedRow, type SalvagedTable } from './salvage.js';

export interface RebuildOptions {
  salvage: Salvage | null;
  /** Full path of a backup that passed its check. */
  backup: string | null;
  backupName: string | null;
  target: string;
  appId: string;
  key?: Key;
  now: Date;
  damagedFile: string;
}

const all = <T>(db: Db, sql: string, ...args: SqlValue[]) => db.prepare(sql).all(...args) as T[];
const idSet = (db: Db, sql: string) => new Set(all<{ id: string }>(db, sql).map((r) => r.id));
/** For each memory that was ever deleted, the event that says so last. */
const lastDeletions = (db: Db) => new Map(all<{ id: string; event: string }>(db,
  "SELECT memory_id AS id, max(id) AS event FROM events WHERE type = 'deleted' AND memory_id IS NOT NULL GROUP BY memory_id").map((r) => [r.id, r.event]));
const columnsOf = (db: Db, name: string) => all<{ name: string }>(db, `PRAGMA table_info("${name}")`).map((c) => c.name);

/** An INSERT for `columns`; null where a row lacks one, so that the column's own default is not needed. */
function inserter(db: Db, name: string, columns: readonly string[], verb = 'INSERT OR IGNORE'): (row: SalvagedRow, rowid?: SqlValue) => boolean {
  const list = columns.map((c) => `"${c}"`).join(', ');
  const marks = columns.map(() => '?').join(', ');
  const plain = db.prepare(`${verb} INTO "${name}"(${list}) VALUES(${marks})`);
  const placed = db.prepare(`${verb} INTO "${name}"(rowid, ${list}) VALUES(?, ${marks})`);
  return (row, rowid) => {
    const values = columns.map((c) => row[c] ?? null);
    return Number((rowid === undefined ? plain.run(...values) : placed.run(rowid, ...values)).changes) > 0;
  };
}

const drain = (rows: Iterable<unknown>) => { for (const _ of rows); };

/**
 * Lay what was read over the backup's rows. A table read to the end is taken as it is, so what was removed since the
 * backup stays removed. In one with gaps the backup's rows fill in where no row was read.
 */
function mergeTable(db: Db, name: string, from: SalvagedTable): void {
  const columns = columnsOf(db, name).filter((c) => from.columns.includes(c));
  if (!columns.length) return;
  drain(from.rows());
  const complete = from.complete();
  db.exec(`DROP TABLE IF EXISTS temp.old; CREATE TEMP TABLE old AS SELECT * FROM "${name}"; DELETE FROM "${name}"`);
  const put = inserter(db, name, columns);
  // Rows keep the order they came in: events are read by it.
  for (const row of from.rows()) if (looksRight(name, from.columns, row)) put(row, complete ? row[ROWID] : undefined);
  if (complete) return;
  for (const row of from.loose()) if (looksRight(name, from.columns, row)) put(row);
  db.exec(`INSERT OR IGNORE INTO "${name}" SELECT * FROM temp.old`);
  if (name === 'events') {
    // Three sources in a row are out of order. Ids sort by the time they were made.
    db.exec('DROP TABLE temp.old; CREATE TEMP TABLE old AS SELECT * FROM events; DELETE FROM events; INSERT INTO events SELECT * FROM temp.old ORDER BY id');
  }
}

/** Events are merged before this runs, so `events` in the new vault holds every one known. */
function mergeMemories(db: Db, from: SalvagedTable, o: { eventsWhole: boolean; looseAreLive: boolean; deletedAtBackup: Map<string, string> }) {
  const columns = columnsOf(db, 'memories').filter((c) => from.columns.includes(c));
  drain(from.rows());
  db.exec('DROP TABLE IF EXISTS temp.old_memories; CREATE TEMP TABLE old_memories AS SELECT * FROM memories; CREATE UNIQUE INDEX temp.old_memories_id ON old_memories(id); DELETE FROM memories');
  const backupHas = db.prepare('SELECT seq, kind, title, body, tags, status, origin, trust, updated_at, content_hash FROM temp.old_memories WHERE id = ?');
  const deletions = lastDeletions(db);
  /** Deleted, and not only before the backup, which has it all the same: then it was imported again. */
  const deleted = (id: string, inBackup: boolean) => deletions.has(id) && !(inBackup && deletions.get(id) === o.deletedAtBackup.get(id));
  const put = inserter(db, 'memories', columns);
  const mark = db.prepare('UPDATE memories SET damaged = 1 WHERE id = ?');
  const maybeDeleted: string[] = [];

  const take = (row: SalvagedRow): boolean => {
    const usable = usableMemory(row);
    if (!usable) return false;
    const m = row as { id: string; kind: string; title: string; body: string; tags: string; content_hash?: string };
    const sound = !usable.changed && (!m.content_hash || m.content_hash === memoryHash(m));
    if (sound) return put(row);
    // The text is not what was written. The backup may have exactly that; an older text would pass for the current one.
    const old = backupHas.get(m.id) as { kind: string; title: string; body: string; tags: string; status: string; origin: string; trust: string } | undefined;
    if (old && memoryHash(old) === m.content_hash) {
      // Of the rest, only what is broken comes from the backup.
      const rest = Object.fromEntries((['status', 'origin', 'trust'] as const).filter((c) => usable.row[c] !== row[c]).map((c) => [c, old[c]]));
      return put({ ...row, kind: old.kind, title: old.title, body: old.body, tags: old.tags, ...rest });
    }
    const added = put(usable.row);
    if (added) mark.run(m.id);
    return added;
  };
  for (const row of from.rows()) take(row);
  const fromBackup: string[] = [];
  if (!from.complete()) {
    for (const row of from.loose()) {
      const id = String(row.id);
      const old = backupHas.get(id) as { updated_at: string } | undefined;
      const inBackup = old !== undefined;
      if (deleted(id, inBackup)) continue;
      // A page the vault gave up long ago may hold it as it once was.
      if (old && old.updated_at > String(row.updated_at)) continue;
      if (take(row) && !o.eventsWhole && !o.looseAreLive && !inBackup) maybeDeleted.push(id);
    }
    const here = db.prepare('SELECT 1 FROM memories WHERE id = ?');
    const fill = db.prepare('INSERT OR IGNORE INTO memories SELECT * FROM temp.old_memories WHERE id = ?');
    for (const { id } of all<{ id: string }>(db, 'SELECT id FROM temp.old_memories ORDER BY seq')) {
      if (here.get(id) || deleted(id, true)) continue;
      if (!Number(fill.run(id).changes)) continue;
      fromBackup.push(id);
      if (!o.eventsWhole) maybeDeleted.push(id);
    }
  }
  dropMisnamed(db, fromBackup);
  db.exec('DROP TABLE temp.old_memories');
  return { fromBackup, maybeDeleted };
}

/** Damage inside an id makes another memory of it. Where the backup gave the real one back, the other goes. */
function dropMisnamed(db: Db, fromBackup: readonly string[]): void {
  if (!fromBackup.length) return;
  type Row = { id: string; title: string; body: string; at: string };
  const strange = all<Row>(db, `SELECT id, title, body, created_at AS at FROM memories m WHERE NOT EXISTS (SELECT 1 FROM temp.old_memories o WHERE o.id = m.id)
    AND NOT EXISTS (SELECT 1 FROM events e WHERE e.memory_id = m.id)`);
  if (!strange.length) return;
  const real = db.prepare('SELECT id, title, body, created_at AS at FROM memories WHERE id = ?');
  const byTime = new Map<string, Row[]>();
  for (const id of fromBackup) { const r = real.get(id) as Row; byTime.set(r.at, [...(byTime.get(r.at) ?? []), r]); }
  const drop = db.prepare('DELETE FROM memories WHERE id = ?');
  const near = (a: string, b: string) => { let n = 0; while (n < a.length && a[n] === b[n]) n += 1; return n >= 10; };
  for (const s of strange) if (byTime.get(s.at)?.some((r) => near(r.id, s.id) && (r.title === s.title || r.body === s.body))) drop.run(s.id);
}

/** Remove what refers to rows that are gone, until nothing does. */
function dropOrphans(db: Db): void {
  for (;;) {
    const orphans = all<{ table: string; rowid: number; parent: string }>(db, 'PRAGMA foreign_key_check');
    if (!orphans.length) return;
    for (const { table, rowid, parent } of orphans) {
      // What reflection made outlives the record of the session.
      if (parent === 'reflections' && table.startsWith('reflected_')) db.prepare(`UPDATE "${table}" SET reflection_id = NULL WHERE rowid = ?`).run(rowid);
      else db.prepare(`DELETE FROM "${table}" WHERE rowid = ?`).run(rowid);
    }
  }
}

export function dropFile(path: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal', '.head']) rmSync(path + suffix, { force: true, maxRetries: 5, retryDelay: 100 });
}

/**
 * Build a whole vault at `target` from what was read of the damaged one and a good backup, either of which may be missing.
 * The result has passed a full check; if it cannot, the target is removed and this throws.
 */
export function rebuild(o: RebuildOptions): RepairSummary {
  dropFile(o.target);
  let db: Db | null = null;
  try {
    if (o.backup) copyFileSync(o.backup, o.target);
    openVault(o.target, o.appId, { heldLock: () => {}, key: o.key, temporary: true }).close();
    db = new Db(o.target, { key: o.key });
    const summary = merge(db, o);
    const verdict = all<{ integrity_check: string }>(db, 'PRAGMA integrity_check(5)').map((r) => r.integrity_check);
    if (verdict.join() !== 'ok') throw new Error(`the repaired vault failed its check: ${verdict[0]}`);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    return summary;
  } catch (error) {
    db?.close();
    dropFile(o.target);
    throw error;
  }
}

function merge(db: Db, o: RebuildOptions): RepairSummary {
  // Temporary tables hold memories: in memory, or an encrypted vault's text would touch the disk.
  db.exec('PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
  const triggers = all<{ name: string; sql: string }>(db, "SELECT name, sql FROM sqlite_master WHERE type = 'trigger'");
  for (const t of triggers) db.exec(`DROP TRIGGER "${t.name}"`);

  const tables = o.salvage?.tables;
  const events = tables?.get('events');
  const memories = tables?.get('memories');
  const deletedAtBackup = lastDeletions(db);
  let fromBackup: string[] = [];
  let maybeDeleted: string[] = [];
  if (events) mergeTable(db, 'events', events);
  const eventsWhole = events?.complete() ?? false;
  if (memories) {
    ({ fromBackup, maybeDeleted } = mergeMemories(db, memories, { eventsWhole, looseAreLive: o.salvage!.looseAreLive, deletedAtBackup }));
  } else {
    fromBackup = [...idSet(db, 'SELECT id FROM memories')];
    maybeDeleted = [...fromBackup];
  }
  for (const [name, table] of tables ?? []) {
    if (name !== 'events' && name !== 'memories' && existsTable(db, name)) mergeTable(db, name, table);
  }
  // These describe the new file, not the old one.
  writeMeta(db, 'formatVersion', String(CURRENT_FORMAT));
  writeMeta(db, 'appId', o.appId);

  dropOrphans(db);
  for (const t of triggers) db.exec(t.sql);
  rebuildSearch(db);
  fillHashes(db);

  const kept = all<{ n: number }>(db, 'SELECT count(*) AS n FROM memories')[0].n;
  const lost = all<{ n: number }>(db, `SELECT count(DISTINCT memory_id) AS n FROM events w WHERE type = 'written' AND memory_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM memories m WHERE m.id = w.memory_id)
    AND NOT EXISTS (SELECT 1 FROM events d WHERE d.type = 'deleted' AND d.memory_id = w.memory_id)`)[0].n;
  // An import leaves one event for all it brought, so a lost memory from one is not missed.
  const imports = all(db, "SELECT 1 FROM events WHERE type = 'imported' LIMIT 1").length > 0;
  const summary: RepairSummary = {
    id: newId(), at: o.now.toISOString(), kept, lost,
    lostAtLeast: !memories || (!memories.complete() && (!eventsWhole || imports)),
    fromBackup: fromBackup.slice(0, MOST_IDS), fromBackupCount: fromBackup.length,
    maybeDeleted: maybeDeleted.slice(0, MOST_IDS), maybeDeletedCount: maybeDeleted.length,
    backup: o.backupName, damagedFile: o.damagedFile, dismissed: false
  };
  db.prepare('INSERT INTO repairs(id, at, summary_json) VALUES(?, ?, ?)').run(summary.id, summary.at, JSON.stringify(summary));
  appendEvent(db, { type: 'repaired', data: { id: summary.id }, at: o.now });
  db.exec('COMMIT');
  return summary;
}

const existsTable = (db: Db, name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
