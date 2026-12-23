import { test, expect, beforeEach, afterEach } from 'vitest';
import { ERROR_CODES, METHODS } from '@hypersynapse/protocol';
import { catchErr, vaultCtx } from './memHarness.js';
import { catchUp } from '../src/catchup/catchup.js';
import { writeExperience } from '../src/learning/experiences.js';
import { isProven } from '../src/learning/state.js';
import { addLink } from '../src/memory/links.js';
import { archiveMemory, confirmMemory, getMemory, memoryHistory, removeMemory, reviseMemory, writeMemory } from '../src/memory/memories.js';
import { recall as recallFn } from '../src/recall/recall.js';
import { USABLE_SQL } from '../src/reflection/pool.js';
import { approveRule, listRules } from '../src/rules/rules.js';
import { markWrong, resolveWrong, undoWrong } from '../src/wrong/wrong.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import type { OpenVault } from '../src/store/db.js';

let vault: OpenVault;
let ctx: Ctx;
let clock: number;
beforeEach(() => {
  ({ vault, ctx } = vaultCtx());
  clock = Date.parse('2026-06-01T10:00:00.000Z');
  ctx.now = () => new Date(clock += 1000);
});
afterEach(() => vault.close());

type Link = { to: string; type: any };
const w = (title: string, links: Link[] = [], over: any = {}) => writeMemory(ctx, { kind: 'knowledge', title, body: 'zebra', origin: 'model', trust: 'untrusted', links, ...over }).memory.id;
const from = (id: string, type = 'learned_from'): Link[] => [{ to: id, type }];
const recalled = () => { const r = recallFn(ctx, { query: 'zebra', tokenBudget: 100_000, limit: 50 }); return [...r.rules, ...r.lessons, ...r.memories].map((m) => m.id); };
const wrongItems = () => catchUp(ctx, {}).sections.find((s) => s.id === 'needs_you')?.items.filter((i) => i.type === 'built_on_wrong').map((i) => i.memoryIds) ?? [];
const events = (type: string) => ctx.db.prepare('SELECT memory_id AS id FROM events WHERE type = ?').all(type) as Array<{ id: string }>;
const correct = (id: string, body = 'zebra, corrected') => markWrong(ctx, { id, body });

test('what was learned from a wrong memory, through any number of steps, is held back and waits for the user', () => {
  const fact = w('fact');
  const lesson = w('lesson', from(fact), { kind: 'lesson' });
  const rule = w('rule', from(lesson, 'derived_from'), { kind: 'rule' });
  const other = w('other');
  expect(recalled()).toEqual(expect.arrayContaining([fact, lesson, other]));
  expect(correct(fact)).toEqual({ held: 2, listed: 0 });
  expect(recalled().sort()).toEqual([fact, other].sort());
  expect(wrongItems()).toEqual(expect.arrayContaining([[lesson, fact], [rule, fact]]));
  // Once, as built on something wrong, and not again as a proposal.
  expect(catchUp(ctx, {}).sections.find((s) => s.id === 'needs_you')).toMatchObject({ total: 2 });
  expect(listRules(ctx, {}).items[0]).toMatchObject({ id: rule, heldBack: true });
  const usable = (ctx.db.prepare(`SELECT m.id FROM memories m WHERE ${USABLE_SQL}`).all() as Array<{ id: string }>).map((m) => m.id);
  expect(usable.sort()).toEqual([fact, other].sort());
  expect(getMemory(ctx, { id: fact })).toMatchObject({ body: 'zebra, corrected', wrong: { held: 2, listed: 0 } });
  expect(getMemory(ctx, { id: lesson })).toMatchObject({ heldBack: true });
  expect(memoryHistory(ctx, { id: fact }).items[0]).toMatchObject({ actor: 'user', changes: { body: { from: 'zebra', to: 'zebra, corrected' } } });
});

test('a proven lesson that is held is not among the lessons, and nothing is brought along by a link to it', () => {
  const fact = w('fact');
  const lesson = w('nothing alike', from(fact), { kind: 'lesson', body: 'x' });
  ctx.db.prepare('INSERT INTO lesson_state(memory_id, proven, net) VALUES(?, 1, 5) ON CONFLICT(memory_id) DO UPDATE SET proven = 1').run(lesson);
  expect(isProven(ctx.db, lesson)).toBe(true);
  expect(recalled()).toContain(lesson);
  correct(fact);
  expect(recalled()).not.toContain(lesson);
});

test('what the user confirmed stays in use, and is listed', () => {
  const fact = w('fact');
  const lesson = w('lesson', from(fact), { kind: 'lesson' });
  confirmMemory(ctx, { id: lesson });
  expect(markWrong(ctx, { id: fact, archive: true })).toEqual({ held: 0, listed: 1 });
  expect(recalled()).toEqual([lesson]);
  expect(wrongItems()).toEqual([[lesson, fact]]);
});

test('a circle of links ends', () => {
  const [a, b, c] = [w('a'), w('b'), w('c')];
  addLink(ctx, { from: b, to: a, type: 'derived_from' });
  addLink(ctx, { from: c, to: b, type: 'derived_from' });
  addLink(ctx, { from: a, to: c, type: 'learned_from' });
  expect(correct(a)).toEqual({ held: 2, listed: 0 });
  expect(recalled()).toEqual([a]);
  expect(undoWrong(ctx, { id: a })).toEqual({ released: 2, restored: true });
  expect(recalled()).toHaveLength(3);
});

test('a thousand memories learned from it take under a second, and undo gives them all back', () => {
  const root = w('root');
  let last = root;
  for (let i = 0; i < 1000; i += 1) { const id = w(`n${i}`, from(i % 2 ? last : root)); if (i % 2) last = id; }
  const began = performance.now();
  expect(correct(root)).toEqual({ held: 1000, listed: 0 });
  expect(performance.now() - began).toBeLessThan(1000);
  expect(wrongItems()).toHaveLength(50);
  expect(undoWrong(ctx, { id: root })).toEqual({ released: 1000, restored: true });
  expect(ctx.db.prepare('SELECT count(*) AS n FROM held').get()).toEqual({ n: 0 });
});

test('an ordinary edit holds nothing back', () => {
  const fact = w('fact');
  const lesson = w('lesson', from(fact), { kind: 'lesson' });
  reviseMemory(ctx, { id: fact, body: 'zebra two', reason: 'clearer', actor: 'user' });
  expect(recalled()).toContain(lesson);
  expect(getMemory(ctx, { id: fact }).wrong).toBeUndefined();
});

test('with two wrong causes, settling one keeps the hold of the other', () => {
  const [a, b] = [w('a'), w('b')];
  const lesson = w('lesson', [...from(a), ...from(b)], { kind: 'lesson' });
  correct(a);
  correct(b);
  resolveWrong(ctx, { id: lesson, causeId: a, keep: true });
  expect(recalled()).not.toContain(lesson);
  expect(wrongItems()).toEqual([[lesson, b]]);
  undoWrong(ctx, { id: b });
  expect(recalled()).toContain(lesson);
  correct(a, 'zebra once more');
  correct(b, 'zebra once more');
  undoWrong(ctx, { id: a });
  expect(recalled()).not.toContain(lesson);
  expect(resolveWrong(ctx, { id: lesson, keep: true })).toEqual({ ok: true });
  expect(recalled()).toContain(lesson);
  expect(catchErr(() => resolveWrong(ctx, { id: lesson, keep: true })).code).toBe(ERROR_CODES.NOT_FOUND);
});

test('undo puts back the text or the status, unless the user has changed it since', () => {
  const [a, b, c] = [w('a'), w('b'), w('c')];
  const lesson = w('lesson', from(c), { kind: 'lesson' });
  markWrong(ctx, { id: a, title: 'A', body: 'zebra a' });
  correct(a, 'zebra a, again');
  undoWrong(ctx, { id: a });
  expect(getMemory(ctx, { id: a })).toMatchObject({ title: 'a', body: 'zebra' });
  expect(catchErr(() => undoWrong(ctx, { id: a })).code).toBe(ERROR_CODES.NOT_FOUND);
  markWrong(ctx, { id: b, archive: true });
  expect(getMemory(ctx, { id: b }).status).toBe('archived');
  expect(undoWrong(ctx, { id: b })).toEqual({ released: 0, restored: true });
  expect(getMemory(ctx, { id: b }).status).toBe('active');
  correct(c);
  reviseMemory(ctx, { id: c, body: 'zebra, mine', reason: 'better', actor: 'user' });
  expect(undoWrong(ctx, { id: c })).toEqual({ released: 1, restored: false });
  expect(getMemory(ctx, { id: c }).body).toBe('zebra, mine');
  expect(recalled()).toContain(lesson);
});

test('undo gives an experience its fields back', () => {
  const { memory } = writeExperience(ctx, { situation: 'zebra task', approach: 'x', outcome: 'failure' });
  const before = getMemory(ctx, { id: memory.id }).experience;
  correct(memory.id);
  expect(getMemory(ctx, { id: memory.id }).experience).toBeUndefined();
  undoWrong(ctx, { id: memory.id });
  expect(getMemory(ctx, { id: memory.id }).experience).toEqual(before);
});

test('the user archives, confirms or approves what was held: it no longer waits', () => {
  const fact = w('fact');
  const [a, b] = [w('a', from(fact), { kind: 'lesson' }), w('b', from(fact), { kind: 'lesson' })];
  const rule = w('rule', from(fact), { kind: 'rule' });
  const c = w('c', from(fact));
  correct(fact);
  resolveWrong(ctx, { id: a, keep: false });
  expect(getMemory(ctx, { id: a }).status).toBe('archived');
  confirmMemory(ctx, { id: b });
  approveRule(ctx, { id: rule });
  archiveMemory(ctx, { id: c });
  expect(wrongItems()).toEqual([]);
  expect(recalled().sort()).toEqual([b, fact, rule].sort());
});

test('everyone looking at the vault hears of each step once', () => {
  const fact = w('fact');
  const lesson = w('lesson', from(fact), { kind: 'lesson' });
  correct(fact);
  expect(events('wrong_marked')).toEqual([{ id: fact }]);
  resolveWrong(ctx, { id: lesson, keep: true });
  expect(events('wrong_resolved')).toEqual([{ id: lesson }]);
  undoWrong(ctx, { id: fact });
  expect(events('wrong_undone')).toEqual([{ id: fact }]);
});

test('it takes either new text or archiving, and the new text must be new', () => {
  const id = w('fact');
  const ok = (p: object) => METHODS['wrong.mark'].params.safeParse({ id, ...p }).success;
  expect([ok({}), ok({ body: 'x', archive: true }), ok({ body: 'x' }), ok({ title: 'x' }), ok({ archive: true })]).toEqual([false, false, true, true, true]);
  expect(catchErr(() => markWrong(ctx, { id, body: 'zebra' })).code).toBe(ERROR_CODES.INVALID_PARAMS);
  markWrong(ctx, { id, archive: true });
  expect(catchErr(() => markWrong(ctx, { id, archive: true })).code).toBe(ERROR_CODES.INVALID_PARAMS);
});

test('deleting what was wrong lets nothing back in: it waits for the user all the same', () => {
  const fact = w('fact');
  const lesson = w('lesson', from(fact), { kind: 'lesson' });
  markWrong(ctx, { id: fact, archive: true });
  removeMemory(ctx, fact);
  expect(recalled()).not.toContain(lesson);
  expect(wrongItems()).toEqual([[lesson]]);
  resolveWrong(ctx, { id: lesson, keep: true });
  expect(recalled()).toContain(lesson);
  expect(wrongItems()).toEqual([]);
});
