import { Db, type Key } from './sqlite.js';
import { closeSync, existsSync, mkdirSync, openSync, readSync, rmSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { FORMAT_VERSION, VaultError, ERROR_CODES } from '@hypersynapse/protocol';
import { acquireLock } from './lock.js';
import { MIGRATIONS, CURRENT_FORMAT } from './migrations.js';
import { isDamage } from '../repair/damage.js';
import { keepHead, PAGE_BYTES } from '../repair/head.js';
import { finishSwap } from '../repair/swap.js';

if (CURRENT_FORMAT !== FORMAT_VERSION) {
  throw new Error(`migrations reach format ${CURRENT_FORMAT} but the protocol says ${FORMAT_VERSION}`);
}

export interface OpenVault {
  db: Db;
  readOnly: boolean;
  readOnlyReason?: 'newer_format' | 'repeated_damage';
  formatVersion: number;
  path: string;
  /** Set for an encrypted vault. Not enumerable, so it never lands in a log or in JSON. */
  readonly key?: Key;
  close(asIs?: boolean): void;
  /**
   * Close the database but keep the lock; returns its release. A restore swaps the file under the lock.
   * With `asIs`, for a damaged vault, the write log stays beside the file instead of being worked into it.
   */
  closeKeepingLock(asIs?: boolean): () => void;
}

/** Whether the file is an ordinary, readable SQLite database: an encrypted one starts with random bytes. */
export function isPlainDatabase(path: string): boolean {
  const head = Buffer.alloc(16);
  const fd = openSync(path, 'r');
  try { readSync(fd, head, 0, 16, 0); } finally { closeSync(fd); }
  return head.toString('latin1') === 'SQLite format 3\0';
}

/** Refuse a key that cannot be right before anything touches the file. */
function checkKey(path: string, key: Key | undefined): void {
  if (statSync(path).size === 0) return;
  const plain = isPlainDatabase(path);
  if (plain && key) throw new VaultError(ERROR_CODES.NOT_ENCRYPTED, 'a key was given, but this vault is not encrypted');
  if (!plain && !key) throw new VaultError(ERROR_CODES.KEY_REQUIRED, 'this vault is encrypted and needs its key (or the file is not a vault)');
}

/** Damage the engine does not see: every page is whole, but not what it says. */
const damage = (message: string) => new VaultError(ERROR_CODES.NOT_A_VAULT, message, { reason: 'damaged' });

/** Open a connection and make sure the key fits. */
export function connect(path: string, opts: { readOnly?: boolean; key?: Key }): Db {
  const wrong = () => new VaultError(ERROR_CODES.KEY_WRONG, 'the key does not open this vault: it is the wrong key, or the file is damaged');
  // Outside Windows the engine takes a file this short for an empty one, and would start a new vault over it.
  const size = opts.key ? statSync(path, { throwIfNoEntry: false })?.size ?? 0 : 0;
  if (size > 0 && size < PAGE_BYTES) throw wrong();
  let db: Db | null = null;
  try {
    db = new Db(path, opts);
    db.prepare('SELECT count(*) FROM sqlite_master').get();
    return db;
  } catch (error) {
    if (db) closeAsIs(db, path, opts.key);
    // A file too short to hold even the cipher's salt fails while the key is set, not at the first read.
    if (opts.key && ['SQLITE_NOTADB', 'SQLITE_IOERR_SHORT_READ'].includes((error as { code?: string }).code ?? '')) {
      throw wrong();
    }
    throw error;
  }
}

const withKey = <T extends object>(vault: T, key: Key | undefined): T => Object.defineProperty(vault, 'key', { value: key, enumerable: false });

/** After a clean close: if the file opens from its first page, keep a copy of that page. */
function renewHead(path: string, key?: Key): void {
  try { connect(path, { key }).close(); } catch { return; }
  keepHead(path);
}

/** Close without changing the file. The last connection to close works the write log into it, and one that only reads cannot. */
function closeAsIs(db: Db, path: string, key?: Key): void {
  let last: Db | null = null;
  try {
    last = new Db(path, { readOnly: true, key });
    last.prepare('SELECT count(*) FROM sqlite_master').get();
  } catch { /* then neither can the other one */ }
  try { db.close(); } finally { last?.close(); }
}

/** Close once: a second close (a restore rolling back, say) does nothing. */
function closer(handle: Db, release: () => void, renewHead: () => void = () => {}, untouched: () => void = () => handle.close()): Pick<OpenVault, 'close' | 'closeKeepingLock'> {
  let closed = false;
  let lockHeld = true;
  const closeDb = (asIs = false) => {
    if (closed) return;
    closed = true;
    if (asIs) return untouched();
    handle.close();
    renewHead();
  };
  return {
    close: (asIs) => { try { closeDb(asIs); } finally { if (lockHeld) { lockHeld = false; release(); } } },
    closeKeepingLock: (asIs) => { closeDb(asIs); lockHeld = false; return release; }
  };
}

/** Run fn in one IMMEDIATE transaction; roll back if it throws. Nested calls join the outer transaction. */
export function tx<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* the transaction may already be gone */ }
    throw error;
  }
}

/** Open a vault only to read it, changing nothing; null if it cannot be. For one too damaged to trust with new memories. */
export function openReadOnly(path: string, appId: string, { heldLock, key }: { heldLock: () => void; key?: Key }): OpenVault | null {
  let db: Db | null = null;
  try {
    db = connect(path, { readOnly: true, key });
    applyPragmas(db, true);
    if (readMeta(db, 'appId') !== appId || Number(readMeta(db, 'formatVersion')) !== CURRENT_FORMAT) throw new Error('not readable as it is');
    return withKey({ db, readOnly: true, readOnlyReason: 'repeated_damage' as const, formatVersion: CURRENT_FORMAT, path, ...closer(db, heldLock) }, key);
  } catch {
    try { db?.close(); } catch { /* nothing to save */ }
    return null;
  }
}

export function stamp(at: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${at.getUTCFullYear()}${p(at.getUTCMonth() + 1)}${p(at.getUTCDate())}${p(at.getUTCHours())}${p(at.getUTCMinutes())}${p(at.getUTCSeconds())}`;
}

function tableExists(db: Db, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
}

export function readMeta(db: Db, key: string): string | null {
  const row = db.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

export function writeMeta(db: Db, key: string, value: string): void {
  db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
}

function applyPragmas(db: Db, readOnly: boolean): void {
  if (!readOnly) db.exec('PRAGMA journal_mode=WAL');
  // Flush at every commit: the engine's own default for WAL can lose confirmed writes in a power cut.
  db.exec('PRAGMA synchronous=FULL');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec('PRAGMA busy_timeout=5000');
  // After a burst (a big sweep) SQLite trims the write log back to this size when it next restarts it.
  if (!readOnly) db.exec(`PRAGMA journal_size_limit=${WAL_SIZE_LIMIT}`);
}

const WAL_SIZE_LIMIT = 8 * 1024 * 1024;

function migrate(db: Db, from: number): void {
  tx(db, () => {
    for (let v = from; v < CURRENT_FORMAT; v += 1) MIGRATIONS[v](db);
    writeMeta(db, 'formatVersion', String(CURRENT_FORMAT));
  });
}

/**
 * Open (creating if needed) the vault at `path` for `appId`: take the lock, open, apply pragmas and migrate.
 * `temporary` is for a file that is not the vault itself: no copies are kept beside it.
 * A vault written by a newer format opens read-only. A vault that belongs to a different app is refused.
 */
export function openVault(path: string, appId: string, opts: { heldLock?: () => void; key?: Key; temporary?: boolean } = {}): OpenVault {
  const full = resolve(path);
  mkdirSync(dirname(full), { recursive: true });
  // A caller that already holds the lock (a restore) passes its release; on failure the lock stays with it.
  const release = opts.heldLock ?? acquireLock(full);
  const releaseOnFailure = opts.heldLock ? () => {} : release;
  let db: Db | null = null;

  try {
    finishSwap(full);
    const isNew = !existsSync(full);
    if (!isNew) checkKey(full, opts.key);
    db = connect(full, { key: opts.key });
    // Another program's database passed by mistake is refused before anything (even WAL mode) changes it.
    if (!isNew && !tableExists(db, 'meta') && db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get() !== undefined) {
      throw new VaultError(ERROR_CODES.NOT_A_VAULT, 'this file is a SQLite database but not a HyperSynapse vault', { path: full });
    }
    applyPragmas(db, false);

    if (isNew || !tableExists(db, 'meta')) {
      db.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      tx(db, () => {
        writeMeta(db!, 'appId', appId);
        writeMeta(db!, 'createdAt', new Date().toISOString());
      });
      migrate(db, 0);
    } else {
      const owner = readMeta(db, 'appId');
      if (owner !== null && owner !== appId) {
        throw new VaultError(ERROR_CODES.VAULT_IN_USE, `this vault belongs to "${owner}"`, { reason: 'appId mismatch' });
      }
      if (owner === null) writeMeta(db, 'appId', appId);

      const version = Number(readMeta(db, 'formatVersion') ?? '0');
      if (!Number.isInteger(version) || version < 0 || (version === 0 && tableExists(db, 'memories'))) {
        throw damage('the vault format version cannot be read');
      }
      if (version > CURRENT_FORMAT) {
        db.close();
        db = connect(full, { readOnly: true, key: opts.key });
        applyPragmas(db, true);
        const handle = db;
        return withKey({ db: handle, readOnly: true, readOnlyReason: 'newer_format' as const, formatVersion: version, path: full, ...closer(handle, release) }, opts.key);
      }
      if (version < CURRENT_FORMAT) {
        if (!opts.temporary) {
          const backup = `${full}.bak-${version}-${stamp(new Date())}`;
          try { db.prepare('VACUUM INTO ?').run(backup); } catch (error) { rmSync(backup, { force: true }); throw error; }
          db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        }
        migrate(db, version);
      }
    }

    const handle = db;
    return withKey({ db: handle, readOnly: false, formatVersion: CURRENT_FORMAT, path: full, ...closer(handle, release, () => { if (!opts.temporary) renewHead(full, opts.key); }, () => closeAsIs(handle, full, opts.key)) }, opts.key);
  } catch (error) {
    try { if (db && isDamage(error)) closeAsIs(db, full, opts.key); else db?.close(); } catch { /* already closed */ }
    releaseOnFailure();
    throw error;
  }
}
