// @vitest-environment jsdom
import { test, expect, vi } from 'vitest';
import { mockBridge } from './fixtures.js';

// jsdom has no canvas, so the real library runs headless here; what matters is the element it was given.
const seen = vi.hoisted(() => ({ attached: [] as boolean[] }));
vi.mock('cytoscape', async (original) => {
  const real = ((await original()) as any).default;
  const wrapped = (o: any) => {
    seen.attached.push(o.container.isConnected);
    return real({ ...o, container: undefined, headless: true });
  };
  return { default: Object.assign(wrapped, { use: real.use }) };
});

test('the graph is built in an element that is already on the page', async () => {
  window.matchMedia = (() => ({ matches: true })) as any; // no animation
  // Cytoscape measures its container at once, and an element outside the page has no size: the view stayed empty.
  const { renderGraph } = await import('../src/views/graph.js');
  mockBridge({ 'graph.snapshot': { nodes: [], edges: [], truncated: false, totalMatching: 0 } });
  const root = document.createElement('div');
  document.body.append(root);
  await renderGraph(root, { filters: () => ({}), onOpenMemory: () => {} } as any);
  expect(seen.attached).toEqual([true]);
  // The banner and legend still come before the graph.
  expect([...root.children].map((e) => e.className || e.tagName)).toEqual(['H2', 'DIV', 'DIV', 'graph', 'muted']);
});
