import { VaultError, ERROR_CODES } from '@hypersynapse/protocol';
import { tx } from '../store/db.js';
import { appendEvent } from '../events/events.js';
import { requireMemory } from '../memory/memories.js';
import { getSetting } from '../settings/settings.js';
import { verdictsOf } from '../proof/count.js';
import { lessonState } from './state.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';

type By = 'feedback' | 'housekeeping' | 'user' | 'proof';

/** Promotions still allowed today (UTC). Ones that came with an import happened in another vault. */
function promotionsLeft(ctx: Ctx): number {
  const dayStart = `${ctx.now().toISOString().slice(0, 10)}T00:00:00.000Z`;
  const { c } = ctx.db.prepare("SELECT count(*) AS c FROM events WHERE type = 'lesson_promoted' AND at >= ? AND json_extract(data_json, '$.imported') IS NULL").get(dayStart) as { c: number };
  return getSetting(ctx.db, 'lessons.promotePerDay') - c;
}

/** Which of these lessons don't help, by the counts. Votes cannot bring them back while that stands. */
const unhelpful = (ctx: Ctx, ids: string[]) => new Set(verdictsOf(ctx.db, ids).filter((v) => v.verdict === 'no_help').map((v) => v.lessonId));

function promote(ctx: Ctx, id: string, net: number, by: By): void {
  const at = ctx.now();
  ctx.db.prepare('UPDATE lesson_state SET proven = 1, unhelpful_streak = 0, changed_at = ? WHERE memory_id = ?').run(at.toISOString(), id);
  appendEvent(ctx.db, { type: 'lesson_promoted', memoryId: id, data: { net, by }, at });
}

/** Back to an ordinary memory; the count restarts, so it cannot flap straight back. */
export function demote(ctx: Ctx, id: string, net: number, by: By): void {
  const at = ctx.now();
  ctx.db.prepare('UPDATE lesson_state SET proven = 0, net = 0, unhelpful_streak = 0, changed_at = ? WHERE memory_id = ?').run(at.toISOString(), id);
  appendEvent(ctx.db, { type: 'lesson_demoted', memoryId: id, data: { net, by }, at });
}

/**
 * Count one helpful (+1) or unhelpful (-1) use of a lesson, then promote or demote it. Does nothing for other
 * kinds. A lesson the user confirmed is counted but neither promoted nor demoted: it is always proven.
 */
export function creditLesson(ctx: Ctx, id: string, delta: 1 | -1): void {
  const m = ctx.db.prepare("SELECT status, trust FROM memories WHERE id = ? AND kind = 'lesson'").get(id) as { status: string; trust: string } | undefined;
  if (!m) return;
  ctx.db.prepare(`INSERT INTO lesson_state(memory_id, net, unhelpful_streak) VALUES(?, ?, ?)
    ON CONFLICT(memory_id) DO UPDATE SET net = net + excluded.net,
      unhelpful_streak = CASE WHEN excluded.net > 0 THEN 0 ELSE unhelpful_streak + 1 END`).run(id, delta, delta > 0 ? 0 : 1);
  if (m.trust === 'trusted' || m.status !== 'active') return;
  const s = lessonState(ctx.db, id);
  if (s.proven) {
    if (s.unhelpfulStreak >= getSetting(ctx.db, 'lessons.demoteAfterUnhelpful')) demote(ctx, id, s.net, 'feedback');
  } else if (delta > 0 && s.net >= getSetting(ctx.db, 'lessons.promoteAfter') && promotionsLeft(ctx) > 0 && !unhelpful(ctx, [id]).size) {
    promote(ctx, id, s.net, 'feedback');
  }
}

/**
 * An experience taught this lesson again: one helpful use towards its place, at most once per UTC day so an app
 * cannot talk its own lesson up. Helpful count and confidence stay the user's and the feedback's. Returns
 * whether it counted.
 */
export function reinforceLesson(ctx: Ctx, id: string): boolean {
  const today = ctx.now().toISOString().slice(0, 10);
  const counted = ctx.db.prepare(`INSERT INTO lesson_state(memory_id, reinforced_count, reinforced_on) VALUES(?, 1, ?)
    ON CONFLICT(memory_id) DO UPDATE SET reinforced_count = reinforced_count + 1, reinforced_on = excluded.reinforced_on
      WHERE reinforced_on IS NOT excluded.reinforced_on`).run(id, today).changes;
  if (!counted) return false;
  creditLesson(ctx, id, 1);
  return true;
}

/** Promote lessons that earned it on a day already full, the most helpful first, unless they are failing now. Returns how many. */
export function promoteWaiting(ctx: Ctx): number {
  return tx(ctx.db, () => {
    const left = promotionsLeft(ctx);
    if (left <= 0) return 0;
    const waiting = ctx.db.prepare(`SELECT m.id, s.net FROM lesson_state s JOIN memories m ON m.id = s.memory_id
      WHERE s.proven = 0 AND s.net >= ? AND s.unhelpful_streak < ? AND m.kind = 'lesson' AND m.status = 'active' AND m.damaged = 0 AND m.trust != 'trusted'
      ORDER BY s.net DESC, m.id`).all(getSetting(ctx.db, 'lessons.promoteAfter'), getSetting(ctx.db, 'lessons.demoteAfterUnhelpful')) as Array<{ id: string; net: number }>;
    const not = unhelpful(ctx, waiting.map((w) => w.id));
    const ready = waiting.filter((w) => !not.has(w.id)).slice(0, left);
    for (const w of ready) promote(ctx, w.id, w.net, 'housekeeping');
    return ready.length;
  });
}

/** User action: take a proven lesson out of "Lessons learned". It can earn its place again. */
export function demoteLesson(ctx: Ctx, { id }: { id: string }) {
  return tx(ctx.db, () => {
    const m = requireMemory(ctx.db, id);
    if (m.kind !== 'lesson') throw new VaultError(ERROR_CODES.INVALID_PARAMS, 'only a lesson can be demoted', { id });
    if (m.trust === 'trusted') throw new VaultError(ERROR_CODES.INVALID_PARAMS, 'you confirmed this lesson, so it is always proven; archive it instead', { id });
    const s = lessonState(ctx.db, id);
    if (!s.proven) throw new VaultError(ERROR_CODES.INVALID_PARAMS, 'this lesson is not proven', { id });
    demote(ctx, id, s.net, 'user');
    return { memory: m };
  });
}

export function lessonHandlers(): Handlers {
  return { 'lessons.demote': (p, ctx) => demoteLesson(ctx, p) };
}
