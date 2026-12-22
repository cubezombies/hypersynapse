import { type ParamsOf, type RecallItem, type Kind } from '@engram/protocol';
import { tx } from '../store/db.js';
import { markUsed } from '../memory/memories.js';
import { ftsQuery } from '../search/fts.js';
import { appendEvent } from '../events/events.js';
import { vectorsFor, cosine } from '../embeddings/embeddings.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';
import { creditLesson } from '../learning/lessons.js';
import { getSetting } from '../settings/settings.js';
import { directScore, effectiveWeights, type Why } from './score.js';

interface Row { id: string; kind: Kind; title: string; body: string; trust: RecallItem['trust']; confidence: number; updated_at: string; priority: number | null }
type Meta = Pick<Row, 'id' | 'confidence' | 'updated_at'>;

const DAY_MS = 86_400_000;
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

export function tokenEstimate(item: { title: string; body: string }, charsPerToken: number): number {
  return Math.ceil((item.title.length + item.body.length + 16) / charsPerToken);
}

const toItem = (r: Row, scored?: { score: number; why: Why }): RecallItem => {
  const item: RecallItem = { id: r.id, kind: r.kind, title: r.title, body: r.body, trust: r.trust, confidence: r.confidence, why: scored?.why ?? null };
  if (scored) item.score = scored.score;
  return item;
};

/**
 * What to put in front of the model: every active rule (always, even over budget), then the best-scoring
 * active memories that fit the remaining token budget.
 */
export function recall(ctx: Ctx, p: ParamsOf<'recall'>) {
  const charsPerToken = p.charsPerToken ?? 4;
  const db = ctx.db;
  const limit = p.limit ?? getSetting(db, 'recall.limit');
  const tokenBudget = p.tokenBudget ?? getSetting(db, 'recall.tokenBudget');

  const ruleRows = db.prepare(`SELECT id, kind, title, body, trust, confidence, updated_at, priority FROM memories
    WHERE kind = 'rule' AND status = 'active' ORDER BY priority IS NULL, priority, created_at, id`).all() as unknown as Row[];
  const rules = ruleRows.map((r) => toItem(r));
  const rulesTokenEstimate = ruleRows.reduce((sum, r) => sum + tokenEstimate(r, charsPerToken), 0);

  // Candidates: active, not rules, in the requested kinds.
  const kindFilter = p.kinds?.length ? `AND m.kind IN (${p.kinds.map(() => '?').join(', ')})` : '';
  const kindArgs = p.kinds ?? [];
  const base = `m.status = 'active' AND m.kind != 'rule' ${kindFilter}`;

  // Text term: bm25 over FTS hits, min-max normalised to 0..1 (bm25 is lower-is-better).
  const text = new Map<string, number>();
  const query = ftsQuery(p.query);
  if (query) {
    const hits = db.prepare(`SELECT m.id, bm25(memories_fts) AS s FROM memories_fts f JOIN memories m ON m.seq = f.rowid
      WHERE memories_fts MATCH ? AND ${base}`).all(query, ...kindArgs) as Array<{ id: string; s: number }>;
    if (hits.length) {
      let min = Infinity, max = -Infinity;
      for (const h of hits) { if (h.s < min) min = h.s; if (h.s > max) max = h.s; }
      for (const h of hits) text.set(h.id, max === min ? 1 : (max - h.s) / (max - min));
    }
  }

  // Vector term: cosine against the query vector for this model.
  const vec = new Map<string, number>();
  const vectors = p.queryEmbedding && p.modelId ? vectorsFor(db, p.modelId) : new Map<string, Float32Array>();
  const hybrid = vectors.size > 0;
  if (hybrid) {
    const q = new Float32Array(p.queryEmbedding!);
    for (const [id, v] of vectors) vec.set(id, clamp01(cosine(q, v)));
  }

  // Score only the memories the query reaches (a text hit or a positive similarity), on metadata only;
  // bodies are read just for the memories the budget loop looks at. Large vaults never load every row.
  const reached = new Set(text.keys());
  for (const [id, s] of vec) if (s > 0) reached.add(id);
  const meta = db.prepare(`SELECT m.id, m.confidence, m.updated_at FROM memories m WHERE m.id = ? AND ${base}`);
  const allCandidates = [...reached].map((id) => meta.get(id, ...kindArgs) as unknown as Meta | undefined).filter((r): r is Meta => !!r);
  let searchMode: 'hybrid' | 'text' | 'hybrid-partial' = 'text';
  if (hybrid) {
    const missing = db.prepare(`SELECT 1 FROM memories m WHERE ${base}
      AND NOT EXISTS (SELECT 1 FROM embeddings e WHERE e.memory_id = m.id AND e.model_id = ?) LIMIT 1`).get(...kindArgs, p.modelId!);
    searchMode = missing ? 'hybrid-partial' : 'hybrid';
  }

  const now = ctx.now().getTime();
  const weights = effectiveWeights(getSetting(db, 'recall.weights'), hybrid);
  const recencyDays = getSetting(db, 'recall.recencyDays');
  const scored = allCandidates
    // Only memories the query actually reaches: a text hit or a positive vector similarity.
    .filter((r) => text.has(r.id) || (vec.get(r.id) ?? 0) > 0)
    .map((r) => ({
      id: r.id,
      ...directScore({ v: vec.get(r.id) ?? 0, t: text.get(r.id) ?? 0, confidence: r.confidence, ageDays: (now - Date.parse(r.updated_at)) / DAY_MS }, weights, recencyDays)
    }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));

  const memories: RecallItem[] = [];
  let usedTokens = 0;
  const full = db.prepare('SELECT id, kind, title, body, trust, confidence, updated_at, priority FROM memories WHERE id = ?');
  for (const s of scored) {
    if (memories.length >= limit) break;
    const r = full.get(s.id) as unknown as Row;
    const cost = tokenEstimate(r, charsPerToken);
    // Skip what doesn't fit rather than stop: one long memory must not hide shorter ones below it.
    if (usedTokens + cost + rulesTokenEstimate > tokenBudget) continue;
    memories.push(toItem(r, s));
    usedTokens += cost;
  }

  // Usage stats and one event. A read-only vault is read, not written.
  if (!ctx.readOnly && memories.length) {
    const at = ctx.now();
    tx(db, () => {
      const bump = db.prepare('UPDATE memories SET recall_count = recall_count + 1, last_recalled_at = ? WHERE id = ?');
      for (const m of memories) bump.run(at.toISOString(), m.id);
      markUsed(db, memories.map((m) => m.id), at);
      appendEvent(db, { type: 'recalled', data: { ids: memories.map((m) => m.id), searchMode }, at });
    });
  }

  return { rules, rulesTokenEstimate, rulesExceedBudget: rulesTokenEstimate > tokenBudget, memories, usedTokens, searchMode };
}

export function recallFeedback(ctx: Ctx, { memoryIds, helpful }: ParamsOf<'recall.feedback'>) {
  return tx(ctx.db, () => {
    const sql = helpful
      ? 'UPDATE memories SET confidence = min(1.0, confidence + ?), helpful_count = helpful_count + 1 WHERE id = ?'
      : 'UPDATE memories SET confidence = max(0.0, confidence - ?), unhelpful_count = unhelpful_count + 1 WHERE id = ?';
    const amount = getSetting(ctx.db, helpful ? 'feedback.helpfulStep' : 'feedback.unhelpfulStep');
    const stmt = ctx.db.prepare(sql);
    let updated = 0;
    for (const id of new Set(memoryIds)) {
      const changed = Number(stmt.run(amount, id).changes);
      updated += changed;
      if (changed) creditLesson(ctx, id, helpful ? 1 : -1);
    }
    markUsed(ctx.db, new Set(memoryIds), ctx.now());
    return { updated };
  });
}

export function recallHandlers(): Handlers {
  return {
    recall: (p, ctx) => recall(ctx, p),
    'recall.feedback': (p, ctx) => recallFeedback(ctx, p)
  };
}
