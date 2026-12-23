import { test, expect, beforeEach, afterEach } from 'vitest';
import { ERROR_CODES } from '@hypersynapse/protocol';
import { catchErr, vaultCtx } from './memHarness.js';
import { catchUp } from '../src/catchup/catchup.js';
import { runHousekeeping } from '../src/housekeeping/housekeeping.js';
import { writeExperience } from '../src/learning/experiences.js';
import { promoteWaiting } from '../src/learning/lessons.js';
import { isProven } from '../src/learning/state.js';
import { archiveMemory, confirmMemory, writeMemory } from '../src/memory/memories.js';
import { keepLesson, setMatch, settleProof } from '../src/proof/act.js';
import { proofOf } from '../src/proof/count.js';
import { recallFeedback } from '../src/recall/recall.js';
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
  ctx.now = () => new Date(clock += 1000);
});
afterEach(() => vault.close());

let n = 0;
const tasks = (count: number, bad: number) => Array.from({ length: count }, (_, i) => writeExperience(ctx, { situation: `Task ${n += 1}`, approach: '', outcome: i < bad ? 'failure' : 'success' }).memory.id);
const judged = (lesson: string, ids: string[]) => { for (const id of ids) ctx.db.prepare("INSERT INTO task_matches VALUES(?, ?, 1, 'model', ?)").run(lesson, id, ctx.now().toISOString()); };
const helpful = (id: string, times = 3) => { for (let i = 0; i < times; i += 1) recallFeedback(ctx, { memoryIds: [id], helpful: true }); };
const demotions = () => (ctx.db.prepare("SELECT data_json AS d FROM events WHERE type = 'lesson_demoted'").all() as Array<{ d: string }>).map((r) => JSON.parse(r.d).by);
const items = (section: string) => catchUp(ctx, {}).sections.find((s) => s.id === section)?.items.map((i) => [i.type, i.memoryIds[0]]) ?? [];
const doubtful = () => items('needs_you').filter(([t]) => t === 'lesson_doubtful').map(([, id]) => id);
/** A lesson with `before` and `since` tasks of its kind, each as [tasks, with trouble]. */
function lessonWith(before: [number, number], since: [number, number], proven = true): string {
  const old = tasks(...before);
  const id = writeMemory(ctx, { kind: 'lesson', title: `Lesson ${n += 1}`, body: '', origin: 'model', trust: 'untrusted' }).memory.id;
  if (proven) helpful(id);
  judged(id, [...old, ...tasks(...since)]);
  return id;
}

test('a proven lesson that does not help loses its place, once, and Catch up says so', () => {
  const id = lessonWith([4, 1], [10, 3]);
  expect(isProven(ctx.db, id)).toBe(true);
  settleProof(ctx, [id]);
  settleProof(ctx, [id]);
  expect(isProven(ctx.db, id)).toBe(false);
  expect(demotions()).toEqual(['proof']);
  expect(items('learned')).toContainEqual(['lesson_no_help', id]);
  expect(items('learned')).not.toContainEqual(['lesson_demoted', id]);
});

test('votes cannot bring it back while the counts say so, and can once they do not', () => {
  const id = lessonWith([4, 1], [10, 3]);
  settleProof(ctx, [id]);
  helpful(id, 4);
  expect(isProven(ctx.db, id)).toBe(false);
  expect(promoteWaiting(ctx)).toBe(0);
  const bad = proofOf(ctx.db, id).tasks.filter((t) => t.when === 'since' && t.trouble);
  for (const t of bad) setMatch(ctx, { lessonId: id, taskId: t.id, belongs: false });
  expect(proofOf(ctx.db, id).verdict).toBe('unclear');
  helpful(id, 1);
  expect(isProven(ctx.db, id)).toBe(true);
});

test('one that is kept back does not take the place of another in the queue', () => {
  setSettings(ctx, { values: { 'lessons.promotePerDay': 0 } });
  const stuck = lessonWith([4, 1], [10, 3], false);
  const good = lessonWith([0, 0], [0, 0], false);
  helpful(stuck, 6);
  helpful(good, 3);
  setSettings(ctx, { values: { 'lessons.promotePerDay': 1 } });
  expect(promoteWaiting(ctx)).toBe(1);
  expect([isProven(ctx.db, stuck), isProven(ctx.db, good)]).toEqual([false, true]);
});

test('the user taking a task out or in counts at once', () => {
  const id = lessonWith([4, 1], [9, 3]);
  const [more] = tasks(1, 1);
  settleProof(ctx, [id]);
  expect(isProven(ctx.db, id)).toBe(true);
  setMatch(ctx, { lessonId: id, taskId: more, belongs: true });
  expect(isProven(ctx.db, id)).toBe(false);
});

test('fewer troubles prove nothing by themselves', () => {
  const id = lessonWith([4, 3], [11, 1], false);
  settleProof(ctx, [id]);
  expect(proofOf(ctx.db, id).verdict).toBe('less');
  expect(isProven(ctx.db, id)).toBe(false);
});

test('a lesson of the user keeps its place and is asked about, until it is kept; then only after ten more tasks', () => {
  const id = lessonWith([4, 1], [10, 3], false);
  confirmMemory(ctx, { id });
  settleProof(ctx, [id]);
  expect(isProven(ctx.db, id)).toBe(true);
  expect(doubtful()).toEqual([id]);
  expect(keepLesson(ctx, { id })).toEqual({ ok: true });
  expect(doubtful()).toEqual([]);
  judged(id, tasks(9, 3));
  expect(doubtful()).toEqual([]);
  judged(id, tasks(1, 1));
  expect(doubtful()).toEqual([id]);
  archiveMemory(ctx, { id });
  expect(doubtful()).toEqual([]);
  expect(demotions()).toEqual([]);
});

test('only a lesson of the user can be kept', () => {
  const id = lessonWith([0, 0], [0, 0]);
  expect(catchErr(() => keepLesson(ctx, { id })).code).toBe(ERROR_CODES.INVALID_PARAMS);
});

test('housekeeping settles what the counts say', async () => {
  const id = lessonWith([4, 1], [10, 3]);
  setSettings(ctx, { values: { 'backup.enabled': false } });
  await runHousekeeping(ctx, new Date(clock + DAY));
  expect(isProven(ctx.db, id)).toBe(false);
  expect(demotions()).toEqual(['proof']);
});
