import { test, expect, beforeEach, afterEach } from 'vitest';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { vaultCtx } from './memHarness.js';
import { freshDir } from './helpers.js';
import { writeMemory, reviseMemory, archiveMemory } from '../src/memory/memories.js';
import { addLink } from '../src/memory/links.js';
import { recall, recallFeedback } from '../src/recall/recall.js';
import { exportVault, importVault } from '../src/vault/transfer.js';
import { setStatus } from '../src/memory/memories.js';
import { setSettings } from '../src/settings/settings.js';
import { isProtected, archiveCandidates, deletionCandidates, isArchiveCandidate } from '../src/retention/eligibility.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import type { OpenVault } from '../src/store/db.js';

const DAY = 86_400_000;
let vault: OpenVault;
let ctx: Ctx;
let clock: number;
beforeEach(() => {
  ({ vault, ctx } = vaultCtx());
  clock = Date.parse('2026-06-01T00:00:00.000Z');
  ctx.now = () => new Date(clock);
});
afterEach(() => vault.close());

let n = 0;
const w = (over: any = {}) => writeMemory(ctx, { kind: 'episode', title: `ep ${++n}`, body: `episode body ${n}`, origin: 'model', trust: 'untrusted', ...over }).memory;
const usedAt = (id: string) => (ctx.db.prepare('SELECT last_used_at AS u FROM memories WHERE id = ?').get(id) as any).u as string;
const later = (days: number) => new Date(clock + days * DAY);
const advance = (days: number) => { clock += days * DAY; };

test('write, revise, recall, feedback, link and import all set last_used_at', () => {
  const a = w({ title: 'alpha rust' });
  expect(usedAt(a.id)).toBe(new Date(clock).toISOString());
  advance(1); reviseMemory(ctx, { id: a.id, body: 'changed', reason: 'r', actor: 'model' });
  expect(usedAt(a.id)).toBe(new Date(clock).toISOString());
  advance(1); recall(ctx, { query: 'alpha', tokenBudget: 1000 });
  expect(usedAt(a.id)).toBe(new Date(clock).toISOString());
  advance(1); recallFeedback(ctx, { memoryIds: [a.id], helpful: false });
  expect(usedAt(a.id)).toBe(new Date(clock).toISOString());
  const b = w();
  advance(1); addLink(ctx, { from: b.id, to: a.id, type: 'related' });
  expect(usedAt(a.id)).toBe(new Date(clock).toISOString());
  expect(usedAt(b.id)).toBe(new Date(clock).toISOString());

  const p = join(freshDir('elig'), 'export.json');
  exportVault(ctx, { path: p, includeEmbeddings: false });
  const other = vaultCtx('vy');
  try {
    const importedAt = Date.parse('2027-01-01T00:00:00.000Z');
    other.ctx.now = () => new Date(importedAt);
    importVault(other.ctx, { path: p });
    expect((other.ctx.db.prepare('SELECT last_used_at AS u FROM memories WHERE id = ?').get(a.id) as any).u).toBe(new Date(importedAt).toISOString());
  } finally { other.vault.close(); }
});

test('a future timestamp counts as used at import time, never later', () => {
  const src = w();
  const p = join(freshDir('elig'), 'export.json');
  exportVault(ctx, { path: p, includeEmbeddings: false });
  const doc = JSON.parse(readFileSync(p, 'utf8'));
  doc.memories[0].updatedAt = '2099-01-01T00:00:00.000Z';
  doc.memories[0].lastRecalledAt = '2099-01-01T00:00:00.000Z';
  writeFileSync(p, JSON.stringify(doc));
  const other = vaultCtx('vy');
  try {
    other.ctx.now = () => new Date(clock);
    importVault(other.ctx, { path: p });
    expect((other.ctx.db.prepare('SELECT last_used_at AS u FROM memories WHERE id = ?').get(src.id) as any).u).toBe(new Date(clock).toISOString());
    expect(archiveCandidates(other.ctx.db, later(89), 100)).toEqual([]);
    expect(archiveCandidates(other.ctx.db, later(91), 100)).toEqual([src.id]);
    const r = recall(other.ctx, { query: 'episode', tokenBudget: 1000 });
    for (const m of r.memories) expect(Number.isFinite(m.score)).toBe(true);
  } finally { other.vault.close(); }
});

test('protection: kinds, user origin, trust and links (except derived_from / learned_from)', () => {
  const user = { origin: 'user', trust: 'trusted' };
  for (const kind of ['rule', 'preference', 'lesson', 'goal']) expect(isProtected(ctx.db, w({ kind, ...user }).id)).toBe(true);
  const modelLesson = w({ kind: 'lesson' });
  expect(isProtected(ctx.db, modelLesson.id)).toBe(true);
  expect(isProtected(ctx.db, w({ kind: 'knowledge', ...user }).id)).toBe(true);
  expect(isProtected(ctx.db, w({ kind: 'knowledge', origin: 'import', trust: 'trusted' }).id)).toBe(true);
  expect(isProtected(ctx.db, w().id)).toBe(false);

  const about = w(), derived = w(), learned = w();
  addLink(ctx, { from: modelLesson.id, to: about.id, type: 'about' });
  addLink(ctx, { from: modelLesson.id, to: derived.id, type: 'derived_from' });
  addLink(ctx, { from: modelLesson.id, to: learned.id, type: 'learned_from' });
  expect(isProtected(ctx.db, about.id)).toBe(true);
  expect(isProtected(ctx.db, derived.id)).toBe(false);
  expect(isProtected(ctx.db, learned.id)).toBe(false);
});

test('archiveCandidates: active, retention kinds, unprotected, never helpful, unused past the limit', () => {
  const old = w();
  const src = w({ kind: 'source' });
  const knowledge = w({ kind: 'knowledge' });
  const helpful = w();
  recallFeedback(ctx, { memoryIds: [helpful.id], helpful: true });
  const archived = w();
  archiveMemory(ctx, { id: archived.id });
  w({ kind: 'lesson' });
  advance(50);
  const recent = w();
  const at91 = new Date(Date.parse(usedAt(old.id)) + 91 * DAY);
  expect(archiveCandidates(ctx.db, at91, 100).sort()).toEqual([old.id, src.id].sort());
  expect(archiveCandidates(ctx.db, at91, 1)).toHaveLength(1);
  expect(isArchiveCandidate(ctx.db, old.id, at91)).toBe(true);
  expect(isArchiveCandidate(ctx.db, recent.id, at91)).toBe(false);
  expect(isArchiveCandidate(ctx.db, knowledge.id, at91)).toBe(false);
  setSettings(ctx, { values: { 'retention.archiveAfterDays': 100 } });
  expect(archiveCandidates(ctx.db, at91, 100)).toEqual([]);
  setSettings(ctx, { values: { 'retention.archiveAfterDays': 30, 'retention.enabled': false } });
  expect(archiveCandidates(ctx.db, at91, 100)).toEqual([]);
});

test('deletionCandidates: only what the policy archived, unused past the limit, and only when enabled', () => {
  const byPolicy = w(), byHand = w(), usedAgain = w();
  setStatus(ctx, byPolicy.id, 'archived', { actor: 'policy', reason: 'archived by retention policy: unused for 90 days', event: 'archived' });
  setStatus(ctx, usedAgain.id, 'archived', { actor: 'policy', reason: 'archived by retention policy: unused for 90 days', event: 'archived' });
  archiveMemory(ctx, { id: byHand.id });
  advance(10);
  recallFeedback(ctx, { memoryIds: [usedAgain.id], helpful: false });
  const at181 = later(171);
  expect(deletionCandidates(ctx.db, at181, 100)).toEqual([]);
  expect(deletionCandidates(ctx.db, at181, 100, { ignoreEnabled: true })).toEqual([byPolicy.id]);
  setSettings(ctx, { values: { 'deletion.enabled': true } });
  expect(deletionCandidates(ctx.db, at181, 100)).toEqual([byPolicy.id]);
  expect(deletionCandidates(ctx.db, later(150), 100)).toEqual([]);
});
