import { test, expect, beforeEach, afterEach } from 'vitest';
import { KINDS } from '@memory-vault/protocol';
import { vaultCtx } from './memHarness.js';
import { writeMemory, archiveMemory } from '../src/memory/memories.js';
import { addLink } from '../src/memory/links.js';
import { newId } from '../src/ids.js';
import { tx } from '../src/store/db.js';
import { graphSnapshot, graphExpand } from '../src/graph/graph.js';
import { listEvents } from '../src/events/events.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import type { OpenVault } from '../src/store/db.js';

let vault: OpenVault;
let ctx: Ctx;
beforeEach(() => ({ vault, ctx } = vaultCtx()));
afterEach(() => vault.close());

let n = 0;
const w = (over: any = {}) => writeMemory(ctx, { kind: 'knowledge', title: `memory ${++n}`, body: 'b', origin: 'user', trust: 'trusted', ...over }).memory;
const entity = (title = `entity ${++n}`) => w({ kind: 'entity', title });
const link = (from: { id: string }, to: { id: string }, type: any) => addLink(ctx, { from: from.id, to: to.id, type });
const snapshot = (p: any) => graphSnapshot(ctx, p);
const expand = (p: any) => graphExpand(ctx, p);

/** Bulk insert straight into SQL: `memories` total, of which `entities` are entities; aboutRatio of the rest link to one. */
function seed({ entities = 0, memories, aboutRatio = 0 }: { entities?: number; memories: number; aboutRatio?: number }) {
  const now = new Date().toISOString();
  const ins = ctx.db.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, priority, created_at, updated_at, app_id)
    VALUES(?, ?, ?, 'b', '[]', 'active', 'user', 'trusted', 0.9, NULL, ?, ?, 'vy')`);
  const lnk = ctx.db.prepare("INSERT INTO links(id, from_id, to_id, type, created_at) VALUES(?, ?, ?, 'about', ?)");
  const kinds = KINDS.filter((k) => k !== 'entity' && k !== 'rule');
  tx(ctx.db, () => {
    const ents: string[] = [];
    for (let i = 0; i < entities; i += 1) { const id = newId(); ents.push(id); ins.run(id, 'entity', `entity ${i}`, now, now); }
    for (let i = 0; i < memories - entities; i += 1) {
      const id = newId();
      ins.run(id, kinds[i % kinds.length], `seeded ${i}`, now, now);
      if (ents.length && i < (memories - entities) * aboutRatio) lnk.run(newId(), id, ents[i % ents.length], now);
    }
  });
}

test('clusters mode stays small for large vaults', () => {
  seed({ entities: 50, memories: 5000, aboutRatio: 0.8 });
  const s = snapshot({ mode: 'clusters' });
  expect(s.nodes.length).toBeLessThanOrEqual(50 + KINDS.length);
  expect(s.nodes.filter((x) => x.type === 'cluster' || x.kind === 'entity').reduce((a, x) => a + (x.memberCount ?? 0), 0)).toBe(5000 - 50);
  expect(s.totalMatching).toBe(5000);
  expect(s.nodes.filter((x) => x.type === 'cluster').every((x) => x.id.startsWith('cluster:kind:') && x.title === x.id.slice('cluster:kind:'.length))).toBe(true);
});

test('clusters mode keeps edges between entities', () => {
  const a = entity(), b = entity();
  link(a, b, 'related');
  const s = snapshot({ mode: 'clusters' });
  expect(s.edges).toEqual([expect.objectContaining({ from: a.id, to: b.id, type: 'related' })]);
});

test('expand returns members and their links', () => {
  const e = entity();
  const m = w();
  const m2 = w();
  link(m, e, 'about');
  link(m2, e, 'about');
  link(m, m2, 'related');
  const r = expand({ clusterId: e.id });
  expect(r.nodes.map((x) => x.id)).toContain(m.id);
  expect(r.nodes.map((x) => x.id)).toContain(m2.id);
  expect(r.edges.map((x) => x.type).sort()).toEqual(['about', 'about', 'related']);
});

test('expand a kind cluster returns its loose members with cluster_member edges', () => {
  const loose = w({ kind: 'lesson' });
  const e = entity();
  const tied = w({ kind: 'lesson' });
  link(tied, e, 'about');
  const r = expand({ clusterId: 'cluster:kind:lesson' });
  expect(r.nodes.map((x) => x.id)).toEqual([loose.id]);
  expect(r.edges).toEqual([expect.objectContaining({ from: 'cluster:kind:lesson', to: loose.id, type: 'cluster_member' })]);
});

test('full mode truncates honestly', () => {
  seed({ memories: 3000 });
  const s = snapshot({ mode: 'full', limit: 2000 });
  expect(s.nodes).toHaveLength(2000);
  expect(s.truncated).toBe(true);
  expect(s.totalMatching).toBe(3000);
});

test('full mode returns links between returned memories', () => {
  const a = w(), b = w();
  link(a, b, 'contradicts');
  const s = snapshot({ mode: 'full' });
  expect(s.edges).toEqual([expect.objectContaining({ from: a.id, to: b.id, type: 'contradicts' })]);
  expect(s.truncated).toBe(false);
});

test('filters by kind, trust, status and search', () => {
  w({ kind: 'lesson', title: 'rust lesson' });
  w({ kind: 'lesson', title: 'python lesson', origin: 'model', trust: 'untrusted' });
  const gone = w({ title: 'archived rust' });
  archiveMemory(ctx, { id: gone.id });
  expect(snapshot({ mode: 'full', filters: { kinds: ['lesson'] } }).nodes).toHaveLength(2);
  expect(snapshot({ mode: 'full', filters: { trust: ['untrusted'] } }).nodes.map((x) => x.title)).toEqual(['python lesson']);
  expect(snapshot({ mode: 'full' }).nodes.map((x) => x.title)).not.toContain('archived rust');
  expect(snapshot({ mode: 'full', filters: { status: ['archived'] } }).nodes.map((x) => x.title)).toEqual(['archived rust']);
  expect(snapshot({ mode: 'full', filters: { search: 'rust"*' } }).nodes.map((x) => x.title)).toEqual(['rust lesson']);
});

test('events.list newest first, filtered by memoryId', () => {
  const a = w(), b = w();
  link(a, b, 'related');
  const all = listEvents(ctx, { limit: 100 });
  expect(all.items.map((e) => e.type)).toEqual(['linked', 'written', 'written']);
  expect(listEvents(ctx, { memoryId: b.id, limit: 100 }).items.map((e) => e.type)).toEqual(['written']);
  expect(listEvents(ctx, { types: ['linked'], limit: 100 }).items[0].data).toMatchObject({ from: a.id, to: b.id });
  const page = listEvents(ctx, { limit: 2 });
  expect(page.items).toHaveLength(2);
  expect(listEvents(ctx, { limit: 2, cursor: page.nextCursor! }).items.map((e) => e.type)).toEqual(['written']);
});
