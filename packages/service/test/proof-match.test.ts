import { test, expect, beforeEach, afterEach } from 'vitest';
import { MATCH_QUESTIONS } from '@hypersynapse/protocol';
import { reflectVault, DAY, type ReflectVault } from './reflectHarness.js';
import { catchUp } from '../src/catchup/catchup.js';
import { isProven } from '../src/learning/state.js';
import { reviseMemory } from '../src/memory/memories.js';
import { setMatch } from '../src/proof/act.js';
import { overview } from '../src/proof/count.js';
import { DECOYS, nextMatch } from '../src/proof/match.js';
import { answerTask } from '../src/reflection/answers.js';
import { undoReflection } from '../src/reflection/settle.js';
import { nextTask, releaseTask, stopSession } from '../src/reflection/tasks.js';
import { recallFeedback } from '../src/recall/recall.js';
import { setSettings } from '../src/settings/settings.js';
import { markWrong } from '../src/wrong/wrong.js';

let v: ReflectVault;
beforeEach(() => { v = reflectVault(); });
afterEach(() => v.close());

type Task = NonNullable<ReturnType<typeof nextTask>['task']>;
const next = (sessionId?: string) => nextTask(v.ctx, sessionId ? { sessionId } : {});
const answer = (t: Task, ids: string[]) => answerTask(v.ctx, { taskId: t.id, answer: ids.length ? { type: 'matches', ids } : { type: 'nothing' } });
const release = (t: Task) => releaseTask(v.ctx, { taskId: t.id, why: 'user_active' });
const lesson = (title: string, body = 'advice') => { v.pass(60_000); return v.mem(title, { kind: 'lesson', body }); };
/** Tasks a minute apart, too unlike each other for reflection to have something to ask. */
let n = 0;
const word = (i: number) => String.fromCharCode(...[0, 1, 2, 3].map((p) => 97 + ((i * 7 + p * 11 + Math.floor(i / 26) * (p + 3)) % 26)));
const done = (count: number, say = (i: number) => `${word(i)}q ${word(i + 300)}z`) => Array.from({ length: count }, () => { v.pass(60_000); return v.exp(say(n += 1), 'success'); });
const rows = () => v.db.prepare('SELECT lesson_id, task_id, belongs, by FROM task_matches').all() as Array<{ lesson_id: string; task_id: string; belongs: number; by: string }>;
const match = () => { const { task } = next(); expect(task?.finder).toBe('same_kind'); return task!; };
const madeUp = new Set<string>([...DECOYS.lesson, ...DECOYS.task]);
/** The choices that are memories, and the one among few that is not. */
const cs = (t: Task) => t.memories.slice(1).filter((m) => !madeUp.has(m.title)).map((m) => m.id);
const decoyOf = (t: Task) => t.memories.find((m) => madeUp.has(m.title))?.id;

test('a new lesson is held against 20 tasks at a time, until all are judged once', () => {
  const tasks = done(45);
  const id = lesson('look before you leap');
  const sizes: number[] = [];
  for (let t = next().task; t; t = next().task) {
    expect([t.finder, t.question, t.accepts]).toEqual(['same_kind', MATCH_QUESTIONS.lesson, ['nothing', 'matches']]);
    expect(t.memories[0]).toEqual({ id: 's', kind: 'lesson', title: 'look before you leap', body: 'advice' });
    expect(t.memories.slice(1).map((m) => m.id)).toEqual(t.memories.slice(1).map((_, i) => `c${i + 1}`));
    expect(decoyOf(t) !== undefined).toBe(cs(t).length < 10);
    sizes.push(cs(t).length);
    expect(answer(t, sizes.length === 1 ? ['c2', 'c5'] : [])).toEqual({ stored: sizes.length === 1 ? 'matched' : 'nothing' });
  }
  expect(sizes).toEqual([20, 20, 5]);
  expect(new Set(rows().map((r) => r.task_id))).toEqual(new Set(tasks));
  expect(rows().filter((r) => r.belongs).every((r) => r.lesson_id === id && r.by === 'model')).toBe(true);
  expect(rows().filter((r) => r.belongs)).toHaveLength(2);
  expect(overview(v.db).items[0].waiting).toBe(0);
});

test('a new task is held against the lessons in use, and only the 200 newest tasks are asked about', () => {
  for (let i = 0; i < 23; i += 1) lesson(`${word(i)}x`);
  const [task] = done(1);
  const t = match();
  expect(t.question).toBe(MATCH_QUESTIONS.task);
  expect([t.memories[0].kind, cs(t).length]).toEqual(['episode', 20]);
  answer(t, ['c1']);
  expect(rows().every((r) => r.task_id === task)).toBe(true);
  expect(cs(match())).toHaveLength(3);
  v.close();

  v = reflectVault();
  const all = done(205);
  lesson('one');
  v.ctx.db.exec('BEGIN'); setSettings(v.ctx, { values: { 'proof.perDay': 200 } }); v.ctx.db.exec('COMMIT');
  for (let x = next().task; x; x = next().task) answer(x, []);
  expect(new Set(rows().map((r) => r.task_id))).toEqual(new Set(all.slice(5)));
});

test('nothing sent tells how a task ended, when it was, or which it is', () => {
  const tasks = done(20, (i) => `${word(i)}q ${word(i + 300)}z\n${`${word(i + 500)}w `.repeat(150)}`);
  const id = lesson('look before you leap');
  const members = nextMatch(v.ctx)!.members;
  const t = match();
  const sent = JSON.stringify(t.memories);
  expect(sent).not.toMatch(/outcome|approach|success|2026/);
  for (const real of [id, ...tasks]) expect(sent).not.toContain(real);
  for (const m of t.memories.slice(1)) expect(m.title.length + m.body.length).toBeLessThanOrEqual(300);
  const order = members.slice(1).map((m) => tasks.indexOf(m.id));
  expect([...order].sort((a, b) => a - b)).toEqual(tasks.map((_, i) => i));
  expect(order).not.toEqual(tasks.map((_, i) => i));
  expect(order).not.toEqual(tasks.map((_, i) => 19 - i));
});

test('an answer about each choice goes to that very task', () => {
  const tasks = done(12);
  lesson('look before you leap');
  const members = nextMatch(v.ctx)!.members;
  answer(match(), ['c3', 'c7']);
  expect(new Set(rows().filter((r) => r.belongs).map((r) => r.task_id))).toEqual(new Set([members[3].id, members[7].id]));
  expect(rows()).toHaveLength(tasks.length);
});

test('ids never offered, the subject itself, or all of ten: refused, and nothing is stored', () => {
  done(10);
  const id = lesson('look before you leap');
  for (const wrong of [() => ['c1', 'c11'], () => ['s'], () => [id], (t: Task) => cs(t)]) {
    v.pass(8 * DAY);
    const t = match();
    expect(answer(t, wrong(t))).toMatchObject({ stored: 'refused', why: expect.any(String) });
  }
  expect(rows()).toEqual([]);
  v.pass(8 * DAY);
  expect(answer(match(), ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9']).stored).toBe('matched');
});

test('a judge that says yes to everything is found out among few choices, too', () => {
  for (let i = 0; i < 5; i += 1) lesson(`${word(i)}x`);
  done(8);
  for (let i = 0; i < 40; i += 1) {
    const { task } = next();
    if (!task) break;
    expect(answer(task, task.memories.slice(1).map((m) => m.id)).stored).toBe('refused');
  }
  expect(rows()).toEqual([]);
  v.close();
  v = reflectVault();
  lesson('one');
  done(15);
  for (let i = 0; i < 40; i += 1) { const { task } = next(); if (!task) break; answer(task, task.memories.slice(1).map((m) => m.id)); }
  expect(rows()).toEqual([]);
});

test('all of nine may belong', () => {
  done(9);
  lesson('look before you leap');
  const t = match();
  expect(answer(t, cs(t)).stored).toBe('matched');
});

test('what the user decided stays, also when it was decided while the model thought', () => {
  const [a, b, c] = done(3);
  const id = lesson('look before you leap');
  setMatch(v.ctx, { lessonId: id, taskId: a, belongs: false });
  const members = nextMatch(v.ctx)!.members;
  const t = match();
  expect(cs(t)).toHaveLength(2);
  setMatch(v.ctx, { lessonId: id, taskId: b, belongs: false });
  answer(t, cs(t));
  expect(members.slice(1).map((m) => m.id).filter((x) => x !== 'decoy').sort()).toEqual([b, c].sort());
  expect(rows().sort((x, y) => (x.task_id < y.task_id ? -1 : 1)).map((r) => [r.task_id, r.belongs, r.by])).toEqual([[a, 0, 'user'], [b, 0, 'user'], [c, 1, 'model']]);
});

test('a task given back or out of time is asked about again; after three tries in vain it rests', () => {
  done(3);
  lesson('look before you leap');
  release(match());
  match();
  v.pass(16 * 60_000);
  release(match());
  // The other way round is another question.
  const { task } = next();
  expect([task?.memories[0].kind, task && cs(task).length]).toEqual(['episode', 1]);
  release(task!);
  v.pass(8 * DAY);
  expect(cs(match())).toHaveLength(3);
});

test('a text changed or a memory deleted meanwhile is not judged by its old words', () => {
  const [a, b] = done(2);
  const id = lesson('look before you leap');
  const t = match();
  v.db.prepare('DELETE FROM memories WHERE id = ?').run(a);
  answer(t, cs(t));
  expect(rows().map((r) => r.task_id)).toEqual([b]);
  done(1);
  const again = match();
  reviseMemory(v.ctx, { id, body: 'other advice', reason: 'x', actor: 'user' });
  expect(answer(again, cs(again))).toEqual({ stored: 'nothing' });
  expect(rows()).toHaveLength(1);
  expect(cs(match())).toHaveLength(1);
});

test('finding and proving have a limit each, and take turns', () => {
  for (let i = 0; i < 6; i += 1) v.associate(v.mem(`left ${i}`), v.mem(`right ${i}`), 0.9 - i / 100);
  done(4);
  for (let i = 0; i < 6; i += 1) lesson(`${word(i)}x`);
  const finders = (most: number) => { const f: string[] = []; for (let i = 0; i < most; i += 1) { const t = next().task; if (!t) break; f.push(t.finder === 'same_kind' ? 'match' : 'look'); answer(t, []); } return f; };
  expect(finders(4)).toEqual(['look', 'match', 'look', 'match']);
  setSettings(v.ctx, { values: { 'reflection.perDay': 2 } });
  expect(finders(1)).toEqual(['match']);
  setSettings(v.ctx, { values: { 'reflection.perDay': 10, 'proof.perDay': 3 } });
  expect(finders(9).every((f) => f === 'look')).toBe(true);
  setSettings(v.ctx, { values: { 'reflection.perDay': 1 } });
  expect(next()).toMatchObject({ task: null, reason: 'limit' });
});

test('none for a client that does not know the question, when switched off, or after the user stopped the session', () => {
  done(3);
  lesson('look before you leap');
  v.ctx.clientProtocol = '1.6.0';
  expect(next()).toMatchObject({ task: null, reason: 'nothing' });
  v.ctx.clientProtocol = '1.7.0';
  setSettings(v.ctx, { values: { 'proof.enabled': false } });
  expect(next().task).toBeNull();
  setSettings(v.ctx, { values: { 'proof.enabled': true } });
  const { sessionId } = match();
  stopSession(v.ctx);
  expect(next(sessionId)).toMatchObject({ task: null, reason: 'stopped' });
});

test('what is held back or called wrong is not asked about, and the task a lesson came from is settled', () => {
  const [a, b, c] = done(3);
  const id = lesson('look before you leap');
  v.link(id, a, 'learned_from');
  markWrong(v.ctx, { id: b, archive: true });
  expect(nextMatch(v.ctx)!.members.map((m) => m.id).filter((x) => x !== 'decoy')).toEqual([id, c]);
});

test('it is no news and nothing to undo, but what the counts then say is acted on', () => {
  const before = done(4);
  const id = lesson('look before you leap');
  for (let i = 0; i < 3; i += 1) recallFeedback(v.ctx, { memoryIds: [id], helpful: true });
  expect(isProven(v.db, id)).toBe(true);
  const since = Array.from({ length: 12 }, () => { v.pass(60_000); return v.exp(`${word(n += 1)}q ${word(n + 300)}z`, 'failure'); });
  let session = '';
  for (let i = 0; i < 30; i += 1) {
    const t = next().task;
    if (!t) break;
    if (t.finder === 'same_kind') { session = t.sessionId; const ids = cs(t); answer(t, ids.length < 10 ? ids : ids.slice(1)); } else answer(t, []);
  }
  expect(rows().length).toBe(before.length + since.length);
  expect(isProven(v.db, id)).toBe(false);
  const types = catchUp(v.ctx, {}).sections.flatMap((s) => s.items.map((i) => i.type));
  expect(types).toContain('lesson_no_help');
  expect(types.filter((t) => t.startsWith('reflected'))).toEqual([]);
  expect(undoReflection(v.ctx, { sessionId: session })).toEqual({ undone: 0, kept: [] });
  expect(rows()).toHaveLength(16);
});

test('500 lessons and 10,000 tasks: choosing a question takes at most 100 ms', () => {
  v.db.exec('BEGIN');
  const mem = v.db.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, created_at, updated_at, app_id) VALUES(?, ?, ?, ?, '[]', 'active', 'model', 'untrusted', 0.4, ?, ?, 'vy')`);
  const exp = v.db.prepare("INSERT INTO experiences(memory_id, situation, outcome, data_json) VALUES(?, ?, 'success', '{}')");
  const make = (id: string, kind: string, i: number) => { v.pass(60_000); mem.run(id, kind, `${word(i)}x ${word(i + 90)}y`, 'some advice '.repeat(40), v.iso(), v.iso()); return id; };
  const ids = Array.from({ length: 500 }, (_, i) => make(`L${i}`, 'lesson', i));
  const tasks = Array.from({ length: 10_000 }, (_, i) => { const id = make(`T${i}`, 'episode', i); exp.run(id, 'some task '.repeat(40)); return id; });
  const put = v.db.prepare("INSERT INTO task_matches VALUES(?, ?, 0, 'model', ?)");
  for (const l of ids) for (const t of tasks.slice(-170)) put.run(l, t, v.iso());
  v.db.exec('COMMIT');
  const took = [0, 0, 0].map(() => { const s = performance.now(); expect(nextMatch(v.ctx)!.members).toHaveLength(21); return performance.now() - s; });
  console.log(`next match: ${took.map((t) => t.toFixed(0)).join(', ')} ms`);
  expect(Math.min(...took)).toBeLessThan(100);
});
