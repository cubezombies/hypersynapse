import { MATCH_QUESTIONS, REFLECTION_ACCEPTS, type Finder, type ParamsOf, type ResultOf } from '@hypersynapse/protocol';
import { alias, mayMatch, nextMatch } from '../proof/match.js';
import { getSetting } from '../settings/settings.js';
import { newId } from '../ids.js';
import { readMeta, tx, writeMeta } from '../store/db.js';
import { answerTask, mayOfferRule } from './answers.js';
import { find, fitToBudget, LOOKS, QUESTIONS } from './finders.js';
import { expireOld, latestTask, recordTask, takeFromDay, TASK_MS, todayCount } from './ledger.js';
import type { Candidate } from './pool.js';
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
      ? db.prepare('SELECT count(*) AS tasks, sum(finder = \'same_kind\') AS matches, max(session_ended) AS ended FROM reflections WHERE session_id = ?').get(p.sessionId) as { tasks: number; matches: number; ended: number | null }
      : { tasks: 0, matches: 0, ended: null };
    const known = session.tasks ? p.sessionId! : null;
    if (session.ended) return none('stopped', known);
    if (db.prepare("SELECT 1 FROM reflections WHERE state = 'out'").get()) return none('busy', known);
    let limited = false;
    /** Finding new things and proving old ones have a day's limit each, so that they do not compete. */
    const room = (key: 'reflection.tasks' | 'reflection.matches', perDay: number, asked: number) => {
      if (asked < perDay && todayCount(ctx, key) < perDay) return true;
      takeFromDay(ctx, key, 0); // so that a clock set back is noticed even when nothing is left
      limited = true;
      return false;
    };
    const handOut = (finder: Finder, question: string, members: Candidate[], name: (m: Candidate, n: number) => string): Next => {
      const sessionId = known ?? newId();
      const id = recordTask(ctx, { finder, sessionId, members });
      return {
        sessionId,
        task: {
          id, sessionId, finder, question, accepts: REFLECTION_ACCEPTS[finder].filter((t) => t !== 'rule' || mayOfferRule(ctx, members.map((m) => m.id))),
          expiresAt: new Date(ctx.now().getTime() + TASK_MS).toISOString(),
          memories: members.map((m, n) => ({ id: name(m, n), kind: m.kind, title: m.title, body: m.body, ...(m.outcome && { outcome: m.outcome }) }))
        }
      };
    };

    const look = (): Next | null => {
      const perDay = getSetting(db, 'reflection.perDay');
      if (!room('reflection.tasks', perDay, session.tasks - (session.matches ?? 0))) return null;
      const last = Number(readMeta(db, TURN) ?? -1);
      for (let i = 1; i <= LOOKS.length; i += 1) {
        const turn = (last + i) % LOOKS.length;
        const group = find(ctx, LOOKS[turn]);
        if (!group) continue;
        takeFromDay(ctx, 'reflection.tasks', perDay);
        writeMeta(db, TURN, String(turn));
        return handOut(LOOKS[turn], QUESTIONS[LOOKS[turn]], fitToBudget(group), (m) => m.id);
      }
      return null;
    };
    const match = (): Next | null => {
      if (!mayMatch(ctx)) return null;
      const perDay = getSetting(db, 'proof.perDay');
      if (!room('reflection.matches', perDay, session.matches ?? 0)) return null;
      const group = nextMatch(ctx);
      if (!group) return null;
      takeFromDay(ctx, 'reflection.matches', perDay);
      return handOut('same_kind', MATCH_QUESTIONS[group.subject], group.members, (_m, n) => alias(n));
    };
    // By turns, while both have something to ask.
    const last = latestTask(ctx);
    const task = last && last.finder !== 'same_kind' ? match() ?? look() : look() ?? match();
    return task ?? none(limited ? 'limit' : 'nothing', known);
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
