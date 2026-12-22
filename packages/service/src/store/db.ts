import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { FORMAT_VERSION, VaultError, ERROR_CODES } from '@engram/protocol';
import { acquireLock } from './lock.js';
import { MIGRATIONS, CURRENT_FORMAT } from './migrations.js';

if (CURRENT_FORMAT !== FORMAT_VERSION) {
  throw new Error(`migrations reach format ${CURRENT_FORMAT} but the protocol says ${FORMAT_VERSION}`);
}

export interface OpenVault {
  db: DatabaseSync;
  readOnly: boolean;
  formatVersion: number;
  path: string;
  close(): void;
  /** Close the database but keep the lock; returns its release. A restore swaps the file under the lock. */
  closeKeepingLock(): () => void;
}

/** Close once: a second close (a restore rolling back, say) does nothing. */
function closer(handle: DatabaseSync, release: () => void): Pick<OpenVault, 'close' | 'closeKeepingLock'> {
  let closed = false;
  let lockHeld = true;
  const closeDb = () => { if (!closed) { closed = true; handle.close(); } };
  return {
    close: () => { try { closeDb(); } finally { if (lockHeld) { lockHeld = false; release(); } } },
    closeKeepingLock: () => { closeDb(); lockHeld = false; return release; }
  };
}

/** Run fn in one IMMEDIATE transaction; roll back if it throws. Nested calls join the outer transaction. */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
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

export function stamp(at: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${at.getUTCFullYear()}${p(at.getUTCMonth() + 1)}${p(at.getUTCDate())}${p(at.getUTCHours())}${p(at.getUTCMinutes())}${p(at.getUTCSeconds())}`;
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
}

export function readMeta(db: DatabaseSync, key: string): string | null {
  const row = db.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

export function writeMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
}

function applyPragmas(db: DatabaseSync, readOnly: boolean): void {
  if (!readOnly) db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec('PRAGMA busy_timeout=5000');
  // After a burst (a big sweep) SQLite trims the write log back to this size when it next restarts it.
  if (!readOnly) db.exec(`PRAGMA journal_size_limit=${WAL_SIZE_LIMIT}`);
}

const WAL_SIZE_LIMIT = 8 * 1024 * 1024;

function migrate(db: DatabaseSync, from: number): void {
  tx(db, () => {
    for (let v = from; v < CURRENT_FORMAT; v += 1) MIGRATIONS[v](db);
    writeMeta(db, 'formatVersion', String(CURRENT_FORMAT));
  });
}

/**
 * Open (creating if needed) the vault at `path` for `appId`: take the lock, open, apply pragmas and migrate.
 * A vault written by a newer format opens read-only. A vault that belongs to a different app is refused.
 */
export function openVault(path: string, appId: string, opts: { heldLock?: () => void } = {}): OpenVault {
  const full = resolve(path);
  mkdirSync(dirname(full), { recursive: true });
  // A caller that already holds the lock (a restore) passes its release; on failure the lock stays with it.
  const release = opts.heldLock ?? acquireLock(full);
  const releaseOnFailure = opts.heldLock ? () => {} : release;
  let db: DatabaseSync | null = null;

  try {
    const isNew = !existsSync(full);
    db = new DatabaseSync(full);
    // Another program's database passed by mistake is refused before anything (even WAL mode) changes it.
    if (!isNew && !tableExists(db, 'meta') && db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get() !== undefined) {
      throw new VaultError(ERROR_CODES.NOT_A_VAULT, 'this file is a SQLite database but not an Engram vault', { path: full });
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
      if (!Number.isInteger(version) || version < 0) {
        throw new VaultError(ERROR_CODES.INTERNAL, 'the vault format version cannot be read');
      }
      if (version > CURRENT_FORMAT) {
        db.close();
        db = new DatabaseSync(full, { readOnly: true });
        applyPragmas(db, true);
        const handle = db;
        return { db: handle, readOnly: true, formatVersion: version, path: full, ...closer(handle, release) };
      }
      if (version < CURRENT_FORMAT) {
        const backup = `${full}.bak-${version}-${stamp(new Date())}`;
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        db.prepare('VACUUM INTO ?').run(backup);
        migrate(db, version);
      }
    }

    const handle = db;
    return { db: handle, readOnly: false, formatVersion: CURRENT_FORMAT, path: full, ...closer(handle, release) };
  } catch (error) {
    try { db?.close(); } catch { /* already closed */ }
    releaseOnFailure();
    throw error;
  }
}
