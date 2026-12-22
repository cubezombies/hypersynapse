// @vitest-environment jsdom
// Review 2026-12-22, item 19: milestone 3 asks for rendering a seeded vault, not a hand-made snapshot.
import { test, expect } from 'vitest';
import { vaultCtx } from '../../service/test/memHarness.js';
import { writeMemory } from '../../service/src/memory/memories.js';
import { addLink } from '../../service/src/memory/links.js';
import { graphSnapshot } from '../../service/src/graph/graph.js';
import { tx } from '../../service/src/store/db.js';
import { renderGraph } from '../src/views/graph.js';
import { mockBridge } from './fixtures.js';

const KINDS = ['knowledge', 'skill', 'episode', 'lesson', 'goal', 'preference', 'source'] as const;

test('a real vault of 5000 memories renders in clusters mode under 200 elements', async () => {
  const { vault, ctx } = vaultCtx();
  try {
    tx(ctx.db, () => {
      const entities = Array.from({ length: 50 }, (_, i) =>
        writeMemory(ctx, { kind: 'entity', title: `entity ${i}`, body: `entity body ${i}`, origin: 'user', trust: 'trusted' }).memory.id);
      for (let i = 1; i < entities.length; i += 1) addLink(ctx, { from: entities[i - 1], to: entities[i], type: 'related' });
      for (let i = 0; i < 4950; i += 1) {
        const id = writeMemory(ctx, { kind: KINDS[i % KINDS.length], title: `seed ${i}`, body: `seeded memory ${i}`, origin: 'model', trust: 'untrusted' }).memory.id;
        if (i % 5 !== 0) addLink(ctx, { from: id, to: entities[i % entities.length], type: 'about' });
      }
    });
    const snapshot = graphSnapshot(ctx, { mode: 'clusters', limit: 2000 } as any);
    expect(snapshot.totalMatching).toBeGreaterThanOrEqual(5000);

    const root = document.createElement('div');
    document.body.append(root);
    mockBridge({ 'graph.snapshot': snapshot });
    const view = await renderGraph(root, { filters: () => ({}), onOpenMemory: () => {}, headless: true });
    expect(view.cy.elements().length).toBeLessThan(200);
    expect(view.cy.nodes().filter((n: any) => n.data('kind') === 'entity').length).toBe(50);
  } finally {
    vault.close();
  }
}, 120_000);
