import { test, expect, beforeEach, afterEach } from 'vitest';
import { harness } from './rpcHarness.js';
import { vaultCtx, catchErr } from './memHarness.js';
import { writeMemory, getMemory, archiveMemory, memoryHistory, reviseMemory } from '../src/memory/memories.js';
import { listLinks } from '../src/memory/links.js';
import { recallFeedback } from '../src/recall/recall.js';
import { correctExperience, experienceHandlers, writeExperience } from '../src/learning/experiences.js';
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

const takeaway = { title: 'Rebuild after a schema change', body: 'The native cache goes stale until a clean rebuild.' };
const base = { situation: 'Tests fail after the schema change', approach: 'Read the log, then rebuilt.', outcome: 'success' as const };
const record = (over: any = {}) => writeExperience(ctx, { ...base, ...over });
const count = (table: string) => (ctx.db.prepare(`SELECT count(*) AS c FROM ${table}`).get() as { c: number }).c;
const lessons = () => (ctx.db.prepare("SELECT count(*) AS c FROM memories WHERE kind = 'lesson'").get() as { c: number }).c;
const net = (id: string) => getMemory(ctx, { id }).lesson!.net;
const taughtBy = (id: string) => listLinks(ctx, { memoryId: id }).items.filter((l) => l.type === 'learned_from' && l.direction === 'out').map((l) => l.to);

test('an experience is stored as an episode with its fields', () => {
  const first = 'x'.repeat(350);
  const fields = {
    situation: `${first}\nsecond line`, approach: 'Tried two things.',
    failed: [{ tried: 'restart', why: 'cache survived' }, { tried: 'reinstall', why: 'same cache' }],
    worked: 'Clean rebuild.', outcome: 'partial' as const
  };
  const { memory, lesson } = writeExperience(ctx, { ...fields, tags: ['build'] });
  expect(memory).toMatchObject({ kind: 'episode', title: first.slice(0, 300), tags: ['build'], origin: 'model', trust: 'untrusted' });
  expect(memory.body).toBe([
    `Situation:\n${first}\nsecond line`, 'Approach:\nTried two things.',
    'What failed:\n- restart — cache survived\n- reinstall — same cache', 'What worked:\nClean rebuild.', 'Outcome:\npartial'
  ].join('\n\n'));
  expect(lesson).toBeNull();
  expect(getMemory(ctx, { id: memory.id }).experience).toEqual(fields);
  expect(record().memory.body).toBe('Situation:\nTests fail after the schema change\n\nApproach:\nRead the log, then rebuilt.\n\nOutcome:\nsuccess');
});

test('a takeaway becomes an untrusted lesson linked learned_from the episode', () => {
  const { memory, lesson } = record({ takeaway });
  expect(lesson!.reinforced).toBe(false);
  expect(lesson!.memory).toMatchObject({ kind: 'lesson', ...takeaway, origin: 'model', trust: 'untrusted' });
  expect(taughtBy(lesson!.memory.id)).toEqual([memory.id]);
});

test('the same takeaway again reinforces the lesson instead of duplicating it', () => {
  const first = record({ takeaway }).lesson!.memory;
  const again = record({ situation: 'Another failure', takeaway });
  expect(lessons()).toBe(1);
  expect(again.lesson).toMatchObject({ reinforced: true, memory: { id: first.id } });
  const m = getMemory(ctx, { id: first.id });
  expect(m).toMatchObject({ helpfulCount: 0, confidence: first.confidence, lesson: { net: 1, reinforced: 1 } });
  expect(taughtBy(first.id)).toContain(again.memory.id);
});

test('a lesson is reinforced at most once a day', () => {
  const id = record({ takeaway }).lesson!.memory.id;
  record({ takeaway });
  const second = record({ takeaway });
  expect(second.lesson!.memory.id).toBe(id);
  expect(taughtBy(id)).toHaveLength(3);
  expect(net(id)).toBe(1);
  clock += DAY;
  record({ takeaway });
  expect(net(id)).toBe(2);
});

test('a near match that is not an active lesson is not reinforced', () => {
  writeMemory(ctx, { kind: 'knowledge', ...takeaway, origin: 'model', trust: 'untrusted' });
  const first = record({ takeaway }).lesson!;
  expect(first.reinforced).toBe(false);
  archiveMemory(ctx, { id: first.memory.id });
  const second = record({ takeaway }).lesson!;
  expect(second.reinforced).toBe(false);
  expect(second.memory.id).not.toBe(first.memory.id);
});

test("the situation's embedding never matches the takeaway", () => {
  const embedding = { modelId: 'm', vector: [1, 0, 0] };
  const one = record({ embedding, takeaway: { ...takeaway, embedding: { modelId: 'm', vector: [0, 1, 0] } } });
  const two = record({ embedding, takeaway: { title: 'Pin the compiler', body: 'Minor versions differ.', embedding: { modelId: 'm', vector: [0, 0, 1] } } });
  expect(two.lesson!.reinforced).toBe(false);
  expect(two.lesson!.memory.id).not.toBe(one.lesson!.memory.id);
  // A takeaway without a vector is not lent the situation's either.
  expect(record({ embedding: { modelId: 'm', vector: [0, 0, 1] }, takeaway: { title: 'Ask for logs', body: 'Users forget them.' } }).lesson!.reinforced).toBe(false);
});

test('a secret in failed.why or in the takeaway refuses everything', () => {
  record({ takeaway });
  const before = ['memories', 'links', 'events', 'experiences'].map(count);
  const secret = `token ghp_${'a1B2'.repeat(9)}`;
  for (const over of [{ failed: [{ tried: 'login', why: secret }] }, { takeaway: { title: 'Log in', body: secret } }, { takeaway: { ...takeaway, body: `${takeaway.body} ${secret}` } }]) {
    expect(catchErr(() => record(over)).data?.type ?? 'no secret error').not.toBe('no secret error');
  }
  expect(['memories', 'links', 'events', 'experiences'].map(count)).toEqual(before);
});

test('over-long fields are refused', async () => {
  const h = harness(experienceHandlers());
  const call = (over: any) => h.callErr('memory.writeExperience', { ...base, ...over });
  expect((await call({ situation: 'x'.repeat(2001) })).code).toBe(-32602);
  expect((await call({ situation: ' \n ' })).code).toBe(-32602);
  expect((await call({ approach: 'x'.repeat(4001) })).code).toBe(-32602);
  expect((await call({ failed: Array(11).fill({ tried: 'a', why: 'b' }) })).code).toBe(-32602);
  expect((await call({ takeaway: { title: 't', body: 'x'.repeat(2001) } })).code).toBe(-32602);
  expect((await h.call('memory.writeExperience', base)).memory.kind).toBe('episode');
  h.close();
});

test('user experiences are trusted, model ones never', () => {
  const user = record({ origin: 'user', takeaway });
  expect(user.memory).toMatchObject({ origin: 'user', trust: 'trusted' });
  expect(user.lesson!.memory).toMatchObject({ origin: 'user', trust: 'trusted' });
  expect(record({ origin: 'model', trust: 'trusted' }).memory.trust).toBe('untrusted');
});

test('revising the body drops the experience fields', () => {
  const { id } = record().memory;
  reviseMemory(ctx, { id, title: 'New title', actor: 'user', reason: 'x' });
  expect(getMemory(ctx, { id }).experience).toBeDefined();
  reviseMemory(ctx, { id, body: 'Rewritten.', actor: 'user', reason: 'x' });
  expect(getMemory(ctx, { id }).experience).toBeUndefined();
});

test('reinforcement can earn a lesson its place', () => {
  const { id } = record({ takeaway }).lesson!.memory;
  for (let i = 0; i < 3; i += 1) { clock += DAY; record({ takeaway }); }
  expect(getMemory(ctx, { id }).lesson).toMatchObject({ proven: true, net: 3 });
  recallFeedback(ctx, { memoryIds: [id], helpful: true });
  expect(net(id)).toBe(4);
});

test("the user's takeaway is never spent on a lesson they did not vouch for", () => {
  const model = record({ takeaway: { title: 'Tests', body: 'Always run the tests before pushing code' } }).lesson!.memory;
  const mine = { title: 'Tests', body: 'Never run the tests before pushing code' };
  const user = record({ origin: 'user', takeaway: mine }).lesson!;
  expect(user).toMatchObject({ reinforced: false, memory: { ...mine, trust: 'trusted' } });
  expect(net(model.id)).toBe(0);
  // Their own lesson, repeated, is still strengthened rather than duplicated.
  expect(record({ origin: 'user', takeaway: mine }).lesson).toMatchObject({ reinforced: true, memory: { id: user.memory.id } });
});

test('the user corrects how a task went: fields, text, count and history follow, and nothing else is lost', () => {
  const id = record({ outcome: 'success', slips: 3, failed: [{ tried: 'a', why: 'was meant to fail' }, { tried: 'b', why: 'typo' }], worked: 'c' }).memory.id;
  const { memory } = correctExperience(ctx, { id, outcome: 'failure', notFailed: [0] });
  expect(memory.experience).toEqual({ ...base, outcome: 'failure', slips: 2, failed: [{ tried: 'b', why: 'typo' }], worked: 'c' });
  expect(getMemory(ctx, { id }).damaged).toBeUndefined();
  expect(getMemory(ctx, { id })).toMatchObject({ experience: memory.experience, body: expect.not.stringContaining('was meant to fail') });
  expect(memory.body).toContain('Outcome:\nfailure');
  expect(memoryHistory(ctx, { id }).items[0]).toMatchObject({ actor: 'user', changes: { outcome: { from: 'success', to: 'failure' } } });
  expect(ctx.db.prepare('SELECT outcome FROM experiences WHERE memory_id = ?').get(id)).toEqual({ outcome: 'failure' });
  // The last one goes, too; saying the same again changes nothing.
  expect(correctExperience(ctx, { id, notFailed: [0] }).memory.experience).toMatchObject({ slips: 1 });
  const revisions = memoryHistory(ctx, { id }).items.length;
  correctExperience(ctx, { id, outcome: 'failure', notFailed: [5] });
  expect(memoryHistory(ctx, { id }).items).toHaveLength(revisions);
});

test('only a finished task can be corrected so', () => {
  const { memory } = writeMemory(ctx, { kind: 'knowledge', title: 'a', body: 'b', origin: 'user', trust: 'trusted' });
  expect(catchErr(() => correctExperience(ctx, { id: memory.id, outcome: 'failure' })).code).toBe(-32602);
});
