import { test, expect, beforeEach, afterEach } from 'vitest';
import { reflectVault, DAY, type ReflectVault } from './reflectHarness.js';
import { answerTask } from '../src/reflection/answers.js';
import { recordTask } from '../src/reflection/ledger.js';
import { loadCandidates } from '../src/reflection/pool.js';
import { onTrial } from '../src/reflection/labels.js';
import { tidyReflections } from '../src/reflection/tidy.js';
import { spread } from '../src/recall/spread.js';
import { recall, recallFeedback } from '../src/recall/recall.js';
import { isArchiveCandidate } from '../src/retention/eligibility.js';
import { undoSweep } from '../src/retention/sweep.js';
import { runHousekeeping } from '../src/housekeeping/housekeeping.js';
import { confirmMemory, getMemory, reviseMemory } from '../src/memory/memories.js';
import { listLinks } from '../src/memory/links.js';
import { setSettings } from '../src/settings/settings.js';

let v: ReflectVault;
beforeEach(() => { v = reflectVault(); });
afterEach(() => v.close());

let n = 0;
const answer = (finder: any, ids: string[], a: unknown) => answerTask(v.ctx, { taskId: recordTask(v.ctx, { finder, sessionId: 's', members: loadCandidates(v.ctx, ids) }), answer: a });
const connect = (a: string, b: string, link = 'related') => {
  answer('used_together', [a, b], { type: 'connection', from: a, to: b, link, reason: 'r' });
  return listLinks(v.ctx, { memoryId: a }).items.find((l) => l.other.id === b)!.id;
};
/** A lesson reflection made, with its two sources. */
const lesson = () => {
  const sources = [v.exp(`src ${++n}`), v.exp(`src ${++n}`)];
  return answer('repeated_trouble', sources, { type: 'lesson', title: `idea${n}`, body: `text${n}`, sources, reason: 'r' }).memoryId!;
};
const status = (id: string) => getMemory(v.ctx, { id }).status;
const tidy = () => tidyReflections(v.ctx, v.ctx.now());
const scoreOf = (from: string, to: string) => spread(v.ctx, [{ id: from, score: 1 }]).get(to)?.score;

test('a connection on trial passes on half, and all of it once both helped together', () => {
  const [a, b, c] = [v.mem('a'), v.mem('b'), v.mem('c')];
  v.link(a, c, 'related');
  const link = connect(a, b);
  expect(scoreOf(a, b)).toBeCloseTo(scoreOf(a, c)! / 2);
  expect(scoreOf(b, a)).toBeCloseTo(scoreOf(a, c)! / 2);
  recallFeedback(v.ctx, { memoryIds: [a, b], helpful: true });
  expect(onTrial(v.db, link)).toBe(false);
  v.db.prepare('DELETE FROM associations').run();
  expect(scoreOf(a, b)).toBeCloseTo(scoreOf(a, c)!);
  expect(listLinks(v.ctx, { memoryId: a }).items.find((l) => l.id === link)).toMatchObject({ fromReflection: true });
});

test('an ordinary link beside the one on trial counts in full', () => {
  const [a, b] = [v.mem('a'), v.mem('b')];
  connect(a, b);
  const half = scoreOf(a, b)!;
  v.link(b, a, 'about');
  expect(scoreOf(a, b)).toBeCloseTo(half * 2);
});

test('only helping together after it was made ends the trial', () => {
  const [a, b, c] = [v.mem('a'), v.mem('b'), v.mem('c')];
  recallFeedback(v.ctx, { memoryIds: [a, b], helpful: true });
  const link = connect(a, b);
  expect(onTrial(v.db, link)).toBe(true);
  recallFeedback(v.ctx, { memoryIds: [a, b], helpful: false });
  recallFeedback(v.ctx, { memoryIds: [a, c], helpful: true });
  recallFeedback(v.ctx, { memoryIds: [a], helpful: true });
  expect(onTrial(v.db, link)).toBe(true);
  setSettings(v.ctx, { values: { 'associations.enabled': false } });
  recallFeedback(v.ctx, { memoryIds: [b, a, c], helpful: true });
  expect(onTrial(v.db, link)).toBe(false);
});

test('a link on trial does not protect a memory from being archived', () => {
  const mine = v.mem('mine', { kind: 'preference', origin: 'user', trust: 'trusted' });
  const old = v.mem('old', { kind: 'episode' });
  connect(mine, old, 'about');
  v.pass(91 * DAY);
  expect(isArchiveCandidate(v.db, old, v.ctx.now())).toBe(true);
  v.db.prepare('UPDATE reflected_links SET trial = 0').run();
  expect(isArchiveCandidate(v.db, old, v.ctx.now())).toBe(false);
});

test('archives an unused reflection after keepDays, and undo starts the count again', async () => {
  const id = lesson();
  v.pass(30 * DAY);
  expect(await tidy()).toEqual({ archived: 0, unlinked: 0 });
  v.pass(DAY);
  expect((await tidy()).archived).toBe(1);
  expect(status(id)).toBe('archived');
  const sweep = JSON.parse((v.db.prepare("SELECT data_json FROM events WHERE type = 'swept' ORDER BY id DESC LIMIT 1").get() as { data_json: string }).data_json);
  expect(sweep).toMatchObject({ kind: 'archive', ids: [id] });
  expect(undoSweep(v.ctx, sweep.sweepId)).toEqual({ restored: 1 });
  expect((await tidy()).archived).toBe(0);
  expect(status(id)).toBe('active');
});

test('every recall starts the count again', async () => {
  const id = lesson();
  v.pass(20 * DAY);
  expect(recall(v.ctx, { query: getMemory(v.ctx, { id }).title }).memories.map((m) => m.id)).toContain(id);
  v.pass(30 * DAY);
  expect((await tidy()).archived).toBe(0);
  v.pass(DAY);
  expect((await tidy()).archived).toBe(1);
});

test('leaves alone what is proven, confirmed, revised by the user, or waiting for them', async () => {
  const [proven, confirmed, revised] = [lesson(), lesson(), lesson()];
  v.db.prepare('INSERT INTO lesson_state(memory_id, proven) VALUES(?, 1) ON CONFLICT(memory_id) DO UPDATE SET proven = 1').run(proven);
  confirmMemory(v.ctx, { id: confirmed });
  reviseMemory(v.ctx, { id: revised, body: 'mine now', reason: 'r', actor: 'user' });
  const sources = [v.exp('p'), v.exp('q')];
  const rule = answer('repeated_trouble', sources, { type: 'rule', title: 'always', body: 'b', sources, reason: 'r' }).memoryId!;
  v.pass(400 * DAY);
  expect((await tidy()).archived).toBe(0);
  expect([proven, confirmed, revised, rule].map(status)).toEqual(['active', 'active', 'active', 'proposed']);
});

test('does nothing with retention off or a clock set back', async () => {
  const id = lesson();
  connect(v.mem('a'), v.mem('b'));
  v.pass(-1000 * DAY);
  expect(await tidy()).toEqual({ archived: 0, unlinked: 0 });
  v.pass(1100 * DAY);
  setSettings(v.ctx, { values: { 'retention.enabled': false } });
  expect(await tidy()).toEqual({ archived: 0, unlinked: 0 });
  expect(status(id)).toBe('active');
  setSettings(v.ctx, { values: { 'retention.enabled': true, 'reflection.keepDays': 365 } });
  expect(await tidy()).toEqual({ archived: 0, unlinked: 0 });
});

test('removes an unused connection after keepDays, but no source link, merge or open contradiction', async () => {
  const kept = lesson();
  confirmMemory(v.ctx, { id: kept });
  const [a, b, c, d, e, f] = ['a', 'b', 'c', 'd', 'e', 'f'].map((t) => v.mem(t));
  const unused = connect(a, b);
  const helped = connect(c, d);
  recallFeedback(v.ctx, { memoryIds: [c, d], helpful: true });
  answer('close_call', [e, f], { type: 'same', keep: e, drop: f, reason: 'r' });
  answer('close_call', [a, c], { type: 'contradiction', a, b: c, reason: 'r' });
  const before = v.count('links');
  v.pass(31 * DAY);
  expect((await tidy()).unlinked).toBe(1);
  expect(v.count('links')).toBe(before - 1);
  expect(v.db.prepare('SELECT 1 FROM links WHERE id = ?').get(unused)).toBeUndefined();
  expect(v.db.prepare('SELECT 1 FROM links WHERE id = ?').get(helped)).toBeDefined();
  expect(listLinks(v.ctx, { memoryId: kept }).items).toHaveLength(2);
});

test('housekeeping does the tidying and reports it', async () => {
  lesson();
  v.pass(31 * DAY);
  setSettings(v.ctx, { values: { 'backup.enabled': false } });
  expect(await runHousekeeping(v.ctx, v.ctx.now(), { force: true })).toMatchObject({ reflections: { archived: 1, unlinked: 0 }, warnings: [] });
});
