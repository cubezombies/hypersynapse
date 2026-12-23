import { ERROR_CODES, VaultError, type ParamsOf, type ResultOf } from '@hypersynapse/protocol';
import { demote } from '../learning/lessons.js';
import { lessonState } from '../learning/state.js';
import { requireMemory } from '../memory/memories.js';
import { tx } from '../store/db.js';
import { ENOUGH_SINCE, overview, proofOf, requireLesson, verdictsOf } from './count.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';

type Item = ResultOf<'catchup.get'>['sections'][number]['items'][number];
const idsOf = (rows: unknown[]) => (rows as Array<{ id: string }>).map((r) => r.id);

/**
 * What the counts mean for these lessons: one that doesn't help loses its proven place. Proof takes a place away and never
 * gives one, and a lesson the user wrote or confirmed keeps its own: the user is asked instead.
 */
export function settleProof(ctx: Ctx, lessonIds: readonly string[]): void {
  tx(ctx.db, () => {
    for (const v of verdictsOf(ctx.db, lessonIds)) {
      if (v.verdict === 'no_help' && v.proven && !v.trusted) demote(ctx, v.lessonId, lessonState(ctx.db, v.lessonId).net, 'proof');
    }
  });
}

/** Tasks come and go without a judgement, too: once a day all proven lessons are looked at. */
export function settleAllProof(ctx: Ctx): void {
  settleProof(ctx, idsOf(ctx.db.prepare(`SELECT s.memory_id AS id FROM lesson_state s WHERE s.proven = 1
    AND EXISTS (SELECT 1 FROM task_matches k WHERE k.lesson_id = s.memory_id AND k.belongs = 1)`).all()));
}

/** The user says whether a task is of the kind a lesson is about. That stays, whatever is judged later. */
export function setMatch(ctx: Ctx, p: ParamsOf<'lessons.setMatch'>) {
  return tx(ctx.db, () => {
    requireLesson(ctx.db, p.lessonId);
    requireMemory(ctx.db, p.taskId);
    if (!ctx.db.prepare('SELECT 1 FROM experiences WHERE memory_id = ?').get(p.taskId)) throw new VaultError(ERROR_CODES.INVALID_PARAMS, 'only a finished task can belong to a lesson', { id: p.taskId });
    ctx.db.prepare(`INSERT INTO task_matches(lesson_id, task_id, belongs, by, at) VALUES(?, ?, ?, 'user', ?)
      ON CONFLICT(lesson_id, task_id) DO UPDATE SET belongs = excluded.belongs, by = excluded.by, at = excluded.at`).run(p.lessonId, p.taskId, p.belongs ? 1 : 0, ctx.now().toISOString());
    settleProof(ctx, [p.lessonId]);
    return { ok: true as const };
  });
}

/** The user keeps a lesson although the counts speak against it. It is asked about again only after as many tasks as it took. */
export function keepLesson(ctx: Ctx, { id }: ParamsOf<'lessons.keep'>) {
  return tx(ctx.db, () => {
    requireLesson(ctx.db, id);
    if (requireMemory(ctx.db, id).trust !== 'trusted') throw new VaultError(ERROR_CODES.INVALID_PARAMS, 'only a lesson you wrote or confirmed is asked about', { id });
    ctx.db.prepare('INSERT INTO lesson_state(memory_id, doubt_kept_at) VALUES(?, ?) ON CONFLICT(memory_id) DO UPDATE SET doubt_kept_at = excluded.doubt_kept_at').run(id, ctx.now().toISOString());
    return { ok: true as const };
  });
}

/** The user's own lessons that don't seem to help, and that the user has not decided to keep lately. */
export function doubtfulLessons(ctx: Ctx): Item[] {
  // Few lessons have had enough tasks: only for those is anything counted.
  const ids = idsOf(ctx.db.prepare(`SELECT m.id FROM memories m LEFT JOIN lesson_state s ON s.memory_id = m.id WHERE m.kind = 'lesson' AND m.status = 'active' AND m.trust = 'trusted'
    AND (SELECT count(*) FROM task_matches k JOIN memories t ON t.id = k.task_id WHERE k.lesson_id = m.id AND k.belongs = 1 AND t.created_at > coalesce(s.doubt_kept_at, '')) >= ${ENOUGH_SINCE}`).all());
  const newest = ctx.db.prepare('SELECT max(at) AS at FROM task_matches WHERE lesson_id = ? AND belongs = 1');
  return verdictsOf(ctx.db, ids).filter((v) => v.verdict === 'no_help')
    .map((v): Item => ({ type: 'lesson_doubtful', at: (newest.get(v.lessonId) as { at: string }).at, memoryIds: [v.lessonId], count: 1 }));
}

export function proofHandlers(): Handlers {
  return {
    'lessons.proof': (p, ctx) => proofOf(ctx.db, p.id),
    'lessons.overview': (_p, ctx) => overview(ctx.db),
    'lessons.setMatch': (p, ctx) => setMatch(ctx, p),
    'lessons.keep': (p, ctx) => keepLesson(ctx, p)
  };
}
