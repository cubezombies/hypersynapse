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
const id = (v: unknown): v is string => text(v) && v.length > 0 && v.length <= 64 && !/[\0-\x1f\ufffd]/.test(v);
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

/**
 * A memory that can still be used although a part of it is damaged: with an id and its text. What cannot be right is
 * replaced by the most careful value, and `changed` says so.
 */
export function usableMemory(row: SalvagedRow): { row: SalvagedRow; changed: boolean } | null {
  if (!id(row.id) || !text(row.title) || !text(row.body)) return null;
  const careful: Array<[string, (v: unknown) => boolean, SqlValue]> = [
    ['kind', among(KINDS), 'knowledge'], ['tags', (v) => json(v) && Array.isArray(JSON.parse(String(v))), '[]'], ['status', among(STATUSES), 'active'],
    ['origin', among(ORIGINS), 'model'], ['trust', among(TRUST), 'untrusted']
  ];
  // A rule binds as soon as it is active, so one that may never have been approved waits for the user.
  if (row.kind === 'rule') careful[2][2] = 'proposed';
  const wrong = careful.filter(([column, right]) => !right(row[column]));
  return { row: { ...row, ...Object.fromEntries(wrong.map(([column, , value]) => [column, value])) }, changed: wrong.length > 0 };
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

/** More rows than one page can hold. A gap longer than this is a lost part of the tree: it is crossed in growing steps. */
const NEARBY = 512;
/** Looks from a new place that brought nothing new, before the steps grow. What is passed over is found on the pages. */
const FRUITLESS = 8;

/**
 * Whether an index of the table has more entries than there are rows, so that rows are missing without a trace. Pages can
 * be damaged so that they lead back to themselves, and then a walk through them has no end: every one here has a limit.
 */
function rowsMissing(db: Db, name: string, rows: number): boolean {
  const names = maybe(() => (db.prepare(`PRAGMA index_list("${name}")`).all() as Array<{ name: string; partial: number }>).filter((i) => !i.partial).map((i) => i.name)) ?? [];
  for (const index of names) {
    try {
      if ((db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM "${name}" INDEXED BY "${index}" LIMIT ?)`).get(rows + 1) as { n: number }).n > rows) return true;
    } catch { /* it cannot be read, or not be used for this */ }
  }
  return false;
}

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
    let end = Math.min(Math.max(...known) + BEYOND, Number.MAX_SAFE_INTEGER);
    const sane = end;
    const one = db.prepare(`${select} = ?`);
    const after = db.prepare(`${select} > ? ORDER BY rowid`);
    const given = new Set<number>();
    seen.clear();
    /** A row as the engine gave it: whether it can be true, and has not been given before. */
    const good = (row: SalvagedRow): boolean => {
      const n = Number(row[ROWID]);
      if (!Number.isSafeInteger(n) || n < 1) { whole = false; return false; }
      if (given.has(n)) return false;
      given.add(n);
      if (looksRight(name, columns, row)) { if (key) seen.add(String(row[key])); } else whole = false;
      return true;
    };
    // Where to go on after trouble. It only ever grows, or the same trouble would be met for ever.
    let from = 0;
    // Counted from the last row found: the file may go on saying that there is nothing, up to a number that is nonsense.
    let tries = 0;
    let step = 1;
    let rounds = 0;
    const found = (n: number) => {
      tries = 0;
      step = 1;
      rounds = 0;
      end = Math.min(Math.max(end, n + BEYOND), Number.MAX_SAFE_INTEGER);
    };
    for (;;) {
      // Rows come in order. One that is followed by a lower one has a broken number, which must not move us past others.
      let at = from;
      let latest = from;
      let again = 0;
      let circles = false;
      try {
        for (const row of after.iterate(from) as Iterable<SalvagedRow>) {
          const n = Number(row[ROWID]);
          if (n > latest) at = latest; else whole = false;
          if (n > at && Number.isSafeInteger(n)) latest = n;
          if (good(row)) { found(n); yield row; }
          else if (++again > NEARBY) { circles = true; break; }
        }
        if (!circles) break;
      } catch (error) {
        if (!isDamage(error)) throw error;
        whole = false;
      }
      from = Math.max(from, latest <= sane ? latest : at);
      // Something in the way: go on one by one until the file answers again, with a row or by saying there is none.
      const ask = (n: number): SalvagedRow | null | 'lost' => {
        try { return (one.get(n) as SalvagedRow | undefined) ?? null; } catch (error) {
          if (!isDamage(error)) throw error;
          return 'lost';
        }
      };
      let lost: number | null = null;
      let answer: SalvagedRow | null | 'lost' = 'lost';
      if (++rounds > FRUITLESS) step *= 2;
      while (answer === 'lost') {
        if (++tries > NEARBY) step *= 2;
        if (from >= end) return;
        const next = Math.min(from + step, end);
        answer = ask(next);
        if (answer === 'lost') lost = next;
        from = next;
      }
      // Back to where the gap ended.
      while (lost !== null && from - lost > 1) {
        const middle = lost + Math.floor((from - lost) / 2);
        const there = ask(middle);
        if (there === 'lost') lost = middle; else { from = middle; answer = there; }
      }
      if (answer !== null && good(answer as SalvagedRow)) { found(from); yield answer as SalvagedRow; }
    }
    if (whole && rowsMissing(db, name, given.size)) whole = false;
    // A row whose key was damaged into another key stands in for one that is missing.
    if (whole && key) {
      try {
        for (const { k } of db.prepare(`SELECT "${key}" AS k FROM "${name}" INDEXED BY "sqlite_autoindex_${name}_1" ORDER BY 1 LIMIT ?`).iterate(given.size) as Iterable<{ k: string }>) if (!seen.has(String(k))) { whole = false; break; }
      } catch {
        // The index is what is damaged. For memories that is enough to look at the backup: whether one was deleted is known.
        if (name === 'memories') whole = false;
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
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    db?.close();
    pages.close();
    drop();
  };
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
