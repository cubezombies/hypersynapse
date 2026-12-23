import { FINDERS, REFLECTION_ACCEPTS, type ParamsOf, type ResultOf } from '@hypersynapse/protocol';
import { getSetting } from '../settings/settings.js';
import { newId } from '../ids.js';
import { readMeta, tx, writeMeta } from '../store/db.js';
import { answerTask, mayOfferRule } from './answers.js';
import { find, fitToBudget, QUESTIONS } from './finders.js';
import { expireOld, latestTask, recordTask, takeFromDay, TASK_MS, todayCount } from './ledger.js';
import { resolveReflection, undoReflection } from './settle.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';

type Next = ResultOf<'reflection.next'>;
const TURN = 'reflection.turn';

/** The next group worth asking about, or null and why. It counts as today's as soon as it is handed out. */
export function nextTask(ctx: Ctx, p: ParamsOf<'reflection.next'>): Next {
  const none = (reason: NonNullable<Next['reason']>, sessionId: string | null = null): Next => ({ task: null, sessionId, reason });
  if (ctx.readOnly) return none('read_only');
  if (!getSetting(ctx.db, 'reflection.enabled')) return none('off');

  return tx(ctx.db, () => {
    const { db } = ctx;
    expireOld(ctx);
    const session = p.sessionId
      ? db.prepare('SELECT count(*) AS tasks, max(session_ended) AS ended FROM reflections WHERE session_id = ?').get(p.sessionId) as { tasks: number; ended: number | null }
      : { tasks: 0, ended: null };
    const known = session.tasks ? p.sessionId! : null;
    if (session.ended) return none('stopped', known);
    if (db.prepare("SELECT 1 FROM reflections WHERE state = 'out'").get()) return none('busy', known);
    const perDay = getSetting(db, 'reflection.perDay');
    // The day is looked at first, so that a clock set back is noticed even when nothing is left.
    if (session.tasks >= perDay || todayCount(ctx) >= perDay) {
      takeFromDay(ctx, 'reflection.tasks', 0);
      return none('limit', known);
    }

    const last = Number(readMeta(db, TURN) ?? -1);
    for (let i = 1; i <= FINDERS.length; i += 1) {
      const turn = (last + i) % FINDERS.length;
      const finder = FINDERS[turn];
      const group = find(ctx, finder);
      if (!group) continue;
      takeFromDay(ctx, 'reflection.tasks', perDay);
      writeMeta(db, TURN, String(turn));
      const members = fitToBudget(group);
      const sessionId = known ?? newId();
      const id = recordTask(ctx, { finder, sessionId, members });
      const accepts = REFLECTION_ACCEPTS[finder].filter((t) => t !== 'rule' || mayOfferRule(ctx, members.map((m) => m.id)));
      return {
        sessionId,
        task: {
          id, sessionId, finder, question: QUESTIONS[finder], accepts,
          expiresAt: new Date(ctx.now().getTime() + TASK_MS).toISOString(),
          memories: members.map((m) => ({ id: m.id, kind: m.kind, title: m.title, body: m.body, ...(m.outcome && { outcome: m.outcome }) }))
        }
      };
    }
    return none('nothing', known);
  });
}

/** Give a task back unanswered. Its group is offered again later. */
export function releaseTask(ctx: Ctx, p: ParamsOf<'reflection.release'>) {
  ctx.db.prepare("UPDATE reflections SET state = 'released' WHERE id = ? AND state = 'out'").run(p.taskId);
  return { ok: true as const };
}

/** The user ends this stretch of reflection: what is out is void, and the session gets no more tasks. */
export function stopSession(ctx: Ctx) {
  return tx(ctx.db, () => {
    expireOld(ctx);
    const last = latestTask(ctx);
    const age = last ? ctx.now().getTime() - Date.parse(last.at) : Infinity;
    if (!last || last.session_ended || (last.state !== 'out' && (age < 0 || age > TASK_MS))) return { stopped: false };
    ctx.db.prepare("UPDATE reflections SET state = 'released' WHERE state = 'out'").run();
    ctx.db.prepare('UPDATE reflections SET session_ended = 1 WHERE session_id = ?').run(last.session_id);
    return { stopped: true };
  });
}

/** What a change of settings means here: switched off, whatever runs ends as if the user had pressed Stop. */
export function followSettings(ctx: Ctx): void {
  if (!getSetting(ctx.db, 'reflection.enabled')) stopSession(ctx);
}

export function reflectionStatus(ctx: Ctx): ResultOf<'reflection.status'> {
  const now = ctx.now().toISOString();
  const out = ctx.db.prepare("SELECT session_id FROM reflections WHERE state = 'out' AND at <= ? AND expires_at >= ?").get(now, now) as { session_id: string } | undefined;
  return {
    enabled: getSetting(ctx.db, 'reflection.enabled'),
    running: !!out,
    today: todayCount(ctx),
    perDay: getSetting(ctx.db, 'reflection.perDay'),
    sessionId: out?.session_id ?? null
  };
}

export function reflectionHandlers(): Handlers {
  return {
    'reflection.next': (p, ctx) => nextTask(ctx, p),
    'reflection.answer': (p, ctx) => answerTask(ctx, p),
    'reflection.release': (p, ctx) => releaseTask(ctx, p),
    'reflection.stop': (_p, ctx) => stopSession(ctx),
    'reflection.undo': (p, ctx) => undoReflection(ctx, p),
    'reflection.resolve': (p, ctx) => resolveReflection(ctx, p),
    'reflection.status': (_p, ctx) => reflectionStatus(ctx)
  };
}
