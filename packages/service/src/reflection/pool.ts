import type { Experience, Finder, Kind } from '@hypersynapse/protocol';
import { fromBlob } from '../embeddings/embeddings.js';
import { wordTokens } from '../search/fts.js';
import { readMeta, writeMeta } from '../store/db.js';
import { UNPROVEN_REFLECTION_SQL } from './labels.js';
import { contentHash } from './ledger.js';
import { HELD_SQL } from '../wrong/held.js';
import type { Ctx } from '../rpc/dispatch.js';

const NEWEST = 150;
const MOST_USED = 100;
const OLDER = 50;
/** Recalled this often, a memory counts as well used. */
export const WELL_USED = 3;
/** Likeness looks at the start of a text: enough to tell what it is about, and never slow. */
const COMPARED = 2000;

export interface Candidate {
  id: string;
  kind: Kind;
  title: string;
  body: string;
  tags: string[];
  hash: string;
  outcome?: Experience['outcome'];
  words: Set<string>;
  /** Of length 1, so that a product of two is their cosine. */
  vector?: Float32Array;
}

/** SQL: memory `m` may be thought about. Proposals and what nobody has borne out yet never are. */
const FIT_SQL = `m.damaged = 0 AND m.kind != 'rule' AND NOT ${HELD_SQL('m')} AND NOT ${UNPROVEN_REFLECTION_SQL}`;
export const USABLE_SQL = `m.status = 'active' AND ${FIT_SQL}`;

export const wordsOf = (text: string) => new Set(wordTokens(text.slice(0, COMPARED)).filter((w) => w.length > 2));

function unit(v: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < v.length; i += 1) sum += v[i] * v[i];
  const length = Math.sqrt(sum);
  if (length) for (let i = 0; i < v.length; i += 1) v[i] /= length;
  return v;
}

function product(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
}

/** The memories themselves, in the order of `ids`. */
export function loadCandidates(ctx: Ctx, ids: readonly string[]): Candidate[] {
  const { db } = ctx;
  const wanted = JSON.stringify(ids);
  const rows = db.prepare(`SELECT m.id, m.kind, m.title, m.body, m.tags, x.outcome, x.situation
    FROM memories m LEFT JOIN experiences x ON x.memory_id = m.id WHERE m.id IN (SELECT value FROM json_each(?))`).all(wanted) as
    Array<{ id: string; kind: Kind; title: string; body: string; tags: string; outcome: Experience['outcome'] | null; situation: string | null }>;
  const vectors = new Map<string, Float32Array>();
  // Vectors of different models cannot be compared: use the model most of these have.
  const model = db.prepare('SELECT model_id AS id FROM embeddings WHERE memory_id IN (SELECT value FROM json_each(?)) GROUP BY model_id ORDER BY count(*) DESC, model_id LIMIT 1').get(wanted) as { id: string } | undefined;
  if (model) {
    for (const r of db.prepare('SELECT memory_id, vector FROM embeddings WHERE model_id = ? AND memory_id IN (SELECT value FROM json_each(?))').all(model.id, wanted) as Array<{ memory_id: string; vector: Uint8Array }>) {
      vectors.set(r.memory_id, unit(fromBlob(r.vector)));
    }
  }
  const byId = new Map(rows.map((r) => {
    const tags = JSON.parse(r.tags) as string[];
    // An experience is alike when its situation is; how each was solved is what the model is asked about.
    const words = wordsOf(r.situation ?? `${r.title}\n${r.body}`);
    const c: Candidate = { id: r.id, kind: r.kind, title: r.title, body: r.body, tags, words, hash: contentHash({ title: r.title, body: r.body, tags }) };
    if (r.outcome) c.outcome = r.outcome;
    const vector = vectors.get(r.id);
    if (vector) c.vector = vector;
    return [r.id, c];
  }));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

/** Below this many it is quicker to read those that qualify, by index, than to walk back through the vault. */
const FEW = 5000;
/** Where a finder's memories come from: how many there are at most, and how to read them when they are few. */
const SOURCES = {
  experiences: {
    count: 'SELECT count(*) AS n FROM experiences',
    few: "FROM experiences x CROSS JOIN memories m ON m.id = x.memory_id WHERE m.status = 'active' AND"
  },
  statements: {
    count: "SELECT count(*) AS n FROM memories WHERE status = 'active' AND kind IN ('lesson', 'knowledge')",
    few: "FROM memories m INDEXED BY memories_kind_status LEFT JOIN experiences x ON x.memory_id = m.id WHERE m.status = 'active' AND m.kind IN ('lesson', 'knowledge') AND"
  },
  wellUsed: {
    count: `SELECT count(*) AS n FROM memories WHERE status = 'active' AND recall_count >= ${WELL_USED}`,
    few: `FROM memories m INDEXED BY memories_most_used LEFT JOIN experiences x ON x.memory_id = m.id WHERE m.status = 'active' AND m.recall_count >= ${WELL_USED} AND`
  }
} as const;

/**
 * The memories a finder starts from: the newest, the most used, and a slice further back that moves on with every
 * call, so nothing in an old vault is out of reach for good. `where` narrows it (SQL over `m`, and `x` for experiences).
 */
export function pool(ctx: Ctx, finder: Finder, source: keyof typeof SOURCES, where: string): Candidate[] {
  const { db } = ctx;
  const fit = `${FIT_SQL} AND (${where})`;
  const few = (db.prepare(SOURCES[source].count).get() as { n: number }).n < FEW;
  const all = "FROM memories m LEFT JOIN experiences x ON x.memory_id = m.id WHERE";
  // The plus sign keeps SQLite off the index on status: walking back from the newest stops after a few rows.
  const walk = `${few ? SOURCES[source].few : `${all} +m.status = 'active' AND`} ${fit}`;
  const byUse = `${few ? SOURCES[source].few : `${all} m.status = 'active' AND`} ${fit}`;
  const read = (sql: string, ...args: number[]) => db.prepare(sql).all(...args) as Array<{ id: string; seq: number }>;
  const newest = read(`SELECT m.id, m.seq ${walk} ORDER BY m.seq DESC LIMIT ${NEWEST}`);
  if (newest.length < NEWEST) return loadCandidates(ctx, newest.map((r) => r.id));

  const used = read(`SELECT m.id, m.seq ${byUse} ORDER BY m.recall_count DESC, m.seq DESC LIMIT ${MOST_USED}`);
  const key = `reflection.cursor.${finder}`;
  const edge = newest[newest.length - 1].seq;
  const cursor = Math.min(Number(readMeta(db, key) ?? edge), edge);
  const older = read(`SELECT m.id, m.seq ${walk} AND m.seq < ? ORDER BY m.seq DESC LIMIT ${OLDER}`, cursor);
  writeMeta(db, key, String(older.length < OLDER ? edge : older[older.length - 1].seq));
  return loadCandidates(ctx, [...new Set([...newest, ...used, ...older].map((r) => r.id))]);
}

/** How alike two memories are, 0 to 1: by words, or by meaning when both have a vector. */
export function alike(a: Candidate, b: Candidate): number {
  let shared = 0;
  const [small, large] = a.words.size < b.words.size ? [a.words, b.words] : [b.words, a.words];
  for (const w of small) if (large.has(w)) shared += 1;
  const total = a.words.size + b.words.size;
  const words = total ? (2 * shared) / total : 0;
  return a.vector && b.vector ? Math.max(words, product(a.vector, b.vector)) : words;
}
