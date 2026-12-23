import { PROTOCOL_VERSION, type ParamsOf, type RecallItem, type RecallRecordItem, type Kind } from '@hypersynapse/protocol';
import { tx } from '../store/db.js';
import { markUsed } from '../memory/memories.js';
import { ftsQuery } from '../search/fts.js';
import { appendEvent } from '../events/events.js';
import { recordAnswer, roleOf } from '../answers/answers.js';
import { vectorsFor, cosine } from '../embeddings/embeddings.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';
import { creditLesson } from '../learning/lessons.js';
import { learnTogether } from '../learning/associations.js';
import { provenLessons } from '../learning/state.js';
import { reflectedAmong } from '../reflection/labels.js';
import { settleTrials } from '../reflection/tidy.js';
import { getSetting } from '../settings/settings.js';
import { HELD_SQL } from '../wrong/held.js';
import { spread } from './spread.js';
import { directScore, effectiveWeights, type Why } from './score.js';

interface Row { id: string; kind: Kind; title: string; body: string; trust: RecallItem['trust']; confidence: number; updated_at: string; priority: number | null }
type Meta = Pick<Row, 'id' | 'confidence' | 'updated_at'>;

const DAY_MS = 86_400_000;
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

const byScore = (a: { id: string; score: number }, b: { id: string; score: number }) => b.score - a.score || (a.id < b.id ? -1 : 1);

export function tokenEstimate(item: { title: string; body: string }, charsPerToken: number): number {
  return Math.ceil((item.title.length + item.body.length + 16) / charsPerToken);
}

/** Clients before protocol 1.2 do not read `lessons`. No hello (in-process use) means the current protocol. */
const knowsLessons = (protocol = PROTOCOL_VERSION) => Number(protocol.split('.')[1] ?? 0) >= 2;

const toItem = (r: Row, scored?: { score: number; why: Why }): RecallItem => {
  const item: RecallItem = { id: r.id, kind: r.kind, title: r.title, body: r.body, trust: r.trust, confidence: r.confidence, why: scored?.why ?? null };
  if (scored) item.score = scored.score;
  return item;
};

/**
 * What to put in front of the model: every active rule (always, even over budget), then proven lessons within
 * their share of the budget, then the best-scoring active memories that fit what is left.
 */
export function recall(ctx: Ctx, p: ParamsOf<'recall'>) {
  const charsPerToken = p.charsPerToken ?? 4;
  const db = ctx.db;
  const limit = p.limit ?? getSetting(db, 'recall.limit');
  const tokenBudget = p.tokenBudget ?? getSetting(db, 'recall.tokenBudget');

  const ruleRows = db.prepare(`SELECT id, kind, title, body, trust, confidence, updated_at, priority FROM memories
    WHERE kind = 'rule' AND status = 'active' AND damaged = 0 ORDER BY priority IS NULL, priority, created_at, id`).all() as unknown as Row[];
  const rules = ruleRows.map((r) => toItem(r));
  const rulesTokenEstimate = ruleRows.reduce((sum, r) => sum + tokenEstimate(r, charsPerToken), 0);

  // Candidates: active, not rules, in the requested kinds.
  const kindFilter = p.kinds?.length ? `AND m.kind IN (${p.kinds.map(() => '?').join(', ')})` : '';
  const kindArgs = p.kinds ?? [];
  const base = `m.status = 'active' AND m.kind != 'rule' AND m.damaged = 0 AND NOT ${HELD_SQL('m')} ${kindFilter}`;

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
  const direct = allCandidates
    // Only memories the query actually reaches: a text hit or a positive vector similarity.
    .filter((r) => text.has(r.id) || (vec.get(r.id) ?? 0) > 0)
    .map((r) => ({
      id: r.id,
      ...directScore({ v: vec.get(r.id) ?? 0, t: text.get(r.id) ?? 0, confidence: r.confidence, ageDays: (now - Date.parse(r.updated_at)) / DAY_MS }, weights, recencyDays)
    }))
    .sort(byScore);

  // The best of them bring along what belongs with them. A memory keeps the higher of its two scores.
  const best = new Map(direct.map((s) => [s.id, s]));
  const near = spread(ctx, direct.slice(0, getSetting(db, 'associations.spreadFrom')), p.kinds);
  for (const [id, { score, via }] of near) {
    if (score <= (best.get(id)?.score ?? 0) || !meta.get(id, ...kindArgs)) continue;
    best.set(id, { id, score, why: { similarity: 0, text: 0, confidence: 0, recency: 0, association: score, via } });
  }
  const scored = near.size ? [...best.values()].sort(byScore) : direct;

  const memories: RecallItem[] = [];
  const lessons: RecallItem[] = [];
  let usedTokens = 0;
  const full = db.prepare('SELECT id, kind, title, body, trust, confidence, updated_at, priority FROM memories WHERE id = ?');

  // Lessons learned: a few of the most proven whatever the query, then the proven ones it reaches. One that
  // does not fit the share competes with the other memories below: earning a place must never hide a lesson.
  const wantLessons = knowsLessons(ctx.clientProtocol) && (!p.kinds?.length || p.kinds.includes('lesson'));
  const proven = new Set(wantLessons ? provenLessons(db) : []);
  const taken = new Set<string>();
  if (proven.size) {
    const room = Math.min(Math.floor(tokenBudget * getSetting(db, 'lessons.share')), tokenBudget - rulesTokenEstimate);
    const byId = new Map(scored.filter((s) => proven.has(s.id)).map((s) => [s.id, s]));
    const take = (id: string) => {
      if (taken.has(id)) return;
      const r = full.get(id) as unknown as Row;
      const cost = tokenEstimate(r, charsPerToken);
      if (usedTokens + cost > room) return;
      taken.add(id);
      lessons.push(toItem(r, byId.get(id)));
      usedTokens += cost;
    };
    const reserved = getSetting(db, 'lessons.reserved');
    for (const id of proven) {
      if (lessons.length >= reserved) break;
      take(id);
    }
    for (const id of byId.keys()) take(id);
  }

  for (const s of scored) {
    if (memories.length >= limit) break;
    if (taken.has(s.id)) continue;
    const r = full.get(s.id) as unknown as Row;
    const cost = tokenEstimate(r, charsPerToken);
    // Skip what doesn't fit rather than stop: one long memory must not hide shorter ones below it.
    if (usedTokens + cost + rulesTokenEstimate > tokenBudget) continue;
    memories.push(toItem(r, s));
    usedTokens += cost;
  }

  const reflected = reflectedAmong(db, [...rules, ...lessons, ...memories].map((m) => m.id));
  if (reflected.size) for (const m of [...rules, ...lessons, ...memories]) if (reflected.has(m.id)) m.fromReflection = true;

  // Usage stats and one event. A read-only vault is read, not written.
  const returned = [...lessons, ...memories].map((m) => m.id);
  const how = (m: RecallItem): RecallRecordItem['how'] => {
    if (!m.why) return 'always';
    if (m.why.via) return 'with';
    const [byMeaning, byWords] = [(vec.get(m.id) ?? 0) > 0, text.has(m.id)]; // the weakest of several word matches scores 0
    return byMeaning && byWords ? 'both' : byMeaning ? 'meaning' : 'words';
  };
  const given = (m: RecallItem): RecallRecordItem => ({ id: m.id, role: roleOf(m.kind), how: how(m), ...(m.why?.via && { via: m.why.via }) });
  let recallId: string | null = null;
  if (!ctx.readOnly) {
    const at = ctx.now();
    tx(db, () => {
      recallId = recordAnswer(ctx, [...rules, ...lessons, ...memories].map(given));
      if (!returned.length) return;
      const bump = db.prepare('UPDATE memories SET recall_count = recall_count + 1, last_recalled_at = ? WHERE id = ?');
      for (const id of returned) bump.run(at.toISOString(), id);
      markUsed(db, returned, at);
      appendEvent(db, { type: 'recalled', data: { ids: returned, searchMode }, at });
    });
  }

  return { rules, rulesTokenEstimate, rulesExceedBudget: rulesTokenEstimate > tokenBudget, lessons, memories, usedTokens, searchMode, recallId };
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
    learnTogether(ctx, memoryIds, helpful);
    if (helpful) settleTrials(ctx, memoryIds);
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
