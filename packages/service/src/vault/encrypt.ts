import { dropHead, keepHead } from '../repair/head.js';
import { damagedDir, damagedFiles, finishSwap, swapPending } from '../repair/swap.js';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { ERROR_CODES, VaultError } from '@hypersynapse/protocol';
import { backupDir, backupFiles } from '../backup/backups.js';
import { connect, isPlainDatabase } from '../store/db.js';
import { acquireLock } from '../store/lock.js';
import { Db, type Key } from '../store/sqlite.js';

export interface EncryptResult {
  encrypted: true;
  /** Older copies of this vault that anyone can still read, as full paths, including those removed just now. */
  plainBackups: string[];
  removed: string[];
}

export type EncryptStep = 'copied' | 'encrypted' | 'checked';

const notAVault = (why: string) => new VaultError(ERROR_CODES.NOT_A_VAULT, why);

/** The app a vault belongs to: null when it names none, undefined when the file has no readable meta table. */
function ownerOf(db: Db): string | null | undefined {
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key='appId'").get() as { value: string } | undefined;
    return row?.value ?? null;
  } catch {
    return undefined;
  }
}

/** A digest of the schema, and per table the number of rows and a digest of them in key order. */
function fingerprint(db: Db): Map<string, string> {
  const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
  const schema = db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all() as Array<{ type: string; name: string; sql: string | null }>;
  const out = new Map([['schema', createHash('sha256').update(JSON.stringify(schema)).digest('hex')]]);
  for (const { type, name, sql } of schema) {
    // A virtual table's rows live in its own ordinary tables, which are in this list too.
    if (type !== 'table' || /^CREATE VIRTUAL/i.test(sql ?? '')) continue;
    const cols = db.prepare(`PRAGMA table_info(${quote(name)})`).all() as Array<{ name: string; pk: number }>;
    const keys = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
    const order = (keys.length ? keys : cols).map((c) => quote(c.name)).join(',');
    const hash = createHash('sha256');
    let count = 0;
    for (const row of db.prepare(`SELECT * FROM ${quote(name)} ORDER BY ${order}`).iterate()) {
      count += 1;
      for (const v of Object.values(row as Record<string, unknown>)) {
        // Type and length first, so no two different rows can produce the same bytes.
        const bytes = v instanceof Uint8Array ? v : Buffer.from(String(v), 'utf8');
        hash.update(`${v === null ? 'null' : v instanceof Uint8Array ? 'blob' : typeof v}:${bytes.length}:`).update(bytes);
      }
    }
    out.set(name, `${count}:${hash.digest('hex')}`);
  }
  return out;
}

function checkCopy(copy: string, key: Key, expected: Map<string, string>): void {
  const refuse = (what: string) => new VaultError(ERROR_CODES.INTERNAL, `the encrypted copy does not match the vault (${what}); the vault was left as it was`);
  if (isPlainDatabase(copy)) throw refuse('it is not encrypted');
  const db = new Db(copy, { readOnly: true, key });
  try {
    const verdict = db.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
    if (verdict.integrity_check !== 'ok') throw refuse('integrity');
    const actual = fingerprint(db);
    for (const name of new Set([...expected.keys(), ...actual.keys()])) {
      if (expected.get(name) !== actual.get(name)) throw refuse(name);
    }
  } finally {
    db.close();
  }
}

/**
 * The vault's own copies that are not encrypted. `ours` is false for one that cannot be read to say whose it is.
 * Never throws: it runs once the vault is already encrypted.
 */
function plainCopies(vaultPath: string, appId: string): Array<{ path: string; ours: boolean }> {
  const dir = dirname(vaultPath);
  const upgrade = `${basename(vaultPath)}.bak-`;
  let beside: string[] = [];
  try { beside = readdirSync(dir); } catch { /* nothing to list */ }
  const candidates = [
    ...backupFiles(vaultPath).map((b) => join(backupDir(vaultPath), b.file)),
    ...beside.filter((f) => f.startsWith(upgrade) && /^\d+-\d{14}$/.test(f.slice(upgrade.length))).map((f) => join(dir, f))
  ];
  // A repair put these there while the vault was plain. A damaged one may not look like a vault any more.
  const out = damagedFiles(vaultPath).map((d) => ({ path: join(damagedDir(vaultPath), d.file), ours: true }));
  for (const path of candidates.sort()) {
    let owner: string | null | undefined;
    try {
      if (!statSync(path, { throwIfNoEntry: false })?.isFile() || !isPlainDatabase(path)) continue;
      const db = new Db(path, { readOnly: true });
      try { owner = ownerOf(db); } finally { db.close(); }
    } catch { /* damaged or unreadable: listed, never removed */ }
    if (typeof owner !== 'string' || owner === appId) out.push({ path, ours: owner === appId });
  }
  return out;
}

/**
 * Encrypt an existing, closed vault in place. All work happens on a copy that replaces the vault as the very last
 * step, once it has been read back with the key and compared with the original. Until then a failure of any kind
 * leaves the vault as it was.
 */
export function encryptVault(path: string, appId: string, key: Key, opts: { removePlainBackups?: boolean; onStep?: (step: EncryptStep) => void } = {}): EncryptResult {
  const full = resolve(path);
  if (!existsSync(full) && !swapPending(full)) throw notAVault('there is no vault at this path');
  const release = acquireLock(full);
  const copy = `${full}.encrypting`;
  const dropCopy = () => { for (const s of ['', '-journal', '-wal', '-shm']) rmSync(copy + s, { force: true }); };
  try {
    finishSwap(full);
    if (statSync(full).size === 0) throw notAVault('this file is not a HyperSynapse vault');
    if (!isPlainDatabase(full)) throw alreadyEncrypted(full, key);

    dropCopy();
    let expected: Map<string, string>;
    const db = new Db(full);
    try {
      const owner = ownerOf(db);
      if (owner === undefined) throw notAVault('this file is not a HyperSynapse vault');
      if (owner !== null && owner !== appId) throw new VaultError(ERROR_CODES.VAULT_IN_USE, `this vault belongs to "${owner}"`);
      const { busy } = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number };
      if (busy) throw new VaultError(ERROR_CODES.VAULT_IN_USE, 'another program is reading this vault');
      db.prepare('VACUUM INTO ?').run(copy);
      expected = fingerprint(db);
    } finally {
      db.close();
    }
    opts.onStep?.('copied');

    const work = new Db(copy);
    try { work.encrypt(key); } finally { work.close(); }
    opts.onStep?.('encrypted');

    checkCopy(copy, key, expected);
    const fd = openSync(copy, 'r+');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    opts.onStep?.('checked');

    renameSync(copy, full);
    dropHead(full);
    keepHead(full);
    // The vault is encrypted from here on, so nothing below may report a failure: the app might discard the key.
    for (const s of ['-wal', '-shm']) try { rmSync(full + s, { force: true }); } catch { /* emptied by the checkpoint above */ }
  } catch (error) {
    try { dropCopy(); } catch { /* the next attempt replaces it */ }
    throw error;
  } finally {
    release();
  }
  return { encrypted: true, ...sweepPlainCopies(full, appId, opts.removePlainBackups ?? false) };
}

/** The vault is already encrypted by now, so trouble with an old copy leaves it listed and is not a failure. */
function sweepPlainCopies(full: string, appId: string, remove: boolean): Pick<EncryptResult, 'plainBackups' | 'removed'> {
  const found = plainCopies(full, appId);
  const removed: string[] = [];
  for (const { path, ours } of remove ? found : []) {
    if (!ours) continue;
    try { for (const s of ['', '-wal', '-shm']) rmSync(path + s, { force: true }); removed.push(path); } catch { /* still listed */ }
  }
  return { plainBackups: found.map((f) => f.path), removed };
}

/** The file is not plain: say whether this key opens it. Any other trouble is thrown as it is. */
function alreadyEncrypted(path: string, key: Key): VaultError {
  connect(path, { readOnly: true, key }).close();
  return new VaultError(ERROR_CODES.INVALID_PARAMS, 'this vault is already encrypted with this key');
}
