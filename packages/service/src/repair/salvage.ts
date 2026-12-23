import { copyFileSync, existsSync, mkdirSync, openSync, closeSync, readSync, rmSync, statSync, truncateSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { ACTORS, EVENT_TYPES, KINDS, LINK_TYPES, ORIGINS, STATUSES, TRUST } from '@hypersynapse/protocol';
import { isPlainDatabase } from '../store/db.js';
import { MIGRATIONS } from '../store/migrations.js';
import { Db, type Key, type SqlValue } from '../store/sqlite.js';
import { isDamage } from './damage.js';
import { PAGE_BYTES, readHead } from './head.js';
import { readPages, type PageReader } from './pages.js';

export type SalvagedRow = Record<string, SqlValue>;

export interface SalvagedTable {
  columns: string[];
  /** Every row that can still be read, in the order they were put in. Read one table to its end before the next. */
  rows(): Iterable<SalvagedRow>;
  /** Whether nothing had to be skipped. Final once `rows` has ended. */
  complete(): boolean;
  /**
   * More rows, from pages the engine cannot reach any more, for the tables where a row can be recognised. Only what
   * `rows`, which must have ended, did not give. Empty for a complete table.
   */
  loose(): Iterable<SalvagedRow>;
}

export interface Salvage {
  /** Null when the part of the file that says so cannot be read. */
  format: number | null;
  appId: string | null;
  tables: Map<string, SalvagedTable>;
  /** Whether loose rows are free of ones deleted long ago, whose pages were given up but not wiped. */
  looseAreLive: boolean;
  close(): void;
}

/** How far past the last known row to look. Rows were added since anything that could tell us was written. */
const BEYOND = 10_000;
/** The name under which each row carries its rowid; no column is called this. */
export const ROWID = '_rowid';

/** The page count the first page gives, in a plain file. */
function pagesInHeader(path: string): number {
  const b = Buffer.alloc(4);
  const fd = openSync(path, 'r');
  try { readSync(fd, b, 0, 4, 28); } finally { closeSync(fd); }
  return b.readUInt32BE(0);
}

function useHead(path: string, head: Buffer, plain: boolean): void {
  const page = Buffer.from(head);
  // The page count in an old first page is out of date. Without this mark the engine counts the file's pages instead.
  if (plain) page.writeUInt32BE(0, 92);
  const fd = openSync(path, 'r+');
  try { writeSync(fd, page, 0, page.length, 0); } finally { closeSync(fd); }
}

/** Open the copy if its list of tables can be read. */
function tryOpen(path: string, key?: Key): Db | null {
  let db: Db | null = null;
  try {
    db = new Db(path, { key });
    db.exec('PRAGMA wal_autocheckpoint=0');
    if ((db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'memories'").get() as { n: number }).n) return db;
  } catch (error) {
    if (!isDamage(error) && (error as { code?: string }).code !== 'SQLITE_ERROR') { db?.close(); throw error; }
  }
  db?.close();
  return null;
}

/** Open a copy of the damaged file, helping it along: longer if it was cut short, with the kept first page if it lost its own. */
function openCopy(copy: string, head: Buffer | null, key: Key | undefined, bytes: number): Db | null {
  const size = statSync(copy).size;
  const whole = Math.ceil(Math.max(size, PAGE_BYTES) / PAGE_BYTES) * PAGE_BYTES;
  const heads: Array<Buffer | null> = [null, ...(head ? [head] : [])];
  for (const h of heads) {
    if (h) useHead(copy, h, !key);
    const lengths = new Set([whole, Math.max(whole, bytes)]);
    if (!key && isPlainDatabase(copy)) lengths.add(Math.max(whole, Math.min(pagesInHeader(copy) * PAGE_BYTES, whole * 64)));
    // An encrypted first page does not tell. Too long does no harm, so try longer and longer.
    else if (key) for (const times of [2, 4, 8, 16]) lengths.add(whole * times);
    for (const length of [...lengths].sort((a, b) => a - b)) {
      truncateSync(copy, length);
      const db = tryOpen(copy, key);
      if (db) return db;
    }
    truncateSync(copy, whole);
  }
  return null;
}

function maybe<T>(fn: () => T): T | null {
  try { return fn(); } catch (error) {
    if (!isDamage(error)) throw error;
    return null;
  }
}

const text = (v: unknown): v is string => typeof v === 'string';
const id = (v: unknown): v is string => text(v) && v.length > 0 && v.length <= 64;
const time = (v: unknown) => text(v) && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v);
const json = (v: unknown) => { try { JSON.parse(String(v)); return text(v); } catch { return false; } };
const among = (list: readonly string[]) => (v: unknown) => text(v) && list.includes(v);

/** What the first values of a row look like, for the tables whose loose rows can be told from any other's. */
const LOOKS: Record<string, { key: string; columns: number; test: (v: SqlValue[]) => boolean }> = {
  memories: { key: 'id', columns: 18, test: (v) => v[0] === null && id(v[1]) && among(KINDS)(v[2]) && text(v[3]) && text(v[4]) && json(v[5]) && among(STATUSES)(v[6]) && among(ORIGINS)(v[7]) && among(TRUST)(v[8]) },
  events: { key: 'id', columns: 5, test: (v) => id(v[0]) && time(v[1]) && among(EVENT_TYPES)(v[2]) && (v[3] === null || id(v[3])) && json(v[4]) },
  revisions: { key: 'id', columns: 5, test: (v) => id(v[0]) && id(v[1]) && time(v[2]) && among(ACTORS)(v[3]) && json(v[4]) },
  links: { key: 'id', columns: 5, test: (v) => id(v[0]) && id(v[1]) && id(v[2]) && among(LINK_TYPES)(v[3]) && time(v[4]) },
  meta: { key: 'key', columns: 2, test: (v) => v.length === 2 && (v[0] === 'appId' || v[0] === 'formatVersion') && text(v[1]) }
};

/** Whether a row can be what its table holds. Tables with no telling look are taken at their word. */
export function looksRight(name: string, columns: readonly string[], row: SalvagedRow): boolean {
  const look = LOOKS[name];
  if (!look || name === 'meta') return true;
  return look.test(columns.map((c, i) => (name === 'memories' && i === 0 ? null : row[c] ?? null)));
}

/** Every table's columns in the current format. An older vault has the first of them: columns are only ever added. */
function currentColumns(): Map<string, string[]> {
  const db = new Db(':memory:');
  try {
    db.exec('CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    for (const m of MIGRATIONS) m(db);
    return new Map(Object.keys(LOOKS).map((name) => [name, columnsOf(db, name)]));
  } finally {
    db.close();
  }
}

/** Rows recognised on the pages themselves, by table and key. Of two versions of a memory the later one is kept. */
function looseRows(pages: PageReader): Map<string, Map<string, SalvagedRow>> {
  const columns = currentColumns();
  const found = new Map(Object.keys(LOOKS).map((name) => [name, new Map<string, SalvagedRow>()]));
  for (const { rowid, values } of pages.rows()) {
    const name = Object.keys(LOOKS).find((n) => values.length >= LOOKS[n].columns && values.length <= columns.get(n)!.length && LOOKS[n].test(values));
    if (!name) continue;
    const row: SalvagedRow = { [ROWID]: rowid };
    columns.get(name)!.slice(0, values.length).forEach((c, i) => { row[c] = values[i]; });
    if (name === 'memories') row.seq = rowid;
    const rows = found.get(name)!;
    const k = String(row[LOOKS[name].key]);
    const other = rows.get(k);
    if (other && String(other.updated_at ?? '') > String(row.updated_at ?? '')) continue;
    rows.set(k, row);
  }
  return found;
}

const columnsOf = (db: Db, name: string) => (db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>).map((c) => c.name);

function table(db: Db, name: string, atLeast: number, allLoose: () => Map<string, Map<string, SalvagedRow>>): SalvagedTable {
  const columns = columnsOf(db, name);
  const key = LOOKS[name]?.key;
  const seen = new Set<string>();
  let whole = true;
  const select = `SELECT rowid AS ${ROWID}, * FROM "${name}" NOT INDEXED WHERE rowid`;
  function* rows(): Generator<SalvagedRow> {
    const known = [atLeast];
    known.push(Number(maybe(() => (db.prepare(`SELECT max(rowid) AS n FROM "${name}"`).get() as { n: number | null }).n) ?? 0));
    known.push(Number(maybe(() => (db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(name) as { seq: number } | undefined)?.seq) ?? 0));
    let end = Math.max(...known) + BEYOND;
    const one = db.prepare(`${select} = ?`);
    const after = db.prepare(`${select} > ? ORDER BY rowid`);
    let at = -1;
    for (;;) {
      try {
        for (const row of after.iterate(at) as Iterable<SalvagedRow>) {
          at = Number(row[ROWID]);
          if (key) seen.add(String(row[key]));
          yield row;
        }
        return;
      } catch (error) {
        if (!isDamage(error)) throw error;
        whole = false;
      }
      // Something in the way: go on one by one until the file answers again, with a row or by saying there is none.
      end = Math.max(end, at + BEYOND);
      let answered = false;
      while (!answered) {
        at += 1;
        if (at > end) return;
        try {
          const row = one.get(at) as SalvagedRow | undefined;
          answered = true;
          if (row && key) seen.add(String(row[key]));
          if (row) yield row;
        } catch (error) {
          if (!isDamage(error)) throw error;
        }
      }
    }
  }
  function* loose(): Generator<SalvagedRow> {
    if (whole || !key) return;
    for (const [k, row] of allLoose().get(name)!) if (!seen.has(k)) yield row;
  }
  return { columns, rows, complete: () => whole, loose };
}

/**
 * Read what a damaged vault still holds. Works on a copy in `workDir`; the vault, which the caller has closed and locked,
 * is only read. Null when nothing can be read, as with an encrypted vault and no key.
 */
export function salvage(vaultPath: string, workDir: string, key?: Key, atLeast: { rowids?: Record<string, number>; bytes?: number } = {}): Salvage | null {
  mkdirSync(workDir, { recursive: true });
  const copy = join(workDir, 'damaged-copy.db');
  const drop = () => { for (const s of ['', '-wal', '-shm', '-journal']) rmSync(copy + s, { force: true, maxRetries: 5, retryDelay: 100 }); };
  drop();
  if (!existsSync(vaultPath)) return null;
  copyFileSync(vaultPath, copy);
  if (existsSync(`${vaultPath}-wal`)) copyFileSync(`${vaultPath}-wal`, `${copy}-wal`);

  // From the file as it is: opening the copy may change it.
  const pages = readPages(vaultPath, key);
  let looked: ReturnType<typeof looseRows> | null = null;
  const allLoose = () => (looked ??= looseRows(pages));
  let db: Db | null = null;
  const close = () => { db?.close(); pages.close(); drop(); };
  try {
    db = openCopy(copy, readHead(vaultPath), key, atLeast.bytes ?? 0);
    const tables = db ? tablesOf(db, atLeast.rowids ?? {}, allLoose) : looseOnly(allLoose());
    if (!tables.size) { close(); return null; }
    const meta = (k: string) => {
      const open = db;
      const value = open && maybe(() => (open.prepare('SELECT value FROM meta NOT INDEXED WHERE key = ?').get(k) as { value: string } | undefined)?.value);
      return value ?? (allLoose().get('meta')!.get(k)?.value as string | undefined) ?? null;
    };
    const format = Number(meta('formatVersion'));
    return { format: Number.isInteger(format) && format > 0 ? format : null, appId: meta('appId'), tables, looseAreLive: pages.freeKnown, close };
  } catch (error) {
    close();
    if (isDamage(error)) return null;
    throw error;
  }
}

function tablesOf(db: Db, atLeast: Record<string, number>, allLoose: () => Map<string, Map<string, SalvagedRow>>): Map<string, SalvagedTable> {
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'memories_fts%'").all() as Array<{ name: string }>).map((r) => r.name);
  return new Map(names.map((n) => [n, table(db, n, atLeast[n] ?? 0, allLoose)]));
}

/** The file's own list of tables is gone: what the pages give is all there is. */
function looseOnly(found: Map<string, Map<string, SalvagedRow>>): Map<string, SalvagedTable> {
  if (!found.get('memories')!.size) return new Map();
  return new Map([...found].map(([name, rows]) => [name, {
    columns: Object.keys([...rows.values()][0] ?? {}).filter((c) => c !== ROWID), rows: () => [], complete: () => false, loose: () => rows.values()
  }]));
}
