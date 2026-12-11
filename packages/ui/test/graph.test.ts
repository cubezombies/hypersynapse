// @vitest-environment jsdom
import { test, expect, beforeEach } from 'vitest';
import { toElements, renderGraph } from '../src/views/graph.js';
import { mockBridge, flush } from './fixtures.js';

const n = (id: string, confidence: number, extra: Record<string, unknown> = {}) =>
  ({ id, type: 'memory', kind: 'knowledge', title: `node ${id}`, confidence, status: 'active', trust: 'trusted', ...extra });
const e = (from: string, to: string, type = 'related') => ({ id: `${from}-${to}`, from, to, type });

let root: HTMLElement;
beforeEach(() => { document.body.replaceChildren(); root = document.createElement('div'); document.body.append(root); });

test('toElements drops dangling edges and sizes by confidence', () => {
  const els = toElements({ nodes: [n('a', 0.5), n('b', 1)], edges: [e('a', 'b'), e('a', 'zzz')], truncated: false, totalMatching: 2 } as any);
  expect(els.filter((x) => x.data.source)).toHaveLength(1);
  expect(els.find((x) => x.data.id === 'b')!.data.size).toBe(50);
  expect(els.find((x) => x.data.id === 'a')!.data.size).toBe(35);
});

test('toElements truncates labels and sizes clusters by member count', () => {
  const long = 'x'.repeat(60);
  const els = toElements({ nodes: [n('a', 0, { title: long }), { id: 'cluster:kind:skill', type: 'cluster', kind: 'skill', title: 'skill', memberCount: 7 }], edges: [], truncated: false, totalMatching: 1 } as any);
  expect(els[0].data.label).toBe('x'.repeat(40) + '…');
  expect(els[1].data.size).toBe(24 + 6 * 3);
  expect(els[1].data).toMatchObject({ type: 'cluster', kind: 'skill' });
});

test('cluster click expands, memory click opens detail', async () => {
  const spy = mockBridge({
    'graph.snapshot': { nodes: [{ id: 'cluster:kind:skill', type: 'cluster', kind: 'skill', title: 'skill', memberCount: 1 }, n('m1', 0.4)], edges: [], truncated: false, totalMatching: 2 },
    'graph.expand': { nodes: [n('m2', 0.9, { kind: 'skill' })], edges: [e('cluster:kind:skill', 'm2', 'cluster_member')] }
  });
  const opened: string[] = [];
  const view = await renderGraph(root, { filters: () => ({}), onOpenMemory: (id) => opened.push(id), headless: true });
  expect(spy).toHaveBeenCalledWith('graph.snapshot', expect.objectContaining({ mode: 'clusters' }));
  view.cy.$id('cluster:kind:skill').emit('tap');
  await flush(); await flush();
  expect(spy).toHaveBeenCalledWith('graph.expand', expect.objectContaining({ clusterId: 'cluster:kind:skill' }));
  expect(view.cy.$id('m2').length).toBe(1);
  view.cy.$id('m1').emit('tap');
  expect(opened).toEqual(['m1']);
});

test('entity click expands too', async () => {
  const spy = mockBridge({
    'graph.snapshot': { nodes: [n('ent', 1, { kind: 'entity', memberCount: 3 })], edges: [], truncated: false, totalMatching: 1 },
    'graph.expand': { nodes: [], edges: [] }
  });
  const view = await renderGraph(root, { filters: () => ({}), onOpenMemory: () => {}, headless: true });
  view.cy.$id('ent').emit('tap');
  await flush();
  expect(spy).toHaveBeenCalledWith('graph.expand', expect.objectContaining({ clusterId: 'ent' }));
});

test('truncated banner', async () => {
  const nodes = Array.from({ length: 2000 }, (_, i) => n(`m${i}`, 0.5));
  mockBridge({ 'graph.snapshot': { nodes, edges: [], truncated: true, totalMatching: 9000 } });
  await renderGraph(root, { filters: () => ({}), onOpenMemory: () => {}, headless: true });
  expect(root.textContent).toContain('Showing 2000 of 9000');
});

test('legend lists only present kinds and link types', async () => {
  mockBridge({ 'graph.snapshot': { nodes: [n('a', 1), n('b', 1, { kind: 'rule', status: 'proposed' })], edges: [e('a', 'b', 'contradicts')], truncated: false, totalMatching: 2 } });
  await renderGraph(root, { filters: () => ({}), onOpenMemory: () => {}, headless: true });
  const legend = root.querySelector('.legend')!.textContent!;
  expect(legend).toContain('knowledge');
  expect(legend).toContain('rule');
  expect(legend).toContain('contradicts');
  expect(legend).not.toContain('skill');
  expect(legend).not.toContain('supersedes');
});

test('5000-memory seeded snapshot renders in clusters mode under 200 elements', async () => {
  // Task 9 seed shape: 50 entities owning 80% of 4950 memories, the rest grouped in kind clusters, entity-entity links.
  const kinds = ['knowledge', 'skill', 'episode', 'lesson', 'goal', 'preference', 'rule', 'source'];
  const entities = Array.from({ length: 50 }, (_, i) => n(`ent${i}`, 1, { kind: 'entity', memberCount: 79 }));
  const clusters = kinds.map((k) => ({ id: `cluster:kind:${k}`, type: 'cluster', kind: k, title: k, memberCount: 124 }));
  const edges = entities.slice(1).map((x, i) => e(`ent${i}`, x.id, 'related'));
  mockBridge({ 'graph.snapshot': { nodes: [...entities, ...clusters], edges, truncated: false, totalMatching: 5000 } });
  const view = await renderGraph(root, { filters: () => ({}), onOpenMemory: () => {}, headless: true });
  expect(view.cy.elements().length).toBeLessThan(200);
  expect(view.cy.nodes().length).toBe(58);
});
