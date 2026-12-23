import { test, expect, beforeEach, afterEach } from 'vitest';
import { ERROR_CODES } from '@hypersynapse/protocol';
import { catchErr, vaultCtx } from './memHarness.js';
import { explainRecall, setGiven } from '../src/answers/answers.js';
import { runHousekeeping } from '../src/housekeeping/housekeeping.js';
import { writeExperience } from '../src/learning/experiences.js';
import { addLink } from '../src/memory/links.js';
import { archiveMemory, removeMemory, reviseMemory, writeMemory } from '../src/memory/memories.js';
import { recall as recallFn, recallFeedback } from '../src/recall/recall.js';
import { learnTogether } from '../src/learning/associations.js';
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

const w = (title: string, over: any = {}) => writeMemory(ctx, { kind: 'knowledge', title, body: '', origin: 'user', trust: 'trusted', ...over }).memory.id;
const recall = (p: any) => recallFn(ctx, { tokenBudget: 2000, ...p });
const explain = (id: string) => explainRecall(ctx, { recallId: id }).items;
const count = (table: string) => (ctx.db.prepare(`SELECT count(*) AS c FROM ${table}`).get() as { c: number }).c;
const known = (id: string) => (ctx.db.prepare('SELECT recalls_known AS k FROM experiences WHERE memory_id = ?').get(id) as { k: number }).k;
const task = (over: any = {}) => writeExperience(ctx, { situation: 'Build the app', approach: 'Built it.', outcome: 'success', ...over }).memory.id;
const given = (id: string) => (ctx.db.prepare('SELECT lesson_id AS id FROM task_lessons WHERE task_id = ? ORDER BY lesson_id').all(id) as Array<{ id: string }>).map((r) => r.id);

test('an answer can be explained: rules, lessons and memories, each with how it was found', () => {
  const rule = w('Ask first', { kind: 'rule' });
  const always = w('Keep notes short', { kind: 'lesson' });
  const words = w('zebra crossing');
  const meaning = w('striped horse', { embedding: { modelId: 'm', vector: [1, 0] } });
  const both = w('zebra in the wild', { embedding: { modelId: 'm', vector: [1, 0.1] } });
  const along = w('traffic lights');
  learnTogether(ctx, [words, along], true);
  const r = recall({ query: 'zebra', queryEmbedding: [1, 0], modelId: 'm' });
  expect(r.recallId).toEqual(expect.any(String));
  const { at, items } = explainRecall(ctx, { recallId: r.recallId! });
  expect(at).toBe('2026-06-01T10:00:00.000Z');
  const found = Object.fromEntries(items.map((i) => [i.id, i]));
  expect(found[rule]).toEqual({ id: rule, role: 'rule', how: 'always', title: 'Ask first', kind: 'rule', status: 'active', changedSince: false });
  expect(found[always]).toMatchObject({ role: 'lesson', how: 'always' });
  expect(found[words]).toMatchObject({ role: 'memory', how: 'words' });
  expect(found[meaning]).toMatchObject({ how: 'meaning' });
  expect(found[both]).toMatchObject({ how: 'both' });
  expect(found[along]).toMatchObject({ how: 'with', via: words });
  expect(items.map((i) => i.id)).toEqual([...r.rules, ...r.lessons, ...r.memories].map((m) => m.id));
});

test('no word of the question or of a memory is kept in the record', () => {
  w('zebra crossing', { body: 'the secret garden' });
  recall({ query: 'zebra confidential' });
  const stored = JSON.stringify(ctx.db.prepare('SELECT * FROM answers').all());
  for (const word of ['zebra', 'confidential', 'crossing', 'secret', 'garden']) expect(stored).not.toContain(word);
});

test('a recall that finds nothing is a record without memories', () => {
  const { recallId } = recall({ query: 'nothing here' });
  expect(explain(recallId!)).toEqual([]);
});

test('a vault that is only read, or that keeps no records, gives no id', () => {
  ctx.readOnly = true;
  expect(recall({ query: 'x' }).recallId).toBeNull();
  ctx.readOnly = false;
  setSettings(ctx, { values: { 'answers.keepDays': 0 } });
  expect(recall({ query: 'x' }).recallId).toBeNull();
  expect(count('answers')).toBe(0);
});

test('the app can say which memories it really gave', () => {
  const a = w('zebra one');
  w('zebra two');
  const lesson = w('Look twice', { kind: 'lesson', origin: 'model', trust: 'untrusted' });
  const { recallId } = recall({ query: 'zebra' });
  expect(setGiven(ctx, { recallId: recallId!, memoryIds: [a, lesson, a, 'unknown'] })).toEqual({ ok: true });
  expect(explain(recallId!).map(({ id, role, how }) => ({ id, role, how }))).toEqual([{ id: a, role: 'memory', how: 'words' }, { id: lesson, role: 'lesson', how: 'app' }]);
  setGiven(ctx, { recallId: recallId!, memoryIds: [] });
  expect(explain(recallId!)).toEqual([]);
  expect(catchErr(() => setGiven(ctx, { recallId: 'gone', memoryIds: [] })).code).toBe(ERROR_CODES.NOT_FOUND);
  expect(catchErr(() => explainRecall(ctx, { recallId: 'gone' })).code).toBe(ERROR_CODES.NOT_FOUND);
});

test('what happened to a memory since is told: edited, archived or deleted', () => {
  const [edited, liked, archived, gone] = ['edited', 'liked', 'archived', 'gone'].map((t) => w(`zebra ${t}`));
  const { recallId } = recall({ query: 'zebra' });
  clock += 1000;
  reviseMemory(ctx, { id: edited, body: 'new text', reason: 'better', actor: 'user' });
  recallFeedback(ctx, { memoryIds: [liked], helpful: true });
  archiveMemory(ctx, { id: archived });
  removeMemory(ctx, gone);
  const now = Object.fromEntries(explain(recallId!).map((i) => [i.id, i]));
  expect(now[edited]).toMatchObject({ changedSince: true, status: 'active' });
  expect(now[liked]).toMatchObject({ changedSince: false });
  expect(now[archived]).toMatchObject({ changedSince: false, status: 'archived' });
  expect(now[gone]).toMatchObject({ title: null, kind: null, status: null, changedSince: false });
});

test('old records go in housekeeping, by the setting', async () => {
  const old = recall({ query: 'x' }).recallId!;
  clock += 80 * DAY;
  const fresh = recall({ query: 'x' }).recallId!;
  clock += 11 * DAY;
  setSettings(ctx, { values: { 'backup.enabled': false } });
  await runHousekeeping(ctx, new Date(clock));
  expect(catchErr(() => explain(old)).code).toBe(ERROR_CODES.NOT_FOUND);
  expect(explain(fresh)).toEqual([]);
  setSettings(ctx, { values: { 'answers.keepDays': 0 } });
  await runHousekeeping(ctx, new Date(clock), { force: true });
  expect(count('answers')).toBe(0);
});

test('a finished task remembers the lessons its answers were given, even after the record is gone', () => {
  const a = w('zebra one', { kind: 'lesson' });
  const b = w('horse two', { kind: 'lesson', origin: 'model', trust: 'untrusted' });
  w('zebra note');
  setSettings(ctx, { values: { 'lessons.reserved': 0 } });
  const ids = [recall({ query: 'zebra' }).recallId!, recall({ query: 'horse' }).recallId!];
  const done = task({ recallIds: ids });
  expect(given(done)).toEqual([a, b].sort());
  expect(known(done)).toBe(1);
  ctx.db.exec('DELETE FROM answers');
  expect(given(done)).toHaveLength(2);
});

test('it is not claimed to be known when a record is missing or none was named', () => {
  w('zebra one', { kind: 'lesson' });
  const { recallId } = recall({ query: 'zebra' });
  const part = task({ recallIds: [recallId!, 'expired'] });
  expect(given(part)).toHaveLength(1);
  for (const id of [part, task({ recallIds: ['expired'] }), task({ recallIds: [] }), task()]) expect(known(id)).toBe(0);
});

test('a memory reached by a link says through which', () => {
  const a = w('zebra crossing');
  const b = w('painted road');
  addLink(ctx, { from: a, to: b, type: 'part_of' });
  const items = explain(recall({ query: 'zebra' }).recallId!);
  expect(items.map(({ id, how, via }) => ({ id, how, via }))).toEqual([{ id: a, how: 'words', via: undefined }, { id: b, how: 'with', via: a }]);
});
