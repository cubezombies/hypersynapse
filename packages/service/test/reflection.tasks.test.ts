import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { reflectVault, DAY, type ReflectVault } from './reflectHarness.js';
import { harness } from './rpcHarness.js';
import { nextTask, releaseTask, stopSession, reflectionStatus, reflectionHandlers } from '../src/reflection/tasks.js';
import { answerTask } from '../src/reflection/answers.js';
import { setSettings } from '../src/settings/settings.js';
import { recordTask, takeFromDay } from '../src/reflection/ledger.js';
import { loadCandidates } from '../src/reflection/pool.js';
import { registerHandlers } from '../src/handlers.js';
import { openVault } from '../src/store/db.js';
import { TEST_KEY } from './helpers.js';

let v: ReflectVault;
beforeEach(() => { v = reflectVault(); });
afterEach(() => v.close());

/** Enough pairs for every task a test may want. */
const plenty = (n = 12) => { for (let i = 0; i < n; i += 1) v.associate(v.mem(`left ${i}`), v.mem(`right ${i}`), 0.9 - i / 100); };
const next = (sessionId?: string) => nextTask(v.ctx, sessionId ? { sessionId } : {});
const release = (r: ReturnType<typeof next>) => releaseTask(v.ctx, { taskId: r.task!.id, why: 'user_active' });
/** How many tasks can be had now, one after another, each given back. */
const drain = (sessionId?: string) => {
  let n = 0;
  for (;;) {
    const r = next(sessionId);
    if (!r.task) return { n, reason: r.reason };
    n += 1;
    release(r);
  }
};

test('hands out one task at a time, with everything the prompt needs', () => {
  const [a, b] = [v.mem('frost dates', { body: 'late April' }), v.mem('planting reminders')];
  v.associate(a, b, 0.7);
  const first = next();
  expect(first.task).toMatchObject({ finder: 'used_together', accepts: ['nothing', 'connection'], sessionId: first.sessionId, expiresAt: '2026-12-22T10:15:00.000Z' });
  expect(first.task!.question).toMatch(/related/);
  expect(first.task!.memories.find((m) => m.id === a)).toEqual({ id: a, kind: 'knowledge', title: 'frost dates', body: 'late April' });
  expect(next()).toEqual({ task: null, sessionId: null, reason: 'busy' });
  expect(next(first.sessionId!)).toMatchObject({ task: null, reason: 'busy' });
  release(first);
  expect(next(first.sessionId!)).toMatchObject({ sessionId: first.sessionId, task: { finder: 'used_together' } });
});

test('keeps to the daily limit, whatever became of the tasks', () => {
  plenty();
  setSettings(v.ctx, { values: { 'reflection.perDay': 3 } });
  expect(drain()).toEqual({ n: 3, reason: 'limit' });
  expect(reflectionStatus(v.ctx)).toMatchObject({ enabled: true, running: false, today: 3, perDay: 3 });
  v.at('2026-12-23T00:00:01.000Z');
  expect(reflectionStatus(v.ctx).today).toBe(0);
  expect(drain().n).toBe(3);
});

test('a clock set back keeps the count and does not block for long', () => {
  plenty();
  setSettings(v.ctx, { values: { 'reflection.perDay': 3 } });
  drain();
  v.at('2026-12-20T10:00:00.000Z');
  expect(drain()).toEqual({ n: 0, reason: 'limit' });
  v.at('2026-12-21T10:00:00.000Z');
  expect(drain().n).toBe(3);
});

test('a clock that ran ahead for years does not block either', () => {
  plenty();
  setSettings(v.ctx, { values: { 'reflection.perDay': 3 } });
  setSettings(v.ctx, { values: { 'associations.fadeDays': 3650 } });
  v.at('2030-01-01T10:00:00.000Z');
  release(next());
  v.at('2026-12-22T10:00:00.000Z');
  expect(drain().n).toBe(2);
  v.pass(DAY);
  expect(drain().n).toBe(3);
});

test('a task that is out ends after 15 minutes, and at once when the clock moved back', () => {
  plenty();
  next();
  v.pass(14 * 60_000);
  expect(next().reason).toBe('busy');
  v.pass(2 * 60_000);
  expect(next().task).not.toBeNull();
  v.pass(-DAY);
  expect(next().task).not.toBeNull();
});

test('one session never uses more than one day\'s limit', () => {
  plenty();
  setSettings(v.ctx, { values: { 'reflection.perDay': 3 } });
  const { sessionId } = next();
  v.db.prepare("UPDATE reflections SET state = 'released'").run();
  expect(drain(sessionId!)).toEqual({ n: 2, reason: 'limit' });
  v.pass(DAY);
  expect(drain(sessionId!)).toEqual({ n: 0, reason: 'limit' });
  expect(next().task).not.toBeNull();
});

test('finders take turns', () => {
  plenty();
  for (let i = 0; i < 2; i += 1) v.exp(`the release build shows the old window ${i}`);
  const finders: string[] = [];
  for (let i = 0; i < 4; i += 1) { const r = next(); finders.push(r.task!.finder); answerTask(v.ctx, { taskId: r.task!.id, answer: { type: 'nothing' } }); }
  expect(finders).toEqual(['repeated_trouble', 'used_together', 'used_together', 'used_together']);
});

test('stop voids the task that is out and ends the session, but not the next one', () => {
  plenty();
  const r = next();
  expect(reflectionStatus(v.ctx)).toMatchObject({ running: true, sessionId: r.sessionId });
  expect(stopSession(v.ctx)).toEqual({ stopped: true });
  expect(reflectionStatus(v.ctx).running).toBe(false);
  expect(answerTask(v.ctx, { taskId: r.task!.id, answer: { type: 'nothing' } }).stored).toBe('refused');
  expect(next(r.sessionId!)).toMatchObject({ task: null, reason: 'stopped' });
  expect(next().task).not.toBeNull();
});

test('stop between two tasks ends the session too, and with nothing running says so', () => {
  plenty();
  expect(stopSession(v.ctx)).toEqual({ stopped: false });
  const r = next();
  release(r);
  expect(stopSession(v.ctx)).toEqual({ stopped: true });
  expect(next(r.sessionId!).reason).toBe('stopped');
  expect(stopSession(v.ctx)).toEqual({ stopped: false });
});

test('says why there is no task', () => {
  expect(next()).toEqual({ task: null, sessionId: null, reason: 'nothing' });
  expect(reflectionStatus(v.ctx).today).toBe(0);
  setSettings(v.ctx, { values: { 'reflection.enabled': false } });
  plenty(1);
  expect(next().reason).toBe('off');
});

test('a read-only vault says read_only instead of failing, and still has a status', async () => {
  const h = harness(reflectionHandlers(), { readOnly: true });
  expect(await h.call('reflection.next', {})).toEqual({ task: null, sessionId: null, reason: 'read_only' });
  expect(await h.call('reflection.status', {})).toMatchObject({ running: false, today: 0 });
  expect((await h.callErr('reflection.stop', {})).code).toBeDefined();
  h.close();
});

test('a restart keeps the task that is out', () => {
  plenty(1);
  const r = next();
  const { path } = v.vault;
  v.vault.close();
  const again = openVault(path, 'vy', { key: TEST_KEY });
  const ctx = { ...v.ctx, db: again.db, vault: again };
  const [a, b] = r.task!.memories.map((m) => m.id);
  expect(answerTask(ctx, { taskId: r.task!.id, answer: { type: 'connection', from: a, to: b, link: 'related', reason: 'both' } }).stored).toBe('connection');
  again.close();
});

test('switching reflection off ends what is running', async () => {
  const [a, b] = [v.mem('a'), v.mem('b')];
  const id = recordTask(v.ctx, { finder: 'used_together', sessionId: 's9', members: loadCandidates(v.ctx, [a, b]) });
  expect(reflectionStatus(v.ctx).running).toBe(true);
  registerHandlers()['settings.set']!({ values: { 'reflection.enabled': false } } as never, v.ctx);
  expect(reflectionStatus(v.ctx).running).toBe(false);
  expect(answerTask(v.ctx, { taskId: id, answer: { type: 'connection', from: a, to: b, link: 'related', reason: 'r' } }).stored).toBe('refused');
  expect(v.count('links')).toBe(0);
  registerHandlers()['settings.set']!({ values: { 'reflection.enabled': true } } as never, v.ctx);
  expect(nextTask(v.ctx, {}).reason).not.toBe('busy');
});

describe('a rule is offered only when it could be taken', () => {
  const trouble = (n: number) => Array.from({ length: n }, () => v.exp('The nightly build failed on a stale cache'));
  const accepts = () => next().task!.accepts;

  test('for three notes of trouble, all the app\'s own', () => {
    trouble(3);
    expect(accepts()).toEqual(['nothing', 'lesson', 'connection', 'rule']);
  });
  test('not for two: that is no pattern yet', () => {
    trouble(2);
    expect(accepts()).toEqual(['nothing', 'lesson', 'connection']);
  });
  test('not when one came from outside', () => {
    const [first] = trouble(3);
    v.db.prepare("UPDATE memories SET origin = 'import' WHERE id = ?").run(first);
    expect(accepts()).toEqual(['nothing', 'lesson', 'connection']);
  });
  test('not when one was proposed today, and again tomorrow', () => {
    trouble(3);
    takeFromDay(v.ctx, 'reflection.rules', 1);
    const r = next();
    expect(r.task!.accepts).toEqual(['nothing', 'lesson', 'connection']);
    release(r);
    v.at('2026-12-23T10:00:00.000Z');
    expect(accepts()).toContain('rule');
  });
});
