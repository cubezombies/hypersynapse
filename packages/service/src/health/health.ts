import type { HealthCheck, RepairSummary, ResultOf } from '@hypersynapse/protocol';
import { ERROR_CODES, VaultError } from '@hypersynapse/protocol';
import { backupDir, backupFiles, checkBackup } from '../backup/backups.js';
import { appendEvent } from '../events/events.js';
import { housekeepingIdle, serialized } from '../housekeeping/flight.js';
import { memoryHash } from '../memory/hash.js';
import { rebuildSearch, recordRevision, textIsDamaged } from '../memory/memories.js';
import { isDamage } from '../repair/damage.js';
import { keepHead } from '../repair/head.js';
import { damagedDir, damagedFiles } from '../repair/swap.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';
import { readMeta, tx, writeMeta } from '../store/db.js';
import { parsedOrNull } from '../store/stored.js';
import { Db } from '../store/sqlite.js';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { checkFile } from './check.js';

const LAST = 'health.last';
/** Ids listed in one answer, at most. */
export const MOST_IDS = 500;
const REPAIRS_SHOWN = 20;

interface TextRow { kind: string; title: string; body: string; tags: string; hash: string }
const textRow = (db: Db, id: string) =>
  db.prepare('SELECT kind, title, body, tags, content_hash AS hash FROM memories WHERE id = ?').get(id) as TextRow | undefined;

/**
 * Put back the text of memories whose fingerprint does not fit, each from the newest backup that has exactly the text
 * the fingerprint was made for. An older version is not it: the memory is then marked, for the user to look at.
 */
function healText(ctx: Ctx, ids: readonly string[], now: Date): void {
  const vault = ctx.vault!;
  // It may have been edited or deleted while the check ran.
  const left = new Set(ids.filter((id) => textRow(ctx.db, id) && textIsDamaged(ctx.db, id)));
  if (!left.size) return;
  const put: Array<() => void> = [];
  for (const { file } of backupFiles(vault.path)) {
    if (!left.size) break;
    let db: Db | null = null;
    try {
      const path = join(backupDir(vault.path), file);
      checkBackup(path, ctx.appId, vault.key);
      db = new Db(path, { readOnly: true, key: vault.key });
      for (const id of [...left]) {
        const live = textRow(ctx.db, id)!;
        const old = textRow(db, id);
        if (!old) continue;
        const hash = memoryHash(old);
        if (hash === live.hash) put.push(() => putBack(ctx, id, old, now));
        // The text is what the backup says, so it is the fingerprint that was damaged.
        else if (hash === old.hash && hash === memoryHash(live)) ctx.db.prepare('UPDATE memories SET content_hash = ?, damaged = 0 WHERE id = ?').run(hash, id);
        else continue;
        left.delete(id);
      }
    } catch { /* a backup that cannot be read, or one from before fingerprints */ } finally {
      db?.close();
    }
  }
  if (put.length) tx(ctx.db, () => { for (const p of put) p(); rebuildSearch(ctx.db); });
  const mark = ctx.db.prepare('UPDATE memories SET damaged = 1 WHERE id = ? AND damaged = 0');
  for (const id of left) mark.run(id);
}

function putBack(ctx: Ctx, id: string, text: TextRow, now: Date): void {
  ctx.db.prepare('UPDATE memories SET kind = ?, title = ?, body = ?, tags = ?, damaged = 0 WHERE id = ?').run(text.kind, text.title, text.body, text.tags, id);
  // No old text: it was never anybody's.
  recordRevision(ctx.db, id, now, 'policy', {}, 'text restored from a backup');
  appendEvent(ctx.db, { type: 'revised', memoryId: id, data: { fields: ['text'], actor: 'policy' }, at: now });
}

/**
 * Check the whole vault, and put right what is wrong with single memories. `ok` is false when the file itself is damaged,
 * which takes a repair, or when a memory's text could not be put back. Rejects if the check could not run.
 */
export async function runCheck(ctx: Ctx, now: Date): Promise<HealthCheck> {
  const vault = ctx.vault;
  if (!vault) throw new VaultError(ERROR_CODES.INTERNAL, 'a check needs the open vault');
  const { problems, badText } = await checkFile(vault.path, vault.key);
  if (!problems.length && !ctx.readOnly) healText(ctx, badText, now);
  const stillBad = badText.filter((id) => textRow(ctx.db, id) && textIsDamaged(ctx.db, id));
  const result: HealthCheck = { at: now.toISOString(), ok: !problems.length && !stillBad.length, problems };
  if (problems.length) ctx.unsound = { check: result, failed: ctx.unsound?.failed };
  else ctx.unsound = undefined;
  if (!ctx.readOnly && !problems.length) {
    writeMeta(ctx.db, LAST, JSON.stringify(result));
    // The check has just read the first page, from the write log if it was there.
    ctx.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    keepHead(vault.path);
  }
  return result;
}

export function listRepairs(ctx: Ctx): RepairSummary[] {
  return readable(ctx, () => readRepairs(ctx), []);
}

function readRepairs(ctx: Ctx): RepairSummary[] {
  const { db } = ctx;
  const there = new Set(ctx.vault ? damagedFiles(ctx.vault.path).map((d) => d.file) : []);
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'repairs'").get()) return []; // read-only, from an older version
  return (db.prepare('SELECT id, summary_json, dismissed_at FROM repairs ORDER BY rowid DESC LIMIT ?').all(REPAIRS_SHOWN) as Array<{ id: string; summary_json: string; dismissed_at: string | null }>)
    .flatMap((r) => {
      const s = parsedOrNull<RepairSummary>(r.summary_json);
      return !s ? [] : { ...s, id: r.id, damagedFile: s.damagedFile && there.has(s.damagedFile) ? s.damagedFile : null, dismissed: r.dismissed_at !== null };
    });
}

/** A vault that is no longer repaired must still say so: what cannot be read is left out. */
function readable<T>(ctx: Ctx, read: () => T, otherwise: T): T {
  try { return read(); } catch (error) {
    if ((ctx.readOnly || ctx.unsound) && isDamage(error)) return otherwise;
    throw error;
  }
}

export function healthStatus(ctx: Ctx): ResultOf<'health.status'> {
  const last = readable(ctx, () => readMeta(ctx.db, LAST), null);
  return {
    lastCheck: ctx.unsound?.check ?? parsedOrNull(last),
    notRepaired: ctx.unsound?.failed ?? null,
    damaged: readable(ctx, () => (ctx.db.prepare('SELECT id FROM memories WHERE damaged = 1 ORDER BY seq LIMIT ?').all(MOST_IDS) as Array<{ id: string }>).map((r) => r.id), []),
    repairs: listRepairs(ctx),
    damagedFolder: ctx.vault ? damagedDir(ctx.vault.path) : '',
    blocked: ctx.readOnlyReason === 'repeated_damage' ? 'repeated_damage' : null
  };
}

export function healthHandlers(): Handlers {
  return {
    'health.status': (_p, ctx) => healthStatus(ctx),
    'health.check': async (_p, ctx) => {
      const first = await serialized(ctx, () => runCheck(ctx, ctx.now()));
      if (!first.problems.length || !ctx.repair || ctx.readOnly) return first;
      await ctx.repair();
      return serialized(ctx, () => runCheck(ctx, ctx.now()));
    },
    'health.dismiss': async ({ id, deleteFile }: { id: string; deleteFile?: boolean }, ctx) => {
      await housekeepingIdle(ctx);
      const repair = listRepairs(ctx).find((r) => r.id === id);
      if (deleteFile && repair?.damagedFile) for (const suffix of ['', '-wal']) rmSync(join(damagedDir(ctx.vault!.path), repair.damagedFile + suffix), { force: true });
      if (!ctx.db.prepare('UPDATE repairs SET dismissed_at = coalesce(dismissed_at, ?) WHERE id = ?').run(ctx.now().toISOString(), id).changes) {
        throw new VaultError(ERROR_CODES.NOT_FOUND, `no repair with id ${id}`, { id });
      }
      return { ok: true };
    }
  };
}
