import { existsSync, mkdirSync, readdirSync, statSync, copyFileSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Db, type Key } from '../store/sqlite.js';
import { VaultError, ERROR_CODES } from '@hypersynapse/protocol';
import { isPlainDatabase, openVault, readMeta, stamp, writeMeta, type OpenVault } from '../store/db.js';
import { housekeepingIdle } from '../housekeeping/flight.js';
import { CURRENT_FORMAT } from '../store/migrations.js';
import { appendEvent } from '../events/events.js';
import { getSetting } from '../settings/settings.js';
import { checkFile, type FileCheck } from '../health/check.js';
import { isDamage } from '../repair/damage.js';
import { damagedDir, freshPath, swapIn, dropFresh as dropFreshFile, settleSwap } from '../repair/swap.js';
import { describe, parsedOrNull } from '../store/stored.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';

const DAY_MS = 86_400_000;
type Kind = 'scheduled' | 'before-restore';

export const backupDir = (vaultPath: string) => join(dirname(vaultPath), 'backups');
const baseName = (vaultPath: string) => basename(vaultPath).replace(/\.db$/i, '');

function parseStamp(s: string): Date {
  return new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10), +s.slice(10, 12), +s.slice(12, 14)));
}

/** This vault's own backups by name, newest first. */
export function backupFiles(vaultPath: string): Array<{ file: string; kind: Kind; at: Date }> {
  const name = baseName(vaultPath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const scheduled = new RegExp(`^${name}-(\\d{14})\\.db$`);
  const beforeRestore = new RegExp(`^${name}-before-restore-(\\d{14})\\.db$`);
  let names: string[];
  try { names = readdirSync(backupDir(vaultPath)); } catch { return []; }
  const out: Array<{ file: string; kind: Kind; at: Date }> = [];
  for (const file of names) {
    const s = scheduled.exec(file);
    if (s) { out.push({ file, kind: 'scheduled', at: parseStamp(s[1]) }); continue; }
    const b = beforeRestore.exec(file);
    if (b) out.push({ file, kind: 'before-restore', at: parseStamp(b[1]) });
  }
  return out.sort((a, b) => b.at.getTime() - a.at.getTime() || (a.file < b.file ? 1 : -1));
}

function vaultOf(ctx: Ctx): OpenVault {
  if (!ctx.vault) throw new VaultError(ERROR_CODES.INTERNAL, 'backups need the open vault');
  return ctx.vault;
}

/** A consistent copy of the live vault, taken with VACUUM INTO (other work waits for it). */
function copyTo(ctx: Ctx, target: string): number {
  try {
    mkdirSync(dirname(target), { recursive: true });
    ctx.db.prepare('VACUUM INTO ?').run(target);
    return statSync(target).size;
  } catch (error) {
    const failed = new VaultError(ERROR_CODES.INTERNAL, `the backup could not be written: ${(error as Error).message}`, { reason: 'backup failed' });
    failed.cause = error;
    throw failed;
  }
}

/** A name nobody has taken: names carry whole seconds, so a second copy in the same second takes the next one. */
function freeName(vaultPath: string, prefix: string, now: Date): string {
  for (let at = now.getTime(); ; at += 1000) {
    const file = `${prefix}-${stamp(new Date(at))}.db`;
    if (!existsSync(join(backupDir(vaultPath), file))) return file;
  }
}

export function takeBackup(ctx: Ctx, now: Date): { file: string; bytes: number } {
  const vault = vaultOf(ctx);
  const file = freeName(vault.path, baseName(vault.path), now);
  return { file, bytes: copyTo(ctx, join(backupDir(vault.path), file)) };
}

const CHECKED = 'backup.checked';

/** Which backups were checked, by file name. Only those still there. */
function checkedBackups(ctx: Ctx): Record<string, boolean> {
  const known = parsedOrNull<Record<string, boolean>>(readMeta(ctx.db, CHECKED)) ?? {};
  const here = new Set(backupFiles(vaultOf(ctx).path).map((b) => b.file));
  return Object.fromEntries(Object.entries(known).filter(([file]) => here.has(file)));
}

function noteChecked(ctx: Ctx, file: string, ok: boolean): void {
  if (!ctx.readOnly) writeMeta(ctx.db, CHECKED, JSON.stringify({ ...checkedBackups(ctx), [file]: ok }));
}

/**
 * Take a backup and read it back before trusting it. One that fails is removed: it would only push out good ones.
 * One that could not be checked is kept, and listed as not checked.
 */
export async function takeCheckedBackup(ctx: Ctx, now: Date, afterCopy?: (path: string) => void): Promise<{ file: string; bytes: number }> {
  const taken = takeBackup(ctx, now);
  const vault = vaultOf(ctx);
  const path = join(backupDir(vault.path), taken.file);
  afterCopy?.(path);
  let check: FileCheck;
  try {
    check = await checkFile(path, vault.key);
  } catch (error) {
    process.stderr.write(`[hypersynapse] ${taken.file}: ${(error as Error).message}\n`);
    return taken;
  }
  if (check.problems.length) {
    rmSync(path, { force: true });
    throw new VaultError(ERROR_CODES.INTERNAL, `the new backup failed its check and was removed: ${check.problems[0]}`, { reason: 'backup failed' });
  }
  noteChecked(ctx, taken.file, true);
  return taken;
}

/** The newest backup that opens for this app and reads whole, checked now. */
export async function newestGoodBackup(vaultPath: string, appId: string, key?: Key): Promise<string | null> {
  // A copy made before a restore holds what the user turned down: it comes last.
  const files = backupFiles(vaultPath);
  for (const { file } of [...files.filter((f) => f.kind === 'scheduled'), ...files.filter((f) => f.kind !== 'scheduled')]) {
    const path = join(backupDir(vaultPath), file);
    try {
      checkBackup(path, appId, key);
      if (!(await checkFile(path, key)).problems.length) return file;
    } catch { /* the next one may do */ }
  }
  return null;
}

/** Remove what is over the limits, but never the newest backup known to be good. */
export function rotate(ctx: Ctx, now: Date): void {
  const path = vaultOf(ctx).path;
  const checked = checkedBackups(ctx);
  const good = backupFiles(path).find((b) => checked[b.file])?.file;
  rotateBackups(path, getSetting(ctx.db, 'backup.keepDaily'), getSetting(ctx.db, 'backup.keepWeekly'), now, good);
}

/** A daily timer can fire a moment early; this much early still counts as a day. */
export const SCHEDULE_SLACK_MS = 30 * 60_000;

/** Due when no scheduled backup up to `now` is younger than a day. A file stamped in the future is ignored. */
export function backupDue(vaultPath: string, now: Date): boolean {
  const newest = backupFiles(vaultPath).find((f) => f.kind === 'scheduled' && f.at.getTime() <= now.getTime());
  return !newest || now.getTime() - newest.at.getTime() > DAY_MS - SCHEDULE_SLACK_MS;
}

function isoWeek(at: Date): string {
  const t = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  const week = Math.ceil(((t.getTime() - Date.UTC(t.getUTCFullYear(), 0, 1)) / DAY_MS + 1) / 7);
  return `${t.getUTCFullYear()}-${week}`;
}

/** Keep the newest backup of each of the last `keepDaily` days and of the last `keepWeekly` ISO weeks. */
/** A backup stamped after `now` (clock skew) is left alone: it neither counts towards the keep limits nor is removed. */
export function rotateBackups(vaultPath: string, keepDaily: number, keepWeekly: number, now = new Date(), keepAlso?: string): { removed: string[] } {
  const scheduled = backupFiles(vaultPath).filter((f) => f.kind === 'scheduled' && f.at.getTime() <= now.getTime());
  const keep = new Set<string>(keepAlso ? [keepAlso] : []);
  const pick = (key: (at: Date) => string, count: number) => {
    const seen = new Set<string>();
    for (const f of scheduled) {
      const k = key(f.at);
      if (seen.has(k)) continue;
      if (seen.size >= count) break;
      seen.add(k);
      keep.add(f.file);
    }
  };
  pick((at) => at.toISOString().slice(0, 10), keepDaily);
  pick(isoWeek, keepWeekly);
  const removed = scheduled.filter((f) => !keep.has(f.file)).map((f) => f.file);
  for (const file of removed) rmSync(join(backupDir(vaultPath), file), { force: true });
  return { removed };
}

export function listBackups(vaultPath: string) {
  const out: Array<{ file: string; kind: Kind; at: string; bytes: number }> = [];
  for (const f of backupFiles(vaultPath)) {
    // A backup removed since the folder was read is simply not listed.
    const st = statSync(join(backupDir(vaultPath), f.file), { throwIfNoEntry: false });
    if (st) out.push({ file: f.file, kind: f.kind, at: f.at.toISOString(), bytes: st.size });
  }
  return out;
}

export function checkBackup(path: string, appId: string, key: Key | undefined): void {
  const refuse = (why: string) => new VaultError(ERROR_CODES.NOT_A_VAULT, `this backup cannot be restored: ${why}`, { reason: why });
  let db: Db | null = null;
  try {
    const plain = isPlainDatabase(path);
    if (key && plain) throw refuse('it is not encrypted, and this vault is');
    if (!key && !plain) throw refuse('it is encrypted, or it is not a HyperSynapse vault');
    db = new Db(path, { readOnly: true, key });
    const meta = new Map((db.prepare('SELECT key, value FROM meta').all() as Array<{ key: string; value: string }>).map((r) => [r.key, r.value]));
    if (meta.get('appId') !== appId) throw refuse(`it belongs to "${meta.get('appId') ?? 'no app'}"`);
    const format = Number(meta.get('formatVersion'));
    if (!Number.isInteger(format) || format < 1) throw refuse('it has no format version');
    if (format > CURRENT_FORMAT) throw refuse('it was written by a newer version of HyperSynapse');
    db.prepare('SELECT 1 FROM memories LIMIT 1').get();
  } catch (error) {
    if (error instanceof VaultError) throw error;
    throw refuse(key ? 'it was made with another key, or it is not a HyperSynapse vault' : 'it is not a HyperSynapse vault');
  } finally {
    db?.close();
  }
}

/**
 * User action: replace the vault with one of its backups. The current vault is kept: as a before-restore copy among the
 * backups, or, when it is too damaged to copy, as the file itself in `damaged/`. The backup is copied, opened and
 * migrated beside the vault first, so a backup that cannot be used changes nothing.
 * Runs as one synchronous step, so no other call can see a half-restored vault, and only once no housekeeping
 * run is in flight (the handler waits), so a run never sees the vault swapped under it.
 */
export function restoreBackup(ctx: Ctx, file: string, now: Date): { restoredFrom: string; savedCurrentAs: string } {
  const vault = vaultOf(ctx);
  if (!listBackups(vault.path).some((b) => b.file === file)) {
    throw new VaultError(ERROR_CODES.INVALID_PARAMS, `no backup named ${file}; use backup.list`, { file });
  }
  const source = join(backupDir(vault.path), file);
  checkBackup(source, ctx.appId, vault.key);

  const fresh = freshPath(vault.path);
  const dropFresh = () => { for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(fresh + suffix, { force: true }); };
  dropFresh();
  settleSwap(vault.path);
  let saved: string | null = freeName(vault.path, `${baseName(vault.path)}-before-restore`, now);
  try {
    copyFileSync(source, fresh);
    openVault(fresh, ctx.appId, { heldLock: () => {}, key: vault.key, temporary: true }).close();
    try {
      copyTo(ctx, join(backupDir(vault.path), saved));
    } catch (error) {
      if (!isDamage(error)) throw error;
      rmSync(join(backupDir(vault.path), saved), { force: true });
      saved = null;
    }
  } catch (error) {
    dropFresh();
    throw error;
  }

  // The lock is held from close to reopen, so no other process can take the vault in between.
  const release = vault.closeKeepingLock(saved === null);
  let failure: unknown = null;
  let aside: string | null = null;
  try {
    aside = swapIn(vault.path, fresh, now).damagedFile;
  } catch (error) {
    failure = error; // the swap has put the vault back, or will be completed below
    dropFreshFile(vault.path);
  }
  let reopened: OpenVault;
  try {
    reopened = openVault(vault.path, ctx.appId, { heldLock: release, key: vault.key });
  } catch (error) {
    release();
    throw failure ?? error;
  }
  Object.assign(vault, reopened);
  Object.assign(ctx, { db: reopened.db, readOnly: reopened.readOnly, readOnlyReason: reopened.readOnlyReason, formatVersion: reopened.formatVersion });
  if (failure) throw failure;
  ctx.unsound = undefined;
  // The before-restore copy already holds everything the moved file did.
  if (saved) for (const suffix of ['', '-wal']) try { rmSync(join(damagedDir(vault.path), aside! + suffix), { force: true }); } catch { /* held: housekeeping clears it later */ }
  const savedCurrentAs = saved ?? aside!;
  appendEvent(ctx.db, { type: 'restored', data: { from: file, savedCurrentAs }, at: now });
  return { restoredFrom: file, savedCurrentAs };
}

export function backupHandlers(): Handlers {
  return {
    'backup.now': async (_p, ctx) => {
      const result = await takeCheckedBackup(ctx, ctx.now());
      rotate(ctx, ctx.now());
      return result;
    },
    'backup.list': (_p, ctx) => {
      const checked = checkedBackups(ctx);
      return { items: listBackups(vaultOf(ctx).path).map((b) => ({ ...b, checked: checked[b.file] ?? null })) };
    },
    'backup.restore': async (p, ctx) => {
      await housekeepingIdle(ctx);
      const { problems } = await checkFile(join(backupDir(vaultOf(ctx).path), basename(p.file)), vaultOf(ctx).key).catch(() => ({ problems: [] as string[] }));
      if (problems.length && existsSync(join(backupDir(vaultOf(ctx).path), basename(p.file)))) {
        throw new VaultError(ERROR_CODES.NOT_A_VAULT, 'this backup is damaged; restore another one', { reason: 'damaged' });
      }
      // Nothing may come between the last of these checks and the restore: a repair would take the restored vault for the damaged one.
      do {
        await ctx.repairing?.catch(() => { /* told to the call that started it */ });
        await housekeepingIdle(ctx);
      } while (ctx.repairing);
      const result = restoreBackup(ctx, p.file, ctx.now());
      // From here on this is the vault's history: a later repair must not fill gaps from what was turned down.
      await takeCheckedBackup(ctx, ctx.now()).catch((error) => process.stderr.write(`[hypersynapse] no backup after the restore: ${describe(error)}\n`));
      return result;
    }
  };
}
