import { test, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { setSettings } from '../src/settings/settings.js';
import { seedRecallFixture, FIXTURE_NOW, FIXTURE_TEXT, FIXTURE_HYBRID } from './fixtures/recall-v030.js';
import { vaultCtx } from './memHarness.js';
import { writeMemory, getMemory, archiveMemory } from '../src/memory/memories.js';
import { addLink } from '../src/memory/links.js';
import '../src/embeddings/embeddings.js';
import { recall as recallFn, recallFeedback } from '../src/recall/recall.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import type { OpenVault } from '../src/store/db.js';

let vault: OpenVault;
let ctx: Ctx;
beforeEach(() => ({ vault, ctx } = vaultCtx()));
afterEach(() => vault.close());

let n = 0;
const w = (over: any = {}) => writeMemory(ctx, { kind: 'knowledge', title: `note ${++n}`, body: `body ${n}`, origin: 'user', trust: 'trusted', ...over }).memory;
const rule = (title: string, over: any = {}) => w({ kind: 'rule', title, body: 'always', ...over });
const recall = (p: any) => recallFn(ctx, p);

test('active rules always returned, even with zero budget', () => {
  rule('A');
  rule('B');
  const r = recall({ query: 'x', tokenBudget: 0 });
  expect(r.rules.map((x) => x.title)).toEqual(['A', 'B']);
  expect(r.rulesExceedBudget).toBe(true);
  expect(r.memories).toEqual([]);
});

test('rules are ordered by priority (nulls last), then creation', () => {
  rule('late-null');
  rule('p2', { priority: 2 });
  rule('p1', { priority: 1 });
  rule('proposed', { origin: 'model' });
  expect(recall({ query: 'x', tokenBudget: 1000 }).rules.map((x) => x.title)).toEqual(['p1', 'p2', 'late-null']);
});

test('proposed/superseded/archived never recalled', () => {
  w({ kind: 'rule', title: 'rust proposed', origin: 'model' });
  const old = w({ title: 'rust old fact' });
  const archived = w({ title: 'rust archived fact' });
  archiveMemory(ctx, { id: archived.id });
  const fresh = w({ kind: 'lesson', title: 'unrelated newer' });
  addLink(ctx, { from: fresh.id, to: old.id, type: 'supersedes' });
  const r = recall({ query: 'rust', tokenBudget: 10000 });
  expect(r.memories).toHaveLength(0);
  expect(r.rules).toHaveLength(0);
});

test('budget respected', () => {
  // title + body + 16 = 400 chars = 100 tokens at 4 chars per token.
  for (let i = 0; i < 10; i += 1) w({ title: `rust ${i}`.padEnd(20, '.'), body: 'rust '.padEnd(364, 'x') });
  const r = recall({ query: 'rust', tokenBudget: 350 });
  expect(r.usedTokens + r.rulesTokenEstimate).toBeLessThanOrEqual(350);
  expect(r.memories.length).toBe(3);
  expect(r.usedTokens).toBe(300);
});

test('rules count against the budget', () => {
  rule('R'.repeat(4 * 50 - 16 - 6));
  for (let i = 0; i < 5; i += 1) w({ title: `rust ${i}`.padEnd(20, '.'), body: 'rust '.padEnd(364, 'x') });
  const r = recall({ query: 'rust', tokenBudget: 260 });
  expect(r.rulesTokenEstimate).toBe(50);
  expect(r.memories.length).toBe(2);
});

test('vector beats text when embeddings present', () => {
  const A = w({ title: 'rust ownership', body: 'borrow checker', embedding: { modelId: 'm', vector: [0, 1, 0] } }).id;
  const B = w({ title: 'memory model', body: 'affine types', embedding: { modelId: 'm', vector: [1, 0, 0] } }).id;
  const r = recall({ query: 'rust', queryEmbedding: [1, 0, 0], modelId: 'm', tokenBudget: 1000 });
  expect(r.memories[0].id).toBe(B);
  expect(r.memories.map((m) => m.id)).toContain(A);
  expect(r.searchMode).toBe('hybrid');
});

test('hybrid-partial when some candidates lack vectors', () => {
  w({ title: 'rust a', embedding: { modelId: 'm', vector: [1, 0] } });
  w({ title: 'rust b' });
  expect(recall({ query: 'rust', queryEmbedding: [1, 0], modelId: 'm', tokenBudget: 1000 }).searchMode).toBe('hybrid-partial');
  expect(recall({ query: 'rust', queryEmbedding: [1, 0], modelId: 'unknown', tokenBudget: 1000 }).searchMode).toBe('text');
});

test('text mode when no embedding', () => {
  w({ title: 'rust tips' });
  const r = recall({ query: 'rust', tokenBudget: 1000 });
  expect(r.searchMode).toBe('text');
  expect(r.memories).toHaveLength(1);
});

test('memories that match neither text nor vector are not recalled', () => {
  w({ title: 'python packaging' });
  expect(recall({ query: 'rust', tokenBudget: 1000 }).memories).toEqual([]);
});

test('kinds filter', () => {
  w({ title: 'rust lesson', kind: 'lesson' });
  w({ title: 'rust fact' });
  expect(recall({ query: 'rust', tokenBudget: 1000, kinds: ['lesson'] }).memories.map((m) => m.kind)).toEqual(['lesson']);
});

test('FTS syntax in the query is inert', () => {
  w({ title: 'rust tips' });
  expect(() => recall({ query: 'rust" OR body:* NEAR(', tokenBudget: 100 })).not.toThrow();
  expect(() => recall({ query: '***', tokenBudget: 100 })).not.toThrow();
});

test('recall updates usage stats and writes one recalled event', () => {
  const m = w({ title: 'rust tips' });
  recall({ query: 'rust', tokenBudget: 1000 });
  const after = getMemory(ctx, { id: m.id });
  expect(after.recallCount).toBe(1);
  expect(after.lastRecalledAt).not.toBeNull();
  const ev = ctx.db.prepare("SELECT data_json FROM events WHERE type='recalled'").all() as any[];
  expect(ev).toHaveLength(1);
  expect(JSON.parse(ev[0].data_json).ids).toEqual([m.id]);
});

test('recall on a read-only vault has no side effects', () => {
  const m = w({ title: 'rust tips' });
  recallFn({ ...ctx, readOnly: true }, { query: 'rust', tokenBudget: 1000 });
  expect(getMemory(ctx, { id: m.id }).recallCount).toBe(0);
});

test('feedback adjusts confidence with bounds', () => {
  const m = w();
  for (let i = 0; i < 3; i += 1) recallFeedback(ctx, { memoryIds: [m.id], helpful: true });
  expect(getMemory(ctx, { id: m.id }).confidence).toBe(1);
  expect(recallFeedback(ctx, { memoryIds: [m.id], helpful: false })).toEqual({ updated: 1 });
  const after = getMemory(ctx, { id: m.id });
  expect(after.confidence).toBeCloseTo(0.9);
  expect(after).toMatchObject({ helpfulCount: 3, unhelpfulCount: 1 });
  for (let i = 0; i < 12; i += 1) recallFeedback(ctx, { memoryIds: [m.id], helpful: false });
  expect(getMemory(ctx, { id: m.id }).confidence).toBe(0);
});

test('unicode round-trip and search', () => {
  const titles = ['Rust 所有権', 'café rules 😀', 'Ñandú'];
  const ids = titles.map((title) => w({ title, body: 'notes' }).id);
  ids.forEach((id, i) => expect(getMemory(ctx, { id }).title).toBe(titles[i]));
  const find = (query: string) => recall({ query, tokenBudget: 1000 });
  expect(find('所有権').memories.map((m) => m.id)).toEqual([ids[0]]);
  expect(find('café').memories.map((m) => m.id)).toEqual([ids[1]]);
  expect(find('Ñandú').memories.map((m) => m.id)).toEqual([ids[2]]);
  expect(Number.isFinite(find('😀 所有権').usedTokens)).toBe(true);
});

// Review 2026-12-22, item 4: one memory too large for the budget must not hide the ones that fit.
test('a top hit too large for the budget is skipped, smaller hits still fill', () => {
  const big = w({ title: 'rust big', body: 'rust '.repeat(3000), embedding: { modelId: 'm', vector: [1, 0, 0] } }).id;
  const small = w({ title: 'rust small', body: 'short', embedding: { modelId: 'm', vector: [0.8, 0.6, 0] } }).id;
  const r = recall({ query: 'rust', queryEmbedding: [1, 0, 0], modelId: 'm', tokenBudget: 200 });
  expect(r.memories.map((m) => m.id)).toEqual([small]);
  expect(r.memories.map((m) => m.id)).not.toContain(big);
  expect(r.usedTokens).toBeLessThanOrEqual(200);
});

// ---- learning memory: weights, budget and explanations ----

const golden = JSON.parse(readFileSync(new URL('./fixtures/recall-v030.json', import.meta.url), 'utf8')) as Record<'text' | 'hybrid', Array<{ id: string; score: number }>>;
const fixture = (values: Record<string, unknown> = {}) => {
  ctx.now = () => new Date(FIXTURE_NOW);
  seedRecallFixture(ctx);
  setSettings(ctx, { values: { 'associations.enabled': false, ...values } as never });
};

test('default settings reproduce v0.3.0 exactly', () => {
  fixture();
  for (const [mode, params] of [['text', FIXTURE_TEXT], ['hybrid', FIXTURE_HYBRID]] as const) {
    const got = recall(params).memories;
    expect(got.map((m) => m.id)).toEqual(golden[mode].map((g) => g.id));
    got.forEach((m, i) => expect(m.score).toBeCloseTo(golden[mode][i].score, 12));
  }
});

test('why adds up to the score', () => {
  fixture();
  for (const params of [FIXTURE_TEXT, FIXTURE_HYBRID]) {
    for (const m of recall(params).memories) {
      const y = m.why!;
      expect(y.similarity + y.text + y.confidence + y.recency + y.association).toBeCloseTo(m.score!, 12);
      expect(y.via).toBeNull();
    }
  }
  rule('explained');
  expect(recall({ query: 'x', tokenBudget: 100 }).rules[0].why).toBeNull();
});

test('similarity-only weights without embeddings fall back to text', () => {
  fixture({ 'recall.weights': { similarity: 1, text: 0, confidence: 0, recency: 0 } });
  const got = recall(FIXTURE_TEXT).memories;
  expect(got.length).toBeGreaterThan(0);
  expect(got.every((m) => Number.isFinite(m.score))).toBe(true);
  expect(got[0].score).toBe(1);
  expect(got[0].why!.text).toBe(1);
});

test("an app's weights change the order", () => {
  fixture({ 'recall.weights': { similarity: 0, text: 0, confidence: 0, recency: 1 } });
  const ages = recall(FIXTURE_TEXT).memories.map((m) => Date.parse(getMemory(ctx, { id: m.id }).updatedAt));
  expect(ages).toEqual([...ages].sort((a, b) => b - a));
});

test('budget and limit come from settings when omitted, and the call wins when given', () => {
  fixture({ 'recall.tokenBudget': 60, 'recall.limit': 2 });
  const omitted = recall({ query: FIXTURE_TEXT.query });
  expect(omitted.memories).toHaveLength(2);
  expect(omitted.usedTokens).toBeLessThanOrEqual(60);
  expect(recall(FIXTURE_TEXT).memories).toHaveLength(35);
});
