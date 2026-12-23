import type { RecallWeights } from '@hypersynapse/protocol';

/** Why a memory was recalled: its score by signal. The parts add up to the score. */
export interface Why {
  similarity: number;
  text: number;
  confidence: number;
  recency: number;
  association: number;
  /** The memory that brought this one in by association; null when the query reached it directly. */
  via: string | null;
}

/**
 * The app's weights scaled to sum to 1. Without vectors the similarity weight is dropped and the rest scale
 * up; weights that leave nothing else (similarity only) fall back to the text match.
 */
export function effectiveWeights(w: RecallWeights, hybrid: boolean): RecallWeights {
  const similarity = hybrid ? w.similarity : 0;
  const sum = similarity + w.text + w.confidence + w.recency;
  if (sum <= 0) return { similarity: 0, text: 1, confidence: 0, recency: 0 };
  return { similarity: similarity / sum, text: w.text / sum, confidence: w.confidence / sum, recency: w.recency / sum };
}

/** Score of a memory the query reached: `v` cosine and `t` text match, both 0..1. `w` comes from effectiveWeights. */
export function directScore(s: { v: number; t: number; confidence: number; ageDays: number }, w: RecallWeights, recencyDays: number): { score: number; why: Why } {
  const why: Why = {
    similarity: w.similarity * s.v,
    text: w.text * s.t,
    confidence: w.confidence * s.confidence,
    recency: w.recency * Math.exp(-Math.max(0, s.ageDays) / recencyDays),
    association: 0,
    via: null
  };
  return { score: why.similarity + why.text + why.confidence + why.recency, why };
}
