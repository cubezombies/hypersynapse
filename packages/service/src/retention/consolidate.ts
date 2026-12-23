import { VaultError, ERROR_CODES, type ParamsOf } from '@hypersynapse/protocol';
import { tx } from '../store/db.js';
import { writeMemory, setStatus, findMemory } from '../memory/memories.js';
import { addLink } from '../memory/links.js';
import { cosine, fromBlob } from '../embeddings/embeddings.js';
import { archiveCandidates, isArchiveCandidate, isProtected } from './eligibility.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';

/** Most candidates grouped per call: grouping is offered to a model in small pieces, never the whole vault. */
export const CANDIDATE_POOL = 2000;
export const SIMILARITY_THRESHOLD = 0.8;

type Basis = 'goal' | 'entity' | 'similarity';
interface Group { basis: Basis; anchorId: string | null; memoryIds: string[] }

/** Unassigned candidates linked `type` to the same anchor of `anchorKind`, largest group first. */
function linkGroups(ctx: Ctx, pool: Set<string>, type: 'part_of' | 'about', anchorKind: 'goal' | 'entity', basis: Basis, min: number): Group[] {
  const rows = ctx.db.prepare(`SELECT l.from_id, l.to_id FROM links l JOIN memories a ON a.id = l.to_id
    WHERE l.type = ? AND a.kind = ? ORDER BY l.to_id, l.from_id`).all(type, anchorKind) as Array<{ from_id: string; to_id: string }>;
  const byAnchor = new Map<string, string[]>();
  for (const r of rows) {
    if (!pool.has(r.from_id)) continue;
    byAnchor.set(r.to_id, [...(byAnchor.get(r.to_id) ?? []), r.from_id]);
  }
  const groups: Group[] = [];
  const ranked = [...byAnchor.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  for (const [anchorId, ids] of ranked) {
    const free = ids.filter((id) => pool.has(id));
    if (free.length < min) continue;
    for (const id of free) pool.delete(id);
    groups.push({ basis, anchorId, memoryIds: free });
  }
  return groups;
}

/** Greedy: each unassigned candidate with a vector seeds a group of those within the cosine threshold. */
function similarityGroups(ctx: Ctx, pool: Set<string>, min: number): Group[] {
  if (pool.size < min) return [];
  const ids = [...pool];
  const marks = ids.map(() => '?').join(', ');
  // Vectors from the model that covers most of the remaining candidates.
  const model = ctx.db.prepare(`SELECT model_id FROM embeddings WHERE memory_id IN (${marks})
    GROUP BY model_id ORDER BY COUNT(*) DESC, model_id LIMIT 1`).get(...ids) as { model_id: string } | undefined;
  if (!model) return [];
  const rows = ctx.db.prepare(`SELECT memory_id, vector FROM embeddings WHERE model_id = ? AND memory_id IN (${marks}) ORDER BY memory_id`)
    .all(model.model_id, ...ids) as Array<{ memory_id: string; vector: Uint8Array }>;
  const vectors = rows.map((r) => ({ id: r.memory_id, v: fromBlob(r.vector) }));
  const used = new Set<string>();
  const groups: Group[] = [];
  for (const seed of vectors) {
    if (used.has(seed.id)) continue;
    const members = vectors.filter((o) => !used.has(o.id) && (o.id === seed.id || (o.v.length === seed.v.length && cosine(seed.v, o.v) >= SIMILARITY_THRESHOLD)));
    if (members.length < min) continue;
    for (const m of members) used.add(m.id);
    groups.push({ basis: 'similarity', anchorId: null, memoryIds: members.map((m) => m.id) });
  }
  return groups;
}

/** Old unused memories the next sweep would archive, grouped by what they share (§7.7). HyperSynapse only groups. */
export function retentionCandidates(ctx: Ctx, p: ParamsOf<'retention.candidates'>): { groups: Group[] } {
  const limit = p.limit ?? 10;
  const min = p.minGroupSize ?? 3;
  const pool = new Set(archiveCandidates(ctx.db, ctx.now(), CANDIDATE_POOL));
  const groups = [
    ...linkGroups(ctx, pool, 'part_of', 'goal', 'goal', min),
    ...linkGroups(ctx, pool, 'about', 'entity', 'entity', min),
    ...similarityGroups(ctx, pool, min)
  ];
  return { groups: groups.slice(0, limit) };
}

/** Replace a group of candidates by one model summary: link it derived_from each source, archive the sources. */
export function consolidate(ctx: Ctx, p: ParamsOf<'retention.consolidate'>) {
  if (new Set(p.sourceIds).size !== p.sourceIds.length) {
    throw new VaultError(ERROR_CODES.INVALID_PARAMS, 'sourceIds lists a memory more than once');
  }
  const now = ctx.now();
  for (const id of p.sourceIds) {
    if (!findMemory(ctx.db, id)) throw new VaultError(ERROR_CODES.NOT_FOUND, `no memory with id ${id}`, { id });
    if (isProtected(ctx.db, id)) throw new VaultError(ERROR_CODES.NOT_ALLOWED, 'a protected memory cannot be consolidated away', { id });
    if (!isArchiveCandidate(ctx.db, id, now)) {
      throw new VaultError(ERROR_CODES.INVALID_PARAMS, 'only memories the retention policy would archive can be consolidated', { id });
    }
  }
  return tx(ctx.db, () => {
    const { memory } = writeMemory(ctx, { ...p.summary, origin: 'model', trust: 'untrusted' });
    const reason = `consolidated into ${memory.id}`;
    for (const id of p.sourceIds) {
      addLink(ctx, { from: memory.id, to: id, type: 'derived_from' });
      setStatus(ctx, id, 'archived', { actor: 'policy', reason, event: 'archived' });
    }
    return { memory: findMemory(ctx.db, memory.id)!, archived: p.sourceIds.length };
  });
}

export function consolidateHandlers(): Handlers {
  return {
    'retention.candidates': (p, ctx) => retentionCandidates(ctx, p),
    'retention.consolidate': (p, ctx) => consolidate(ctx, p)
  };
}
