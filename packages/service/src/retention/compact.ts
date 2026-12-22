import { tx } from '../store/db.js';
import { appendEvent } from '../events/events.js';
import { getSetting } from '../settings/settings.js';
import type { Ctx } from '../rpc/dispatch.js';

const DAY_MS = 86_400_000;

/**
 * Replace `recalled` events older than `events.compactRecallsAfterDays` with one `recalls_compacted` event
 * per UTC day (count and distinct memory ids). Memory recall counters are untouched. One day per transaction.
 */
export async function compactRecalls(ctx: Ctx, now: Date): Promise<{ days: number; removed: number }> {
  const afterDays = getSetting(ctx.db, 'events.compactRecallsAfterDays');
  if (afterDays === 0) return { days: 0, removed: 0 };
  const before = new Date(now.getTime() - afterDays * DAY_MS).toISOString();
  const days = (ctx.db.prepare("SELECT DISTINCT substr(at, 1, 10) AS day FROM events WHERE type = 'recalled' AND at < ? ORDER BY day")
    .all(before) as Array<{ day: string }>).map((r) => r.day);

  let removed = 0;
  for (const day of days) {
    tx(ctx.db, () => {
      const events = ctx.db.prepare("SELECT id, data_json FROM events WHERE type = 'recalled' AND at < ? AND substr(at, 1, 10) = ?")
        .all(before, day) as Array<{ id: string; data_json: string }>;
      const ids = new Set<string>();
      for (const e of events) for (const id of (JSON.parse(e.data_json).ids ?? []) as string[]) ids.add(id);
      const drop = ctx.db.prepare('DELETE FROM events WHERE id = ?');
      for (const e of events) drop.run(e.id);
      appendEvent(ctx.db, { type: 'recalls_compacted', data: { day, count: events.length, ids: [...ids].sort() }, at: new Date(`${day}T00:00:00.000Z`) });
      removed += events.length;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return { days: days.length, removed };
}
