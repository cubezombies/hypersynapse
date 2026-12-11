import { test, expect, beforeEach, afterEach } from 'vitest';
import { vaultCtx } from './memHarness.js';
import { writeMemory, archiveMemory } from '../src/memory/memories.js';
import { findNearMatches } from '../src/memory/links.js';
import { putEmbeddings, missingEmbeddings, cosine } from '../src/embeddings/embeddings.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import type { OpenVault } from '../src/store/db.js';

let vault: OpenVault;
let ctx: Ctx;
beforeEach(() => ({ vault, ctx } = vaultCtx()));
afterEach(() => vault.close());

let n = 0;
const w = (over: any = {}) => writeMemory(ctx, { kind: 'knowledge', title: `title ${++n}`, body: `body ${n}`, origin: 'user', trust: 'trusted', ...over }).memory;
const put = (p: any) => putEmbeddings(ctx, p);
const missing = (p: any) => missingEmbeddings(ctx, p);
const f32 = (a: number[]) => new Float32Array(a);

test('missing lists memories without vectors for a model', () => {
  const id1 = w().id;
  w();
  expect(missing({ modelId: 'm1', limit: 10 }).items).toHaveLength(2);
  expect(put({ items: [{ memoryId: id1, modelId: 'm1', vector: [1, 0, 0] }] })).toEqual({ stored: 1 });
  const after = missing({ modelId: 'm1', limit: 10 });
  expect(after.items).toHaveLength(1);
  expect(after.remaining).toBe(1);
});

test('missing pages by limit, counts every memory still missing, and gives the text to embed', () => {
  const a = w({ title: 'T', body: 'B' });
  w(); w();
  const r = missing({ modelId: 'm1', limit: 1 });
  expect(r.items).toEqual([{ memoryId: a.id, text: 'T\n\nB' }]);
  expect(r.remaining).toBe(3);
});

test('archived memories are not listed as missing', () => {
  const a = w();
  archiveMemory(ctx, { id: a.id });
  expect(missing({ modelId: 'm1', limit: 10 }).items).toHaveLength(0);
});

test('dims mismatch refused', () => {
  const id = w().id;
  const put1 = (vector: number[]) => put({ items: [{ memoryId: id, modelId: 'm1', vector }] });
  put1([1, 0, 0]);
  expect(() => put1([1, 0])).toThrow(expect.objectContaining({ code: -32602, data: { expected: 3, got: 2 } }));
  expect(() => put({ items: [{ memoryId: w().id, modelId: 'm1', vector: [1, 2] }] })).toThrow(expect.objectContaining({ code: -32602 }));
});

test('put for a missing memory → NOT_FOUND, and the batch is all or nothing', () => {
  const id = w().id;
  expect(() => put({ items: [{ memoryId: id, modelId: 'm1', vector: [1] }, { memoryId: 'nope', modelId: 'm1', vector: [1] }] }))
    .toThrow(expect.objectContaining({ code: 1003 }));
  expect(missing({ modelId: 'm1', limit: 10 }).items).toHaveLength(1);
});

test('cosine', () => {
  expect(cosine(f32([1, 0]), f32([1, 0]))).toBeCloseTo(1);
  expect(cosine(f32([1, 0]), f32([0, 1]))).toBeCloseTo(0);
  expect(cosine(f32([0, 0]), f32([1, 0]))).toBe(0);
});

test('vectors for two models coexist', () => {
  const id = w().id;
  put({ items: [{ memoryId: id, modelId: 'm1', vector: [1, 2, 3] }, { memoryId: id, modelId: 'm2', vector: [1, 2, 3, 4, 5] }] });
  const rows = ctx.db.prepare('SELECT model_id, dims FROM embeddings WHERE memory_id = ? ORDER BY model_id').all(id);
  expect(rows).toEqual([{ model_id: 'm1', dims: 3 }, { model_id: 'm2', dims: 5 }]);
});

test('memory.write with an embedding stores it in the same write', () => {
  const m = w({ embedding: { modelId: 'm1', vector: [0.5, 0.5] } });
  expect(missing({ modelId: 'm1', limit: 10 }).items.map((i) => i.memoryId)).not.toContain(m.id);
  expect(() => w({ embedding: { modelId: 'm1', vector: [1, 2, 3] } })).toThrow(expect.objectContaining({ code: -32602 }));
});

test('near matches use cosine when the texts share no words', () => {
  const a = w({ title: 'Kubernetes pods', body: 'Containers grouped together.', embedding: { modelId: 'm1', vector: [0.9, 0.1, 0] } });
  const r = writeMemory(ctx, { kind: 'knowledge', title: 'Deployment units', body: 'Smallest schedulable thing.', origin: 'model', trust: 'untrusted', embedding: { modelId: 'm1', vector: [0.88, 0.12, 0] } });
  expect(r.nearMatches[0]).toMatchObject({ id: a.id });
  expect(r.nearMatches[0].score).toBeGreaterThan(0.99);
  expect(findNearMatches(ctx.db, { title: 'x', body: 'y', embedding: { modelId: 'other', vector: [1, 0, 0] } })).toEqual([]);
});
