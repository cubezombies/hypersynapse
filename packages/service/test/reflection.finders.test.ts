import { test, expect, beforeEach, afterEach } from 'vitest';
import type { Finder } from '@hypersynapse/protocol';
import { reflectVault, DAY, type ReflectVault } from './reflectHarness.js';
import { find, fitToBudget } from '../src/reflection/finders.js';
import { fingerprint, mayAsk, recordTask } from '../src/reflection/ledger.js';
import { labelLink } from '../src/reflection/labels.js';
import { archiveMemory, confirmMemory, reviseMemory, setStatus } from '../src/memory/memories.js';
import { putEmbedding } from '../src/embeddings/embeddings.js';
import type { Candidate } from '../src/reflection/pool.js';

let v: ReflectVault;
beforeEach(() => { v = reflectVault(); });
afterEach(() => v.close());

const ids = (group: Candidate[] | null) => (group ? new Set(group.map((m) => m.id)) : null);
const look = (f: Finder) => ids(find(v.ctx, f));
let session = 0;
const finish = (f: Finder, group: Candidate[], state: string) => {
  const id = recordTask(v.ctx, { finder: f, sessionId: `s${++session}`, members: group });
  v.db.prepare('UPDATE reflections SET state = ? WHERE id = ?').run(state, id);
};

test('repeated trouble: failures and struggles that are alike', () => {
  const a = v.exp('the release build shows the old window');
  const b = v.exp('the release build shows the old settings window', 'partial');
  const c = v.exp('release build shows the old window again', 'success', { failed: [{ tried: 'rebuild', why: 'stale cache' }] });
  v.exp('watering plan ignores rainfall yesterday');
  v.exp('the release build shows the old window title', 'success');
  expect(look('repeated_trouble')).toEqual(new Set([a, b, c]));
});

test('repeated trouble: silent for unlike failures, and when one lesson already covers them', () => {
  const a = v.exp('the release build shows the old window');
  v.exp('watering plan ignores rainfall yesterday');
  expect(look('repeated_trouble')).toBeNull();
  const b = v.exp('the release build shows the old settings window');
  const lesson = v.mem('clear the cache', { kind: 'lesson' });
  v.link(lesson, a, 'learned_from');
  expect(look('repeated_trouble')).not.toBeNull();
  v.link(lesson, b, 'learned_from');
  expect(look('repeated_trouble')).toBeNull();
});

test('worked before: three alike successes without a skill', () => {
  const a = v.exp('import seed list from the supplier file', 'success');
  const b = v.exp('import price list from the supplier file', 'success');
  expect(look('worked_before')).toBeNull();
  const c = v.exp('import plant list from the supplier file', 'success');
  expect(look('worked_before')).toEqual(new Set([a, b, c]));
  v.link(v.mem('importing', { kind: 'skill' }), b, 'derived_from');
  expect(look('worked_before')).toBeNull();
});

test('used together: a strong association without a typed link', () => {
  const [a, b, c] = [v.mem('frost dates'), v.mem('planting reminders'), v.mem('soil')];
  v.associate(a, c, 0.3);
  v.associate(b, c, 0.9, '2026-01-01T00:00:00.000Z'); // faded since
  expect(look('used_together')).toBeNull();
  v.associate(a, b, 0.6);
  expect(look('used_together')).toEqual(new Set([a, b]));
  v.link(b, a, 'related');
  expect(look('used_together')).toBeNull();
});

test('unlikely pair: well-used memories of different kinds that share something', () => {
  const a = v.mem('Frost dates', { tags: ['spring'] });
  const b = v.mem('Plan the beds', { kind: 'skill', tags: ['spring'] });
  v.recalled(a, 5);
  v.recalled(b, 2);
  expect(look('unlikely_pair')).toBeNull();
  v.recalled(b, 3);
  expect(look('unlikely_pair')).toEqual(new Set([a, b]));
  v.link(a, b, 'about');
  expect(look('unlikely_pair')).toBeNull();
});

test('unlikely pair: a shared neighbour or two rare words will do, the same kind will not', () => {
  const [a, b, hub] = [v.mem('Alpha'), v.mem('Beta', { kind: 'skill' }), v.mem('Garden', { kind: 'entity' })];
  for (const id of [a, b]) { v.recalled(id, 3); v.link(id, hub, 'about'); }
  expect(look('unlikely_pair')).toEqual(new Set([a, b]));
  const [c, d, e] = [v.mem('wheelbarrow tyre one'), v.mem('wheelbarrow tyre two'), v.mem('wheelbarrow tyre three', { kind: 'goal' })];
  v.db.prepare('DELETE FROM links').run();
  for (const id of [c, d]) v.recalled(id, 4);
  expect(look('unlikely_pair')).toBeNull();
  v.recalled(e, 4);
  expect(look('unlikely_pair')!.has(e)).toBe(true);
});

test('unlikely pair: one word in common says nothing', () => {
  for (const id of [v.mem('The train has no network for forty minutes'), v.mem('Birthday cake', { kind: 'skill', body: 'Bake it forty times' })]) v.recalled(id, 4);
  expect(look('unlikely_pair')).toBeNull();
});

test('unlikely pair: neither does a tag or a neighbour that many share', () => {
  const hub = v.mem('The household', { kind: 'entity' });
  for (let i = 0; i < 6; i += 1) { const id = v.mem(`n${i}`, { kind: i % 2 ? 'skill' : 'goal', tags: ['home'] }); v.recalled(id, 3); v.link(id, hub, 'about'); }
  expect(look('unlikely_pair')).toBeNull();
});

test('close call: two of a kind that nearly say the same', () => {
  const a = v.mem('Clear the build cache before a release', { kind: 'lesson', body: 'the old bundle is shipped otherwise' });
  const b = v.mem('Clear the build cache before each release', { kind: 'lesson', body: 'the old bundle is shipped' });
  v.mem('Water in the morning', { kind: 'lesson', body: 'less evaporates' });
  v.mem('Clear the build cache before a release', { kind: 'skill', body: 'the old bundle is shipped otherwise' });
  expect(look('close_call')).toEqual(new Set([a, b]));
  v.link(a, b, 'contradicts');
  expect(look('close_call')).toBeNull();
});

test('never offers rules, archived, superseded or unproven reflections', () => {
  const make = () => [v.mem('frost'), v.mem('reminders')];
  const pairs = [0, 1, 2, 3].map(() => { const [a, b] = make(); v.associate(a, b, 0.7); return [a, b]; });
  const rule = v.mem('always', { kind: 'rule' });
  v.associate(rule, pairs[0][0], 0.9);
  archiveMemory(v.ctx, { id: pairs[0][0] });
  setStatus(v.ctx, pairs[1][1], 'superseded', { actor: 'model', reason: 'x', event: null });
  v.reflected(pairs[2][0]);
  expect(look('used_together')).toEqual(new Set(pairs[3]));
  v.link(pairs[3][0], pairs[3][1], 'related');
  expect(look('used_together')).toBeNull();
  confirmMemory(v.ctx, { id: pairs[2][0] });
  expect(look('used_together')).toEqual(new Set(pairs[2]));
});

test('no finder ever offers an unproven reflection', () => {
  const twins = (title: string, over: any) => { const x = [0, 1].map(() => v.mem(title, over)); x.forEach((id) => { v.recalled(id, 9); }); v.reflected(x[0]); return x; };
  twins('Clear the build cache before a release', { kind: 'lesson', body: 'same words', tags: ['odd'] });
  const [s] = twins('Clearing the cache', { kind: 'skill', body: 'steps', tags: ['odd'] });
  for (const f of ['repeated_trouble', 'worked_before', 'used_together', 'close_call'] as const) expect(look(f)).toBeNull();
  expect(look('unlikely_pair')!.has(s)).toBe(false);
});

test('a link on trial is neither a link nor a neighbour', () => {
  const [a, b, hub] = [v.mem('Alpha'), v.mem('Beta', { kind: 'skill' }), v.mem('Garden', { kind: 'entity' })];
  for (const id of [a, b]) v.recalled(id, 3);
  const trial = { reflectionId: null, reason: 'r', at: v.iso() };
  v.link(a, hub, 'about');
  labelLink(v.db, v.link(b, hub, 'about'), trial);
  expect(look('unlikely_pair')).toBeNull();
  v.associate(a, b, 0.8);
  const between = v.link(a, b, 'related');
  expect(look('used_together')).toBeNull();
  labelLink(v.db, between, trial);
  expect(look('used_together')).toEqual(new Set([a, b]));
});

test('asks once, and again after a member was revised', () => {
  const [a, b] = [v.mem('frost dates'), v.mem('planting reminders')];
  v.associate(a, b, 0.7);
  for (const state of ['done', 'nothing', 'waiting', 'undone']) {
    const group = find(v.ctx, 'used_together')!;
    finish('used_together', group, state);
    expect(look('used_together')).toBeNull();
    reviseMemory(v.ctx, { id: a, body: `changed ${state}`, reason: 'new', actor: 'user' });
  }
  expect(look('used_together')).not.toBeNull();
});

test('a cluster of ten is not asked about in slices', () => {
  for (let i = 0; i < 10; i += 1) v.exp(`the release build shows the old window number ${i}`);
  const seen = new Set<string>();
  let tasks = 0;
  for (let group = find(v.ctx, 'repeated_trouble'); group; group = find(v.ctx, 'repeated_trouble')) {
    expect(group.length).toBeLessThanOrEqual(6);
    expect(group.some((m) => !seen.has(m.id))).toBe(true);
    group.forEach((m) => seen.add(m.id));
    finish('repeated_trouble', group, 'nothing');
    expect(++tasks).toBeLessThanOrEqual(5);
  }
  expect(seen.size).toBe(10);
});

test('rests seven days after three failed tries, whatever the clock does', () => {
  const [a, b] = [v.mem('frost dates'), v.mem('planting reminders')];
  v.associate(a, b, 1);
  for (const state of ['released', 'expired', 'refused']) {
    expect(look('used_together')).not.toBeNull();
    finish('used_together', find(v.ctx, 'used_together')!, state);
  }
  expect(look('used_together')).toBeNull();
  v.pass(7 * DAY - 1000);
  expect(look('used_together')).toBeNull();
  v.pass(2000);
  expect(look('used_together')).not.toBeNull();
  v.at('2025-12-22T10:00:00.000Z');
  expect(look('used_together')).not.toBeNull();
});

test('finds by meaning when there are vectors', () => {
  const a = v.exp('the window is blank after the update');
  const b = v.exp('nothing renders once upgraded');
  const c = v.exp('seeds arrive late');
  expect(look('repeated_trouble')).toBeNull();
  putEmbedding(v.db, a, 'm', [1, 0.1, 0]);
  putEmbedding(v.db, b, 'm', [1, 0, 0.1]);
  putEmbedding(v.db, c, 'm', [0, 1, 1]);
  expect(look('repeated_trouble')).toEqual(new Set([a, b]));
});

test('fits the budget: every member keeps some of its text', () => {
  const group = Array.from({ length: 10 }, (_, i) => ({ id: `m${i}`, kind: 'episode', title: `t${i}`, body: (i === 0 ? 'short' : 'x'.repeat(20_000)), hash: 'h' }) as Candidate);
  const fitted = fitToBudget(group);
  expect(fitted).toHaveLength(8);
  expect(fitted.reduce((n, m) => n + m.title.length + m.body.length, 0)).toBeLessThanOrEqual(8000);
  expect(fitted[0].body).toBe('short');
  expect(fitted.every((m, i) => i === 0 || m.body.length > 800)).toBe(true);
});

test('a fingerprint does not depend on the order', () => {
  const [x, y] = [{ id: 'a', hash: '1' }, { id: 'b', hash: '2' }];
  expect(fingerprint([x, y])).toBe(fingerprint([y, x]));
  expect(fingerprint([x, y])).not.toBe(fingerprint([x, { ...y, hash: '3' }]));
  expect(mayAsk(v.ctx, 'close_call', [x, y])).toBe(true);
});

test('old memories get their turn too', () => {
  // The pool holds the newest and the most used; a cursor walks through the rest, a slice at a time.
  const old = [v.mem('Clear the build cache first', { kind: 'lesson', body: 'or the old bundle ships' }), v.mem('Clear the build cache at first', { kind: 'lesson', body: 'or the old bundle ships' })];
  const ins = v.db.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, priority, created_at, updated_at, app_id, recall_count, last_used_at)
    VALUES(?, 'lesson', ?, ?, '[]', 'active', 'model', 'untrusted', 0.4, NULL, ?, ?, 'vy', 5, ?)`);
  for (let i = 0; i < 600; i += 1) ins.run(`01S${i}`, `t${i}a q${i}b`, `w${i}c z${i}d`, v.iso(), v.iso(), v.iso());
  let found = null;
  for (let i = 0; i < 20 && !found; i += 1) found = look('close_call');
  expect(found).toEqual(new Set(old));
});
