import { closeSync, existsSync, openSync, readSync, rmSync, statSync, statfsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ERROR_CODES, VaultError, type RepairSummary } from '@hypersynapse/protocol';
import { backupDir, backupFiles, newestGoodBackup } from '../backup/backups.js';
import { checkFile } from '../health/check.js';
import type { Ctx } from '../rpc/dispatch.js';
import { openReadOnly, openVault, readMeta, type OpenVault } from '../store/db.js';
import { acquireLock } from '../store/lock.js';
import { CURRENT_FORMAT } from '../store/migrations.js';
import { Db, type Key } from '../store/sqlite.js';
import { describe } from '../store/stored.js';
import { isDamage } from './damage.js';
import { PAGE_BYTES, readHead } from './head.js';
import { rebuild } from './rebuild.js';
import { salvage, type Salvage } from './salvage.js';
import { damagedFiles, dropFresh, freshPath, isHeld, nextDamagedName, settleSwap, swapIn, workDir } from './swap.js';

/** Tells the client that calls will wait, and when they no longer do. Resolves once it has been sent. */
export type Notice = (state: 'started' | 'finished') => Promise<void>;

export interface RepairOptions {
  key?: Key;
  now: Date;
  notice: Notice;
  /** Bytes free where the vault is. */
  freeBytes?: (dir: string) => number;
  /** For tests: how the files are moved. */
  swap?: Pick<NonNullable<Parameters<typeof swapIn>[3]>, 'rename' | 'waitMs'>;
}

const DAY_MS = 86_400_000;
const LIMIT_DAYS = 7;
const LIMIT = 2;

const REPEATED = 'this vault was damaged again after two repairs in a week, so the disk may be failing; copy the vault folder to another disk';
const repeated = () => new VaultError(ERROR_CODES.NOT_A_VAULT, REPEATED, { reason: 'repeated_damage' });
export const isRepeated = (error: unknown) => error instanceof VaultError && (error.data as { reason?: string } | undefined)?.reason === 'repeated_damage';

/** Put the repaired vault in place. A file another program will not let go of has an error of its own. */
function place(path: string, fresh: string, o: RepairOptions, damagedFile: string): void {
  try { swapIn(path, fresh, o.now, { ...o.swap, damagedFile }); } catch (error) {
    throw isHeld(error) ? new VaultError(ERROR_CODES.INTERNAL, 'the vault is damaged, and another program holds its file, so it could not be repaired', { reason: 'file in use' }) : error;
  }
}

/**
 * Whether the vault's owner is only misread: its newest good backup is this app's, and was made from this very vault.
 * Another app's vault was made at another moment.
 */
async function isOurs(path: string, appId: string, key: Key | undefined): Promise<boolean> {
  const name = await newestGoodBackup(path, appId, key);
  const [here, there] = [path, name && join(backupDir(path), name)].map((file) => (file ? createdAt(file, key) : null));
  return here !== null && here === there;
}

function createdAt(path: string, key: Key | undefined): string | null {
  let db: Db | null = null;
  try { db = new Db(path, { readOnly: true, key }); return readMeta(db, 'createdAt'); } catch { return null; } finally { db?.close(); }
}

const isMismatch = (error: unknown) => error instanceof VaultError && (error.data as { reason?: string } | undefined)?.reason === 'appId mismatch';

function tooOften(path: string, now: Date): boolean {
  return damagedFiles(path).filter((d) => Math.abs(now.getTime() - d.at.getTime()) < LIMIT_DAYS * DAY_MS).length >= LIMIT;
}

const sizeOf = (path: string) => statSync(path, { throwIfNoEntry: false })?.size ?? 0;
const freeOn = (dir: string) => { const s = statfsSync(dir); return s.bavail * s.bsize; };

/** A copy to read, the new vault, and room for its write log. */
function needRoom(path: string, backup: string | null, freeBytes = freeOn): void {
  const need = 3 * (sizeOf(path) + sizeOf(`${path}-wal`)) + (backup ? sizeOf(backup) : 0);
  if (freeBytes(dirname(path)) < need) {
    throw new VaultError(ERROR_CODES.INTERNAL, `the vault is damaged, and repairing it needs ${need} bytes of free space`, { reason: 'no space', need });
  }
}

/**
 * Build the repaired vault beside the damaged one, which is only read. The caller holds the lock. Throws `cause`, the error
 * that started it, when this is not a damaged vault of this app that something can be saved from.
 */
async function prepare(path: string, appId: string, o: RepairOptions, cause: unknown, read?: Salvage | null): Promise<{ fresh: string; summary: RepairSummary }> {
  if (tooOften(path, o.now)) throw repeated();
  settleSwap(path);
  const name = await newestGoodBackup(path, appId, o.key);
  const backup = name && join(backupDir(path), name);
  needRoom(path, backup, o.freeBytes);
  const fresh = freshPath(path);
  const found = read === undefined ? salvage(path, workDir(path), o.key, { bytes: backup ? sizeOf(backup) : 0 }) : read;
  try {
    if (found?.appId && found.appId !== appId && !(await isOurs(path, appId, o.key))) throw new VaultError(ERROR_CODES.VAULT_IN_USE, `this vault belongs to "${found.appId}"`, { reason: 'appId mismatch' });
    if ((found?.format ?? 0) > CURRENT_FORMAT || (!found && !backup)) throw cause;
    const summary = rebuild({ salvage: found, backup, backupName: name, target: fresh, appId, key: o.key, now: o.now, damagedFile: nextDamagedName(path, o.now) });
    return { fresh, summary };
  } finally {
    found?.close();
    try { rmSync(workDir(path), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* cleared at the next start */ }
  }
}

const report = (s: RepairSummary) => process.stderr.write(`[hypersynapse] the vault was damaged and has been repaired: kept ${s.kept}, lost ${s.lostAtLeast ? 'at least ' : ''}${s.lost}, from the backup ${s.fromBackupCount}\n`);

const PLAIN = 'SQLite format 3\0';

/**
 * Whether the vault is one that `key`, or no key, belongs to, so that what looks like the wrong key is damage. A vault with
 * its first page as it was kept is not damaged there. Without a key only readable rows will do, or a plain first page
 * beside a file with nothing left in it: an old plain backup must never take the place of an encrypted vault.
 */
async function keyFits(path: string, appId: string, key: Key | undefined, read: Salvage | null): Promise<boolean> {
  if (read) return true;
  const head = readHead(path);
  if (!key) return isPlainHead(path) && nothingIn(path);
  if (head) {
    const first = Buffer.alloc(PAGE_BYTES);
    const fd = openSync(path, 'r');
    try { readSync(fd, first, 0, PAGE_BYTES, 0); } finally { closeSync(fd); }
    if (first.equals(head) || head.toString('latin1', 0, 16) === PLAIN) return false;
  }
  return (await newestGoodBackup(path, appId, key)) !== null;
}

/**
 * Open the vault; if it is damaged, repair it first. A key that does not fit, or a missing one, is told apart from damage:
 * nothing is touched unless the file or a backup shows that the key is right, or that there never was one.
 */
export async function openOrRepair(path: string, appId: string, o: RepairOptions): Promise<OpenVault> {
  const full = resolve(path);
  let cause: unknown;
  // An existing file of no length would be taken for a new vault.
  const emptied = existsSync(full) && sizeOf(full) === 0 && (sizeOf(`${full}-wal`) > 0 || readHead(full) !== null || backupFiles(full).length > 0);
  if (emptied) {
    cause = o.key || isPlainHead(full)
      ? new VaultError(ERROR_CODES.NOT_A_VAULT, 'the vault file is empty')
      : new VaultError(ERROR_CODES.KEY_REQUIRED, 'the vault file is empty, and the vault may have been encrypted: it needs its key');
  } else {
    try { return openVault(full, appId, { key: o.key }); } catch (error) { cause = error; }
  }
  const code = cause instanceof VaultError ? cause.code : undefined;
  const unclear = code === ERROR_CODES.KEY_WRONG || code === ERROR_CODES.KEY_REQUIRED;
  if (!emptied && !unclear && !isDamage(cause) && !(isMismatch(cause) && await isOurs(full, appId, o.key))) throw cause;

  const release = acquireLock(full);
  let read: Salvage | null | undefined;
  try {
    if (unclear || emptied) {
      read = salvage(full, workDir(full), o.key);
      if (!(await keyFits(full, appId, o.key, read))) throw cause;
    }
    await o.notice('started');
    try {
      const { fresh, summary } = await prepare(full, appId, o, cause, read);
      read = null; // closed by now
      place(full, fresh, o, summary.damagedFile!);
      report(summary);
      return openVault(full, appId, { heldLock: release, key: o.key });
    } finally {
      await o.notice('finished');
    }
  } catch (error) {
    read?.close();
    try { rmSync(workDir(full), { recursive: true, force: true }); } catch { /* cleared at the next start */ }
    dropFresh(full);
    if (isRepeated(error)) {
      const readable = openReadOnly(full, appId, { heldLock: release, key: o.key });
      if (readable) return readable;
    }
    release();
    throw error;
  }
}

const isPlainHead = (path: string) => readHead(path)?.toString('latin1', 0, 16) === PLAIN;

/** Whether every byte is zero, or there is none. */
function nothingIn(path: string): boolean {
  const part = Buffer.alloc(1024 * 1024);
  const fd = openSync(path, 'r');
  try {
    for (let n = readSync(fd, part); n > 0; n = readSync(fd, part)) if (part.subarray(0, n).some((b) => b !== 0)) return false;
    return true;
  } finally { closeSync(fd); }
}

/** The vault could not be opened again after a repair did not work out: the service cannot go on. */
export class VaultGone extends Error {}

/**
 * Repair the open vault behind `ctx` and put the repaired one in its place. The damaged one stays open until the new one is
 * ready, so a repair that fails leaves things as they were. After two repairs in a week the vault becomes read-only instead.
 */
export async function repairOpen(ctx: Ctx, o: Omit<RepairOptions, 'key'>): Promise<void> {
  const vault = ctx.vault!;
  const cause = new VaultError(ERROR_CODES.NOT_A_VAULT, 'the vault file is damaged', { reason: 'damaged' });
  if (ctx.readOnly) throw cause;
  // One bad query must not cost a whole vault its place.
  const { problems } = await checkFile(vault.path, vault.key);
  if (!problems.length) {
    throw new VaultError(ERROR_CODES.INTERNAL, 'the database reported damage that a full check of the vault does not find', { reason: 'sound' });
  }
  ctx.unsound = { check: { at: o.now.toISOString(), ok: false, problems } };
  await o.notice('started');
  try {
    let made: { fresh: string; summary: RepairSummary };
    try {
      made = await prepare(vault.path, ctx.appId, { ...o, key: vault.key }, cause);
    } catch (error) {
      if (isRepeated(error)) Object.assign(ctx, { readOnly: true, readOnlyReason: 'repeated_damage' });
      throw error;
    }
    let release: () => void;
    try { release = vault.closeKeepingLock(true); } catch (error) { throw new VaultGone(`the damaged vault could not be closed: ${(error as Error).message}`); }
    let failure: unknown = null;
    try {
      place(vault.path, made.fresh, { ...o, key: vault.key }, made.summary.damagedFile!);
      report(made.summary);
    } catch (error) {
      failure = error;
      dropFresh(vault.path);
    }
    let reopened: OpenVault;
    try {
      reopened = openVault(vault.path, ctx.appId, { heldLock: release, key: vault.key });
    } catch (error) {
      release();
      throw new VaultGone(`the vault could not be opened again: ${(error as Error).message}`);
    }
    Object.assign(vault, reopened);
    Object.assign(ctx, { db: reopened.db, readOnly: reopened.readOnly, formatVersion: reopened.formatVersion });
    if (failure) throw failure;
    ctx.unsound = undefined;
  } catch (error) {
    ctx.unsound!.failed = { at: o.now.toISOString(), message: describe(error) };
    throw error;
  } finally {
    await o.notice('finished');
  }
}

const KEEP_DAYS = 90;
const KEEP_FILES = 3;

export function removeDamaged(path: string, file: string): void {
  for (const suffix of ['', '-wal', '-shm']) rmSync(join(dirname(path), 'damaged', file + suffix), { force: true });
}

/** Damaged files hold memories: they are not kept for ever. */
export function clearDamaged(path: string, now: Date): void {
  damagedFiles(path).forEach((d, i) => {
    if (i >= KEEP_FILES || now.getTime() - d.at.getTime() > KEEP_DAYS * DAY_MS) removeDamaged(path, d.file);
  });
}
