import { VaultError, ERROR_CODES } from '@hypersynapse/protocol';
import { tx } from '../store/db.js';
import { newId } from '../ids.js';
import { appendEvent } from '../events/events.js';
import { setStatus, removeMemory, markUsed } from '../memory/memories.js';
import { getSetting } from '../settings/settings.js';
import { archiveCandidates, deletionCandidates } from './eligibility.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';

/** Most memories per transaction; the event loop gets a turn between batches so other calls interleave. */
export const BATCH = 100;
/** A batch also ends once it has run this long, so a slow disk or a busy machine cannot stall recall. */
export const BATCH_BUDGET_MS = 20;
const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Apply `fn` to ids in one transaction until the list or the time budget runs out; returns the ids done. */
function timedBatch(ctx: Ctx, ids: string[], fn: (id: string) => void): string[] {
  const start = performance.now();
  const done: string[] = [];
  tx(ctx.db, () => {
    for (const id of ids) {
      fn(id);
      done.push(id);
      if (performance.now() - start >= BATCH_BUDGET_MS) break;
    }
  });
  return done;
}

export function recordSweep(ctx: Ctx, kind: 'archive' | 'delete', ids: string[], now: Date): string {
  const sweepId = newId();
  const data = { sweepId, kind, count: ids.length, ids };
  tx(ctx.db, () => {
    ctx.db.prepare('INSERT INTO sweeps(id, at, kind, data_json) VALUES(?, ?, ?, ?)').run(sweepId, now.toISOString(), kind, JSON.stringify(data));
    appendEvent(ctx.db, { type: 'swept', data, at: now });
  });
  return sweepId;
}

/** Archive every memory the retention settings make eligible at `now`. One `swept` event per run. */
export async function runArchiveSweep(ctx: Ctx, now: Date): Promise<{ sweepId: string | null; archived: number }> {
  const days = getSetting(ctx.db, 'retention.archiveAfterDays');
  const reason = `archived by retention policy: unused for ${days} days`;
  const archived: string[] = [];
  for (;;) {
    const batch = archiveCandidates(ctx.db, now, BATCH);
    if (!batch.length) break;
    archived.push(...timedBatch(ctx, batch, (id) => setStatus(ctx, id, 'archived', { actor: 'policy', reason, event: null })));
    await yieldTurn();
  }
  return archived.length ? { sweepId: recordSweep(ctx, 'archive', archived, now), archived: archived.length } : { sweepId: null, archived: 0 };
}

/** User action: bring back what one archive sweep took, where it is still archived. */
export function undoSweep(ctx: Ctx, sweepId: string): { restored: number } {
  const row = ctx.db.prepare("SELECT data_json FROM sweeps WHERE id = ? AND kind = 'archive'").get(sweepId) as { data_json: string } | undefined;
  if (!row) throw new VaultError(ERROR_CODES.NOT_FOUND, `no archive sweep with id ${sweepId}`, { sweepId });
  const { ids } = JSON.parse(row.data_json) as { ids: string[] };
  return tx(ctx.db, () => {
    const still = ctx.db.prepare("SELECT 1 FROM memories WHERE id = ? AND status = 'archived'");
    let restored = 0;
    for (const id of ids) {
      if (!still.get(id)) continue;
      setStatus(ctx, id, 'active', { actor: 'user', reason: 'undo retention sweep', event: 'revised' });
      // Undo is the user saying these still matter: restart their clock, or the next run takes them again.
      markUsed(ctx.db, [id], ctx.now());
      restored += 1;
    }
    return { restored };
  });
}

/** Hard-delete what the policy archived and nobody used since (only when `deletion.enabled`). */
export async function runDeletionSweep(ctx: Ctx, now: Date): Promise<{ sweepId: string | null; deleted: number }> {
  const deleted: string[] = [];
  for (;;) {
    const batch = deletionCandidates(ctx.db, now, BATCH);
    if (!batch.length) break;
    deleted.push(...timedBatch(ctx, batch, (id) => removeMemory(ctx, id, { reason: 'retention policy' })));
    await yieldTurn();
  }
  return deleted.length ? { sweepId: recordSweep(ctx, 'delete', deleted, now), deleted: deleted.length } : { sweepId: null, deleted: 0 };
}

/** How many memories the next deletion run would remove, as if deletion were switched on. */
export function previewDeletion(ctx: Ctx, now: Date): { count: number } {
  return { count: deletionCandidates(ctx.db, now, Number.MAX_SAFE_INTEGER, { ignoreEnabled: true }).length };
}

export function sweepHandlers(): Handlers {
  return {
    'housekeeping.undo': (p, ctx) => undoSweep(ctx, p.sweepId),
    'housekeeping.previewDeletion': (_p, ctx) => previewDeletion(ctx, ctx.now())
  };
}
