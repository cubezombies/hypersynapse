import { test, expect, beforeEach, afterEach } from 'vitest';
import { KINDS, BRAIN_FLAGS } from '@hypersynapse/protocol';
import { vaultCtx } from './memHarness.js';
import { writeMemory, archiveMemory, deleteMemory } from '../src/memory/memories.js';
import { addLink } from '../src/memory/links.js';
import { newId } from '../src/ids.js';
import { tx } from '../src/store/db.js';
import { graphSnapshot } from '../src/graph/graph.js';
import { recall } from '../src/recall/recall.js';
import { brainPage, brainTitles, brainConnections, brainMatch } from '../src/brain/brain.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import type { OpenVault } from '../src/store/db.js';

let vault: OpenVault;
let ctx: Ctx;
beforeEach(() => ({ vault, ctx } = vaultCtx()));
afterEach(() => vault.close());

let n = 0;
const w = (over: any = {}) => writeMemory(ctx, { kind: 'knowledge', title: `memory ${++n}`, body: `b${n}`, origin: 'user', trust: 'trusted', ...over }).memory;
const associate = (x: string, y: string, strength: number) => {
  const [a, b] = [x, y].sort();
  ctx.db.prepare('INSERT INTO associations(a, b, strength, uses, updated_at) VALUES(?, ?, ?, 1, ?)').run(a, b, strength, new Date().toISOString());
};
function seed(count: number): void {
  const now = new Date().toISOString();
  const ins = ctx.db.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, priority, created_at, updated_at, app_id, last_used_at)
    VALUES(?, ?, ?, 'b', '[]', 'active', 'model', 'untrusted', 0.9, NULL, ?, ?, 'vy', ?)`);
  tx(ctx.db, () => { for (let i = 0; i < count; i += 1) ins.run(newId(), KINDS[i % KINDS.length], `seeded ${i}`, now, now, now); });
}
function allPages(limit: number) {
  const pages = [];
  let after: number | undefined;
  for (;;) {
    const p = brainPage(ctx, { limit, after });
    pages.push(p);
    if (p.next === null) return pages;
    after = p.next;
  }
}

test('pages cover every memory once, in order', () => {
  const ids = Array.from({ length: 25 }, () => w().id);
  const pages = allPages(10);
  expect(pages.map((p) => p.columns.id.length)).toEqual([10, 10, 5]);
  expect(pages.flatMap((p) => p.columns.id)).toEqual(ids);
  expect(pages.every((p) => p.total === 25)).toBe(true);
  // An exactly full last page is still the last one.
  expect(allPages(25).map((p) => p.next)).toEqual([null]);
});

test('an empty vault gives one empty page', () => {
  expect(brainPage(ctx, { limit: 10 })).toMatchObject({ next: null, total: 0, columns: { id: [], seq: [] } });
});

test('a memory written or deleted between pages neither repeats nor hides another', () => {
  const ids = Array.from({ length: 30 }, () => w().id);
  const seen: string[] = [];
  const first = brainPage(ctx, { limit: 10 });
  seen.push(...first.columns.id);
  deleteMemory(ctx, { id: ids[3] });
  deleteMemory(ctx, { id: ids[25] });
  const added = w().id;
  for (let after = first.next; after !== null;) {
    const p = brainPage(ctx, { limit: 10, after });
    seen.push(...p.columns.id);
    after = p.next;
  }
  expect(new Set(seen).size).toBe(seen.length);
  expect(seen).toEqual([...ids.filter((id) => id !== ids[25]), added]);
});

test('columns carry kind, status, flags and seconds', () => {
  const lesson = w({ kind: 'lesson' });
  const plain = w({ origin: 'model', trust: 'untrusted' });
  ctx.db.prepare('INSERT INTO lesson_state(memory_id, proven) VALUES(?, 1) ON CONFLICT(memory_id) DO UPDATE SET proven = 1').run(lesson.id);
  ctx.db.prepare('UPDATE memories SET last_used_at = NULL WHERE id = ?').run(plain.id);
  const p = brainPage(ctx, { limit: 10 });
  expect(p.columns.flags).toEqual([BRAIN_FLAGS.proven | BRAIN_FLAGS.trusted, 0]);
  expect(p.kinds[p.columns.kind[0]]).toBe('lesson');
  expect(p.statuses[p.columns.status[0]]).toBe('active');
  expect(p.columns.createdAt[0]).toBe(Math.floor(Date.parse(lesson.createdAt) / 1000));
  expect(p.columns.lastUsedAt[0]).toBeGreaterThan(0);
  expect(p.columns.lastUsedAt[1]).toBeNull();
  recall(ctx, { query: lesson.title, tokenBudget: 1000 });
  expect(brainPage(ctx, { limit: 10, ids: [lesson.id] }).columns.recallCount).toEqual([1]);
});

test('archived memories come only when asked for, or by id', () => {
  const kept = w(), gone = w();
  archiveMemory(ctx, { id: gone.id });
  expect(brainPage(ctx, { limit: 10 }).columns.id).toEqual([kept.id]);
  expect(brainPage(ctx, { limit: 10, statuses: ['archived'] })).toMatchObject({ total: 1, columns: { id: [gone.id] } });
  const named = brainPage(ctx, { limit: 1, after: 999, ids: [gone.id, kept.id, 'missing'] });
  expect(named.columns.id).toEqual([kept.id, gone.id]);
  expect(named.columns.status.map((s) => named.statuses[s])).toEqual(['active', 'archived']);
  expect(named.next).toBeNull();
});

test('titles skip ids that are gone', () => {
  const a = w({ title: 'kept' });
  expect(brainTitles(ctx, { ids: [a.id, 'missing'] })).toEqual({ items: [{ id: a.id, title: 'kept' }] });
});

test('connections list links and associations touching the ids, strongest first, with the uncut total', () => {
  const [a, b, c, d, e, old] = Array.from({ length: 6 }, () => w());
  addLink(ctx, { from: a.id, to: b.id, type: 'related' });
  addLink(ctx, { from: c.id, to: a.id, type: 'contradicts' });
  addLink(ctx, { from: a.id, to: old.id, type: 'related' });
  addLink(ctx, { from: d.id, to: e.id, type: 'related' }); // touches none of the asked ids
  associate(a.id, d.id, 0.3);
  associate(a.id, e.id, 0.9);
  associate(a.id, c.id, 0.6);
  archiveMemory(ctx, { id: old.id });
  const all = brainConnections(ctx, { ids: [a.id], limit: 100 });
  expect(all.total).toBe(5);
  expect(all.links.map((l) => l.type)).toEqual(['contradicts', 'related']);
  expect(all.associations.map((x) => x.strength)).toEqual([0.9, 0.6, 0.3]);
  const cut = brainConnections(ctx, { ids: [a.id], limit: 3 });
  expect([cut.links.length, cut.associations.length, cut.total]).toEqual([2, 1, 5]);
  // A connection between two asked ids counts once.
  expect(brainConnections(ctx, { ids: [a.id, b.id], limit: 100 }).total).toBe(5);
});

test('match uses the same filters as the graph', () => {
  w({ kind: 'skill', title: 'zebra steps' });
  w({ kind: 'skill', title: 'other' });
  w({ kind: 'lesson', title: 'zebra lesson' });
  const filters = { kinds: ['skill' as const], search: 'zebra' };
  const page = brainPage(ctx, { limit: 10 });
  const matched = brainMatch(ctx, { filters });
  const ids = matched.seqs.map((s) => page.columns.id[page.columns.seq.indexOf(s)]);
  expect(ids).toEqual(graphSnapshot(ctx, { mode: 'full', filters }).nodes.map((x) => x.id));
  expect(matched.total).toBe(1);
});

test('a search gives the best match first', () => {
  w({ title: 'zebra notes', body: 'nothing else' });
  w({ title: 'crossing notes', body: 'nothing else' });
  const best = w({ title: 'zebra crossing', body: 'both words' });
  w({ title: 'a zebra in a long title about very many other things', body: 'zebra' });
  const seqs = brainMatch(ctx, { filters: { search: 'zebra crossing' } }).seqs;
  expect(seqs).toHaveLength(4);
  expect(brainPage(ctx, { limit: 1, ids: [best.id] }).columns.seq).toEqual([seqs[0]]);
});

test('50,000 memories page out without holding up recall', () => {
  seed(50_000);
  allPages(10_000);
  let worst = 0, bytes = 0, count = 0;
  for (let after: number | undefined, more = true; more;) {
    const t = performance.now();
    const p = brainPage(ctx, { limit: 10_000, after });
    bytes += JSON.stringify(p).length;
    worst = Math.max(worst, performance.now() - t);
    count += p.columns.id.length;
    more = p.next !== null;
    after = p.next ?? undefined;
  }
  expect(count).toBe(50_000);
  expect(worst).toBeLessThan(300);
  expect(bytes).toBeLessThan(5_000_000);
}, 120_000);
