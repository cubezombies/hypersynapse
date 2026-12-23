import { ERROR_CODES, VaultError, type Experience, type Proof, type ResultOf, type Tally, type Verdict } from '@hypersynapse/protocol';
import { requireMemory } from '../memory/memories.js';
import { getSetting } from '../settings/settings.js';
import type { Db } from '../store/sqlite.js';

// ---- the rules -----------------------------------------------------------------------------------

const LEAST_BEFORE = 3;
const LEAST_SINCE = 5;
/** By chance at most once in ten. */
const UNLIKELY = 0.1;
/** Only after this many tasks may a lesson be said not to help. */
export const ENOUGH_SINCE = 10;

/** How likely it is that so few tasks since, or fewer, had trouble if nothing had changed: Fisher's exact test, one-sided. */
export function chance(before: Tally, since: Tally): number {
  const all = before.tasks + since.tasks;
  const bad = before.trouble + since.trouble;
  const logs = new Float64Array(all + 1);
  for (let i = 2; i <= all; i += 1) logs[i] = logs[i - 1] + Math.log(i);
  const choose = (n: number, k: number) => logs[n] - logs[k] - logs[n - k];
  const whole = choose(all, since.tasks);
  let sum = 0;
  for (let x = Math.max(0, bad - before.tasks); x <= since.trouble; x += 1) sum += Math.exp(choose(bad, x) + choose(all - bad, since.tasks - x) - whole);
  return Math.min(1, sum);
}

export function verdict(before: Tally, since: Tally): Verdict {
  if (before.tasks < LEAST_BEFORE || since.tasks < LEAST_SINCE) return 'too_early';
  if (chance(before, since) <= UNLIKELY) return 'less';
  // Shares compared without dividing. Without any trouble there was nothing to help with.
  // Without any before, one bad task in a hundred would be "no less": then it takes more trouble than chance would bring.
  const noLess = before.trouble ? since.trouble * before.tasks >= before.trouble * since.tasks : chance(since, before) <= UNLIKELY;
  return since.tasks >= ENOUGH_SINCE && since.trouble > 0 && noLess ? 'no_help' : 'unclear';
}

// ---- the counts ----------------------------------------------------------------------------------

/** A new lesson is held against this many of the newest tasks. */
export const NEWEST_TASKS = 200;
const TASKS_SHOWN = 500;
/** SQL: the ids of the newest tasks. */
export const RECENT_SQL = `SELECT m.id FROM experiences x JOIN memories m ON m.id = x.memory_id ORDER BY m.created_at DESC, m.id DESC LIMIT ${NEWEST_TASKS}`;

/**
 * `lessons` are the ones asked about, `done` every finished task with whether it had trouble, `taught` the task each lesson
 * came from, and `until` when the clock had run ahead by then: tasks dated from the lesson to that moment were really before it, or
 * cannot be told apart from those that were, so they are left out. A lesson learned from several tasks at once came from the newest; links added later only taught it again.
 */
const WITH = (which: string) => `WITH
  lessons AS MATERIALIZED (SELECT m.* FROM memories m WHERE m.kind = 'lesson' AND ${which}),
  done AS NOT MATERIALIZED (SELECT id, title, at, known, outcome, vain, outcome != 'success' OR vain > 0 AS trouble FROM (
    SELECT m.id, m.title, m.created_at AS at, x.recalls_known AS known, x.outcome,
      CASE WHEN json_valid(x.data_json) THEN coalesce(json_array_length(x.data_json, '$.failed'), 0) ELSE 0 END AS vain
    FROM experiences x JOIN memories m ON m.id = x.memory_id)),
  taught AS MATERIALIZED (SELECT lesson_id, task_id, until FROM (
    SELECT s.id AS lesson_id, d.id AS task_id, CASE WHEN l.created_at <= s.soon AND d.at > s.created_at THEN d.at END AS until, row_number() OVER (PARTITION BY s.id ORDER BY l.created_at <= s.soon DESC, CASE WHEN l.created_at <= s.soon THEN d.at END DESC, l.rowid) AS nth
    FROM (SELECT id, created_at, strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+10 seconds') AS soon FROM lessons) s
    JOIN links l ON l.from_id = s.id AND l.type IN ('learned_from', 'derived_from') JOIN done d ON d.id = l.to_id) WHERE nth = 1),
  recent AS MATERIALIZED (${RECENT_SQL})`;

/** The task each lesson in use came from. */
export const taughtBy = (db: Db) => db.prepare(`${WITH("m.status = 'active'")} SELECT lesson_id, task_id FROM taught`).all() as Array<{ lesson_id: string; task_id: string }>;

type Counts = Omit<Proof, 'tasks'> & { title: string; proven: boolean; trusted: boolean };

function countsOf(db: Db, which: string, ...args: string[]): Counts[] {
  const rows = db.prepare(`${WITH(which)},
    -- Each task is read once, however many lessons it belongs to.
    told AS MATERIALIZED (SELECT id, at, known, trouble FROM done WHERE id IN (SELECT k.task_id FROM lessons s JOIN task_matches k ON k.lesson_id = s.id AND k.belongs = 1)),
    sorted AS (SELECT k.lesson_id, d.trouble, d.at < s.created_at AS before, d.known AND p.task_id IS NULL AS without, d.known
      FROM lessons s JOIN task_matches k ON k.lesson_id = s.id AND k.belongs = 1 JOIN told d ON d.id = k.task_id
      LEFT JOIN task_lessons p ON p.task_id = k.task_id AND p.lesson_id = k.lesson_id
      WHERE NOT EXISTS (SELECT 1 FROM taught g WHERE g.lesson_id = k.lesson_id AND (g.task_id = k.task_id OR d.at BETWEEN s.created_at AND g.until))),
    counted AS (SELECT lesson_id, sum(before) AS b, sum(before AND trouble) AS bt, sum(NOT before AND NOT without) AS s, sum(NOT before AND NOT without AND trouble) AS st,
      sum(NOT before AND without) AS n, sum(NOT before AND without AND trouble) AS nt, max(NOT before AND known) AS known FROM sorted GROUP BY lesson_id),
    settled AS (SELECT lesson_id, count(*) AS n FROM (
      SELECT k.lesson_id FROM recent r CROSS JOIN task_matches k ON k.task_id = r.id
      UNION ALL SELECT g.lesson_id FROM taught g WHERE g.task_id IN (SELECT id FROM recent)
        AND NOT EXISTS (SELECT 1 FROM task_matches k WHERE k.lesson_id = g.lesson_id AND k.task_id = g.task_id)) GROUP BY lesson_id)
    SELECT m.id, m.title, m.trust, m.helpful_count AS helpful, m.unhelpful_count AS unhelpful,
      coalesce(z.proven, 0) AS proven, c.*, (SELECT count(*) FROM recent) - coalesce(e.n, 0) AS waiting
    FROM lessons m LEFT JOIN lesson_state z ON z.memory_id = m.id LEFT JOIN counted c ON c.lesson_id = m.id LEFT JOIN settled e ON e.lesson_id = m.id
    ORDER BY m.id DESC`).all(...args) as Array<Record<'helpful' | 'unhelpful' | 'proven' | 'waiting', number> & Record<'b' | 'bt' | 's' | 'st' | 'n' | 'nt' | 'known', number | null> & { id: string; title: string; trust: string }>;
  return rows.map((r) => {
    const before = { tasks: r.b ?? 0, trouble: r.bt ?? 0 };
    const since = { tasks: r.s ?? 0, trouble: r.st ?? 0 };
    return {
      lessonId: r.id, title: r.title, proven: r.trust === 'trusted' || r.proven === 1, trusted: r.trust === 'trusted', verdict: verdict(before, since), before, since,
      notGiven: { tasks: r.n ?? 0, trouble: r.nt ?? 0 }, givenKnown: r.known === 1, votes: { helpful: r.helpful, unhelpful: r.unhelpful }, waiting: r.waiting
    };
  });
}

/** Counts and verdicts of these lessons, without their tasks. */
export const verdictsOf = (db: Db, ids: readonly string[]): Counts[] => (ids.length ? countsOf(db, 'm.id IN (SELECT value FROM json_each(?))', JSON.stringify(ids)) : []);

export function requireLesson(db: Db, id: string): void {
  if (requireMemory(db, id).kind !== 'lesson') throw new VaultError(ERROR_CODES.INVALID_PARAMS, 'only a lesson can be proven', { id });
}

/** What happened with one lesson's kind of task before it and since, task by task. */
export function proofOf(db: Db, lessonId: string): Proof {
  requireLesson(db, lessonId);
  const { title: _title, proven: _proven, trusted: _trusted, ...counts } = verdictsOf(db, [lessonId])[0];
  const rows = db.prepare(`${WITH('m.id = ?')}
    SELECT d.id, d.title, d.at, d.outcome, d.vain, d.trouble, d.known, p.task_id IS NOT NULL AS had, coalesce(k.by, 'model') AS by,
      CASE WHEN g.task_id IS NOT NULL THEN 'taught' WHEN d.at < s.created_at THEN 'before' ELSE 'since' END AS part
    FROM lessons s JOIN (SELECT task_id AS id FROM task_matches WHERE lesson_id = ? AND belongs = 1 UNION SELECT task_id FROM taught) t JOIN done d ON d.id = t.id
      LEFT JOIN task_matches k ON k.lesson_id = s.id AND k.task_id = d.id LEFT JOIN taught g ON g.task_id = d.id
      LEFT JOIN task_lessons p ON p.lesson_id = s.id AND p.task_id = d.id
    WHERE coalesce(k.belongs, 1) = 1 AND (g.task_id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM taught c WHERE d.at BETWEEN s.created_at AND c.until)) ORDER BY d.at DESC, d.id DESC LIMIT ${TASKS_SHOWN}`).all(lessonId, lessonId) as
    Array<{ id: string; title: string; at: string; outcome: Experience['outcome']; vain: number; trouble: number; known: number; had: number; by: 'model' | 'user'; part: 'before' | 'since' | 'taught' }>;
  return {
    ...counts,
    tasks: rows.map((r) => ({
      id: r.id, title: r.title, at: r.at, when: r.part, given: r.part === 'since' && r.known ? r.had === 1 : null,
      outcome: r.outcome, triedInVain: r.vain, trouble: r.trouble === 1, by: r.by
    }))
  };
}

/** Every lesson in use with its counts, and what is missing before there can be any. */
export function overview(db: Db): ResultOf<'lessons.overview'> {
  const items = countsOf(db, "m.status = 'active'");
  const counts = { too_early: 0, less: 0, unclear: 0, no_help: 0 };
  for (const i of items) counts[i.verdict] += 1;
  const any = (table: string) => db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get() !== undefined;
  const missing: ResultOf<'lessons.overview'>['missing'] = [];
  if (!any('experiences')) missing.push('tasks');
  if (!getSetting(db, 'reflection.enabled') || !getSetting(db, 'proof.enabled')) missing.push('off');
  else if (!any('task_matches')) missing.push('reflection');
  if (!items.length) missing.push('lessons');
  return { items, counts, missing };
}
