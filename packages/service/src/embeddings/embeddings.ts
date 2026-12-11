import type { DatabaseSync } from 'node:sqlite';
import { VaultError, ERROR_CODES, type ParamsOf } from '@memory-vault/protocol';
import { tx } from '../store/db.js';
import { requireMemory, setMemoryHooks } from '../memory/memories.js';
import { addSimilarityTerm } from '../memory/links.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';

export function toBlob(vector: number[] | Float32Array): Uint8Array {
  const f = vector instanceof Float32Array ? vector : new Float32Array(vector);
  return new Uint8Array(f.buffer, f.byteOffset, f.byteLength);
}

export function fromBlob(blob: Uint8Array): Float32Array {
  // Copy: a BLOB's bytes need not sit on a 4-byte boundary.
  return new Float32Array(Uint8Array.from(blob).buffer);
}

export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/** Store (or replace) a memory's vector for a model. Every vector of one model has the same dimensions. */
export function putEmbedding(db: DatabaseSync, memoryId: string, modelId: string, vector: number[]): void {
  requireMemory(db, memoryId);
  const known = db.prepare('SELECT dims FROM embeddings WHERE model_id = ? LIMIT 1').get(modelId) as { dims: number } | undefined;
  if (known && known.dims !== vector.length) {
    throw new VaultError(ERROR_CODES.INVALID_PARAMS, `vectors for ${modelId} have ${known.dims} dimensions, not ${vector.length}`, {
      expected: known.dims,
      got: vector.length
    });
  }
  db.prepare(`INSERT INTO embeddings(memory_id, model_id, dims, vector) VALUES(?, ?, ?, ?)
    ON CONFLICT(memory_id, model_id) DO UPDATE SET dims = excluded.dims, vector = excluded.vector`)
    .run(memoryId, modelId, vector.length, toBlob(vector));
}

/** Every non-archived memory's vector for a model, keyed by memory id. */
export function vectorsFor(db: DatabaseSync, modelId: string): Map<string, Float32Array> {
  const rows = db.prepare(`SELECT e.memory_id, e.vector FROM embeddings e JOIN memories m ON m.id = e.memory_id
    WHERE e.model_id = ? AND m.status != 'archived'`).all(modelId) as Array<{ memory_id: string; vector: Uint8Array }>;
  return new Map(rows.map((r) => [r.memory_id, fromBlob(r.vector)]));
}

export function putEmbeddings(ctx: Ctx, { items }: ParamsOf<'embeddings.put'>): { stored: number } {
  return tx(ctx.db, () => {
    for (const item of items) putEmbedding(ctx.db, item.memoryId, item.modelId, item.vector);
    return { stored: items.length };
  });
}

export function missingEmbeddings(ctx: Ctx, { modelId, limit }: ParamsOf<'embeddings.missing'>) {
  const where = `m.status != 'archived' AND NOT EXISTS (SELECT 1 FROM embeddings e WHERE e.memory_id = m.id AND e.model_id = ?)`;
  const total = (ctx.db.prepare(`SELECT count(*) AS n FROM memories m WHERE ${where}`).get(modelId) as { n: number }).n;
  const rows = ctx.db.prepare(`SELECT m.id, m.title, m.body FROM memories m WHERE ${where} ORDER BY m.id LIMIT ?`)
    .all(modelId, limit) as Array<{ id: string; title: string; body: string }>;
  return {
    items: rows.map((r) => ({ memoryId: r.id, text: `${r.title}\n\n${r.body}` })),
    remaining: total
  };
}

// memory.write stores its optional vector through this module, and near matches gain a cosine term.
setMemoryHooks({ putEmbedding });
addSimilarityTerm((db, input) => {
  const scores = new Map<string, number>();
  if (!input.embedding) return scores;
  const query = new Float32Array(input.embedding.vector);
  for (const [id, v] of vectorsFor(db, input.embedding.modelId)) scores.set(id, Math.max(0, Math.min(1, cosine(query, v))));
  return scores;
});

export function embeddingHandlers(): Handlers {
  return {
    'embeddings.put': (p, ctx) => putEmbeddings(ctx, p),
    'embeddings.missing': (p, ctx) => missingEmbeddings(ctx, p)
  };
}
