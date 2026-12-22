import { test, expect, beforeEach, afterEach } from 'vitest';
import { vaultCtx } from './memHarness.js';
import { writeMemory, archiveMemory } from '../src/memory/memories.js';
import { recall as recallFn, recallFeedback } from '../src/recall/recall.js';
import { spread } from '../src/recall/spread.js';
import { setSettings } from '../src/settings/settings.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import type { OpenVault } from '../src/store/db.js';

const NOW = '2026-06-01T10:00:00.000Z';
let vault: OpenVault;
let ctx: Ctx;
beforeEach(() => {
  ({ vault, ctx } = vaultCtx());
  ctx.now = () => new Date(NOW);
});
afterEach(() => vault.close());

let n = 0;
const mem = (title: string, over: any = {}) => writeMemory(ctx, { kind: 'knowledge', title, body: `body ${++n}`, origin: 'model', trust: 'untrusted', ...over }).memory.id;
/** Straight into the table: the write path looks for near matches, too slow for thousands. */
const seed = (id: string, body: string) => ctx.db.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, priority, created_at, updated_at, app_id, last_used_at)
  VALUES(?, 'episode', 'seed', ?, '[]', 'active', 'model', 'untrusted', 0.4, NULL, ?, ?, 'vy', ?)`).run(id, body, NOW, NOW, NOW);
const link = (from: string, to: string, type: string) =>
  ctx.db.prepare('INSERT INTO links(id, from_id, to_id, type, created_at) VALUES(?, ?, ?, ?, ?)').run(`l${++n}`, from, to, type, NOW);
const associate = (x: string, y: string, strength: number) => {
  const [a, b] = [x, y].sort();
  ctx.db.prepare('INSERT INTO associations(a, b, strength, uses, updated_at) VALUES(?, ?, ?, 1, ?)').run(a, b, strength, NOW);
};
const recall = (query: string, over: any = {}) => recallFn(ctx, { query, tokenBudget: 5000, ...over });
const find = (r: ReturnType<typeof recall>, id: string) => r.memories.find((m) => m.id === id);
const set = (values: any) => setSettings(ctx, { values });

test('a linked lesson comes back with the experience that taught it', () => {
  const episode = mem('zebra outage', { kind: 'episode' });
  const lesson = mem('restart twice', { kind: 'lesson' });
  link(lesson, episode, 'learned_from');
  const r = recall('zebra');
  const parent = find(r, episode)!;
  const got = find(r, lesson)!;
  expect(got.why!.via).toBe(episode);
  expect(got.score).toBeCloseTo(parent.score! * 0.3);
  expect(got.why).toMatchObject({ similarity: 0, text: 0, confidence: 0, recency: 0 });
  expect(got.why!.association).toBeCloseTo(got.score!);
  expect(parent.why!.via).toBeNull();
});

test('a learned association brings a memory back in proportion to its strength', () => {
  const [source, strong, weak] = [mem('zebra'), mem('strong'), mem('weak')];
  associate(source, strong, 0.8);
  associate(source, weak, 0.2);
  const r = recall('zebra');
  const s = find(r, source)!.score!;
  expect(find(r, strong)!.score).toBeCloseTo(s * 0.8 * 0.3);
  expect(find(r, weak)!.score).toBeCloseTo(s * 0.2 * 0.3);
});

test('contradicts and supersedes links are not followed, and spreading stops after one hop', () => {
  const [source, against, older, near, far] = [mem('zebra'), mem('against'), mem('older'), mem('near'), mem('far')];
  link(source, against, 'contradicts');
  link(source, older, 'supersedes');
  link(source, near, 'related');
  link(near, far, 'related');
  expect(recall('zebra').memories.map((m) => m.id)).toEqual([source, near]);
});

test('a neighbour that is archived, a rule or outside kinds stays out', () => {
  const [source, archived, rule, preference] = [mem('zebra'), mem('archived'),
    mem('rule', { kind: 'rule', origin: 'user', trust: 'trusted' }), mem('preference', { kind: 'preference' })];
  for (const id of [archived, rule, preference]) link(source, id, 'related');
  archiveMemory(ctx, { id: archived });
  expect(recall('zebra').memories.map((m) => m.id)).toEqual([source, preference]);
  expect(recall('zebra', { kinds: ['knowledge'] }).memories.map((m) => m.id)).toEqual([source]);
});

test('a directly reached memory keeps the higher score', () => {
  const [a, b] = [mem('zebra one'), mem('zebra two')];
  const before = recall('zebra');
  associate(a, b, 1);
  const after = recall('zebra');
  for (const id of [a, b]) {
    expect(find(after, id)!.score).toBeCloseTo(find(before, id)!.score!);
    expect(find(after, id)!.why!.via).toBeNull();
  }
  expect(after.memories).toHaveLength(2);
});

test('a proven lesson reached by association goes to lessons', () => {
  set({ 'lessons.reserved': 0 });
  const source = mem('zebra');
  const lesson = mem('restart twice', { kind: 'lesson' });
  for (let i = 0; i < 3; i += 1) recallFeedback(ctx, { memoryIds: [lesson], helpful: true });
  link(lesson, source, 'learned_from');
  const r = recall('zebra');
  expect(r.lessons.map((l) => [l.id, l.why!.via])).toEqual([[lesson, source]]);
  expect(r.memories.map((m) => m.id)).toEqual([source]);
});

test('a hub with 5,000 about links stays bounded and associations still get in', () => {
  const hub = mem('zebra');
  const friend = mem('friend');
  associate(hub, friend, 0.9);
  ctx.db.exec('BEGIN');
  for (let i = 0; i < 5000; i += 1) {
    seed(`spoke${i}`, `spoke ${i}`);
    link(`spoke${i}`, hub, 'about');
  }
  ctx.db.exec('COMMIT');
  const near = spread(ctx, [{ id: hub, score: 1 }]);
  expect(near.has(friend)).toBe(true);
  expect(near.size).toBeLessThanOrEqual(11);
  expect(find(recall('zebra'), friend)).toBeDefined();
});

test('spreadFrom 0 or associations off means no spreading', () => {
  const [source, other] = [mem('zebra'), mem('other')];
  link(source, other, 'related');
  associate(source, other, 1);
  expect(recall('zebra').memories).toHaveLength(2);
  set({ 'associations.spreadFrom': 0 });
  expect(recall('zebra').memories).toHaveLength(1);
  set({ 'associations.spreadFrom': 5, 'associations.enabled': false });
  expect(recall('zebra').memories).toHaveLength(1);
});

test('50,000 memories and 50,000 associations answer within 100 ms', () => {
  ctx.db.exec('BEGIN');
  const id = (i: number) => `01SEED${String(i).padStart(8, '0')}`;
  for (let i = 0; i < 50_000; i += 1) seed(id(i), `seeded memory about topic${i % 1000}`);
  // Half the pairs crowd around the memories the query reaches, the rest are spread over the vault.
  for (let i = 0; i < 25_000; i += 1) associate(id(7 + 1000 * (i % 5)), id(10_000 + i), 0.3 + (i % 60) / 100);
  for (let i = 0; i < 25_000; i += 1) associate(id(i), id(49_999 - i), 0.5);
  ctx.db.exec('COMMIT');
  recall('topic7', { limit: 100, tokenBudget: 20_000 });
  let worst = 0;
  for (let i = 0; i < 20; i += 1) {
    const started = performance.now();
    const r = recall('topic7', { limit: 100, tokenBudget: 20_000 });
    worst = Math.max(worst, performance.now() - started);
    expect(r.memories.some((m) => m.why!.via !== null)).toBe(true);
  }
  expect(worst).toBeLessThan(100);
}, 120_000);

test('archived neighbours do not use up the places of active ones', () => {
  const source = mem('zebra');
  for (let i = 0; i < 12; i += 1) {
    const old = mem(`old ${i}`);
    link(source, old, 'derived_from');
    if (i < 10) associate(source, old, 0.9);
    archiveMemory(ctx, { id: old });
  }
  const [skill, friend] = [mem('skill', { kind: 'skill' }), mem('friend')];
  link(source, skill, 'related');
  associate(source, friend, 0.3);
  expect(recall('zebra').memories.map((m) => m.id).sort()).toEqual([source, skill, friend].sort());
  expect(recall('zebra', { kinds: ['knowledge'] }).memories.map((m) => m.id)).toEqual([source, friend]);
});

test('many links of one type leave room for the others', () => {
  const source = mem('zebra');
  for (let i = 0; i < 15; i += 1) link(source, mem(`part ${i}`), 'part_of');
  const related = mem('related');
  link(source, related, 'related');
  const near = spread(ctx, [{ id: source, score: 1 }]);
  expect(near.has(related)).toBe(true);
  expect(near.size).toBe(10);
});
