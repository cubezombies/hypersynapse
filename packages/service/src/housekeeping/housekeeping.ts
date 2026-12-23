import { clearDamaged } from '../repair/repair.js';
import { expireAnswers } from '../answers/answers.js';
import { runCheck } from '../health/health.js';
import { readMeta, writeMeta } from '../store/db.js';
import { tidyReflections } from '../reflection/tidy.js';
import { getSetting } from '../settings/settings.js';
import { takeCheckedBackup, backupDue, rotate, SCHEDULE_SLACK_MS } from '../backup/backups.js';
import { describe, parsedOrNull } from '../store/stored.js';
import { serialized } from './flight.js';
import { runArchiveSweep, runDeletionSweep } from '../retention/sweep.js';
import { startCheckpointer } from '../store/checkpointer.js';
import { pruneAssociations } from '../learning/associations.js';
import { settleAllProof } from '../proof/act.js';
import { promoteWaiting } from '../learning/lessons.js';
import { compactRecalls } from '../retention/compact.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';

export const HOUSEKEEPING_INTERVAL_MS = 86_400_000;

export interface HousekeepingResult {
  at: string;
  skipped: boolean;
  backup: { file: string } | { error: string } | null;
  archived: number;
  deleted: number;
  compactedDays: number;
  promoted?: number;
  reflections?: { archived: number; unlinked: number };
  warnings: string[];
}

// A read-only vault cannot store its result, so the last one is also kept here.
const lastInMemory = new WeakMap<Ctx, HousekeepingResult>();

function lastRun(ctx: Ctx): HousekeepingResult | null {
  const remembered = lastInMemory.get(ctx);
  if (remembered) return remembered;
  return parsedOrNull<HousekeepingResult>(readMeta(ctx.db, 'housekeeping.lastResult'));
}

/**
 * Check → backup (when due) → archive sweep → deletion sweep → recall compaction. Skipped if a run happened in the
 * last 24 h, unless forced. Each step's failure is a warning, never fatal. A read-only vault is only backed up.
 */
export async function runHousekeeping(ctx: Ctx, now: Date, opts: { force?: boolean } = {}): Promise<HousekeepingResult> {
  // Before it queues: a repair waits for whatever is in the queue.
  while (ctx.repairing) await ctx.repairing.catch(() => { /* told to the call that started it */ });
  return repairing(ctx, () => serialized(ctx, () => runOnce(ctx, now, opts)), () => serialized(ctx, () => runOnce(ctx, now, { force: true })));
}

/** A run that finds the file damaged stops there. The repair waits for no run, so it comes after; then all is done again. */
async function repairing(ctx: Ctx, run: () => Promise<HousekeepingResult>, again: () => Promise<HousekeepingResult>): Promise<HousekeepingResult> {
  const result = await run();
  if (!damaged.has(result) || !ctx.repair || ctx.readOnly) return result;
  try { await ctx.repair(); } catch (error) {
    result.warnings.push(`repair: ${describe(error)}`);
    return result;
  }
  return again();
}

const damaged = new WeakSet<HousekeepingResult>();

async function runOnce(ctx: Ctx, now: Date, opts: { force?: boolean }): Promise<HousekeepingResult> {
  const previous = lastRun(ctx);
  // A run recorded in the future (the clock moved back) never switches housekeeping off.
  const age = previous ? now.getTime() - Date.parse(previous.at) : Infinity;
  if (previous && !opts.force && age >= 0 && age < HOUSEKEEPING_INTERVAL_MS - SCHEDULE_SLACK_MS) {
    return { ...previous, skipped: true };
  }

  const result: HousekeepingResult = { at: now.toISOString(), skipped: false, backup: null, archived: 0, deleted: 0, compactedDays: 0, warnings: [] };
  const step = async (name: string, fn: () => Promise<void> | void) => {
    try { await fn(); } catch (error) { result.warnings.push(`${name}: ${describe(error)}`); }
  };

  // Checked before the backup: a damaged vault must not push out good ones.
  let sound = true;
  if (ctx.vault) await step('check', async () => { sound = !(await runCheck(ctx, now)).problems.length; });
  if (!sound) {
    result.warnings.push('check: the vault file is damaged');
    damaged.add(result);
    if (ctx.repair && !ctx.readOnly) {
      lastInMemory.set(ctx, result);
      return result;
    }
  }

  if (sound && ctx.vault && getSetting(ctx.db, 'backup.enabled') && (opts.force || backupDue(ctx.vault.path, now))) {
    try {
      result.backup = { file: (await takeCheckedBackup(ctx, now)).file };
      rotate(ctx, now);
    } catch (error) {
      result.backup = { error: describe(error) };
      result.warnings.push(`backup: ${describe(error)}`);
    }
  }
  if (sound && !ctx.readOnly) {
    const checkpointer = ctx.vault ? startCheckpointer(ctx.db, ctx.vault.path, { key: ctx.vault.key }) : null;
    try {
      await step('archive', async () => { result.archived = (await runArchiveSweep(ctx, now)).archived; });
      await step('reflection', async () => { result.reflections = await tidyReflections(ctx, now); });
      await step('delete', async () => { result.deleted = (await runDeletionSweep(ctx, now)).deleted; });
      await step('compact', async () => { result.compactedDays = (await compactRecalls(ctx, now)).days; });
      await step('answers', () => expireAnswers(ctx, now));
      if (ctx.vault) await step('damaged files', () => clearDamaged(ctx.vault!.path, now));
      await step('learning', () => { settleAllProof(ctx); result.promoted = promoteWaiting(ctx); pruneAssociations(ctx); });
    } finally {
      await checkpointer?.stop();
    }
    writeMeta(ctx.db, 'housekeeping.lastRunAt', result.at);
    writeMeta(ctx.db, 'housekeeping.lastResult', JSON.stringify(result));
  }
  lastInMemory.set(ctx, result);
  return result;
}

export function housekeepingStatus(ctx: Ctx) {
  const last = lastRun(ctx);
  return {
    lastRun: last,
    nextRunAt: last ? new Date(Date.parse(last.at) + HOUSEKEEPING_INTERVAL_MS).toISOString() : null,
    warnings: last?.warnings ?? []
  };
}

export function housekeepingHandlers(): Handlers {
  return {
    'housekeeping.run': (_p, ctx) => runHousekeeping(ctx, ctx.now(), { force: true }),
    'housekeeping.status': (_p, ctx) => housekeepingStatus(ctx)
  };
}
