import type { Finder } from '@hypersynapse/protocol';
import { getSetting } from '../settings/settings.js';
import { ON_TRIAL_SQL } from './labels.js';
import { mayAsk } from './ledger.js';
import { alike, loadCandidates, pool, USABLE_SQL, WELL_USED, type Candidate } from './pool.js';
import type { Ctx } from '../rpc/dispatch.js';

/** What reflection looks for. Matching tasks to lessons is asked in the same idle time, but finds nothing new: see proof/match.ts. */
export const LOOKS = ['repeated_trouble', 'worked_before', 'used_together', 'unlikely_pair', 'close_call'] as const satisfies readonly Finder[];
export type Look = (typeof LOOKS)[number];

export const QUESTIONS: Readonly<Record<Look, string>> = {
  repeated_trouble: 'These attempts ran into trouble. What do they have in common, and what should be done differently next time?',
  worked_before: 'These attempts all worked. Is there one method behind them that is worth writing down?',
  used_together: 'These two memories keep being useful together. How are they related, if they are?',
  unlikely_pair: 'These two memories are of different kinds and nothing connects them yet. Does one of them help with the other?',
  close_call: 'These two memories are nearly alike. Do they say the same thing, contradict each other, or are both true?'
};

const GROUP = 6;
const MAX_MEMBERS = 8;
const MAX_CHARS = 8000; // about 2,000 tokens
const ALIKE = 0.45;
const NEARLY_SAME = 0.6;
const TIED = 0.4;
/** What more than this many share says nothing about two of them. */
const RARE = 5;
/** A neighbour, a tag, or two words. One word in common is chance. */
const ENOUGH = 2;
const PAIRS_READ = 1000;

/** At most 8 members and 8,000 characters. Long bodies are cut to an equal share; short ones stay whole. */
export function fitToBudget(group: Candidate[]): Candidate[] {
  const members = group.slice(0, MAX_MEMBERS);
  let left = MAX_CHARS - members.reduce((n, m) => n + m.title.length, 0);
  const room = new Map<string, number>();
  [...members].sort((a, b) => a.body.length - b.body.length).forEach((m, i) => {
    const share = Math.min(m.body.length, Math.floor(left / (members.length - i)));
    room.set(m.id, share);
    left -= share;
  });
  return members.map((m) => {
    const share = room.get(m.id)!;
    if (m.body.length <= share) return m;
    // Never half of a character pair.
    return { ...m, body: `${m.body.slice(0, share - 2).replace(/[\uD800-\uDBFF]$/, '')} …` };
  });
}

/** Seeds in order, each with the memories most like it: the first group of at least `least` that may be asked about. */
function gather(ctx: Ctx, finder: Finder, all: Candidate[], least: number, skip: (ids: string[]) => boolean): Candidate[] | null {
  const known = new Float32Array(all.length * all.length).fill(-1);
  for (const [s, seed] of all.entries()) {
    const near: Array<{ c: Candidate; score: number }> = [];
    for (const [i, c] of all.entries()) {
      if (c === seed) continue;
      let score = known[s * all.length + i];
      if (score < 0) score = known[i * all.length + s] = Math.max(0, alike(seed, c));
      if (score >= ALIKE) near.push({ c, score });
    }
    if (near.length + 1 < least) continue;
    near.sort((a, b) => b.score - a.score);
    const group = [seed, ...near.slice(0, GROUP - 1).map((n) => n.c)];
    if (!skip(group.map((m) => m.id)) && mayAsk(ctx, finder, group)) return group;
  }
  return null;
}

function repeatedTrouble(ctx: Ctx): Candidate[] | null {
  const all = pool(ctx, 'repeated_trouble', 'experiences', "x.outcome IN ('failure', 'partial') OR json_array_length(x.data_json, '$.failed') > 0");
  // One lesson over two of them: that trouble is understood.
  const covered = ctx.db.prepare(`SELECT 1 FROM links l JOIN memories m ON m.id = l.from_id AND m.kind = 'lesson' AND m.status = 'active'
    WHERE l.to_id IN (SELECT value FROM json_each(?)) AND l.type IN ('learned_from', 'derived_from', 'about')
    GROUP BY l.from_id HAVING count(DISTINCT l.to_id) > 1 LIMIT 1`);
  return gather(ctx, 'repeated_trouble', all, 2, (ids) => covered.get(JSON.stringify(ids)) !== undefined);
}

function workedBefore(ctx: Ctx): Candidate[] | null {
  const all = pool(ctx, 'worked_before', 'experiences', "x.outcome = 'success'");
  const covered = ctx.db.prepare(`SELECT 1 FROM links l JOIN memories m ON m.id = l.from_id AND m.kind = 'skill' AND m.status = 'active'
    WHERE l.to_id IN (SELECT value FROM json_each(?)) AND l.type = 'derived_from' LIMIT 1`);
  return gather(ctx, 'worked_before', all, 3, (ids) => covered.get(JSON.stringify(ids)) !== undefined);
}

/** SQL: some link joins the two, not counting what reflection only tries out. */
const JOINED_SQL = (a: string, b: string) => `EXISTS (SELECT 1 FROM links l
  WHERE ((l.from_id = ${a} AND l.to_id = ${b}) OR (l.from_id = ${b} AND l.to_id = ${a})) AND NOT ${ON_TRIAL_SQL})`;

function usedTogether(ctx: Ctx): Candidate[] | null {
  const usable = (id: string) => `EXISTS (SELECT 1 FROM memories m WHERE m.id = ${id} AND ${USABLE_SQL})`;
  const faded = 't.strength * exp(-max(0, julianday(?) - julianday(t.updated_at)) / ?)';
  const pairs = ctx.db.prepare(`SELECT t.a, t.b FROM (SELECT t.a, t.b, ${faded} AS now FROM associations t WHERE t.strength >= ${TIED}) t
    WHERE t.now >= ${TIED} AND ${usable('t.a')} AND ${usable('t.b')} AND NOT ${JOINED_SQL('t.a', 't.b')}
    ORDER BY t.now DESC, t.a, t.b LIMIT ${PAIRS_READ}`)
    .all(ctx.now().toISOString(), getSetting(ctx.db, 'associations.fadeDays')) as Array<{ a: string; b: string }>;
  for (const { a, b } of pairs) {
    const group = loadCandidates(ctx, [a, b]);
    if (mayAsk(ctx, 'used_together', group)) return group;
  }
  return null;
}

/** The pairs, best first, until one may be asked about. */
function firstPair(ctx: Ctx, finder: Finder, pairs: Array<{ a: Candidate; b: Candidate; score: number }>, skip: (a: string, b: string) => boolean): Candidate[] | null {
  pairs.sort((x, y) => y.score - x.score);
  for (const { a, b } of pairs) if (!skip(a.id, b.id) && mayAsk(ctx, finder, [a, b])) return [a, b];
  return null;
}

function unlikelyPair(ctx: Ctx): Candidate[] | null {
  const all = pool(ctx, 'unlikely_pair', 'wellUsed', `m.recall_count >= ${WELL_USED}`);
  // What two memories may share, and how much each kind of sharing says. The fewer share it, the more it says.
  const holders = new Map<string, { weight: number; who: Set<Candidate> }>();
  const hold = (key: string, weight: number, c: Candidate) => {
    const h = holders.get(key) ?? { weight, who: new Set() };
    h.who.add(c);
    holders.set(key, h);
  };
  const neighbours = ctx.db.prepare(`SELECT l.to_id AS id FROM links l WHERE l.from_id = ? AND NOT ${ON_TRIAL_SQL}
    UNION SELECT l.from_id FROM links l WHERE l.to_id = ? AND NOT ${ON_TRIAL_SQL} LIMIT 50`);
  for (const c of all) {
    for (const n of neighbours.all(c.id, c.id) as Array<{ id: string }>) hold(`n:${n.id}`, 3, c);
    for (const t of c.tags) hold(`t:${t}`, 2, c);
    for (const w of c.words) if (w.length > 3) hold(`w:${w}`, 1, c);
  }
  const order = new Map(all.map((c, i) => [c, i]));
  const pairs = new Map<string, { a: Candidate; b: Candidate; score: number; shared: number }>();
  for (const { weight, who } of holders.values()) {
    if (who.size < 2 || who.size > RARE) continue;
    const list = [...who];
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        if (list[i].kind === list[j].kind) continue;
        const [a, b] = order.get(list[i])! < order.get(list[j])! ? [list[i], list[j]] : [list[j], list[i]];
        const pair = pairs.get(`${a.id} ${b.id}`) ?? { a, b, score: 0, shared: 0 };
        pair.shared += weight;
        pair.score += weight / (who.size - 1);
        pairs.set(`${a.id} ${b.id}`, pair);
      }
    }
  }
  const joined = ctx.db.prepare(`SELECT ${JOINED_SQL('p.a', 'p.b')} AS joined FROM (SELECT ? AS a, ? AS b) p`);
  return firstPair(ctx, 'unlikely_pair', [...pairs.values()].filter((p) => p.shared >= ENOUGH), (a, b) => (joined.get(a, b) as { joined: number }).joined === 1);
}

function closeCall(ctx: Ctx): Candidate[] | null {
  const all = pool(ctx, 'close_call', 'statements', "+m.kind IN ('lesson', 'knowledge')");
  const pairs: Array<{ a: Candidate; b: Candidate; score: number }> = [];
  for (let i = 0; i < all.length; i += 1) {
    for (let j = i + 1; j < all.length; j += 1) {
      if (all[i].kind !== all[j].kind) continue;
      const score = alike(all[i], all[j]);
      if (score >= NEARLY_SAME) pairs.push({ a: all[i], b: all[j], score });
    }
  }
  const settled = ctx.db.prepare("SELECT 1 FROM links l, (SELECT ? AS a, ? AS b) p WHERE l.type IN ('supersedes', 'contradicts') AND ((l.from_id = p.a AND l.to_id = p.b) OR (l.from_id = p.b AND l.to_id = p.a)) LIMIT 1");
  return firstPair(ctx, 'close_call', pairs, (a, b) => settled.get(a, b) !== undefined);
}

const LOOK: Readonly<Record<Look, (ctx: Ctx) => Candidate[] | null>> = {
  repeated_trouble: repeatedTrouble, worked_before: workedBefore, used_together: usedTogether, unlikely_pair: unlikelyPair, close_call: closeCall
};

/** A group worth asking about, or null. Bodies are whole: `fitToBudget` cuts what is sent. */
export function find(ctx: Ctx, finder: Look): Candidate[] | null {
  return LOOK[finder](ctx);
}
