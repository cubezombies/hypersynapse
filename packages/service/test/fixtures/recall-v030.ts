import type { Ctx } from '../../src/rpc/dispatch.js';
import { putEmbedding } from '../../src/embeddings/embeddings.js';

/** The clock the golden results in recall-v030.json were taken at. */
export const FIXTURE_NOW = '2026-06-01T00:00:00.000Z';
export const FIXTURE_TEXT = { query: 'compiler cache rebuild', tokenBudget: 100_000, limit: 50 };
export const FIXTURE_HYBRID = { ...FIXTURE_TEXT, modelId: 'fixture', queryEmbedding: [1, 0.2, 0.1] };

const KINDS = ['knowledge', 'episode', 'skill', 'lesson', 'preference', 'source', 'goal', 'entity'];
const WORDS = ['compiler', 'cache', 'rebuild', 'linker', 'parser', 'window', 'theme', 'socket'];

/** 40 memories with fixed ids, kinds, confidences and ages; every second one has a vector. No links, no trusted lessons. */
export function seedRecallFixture(ctx: Ctx): void {
  const now = Date.parse(FIXTURE_NOW);
  const ins = ctx.db.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, priority, created_at, updated_at, app_id, last_used_at)
    VALUES(?, ?, ?, ?, '[]', 'active', 'model', 'untrusted', ?, NULL, ?, ?, 'vy', ?)`);
  for (let i = 0; i < 40; i += 1) {
    const id = `01GOLD${String(i).padStart(4, '0')}`;
    const words = [0, 1, 2, 3].map((k) => WORDS[(i * (k + 1) + k * 3) % WORDS.length]);
    const at = new Date(now - ((i * 37) % 400) * 86_400_000).toISOString();
    ins.run(id, KINDS[i % KINDS.length], `${words[0]} note ${i}`, `${words.slice(1).join(' ')} detail ${'pad '.repeat(i % 7)}`, ((i * 13) % 101) / 100, at, at, at);
    if (i % 2 === 0) putEmbedding(ctx.db, id, 'fixture', [Math.cos(i), Math.sin(i), ((i % 5) - 2) / 5]);
  }
}
