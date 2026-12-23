import { createHash } from 'node:crypto';
import { PROTOCOL_VERSION } from '@hypersynapse/protocol';
import { contentHash, resting } from '../reflection/ledger.js';
import { alike, loadCandidates, wordsOf, type Candidate } from '../reflection/pool.js';
import { findMemory } from '../memory/memories.js';
import { getSetting } from '../settings/settings.js';
import { HELD_SQL } from '../wrong/held.js';
import { settleProof } from './act.js';
import { RECENT_SQL, taughtBy } from './count.js';
import type { Ctx } from '../rpc/dispatch.js';

const AT_ONCE = 20;
/** From this many choices on, a judge that says yes to all of them says nothing. */
const ALL_IS_NONE = 10;
/** The start of a text says what it is about. The subject may be longer, unless it is a task. */
const CHOICE_CHARS = 300;
/**
 * Among few choices one is made up and belongs to nothing: a judge that picks it says yes to anything. Of each kind there are
 * three far from each other, so that one is far from any subject.
 */
export const DECOYS = {
  lesson: ['Loosen the violin bow after playing, or the hair stretches', 'Water tomato plants in the morning, never in the midday sun', 'Rinse rice until the water runs clear, or it turns sticky'],
  task: ['The violin’s E string keeps snapping while tuning', 'The tomato plants on the balcony have yellow leaves', 'The rice came out sticky and burnt at the bottom']
} as const;
const SUBJECT_CHARS = 2000;

/** Whether the app's client knows the question: its prompt came with protocol 1.7. No hello (in-process use) means the current one. */
export const mayMatch = (ctx: Ctx) => getSetting(ctx.db, 'proof.enabled') && Number((ctx.clientProtocol ?? PROTOCOL_VERSION).split('.')[1] ?? 0) >= 7;

/** Stands in for a memory's id where the choice is made up. */
const DECOY = 'decoy';
function decoy(about: Candidate, kind: 'lesson' | 'task'): Candidate {
  const all = DECOYS[kind].map((title) => ({ id: DECOY, kind: kind === 'lesson' ? 'lesson' as const : 'episode' as const, title, body: '', tags: [], hash: DECOY, words: wordsOf(title) }));
  return all.sort((a, b) => alike(about, a) - alike(about, b))[0];
}

/** The first `most` characters, never half of a character pair. */
const start = (text: string, most: number) => (text.length <= most ? text : `${text.slice(0, Math.max(0, most - 2)).replace(/[\uD800-\uDBFF]$/, '')} …`);
function shortened(title: string, body: string, most: number) {
  const t = start(title, most);
  return { title: t, body: most - t.length > 2 ? start(body, most - t.length) : '' };
}

type Row = { id: string; at: string };
const byNewest = (a: Row, b: Row) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? 1 : -1);

/**
 * The next lesson with tasks nobody has held against it yet, or the next task with such lessons: the fullest question first,
 * and of those the newest. `members` are the subject and then the choices, as they may be shown: without how a task ended.
 */
export function nextMatch(ctx: Ctx): { members: Candidate[]; subject: 'lesson' | 'task' } | null {
  const { db } = ctx;
  const fit = `m.damaged = 0 AND NOT ${HELD_SQL('m')}`;
  const lessons = db.prepare(`SELECT m.id, m.created_at AS at FROM memories m WHERE m.kind = 'lesson' AND m.status = 'active' AND ${fit}`).all() as Row[];
  if (!lessons.length) return null;
  // Tasks put away by age still count. One the user called wrong does not say what happened.
  const tasks = db.prepare(`SELECT m.id, m.created_at AS at FROM memories m WHERE m.id IN (${RECENT_SQL}) AND ${fit} AND NOT EXISTS (SELECT 1 FROM wrong_marks w WHERE w.memory_id = m.id)`).all() as Row[];
  if (!tasks.length) return null;

  const row = new Map(lessons.map((l, i) => [l.id, i]));
  const column = new Map(tasks.map((t, i) => [t.id, i]));
  const done = new Uint8Array(lessons.length * tasks.length);
  const ofLesson = new Uint32Array(lessons.length).fill(tasks.length);
  const ofTask = new Uint32Array(tasks.length).fill(lessons.length);
  const settle = (lesson: string, t: number | undefined) => {
    const l = row.get(lesson);
    if (l === undefined || t === undefined || done[l * tasks.length + t]) return;
    done[l * tasks.length + t] = 1;
    ofLesson[l] -= 1;
    ofTask[t] -= 1;
  };
  // One row for each task: a hundred thousand rows would take longer than a recall may wait.
  const judged = db.prepare("SELECT j.key AS t, (SELECT group_concat(k.lesson_id, ' ') FROM task_matches k WHERE k.task_id = j.value) AS lessons FROM json_each(?) j")
    .all(JSON.stringify(tasks.map((t) => t.id))) as Array<{ t: number; lessons: string | null }>;
  for (const { t, lessons: ids } of judged) for (const id of ids?.split(' ') ?? []) settle(id, t);
  for (const { lesson_id: lesson, task_id: task } of taughtBy(db)) settle(lesson, column.get(task));

  const subjects = [
    ...lessons.map((s, i) => ({ s, i, subject: 'lesson' as const, open: Math.min(AT_ONCE, ofLesson[i]) })),
    ...tasks.map((s, i) => ({ s, i, subject: 'task' as const, open: Math.min(AT_ONCE, ofTask[i]) }))
  ].filter((x) => x.open > 0).sort((a, b) => b.open - a.open || byNewest(a.s, b.s));
  for (const { s, i, subject } of subjects) {
    const open = subject === 'lesson' ? tasks.filter((_, t) => !done[i * tasks.length + t]) : lessons.filter((_, l) => !done[l * tasks.length + i]);
    const [about, ...all] = loadCandidates(ctx, [s.id, ...open.map((o) => o.id)]);
    // Likeness only decides which come first. The order shown says nothing about it, nor about time.
    const mixed = (c: Candidate) => createHash('sha256').update(about.id + c.id).digest('hex');
    const first = all.map((c) => ({ c, score: alike(about, c) })).sort((a, b) => b.score - a.score).slice(0, AT_ONCE).map(({ c }) => c);
    if (first.length < ALL_IS_NONE) first.push(decoy(about, subject === 'lesson' ? 'task' : 'lesson'));
    const choices = first
      .map((c) => ({ c, key: mixed(c) })).sort((a, b) => (a.key < b.key ? -1 : 1)).map(({ c }) => c);
    const group = [about, ...choices];
    if (resting(ctx, group)) continue;
    const situation = db.prepare('SELECT situation FROM experiences WHERE memory_id = ?');
    return {
      subject,
      members: group.map(({ outcome: _outcome, ...c }, n) => {
        const told = (situation.get(c.id) as { situation: string } | undefined)?.situation.trim();
        if (told === undefined) return { ...c, ...shortened(c.title, c.body, n ? CHOICE_CHARS : SUBJECT_CHARS) };
        const [first, ...rest] = told.split('\n');
        return { ...c, ...shortened(first, rest.join('\n').trim(), CHOICE_CHARS) };
      })
    };
  }
  return null;
}

/** What the model calls the memories of a task: a real id says when it was made. */
export const alias = (n: number) => (n ? `c${n}` : 's');

/** Keep what was judged, yes or no, so that nothing is asked twice. What the user decided meanwhile stays, and so does the question where a text was changed. */
export function storeMatches(ctx: Ctx, reflectionId: string, ids: readonly string[]): { stored: 'matched' | 'nothing' } | { stored: 'refused'; why: string } {
  const { db } = ctx;
  const members = db.prepare('SELECT memory_id AS id, content_hash AS hash FROM reflection_members WHERE reflection_id = ? ORDER BY rowid').all(reflectionId) as Array<{ id: string; hash: string }>;
  const chosen = new Set(ids);
  const names = new Set(members.slice(1).map((_, i) => alias(i + 1)));
  if ([...chosen].some((id) => !names.has(id))) return { stored: 'refused', why: 'it names a memory that is not one of the choices' };
  if (members.some((m, i) => m.id === DECOY && chosen.has(alias(i)))) return { stored: 'refused', why: 'it says that something made up belongs' };
  if (names.size >= ALL_IS_NONE && chosen.size === names.size) return { stored: 'refused', why: 'it says that all of them belong' };

  const now = members.map((m) => { const found = findMemory(db, m.id); return found && contentHash(found) === m.hash ? found : null; });
  const [subject, ...choices] = now;
  if (!subject) return { stored: 'nothing' };
  const keep = db.prepare("INSERT INTO task_matches(lesson_id, task_id, belongs, by, at) VALUES(?, ?, ?, 'model', ?) ON CONFLICT(lesson_id, task_id) DO NOTHING");
  const touched = new Set<string>();
  choices.forEach((c, i) => {
    if (!c) return;
    const [lesson, task] = subject.kind === 'lesson' ? [subject.id, c.id] : [c.id, subject.id];
    const belongs = chosen.has(alias(i + 1));
    if (keep.run(lesson, task, belongs ? 1 : 0, ctx.now().toISOString()).changes && belongs) touched.add(lesson);
  });
  if (!touched.size) return { stored: 'nothing' };
  settleProof(ctx, [...touched]);
  return { stored: 'matched' };
}
