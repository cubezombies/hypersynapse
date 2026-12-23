import { test, expect, beforeEach, afterEach } from 'vitest';
import { ERROR_CODES } from '@hypersynapse/protocol';
import { catchErr, vaultCtx } from './memHarness.js';
import { writeExperience } from '../src/learning/experiences.js';
import { addLink } from '../src/memory/links.js';
import { archiveMemory, removeMemory, writeMemory } from '../src/memory/memories.js';
import { setMatch } from '../src/proof/act.js';
import { chance, overview, proofOf, verdict } from '../src/proof/count.js';
import { recall } from '../src/recall/recall.js';
import { setSettings } from '../src/settings/settings.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import type { OpenVault } from '../src/store/db.js';

const DAY = 86_400_000;
let vault: OpenVault;
let ctx: Ctx;
let clock: number;
beforeEach(() => {
  ({ vault, ctx } = vaultCtx());
  clock = Date.parse('2026-06-01T10:00:00.000Z');
  ctx.now = () => new Date(clock);
});
afterEach(() => vault.close());

const later = (days = 1) => { clock += days * DAY; };
let n = 0;
const task = (outcome: 'success' | 'partial' | 'failure' = 'success', over: any = {}) => writeExperience(ctx, { situation: `Task ${n += 1}`, approach: '', outcome, ...over });
const lessonOf = (tasks: string[] = [], over: any = {}) => writeMemory(ctx, { kind: 'lesson', title: `Lesson ${n += 1}`, body: 'b', origin: 'model', trust: 'untrusted', links: tasks.map((to) => ({ to, type: 'learned_from' as const })), ...over }).memory.id;
const judged = (lesson: string, ids: string[], belongs = 1) => { for (const id of ids) ctx.db.prepare("INSERT INTO task_matches VALUES(?, ?, ?, 'model', ?)").run(lesson, id, belongs, ctx.now().toISOString()); };
const many = (count: number, bad: number) => Array.from({ length: count }, (_, i) => task(i < bad ? 'failure' : 'success').memory.id);
const proof = (id: string) => proofOf(ctx.db, id);

test.each([
  [[4, 3], [11, 1], 0.033, 'less'],
  [[3, 2], [5, 1], 0.286, 'unclear'],
  [[2, 2], [9, 0], null, 'too_early'],
  [[3, 3], [4, 0], null, 'too_early'],
  [[4, 1], [10, 3], null, 'no_help'],
  [[5, 0], [12, 0], null, 'unclear'],
  [[3, 3], [5, 0], 0.018, 'less'],
  [[4, 1], [9, 3], null, 'unclear'],
  // Without trouble before, only clearly more trouble since speaks against it.
  [[5, 0], [12, 3], null, 'unclear'],
  [[3, 0], [100, 1], null, 'unclear'],
  [[3, 0], [10, 8], null, 'no_help']
] as const)('%j before and %j since', (b, s, p, says) => {
  const [before, since] = [{ tasks: b[0], trouble: b[1] }, { tasks: s[0], trouble: s[1] }];
  if (p !== null) expect(chance(before, since)).toBeCloseTo(p, 3);
  expect(verdict(before, since)).toBe(says);
});

test('large numbers do not break the sum', () => {
  const p = chance({ tasks: 5000, trouble: 2500 }, { tasks: 5000, trouble: 2400 });
  expect(p).toBeGreaterThan(0.01);
  expect(p).toBeLessThan(0.05);
  expect(chance({ tasks: 10, trouble: 5 }, { tasks: 10, trouble: 10 })).toBeCloseTo(1, 6);
});

test('tasks are counted before the lesson and since, without the one that taught it', () => {
  const old = many(4, 3);
  later();
  const { memory: taught, lesson } = task('failure', { takeaway: { title: 'Do it so', body: 'b' } });
  const id = lesson!.memory.id;
  later();
  const since = many(11, 1);
  const no = many(2, 2);
  judged(id, [...old, taught.id, ...since]);
  judged(id, no, 0);
  const p = proof(id);
  expect(p).toMatchObject({ lessonId: id, verdict: 'less', before: { tasks: 4, trouble: 3 }, since: { tasks: 11, trouble: 1 }, notGiven: { tasks: 0, trouble: 0 }, givenKnown: false, waiting: 0 });
  expect(p.tasks).toHaveLength(16);
  expect(p.tasks.filter((t) => t.when === 'taught').map((t) => t.id)).toEqual([taught.id]);
  expect(p.tasks[0].when).toBe('since');
  expect(p.tasks.at(-1)).toMatchObject({ when: 'before', given: null, by: 'model' });
});

test('the task that taught it is left out even when the clock says it came later, and even when nobody judged it', () => {
  const { memory: taught, lesson } = task('failure', { takeaway: { title: 'Do it so', body: 'b' } });
  const id = lesson!.memory.id;
  ctx.db.prepare('UPDATE memories SET created_at = ? WHERE id = ?').run(new Date(clock - 5 * DAY).toISOString(), id); // the clock was set back in between
  judged(id, [taught.id]);
  expect(proof(id)).toMatchObject({ before: { tasks: 0 }, since: { tasks: 0 }, tasks: [{ id: taught.id, when: 'taught' }] });
  ctx.db.exec('DELETE FROM task_matches');
  expect(proof(id).tasks.map((t) => t.when)).toEqual(['taught']);
});

test('a lesson made from several tasks leaves out only the newest of them, and later ones that taught it again count', () => {
  const [a] = many(1, 1); later();
  const [b] = many(1, 1); later();
  const id = lessonOf([b, a]); later();
  const [again] = many(1, 1);
  addLink(ctx, { from: id, to: again, type: 'learned_from' });
  judged(id, [a, b, again]);
  expect(Object.fromEntries(proof(id).tasks.map((t) => [t.id, t.when]))).toEqual({ [a]: 'before', [b]: 'taught', [again]: 'since' });
});

test('a task that is known not to have had the lesson stands apart; an unknown one counts as since', () => {
  const id = lessonOf([], { title: 'zebra' });
  later();
  const had = task('success', { recallIds: [recall(ctx, { query: 'zebra' }).recallId!] }).memory.id;
  setSettings(ctx, { values: { 'recall.limit': 1 } });
  const without = recall(ctx, { query: 'nothing' }).recallId!;
  const hadNot = task('failure', { recallIds: [without] }).memory.id;
  const unknown = task('partial').memory.id;
  judged(id, [had, hadNot, unknown]);
  const p = proof(id);
  expect(p).toMatchObject({ since: { tasks: 2, trouble: 1 }, notGiven: { tasks: 1, trouble: 1 }, givenKnown: true });
  expect(Object.fromEntries(p.tasks.map((t) => [t.id, t.given]))).toEqual({ [had]: true, [hadNot]: false, [unknown]: null });
});

test('what counts as trouble: failure, partly done, or something tried in vain', () => {
  const ids = [task('failure'), task('partial'), task('success', { failed: [{ tried: 'x', why: 'y' }, { tried: 'z', why: 'y' }] }), task('success', { failed: [] }), task('success')].map((t) => t.memory.id);
  const id = (later(), lessonOf());
  judged(id, ids);
  const p = proof(id);
  expect(p.before).toEqual({ tasks: 5, trouble: 3 });
  expect(p.tasks.find((t) => t.id === ids[2])).toMatchObject({ outcome: 'success', triedInVain: 2, trouble: true });
});

test('the user decides which tasks belong, and that is not judged over', () => {
  const ids = many(3, 3);
  const id = (later(), lessonOf());
  judged(id, ids.slice(0, 2));
  setMatch(ctx, { lessonId: id, taskId: ids[0], belongs: false });
  setMatch(ctx, { lessonId: id, taskId: ids[2], belongs: true });
  const p = proof(id);
  expect(p.before.tasks).toBe(2);
  expect(p.tasks.map((t) => [t.id, t.by]).sort()).toEqual([[ids[1], 'model'], [ids[2], 'user']].sort());
  const plain = writeMemory(ctx, { kind: 'episode', title: 'x', body: '', origin: 'model', trust: 'untrusted' }).memory.id;
  for (const bad of [{ lessonId: ids[0], taskId: ids[1] }, { lessonId: id, taskId: plain }]) expect(catchErr(() => setMatch(ctx, { ...bad, belongs: true })).code).toBe(ERROR_CODES.INVALID_PARAMS);
  expect(catchErr(() => proof(ids[0])).code).toBe(ERROR_CODES.INVALID_PARAMS);
});

test('an archived task still counts, a deleted one does not, and what is not judged yet is waiting', () => {
  const ids = many(4, 4);
  const id = (later(), lessonOf());
  judged(id, ids.slice(0, 3));
  archiveMemory(ctx, { id: ids[0] });
  removeMemory(ctx, ids[1]);
  expect(proof(id)).toMatchObject({ before: { tasks: 2, trouble: 2 }, waiting: 1 });
});

test('the overview has every active lesson, the counts, and what is missing', () => {
  expect(overview(ctx.db)).toEqual({ items: [], counts: { too_early: 0, less: 0, unclear: 0, no_help: 0 }, missing: ['tasks', 'reflection', 'lessons'] });
  const old = many(4, 3); later();
  const [a, b, c] = [lessonOf(), lessonOf([], { origin: 'user', trust: 'trusted' }), lessonOf()];
  archiveMemory(ctx, { id: c }); later();
  expect(overview(ctx.db).missing).toEqual(['reflection']);
  judged(a, [...old, ...many(11, 1)]);
  const o = overview(ctx.db);
  expect(o.counts).toEqual({ too_early: 1, less: 1, unclear: 0, no_help: 0 });
  expect(o.missing).toEqual([]);
  setSettings(ctx, { values: { 'proof.enabled': false } });
  expect(overview(ctx.db).missing).toEqual(['off']);
  setSettings(ctx, { values: { 'proof.enabled': true } });
  const { tasks: _tasks, ...rest } = proof(a);
  expect(o.items.find((i) => i.lessonId === a)).toEqual({ ...rest, title: expect.any(String), proven: false, trusted: false });
  expect(o.items.find((i) => i.lessonId === b)).toMatchObject({ verdict: 'too_early', proven: true, trusted: true, waiting: 15 });
});

test('tasks recorded while the clock ran ahead do not count against a lesson written after it was put right', () => {
  const old = many(4, 2);
  later(30);
  const ahead = many(11, 7);
  later(-30); later(0.1);
  const id = lessonOf([ahead[10]]);
  later();
  judged(id, [...old, ...ahead]);
  const p = proof(id);
  expect(p).toMatchObject({ verdict: 'too_early', before: { tasks: 4, trouble: 2 }, since: { tasks: 0, trouble: 0 } });
  expect(p.tasks.map((t) => t.when)).toEqual(['taught', 'before', 'before', 'before', 'before']);
  later(40);
  judged(id, many(5, 0));
  expect(proof(id).since.tasks).toBe(5);
});

test('500 lessons and 10,000 tasks: the overview takes at most 200 ms', () => {
  const { db } = ctx;
  const at = (i: number) => new Date(clock - (10_000 - i) * 3_600_000).toISOString();
  db.exec('BEGIN');
  const mem = db.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, created_at, updated_at, app_id) VALUES(?, ?, ?, 'b', '[]', 'active', 'model', 'untrusted', 0.4, ?, ?, 'vy')`);
  const exp = db.prepare('INSERT INTO experiences(memory_id, situation, outcome, data_json) VALUES(?, ?, ?, ?)');
  for (let i = 0; i < 10_000; i += 1) {
    mem.run(`T${i}`, 'episode', `Task ${i}`, at(i), at(i));
    const outcome = i % 3 ? 'success' : 'failure';
    exp.run(`T${i}`, `Task ${i}`, outcome, JSON.stringify({ situation: `Task ${i}`, approach: 'a'.repeat(500), outcome, failed: i % 7 ? [] : [{ tried: 'a', why: 'b' }] }));
  }
  const link = db.prepare("INSERT INTO links(id, from_id, to_id, type, created_at) VALUES(?, ?, ?, 'learned_from', ?)");
  const match = db.prepare("INSERT INTO task_matches VALUES(?, ?, ?, 'model', ?)");
  for (let l = 0; l < 500; l += 1) {
    const t = 2000 + l * 15;
    mem.run(`L${l}`, 'lesson', `Lesson ${l}`, at(t), at(t));
    link.run(`K${l}`, `L${l}`, `T${t}`, at(t));
    for (let i = 0; i < 400; i += 1) match.run(`L${l}`, `T${(t - 200 + i)}`, i % 10 ? 0 : 1, at(t));
  }
  db.exec('COMMIT');
  const took = [0, 0, 0].map(() => { const s = performance.now(); expect(overview(db).items).toHaveLength(500); return performance.now() - s; });
  console.log(`overview: ${took.map((t) => t.toFixed(0)).join(', ')} ms`);
  expect(Math.min(...took)).toBeLessThan(200);
  const s = performance.now();
  expect(proofOf(db, 'L10').before.tasks).toBeGreaterThan(10);
  const one = performance.now() - s;
  console.log(`one lesson: ${one.toFixed(0)} ms`);
  expect(one).toBeLessThan(100);
}, 60_000);
