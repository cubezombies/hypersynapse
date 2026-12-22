import { test, expect, beforeEach, afterEach } from 'vitest';
import { vaultCtx } from './memHarness.js';
import { writeMemory, getMemory, confirmMemory, archiveMemory } from '../src/memory/memories.js';
import { recallFeedback } from '../src/recall/recall.js';
import { setSettings } from '../src/settings/settings.js';
import { runHousekeeping } from '../src/housekeeping/housekeeping.js';
import { demoteLesson } from '../src/learning/lessons.js';
import { isProven, provenLessons } from '../src/learning/state.js';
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

let n = 0;
const lesson = (over: any = {}) => writeMemory(ctx, { kind: 'lesson', title: `lesson ${++n}`, body: `learned ${n}`, origin: 'model', trust: 'untrusted', ...over }).memory.id;
/** '+' helpful, '-' unhelpful, in order. */
const feed = (id: string, marks: string) => { for (const c of marks) recallFeedback(ctx, { memoryIds: [id], helpful: c === '+' }); };
const proven = (id: string) => isProven(ctx.db, id);
const net = (id: string) => getMemory(ctx, { id }).lesson!.net;
const events = (type: string) => (ctx.db.prepare('SELECT memory_id, data_json FROM events WHERE type = ? ORDER BY id').all(type) as any[])
  .map((e) => ({ id: e.memory_id, ...JSON.parse(e.data_json) }));

test('a lesson is promoted at net 3 and records an event', () => {
  const id = lesson();
  feed(id, '++');
  expect(proven(id)).toBe(false);
  feed(id, '+');
  expect(proven(id)).toBe(true);
  expect(events('lesson_promoted')).toEqual([{ id, net: 3, by: 'feedback' }]);
  feed(id, '+');
  expect(events('lesson_promoted')).toHaveLength(1);
});

test('one unhelpful among helpfuls delays promotion', () => {
  const id = lesson();
  feed(id, '++-+');
  expect(net(id)).toBe(2);
  expect(proven(id)).toBe(false);
  feed(id, '+');
  expect(proven(id)).toBe(true);
});

test('two unhelpful in a row demote, and the count restarts', () => {
  const id = lesson();
  feed(id, '+++++');
  feed(id, '--');
  expect(proven(id)).toBe(false);
  expect(net(id)).toBe(0);
  expect(events('lesson_demoted')).toEqual([{ id, net: 3, by: 'feedback' }]);
  feed(id, '+');
  expect(proven(id)).toBe(false);
  feed(id, '++');
  expect(proven(id)).toBe(true);
});

test('a helpful in between resets the streak', () => {
  const id = lesson();
  feed(id, '++++-+-');
  expect(proven(id)).toBe(true);
});

test('at most promotePerDay promotions a day; the rest wait for housekeeping', async () => {
  setSettings(ctx, { values: { 'lessons.promotePerDay': 1, 'backup.enabled': false } });
  const [a, b] = [lesson(), lesson()];
  feed(a, '+++');
  feed(b, '+++');
  expect([proven(a), proven(b)]).toEqual([true, false]);
  clock += DAY;
  expect((await runHousekeeping(ctx, new Date(clock))).promoted).toBe(1);
  expect(proven(b)).toBe(true);
  expect(events('lesson_promoted').at(-1)).toEqual({ id: b, net: 3, by: 'housekeeping' });
});

test('promotePerDay 0 never promotes', async () => {
  setSettings(ctx, { values: { 'lessons.promotePerDay': 0, 'backup.enabled': false } });
  const id = lesson();
  feed(id, '+++++');
  await runHousekeeping(ctx, new Date(clock));
  expect(proven(id)).toBe(false);
});

test('the user can demote; a trusted lesson is refused', () => {
  const id = lesson();
  feed(id, '+++');
  demoteLesson(ctx, { id });
  expect(proven(id)).toBe(false);
  expect(net(id)).toBe(0);
  expect(events('lesson_demoted')).toEqual([{ id, net: 3, by: 'user' }]);
  expect(() => demoteLesson(ctx, { id })).toThrow(expect.objectContaining({ code: -32602 }));
  confirmMemory(ctx, { id });
  expect(proven(id)).toBe(true);
  feed(id, '---');
  expect(proven(id)).toBe(true);
  expect(events('lesson_demoted')).toHaveLength(1);
  expect(() => demoteLesson(ctx, { id })).toThrow(/archive it instead/);
  const other = writeMemory(ctx, { kind: 'knowledge', title: 'k', body: 'k', origin: 'user', trust: 'trusted' }).memory.id;
  expect(() => demoteLesson(ctx, { id: other })).toThrow(expect.objectContaining({ code: -32602 }));
});

test('proven lessons list trusted first, then the most helpful, and only active ones', () => {
  const [a, b, c, d] = [lesson(), lesson(), lesson(), lesson()];
  feed(a, '+++');
  feed(b, '+++++');
  feed(c, '++++');
  archiveMemory(ctx, { id: c });
  confirmMemory(ctx, { id: d });
  expect(provenLessons(ctx.db, 10)).toEqual([d, b, a]);
  expect(provenLessons(ctx.db, 2)).toEqual([d, b]);
  expect(proven(c)).toBe(false);
});

test('feedback steps come from settings', () => {
  setSettings(ctx, { values: { 'feedback.helpfulStep': 0.2, 'feedback.unhelpfulStep': 0.3 } });
  const id = lesson();
  feed(id, '+');
  expect(getMemory(ctx, { id }).confidence).toBeCloseTo(0.6, 10);
  feed(id, '-');
  expect(getMemory(ctx, { id }).confidence).toBeCloseTo(0.3, 10);
});

test('memory.get shows lesson state', () => {
  const id = lesson();
  expect(getMemory(ctx, { id }).lesson).toEqual({ proven: false, net: 0, unhelpfulStreak: 0, reinforced: 0 });
  feed(id, '++-');
  expect(getMemory(ctx, { id }).lesson).toEqual({ proven: false, net: 1, unhelpfulStreak: 1, reinforced: 0 });
  const k = writeMemory(ctx, { kind: 'knowledge', title: 'k', body: 'k', origin: 'user', trust: 'trusted' }).memory.id;
  expect(getMemory(ctx, { id: k }).lesson).toBeUndefined();
});

test('housekeeping does not promote a waiting lesson that is on an unhelpful streak', async () => {
  setSettings(ctx, { values: { 'backup.enabled': false, 'lessons.promotePerDay': 0 } });
  const [failing, good] = [lesson(), lesson()];
  feed(failing, '++++++--');
  feed(good, '++++-');
  setSettings(ctx, { values: { 'lessons.promotePerDay': 5 } });
  await runHousekeeping(ctx, new Date(clock));
  expect([proven(failing), proven(good)]).toEqual([false, true]);
});
