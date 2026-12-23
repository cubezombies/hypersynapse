import type { ParamsOf, ResultOf } from '@hypersynapse/protocol';
import { readMeta, writeMeta } from '../store/db.js';
import { reflectedNews, waitingForUser } from '../reflection/settle.js';
import { HELD_SQL } from '../wrong/held.js';
import { doubtfulLessons } from '../proof/act.js';
import { builtOnWrong } from '../wrong/wrong.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';

const SEEN_KEY = 'catchup_seen_at';
const FIRST_LOOK_MS = 7 * 86_400_000;
/** Most items per section, and most memories named per item; the counts stay whole. */
const SHOWN = 50;
/** "Used most" is worked out from this many of the latest recalls: reading every one would hold up a busy vault. */
const WEIGHED = 20_000;

type Section = ResultOf<'catchup.get'>['sections'][number];
type Item = Section['items'][number];

/** What was built on something wrong, proposed rules, contradictions and suggested merges wait for the user however old they are. */
function needsYou(ctx: Ctx): Section {
  const wrong = builtOnWrong(ctx, SHOWN);
  const doubtful = doubtfulLessons(ctx);
  const rows = ctx.db.prepare(`SELECT id, created_at FROM memories WHERE kind = 'rule' AND status = 'proposed' AND NOT ${HELD_SQL('memories')} ORDER BY seq DESC`).all() as Array<{ id: string; created_at: string }>;
  const rules = rows.slice(0, SHOWN - wrong.items.length).map((r): Item => ({ type: 'rule_proposed', at: r.created_at, memoryIds: [r.id], count: 1 }));
  const asked = waitingForUser(ctx, SHOWN - wrong.items.length - rules.length);
  return { id: 'needs_you', total: wrong.total + rows.length + asked.total + doubtful.length, items: [...wrong.items, ...rules, ...asked.items, ...doubtful].slice(0, SHOWN) };
}

function reflected(ctx: Ctx, since: string, until: string): Section {
  return { id: 'reflected', ...reflectedNews(ctx, since, until, SHOWN) };
}

function learned(ctx: Ctx, since: string, until: string): Section {
  // Of the episodes only recorded experiences are news: an app may write a plain episode every turn.
  const from = `FROM events e JOIN memories m ON m.id = e.memory_id AND m.status = 'active'
    WHERE e.at > ? AND e.at <= ? AND (e.type IN ('lesson_promoted', 'lesson_demoted')
      OR (e.type = 'written' AND NOT EXISTS (SELECT 1 FROM reflected_memories r WHERE r.memory_id = m.id AND r.reflection_id IS NOT NULL) AND (m.kind IN ('lesson', 'knowledge', 'skill')
        OR (m.kind = 'episode' AND EXISTS (SELECT 1 FROM experiences x WHERE x.memory_id = m.id)))))`;
  const total = (ctx.db.prepare(`SELECT count(*) AS n ${from}`).get(since, until) as { n: number }).n;
  const rows = ctx.db.prepare(`SELECT CASE WHEN e.type = 'lesson_demoted' AND json_extract(e.data_json, '$.by') = 'proof' THEN 'lesson_no_help' ELSE e.type END AS type, e.at, e.memory_id ${from} ORDER BY e.id DESC LIMIT ${SHOWN}`).all(since, until) as Array<{ type: string; at: string; memory_id: string }>;
  return { id: 'learned', total, items: rows.map((r) => ({ type: r.type, at: r.at, memoryIds: [r.memory_id], count: 1 })) };
}

/** Recalls as one item. Compacted days keep only a count and the distinct ids, so each id counts once there. */
function used(ctx: Ctx, since: string, until: string): Section {
  const from = "FROM events WHERE at > ? AND at <= ? AND type IN ('recalled', 'recalls_compacted')";
  const { total, newest } = ctx.db.prepare(`SELECT coalesce(sum(CASE type WHEN 'recalled' THEN 1 ELSE json_extract(data_json, '$.count') END), 0) AS total, max(at) AS newest ${from}`)
    .get(since, until) as { total: number; newest: string };
  const rows = ctx.db.prepare(`SELECT data_json ${from} ORDER BY at DESC LIMIT ${WEIGHED}`).all(since, until) as Array<{ data_json: string }>;
  const uses = new Map<string, number>();
  for (const r of rows) {
    const data = JSON.parse(r.data_json) as { ids?: string[] };
    for (const id of data.ids ?? []) uses.set(id, (uses.get(id) ?? 0) + 1);
  }
  const memoryIds = [...uses].sort((a, b) => b[1] - a[1]).slice(0, SHOWN).map(([id]) => id);
  return { id: 'used', total, items: total ? [{ type: 'recalls', at: newest, memoryIds, count: total }] : [] };
}

function tidied(ctx: Ctx, since: string, until: string): Section {
  const rows = ctx.db.prepare("SELECT at, data_json FROM events WHERE at > ? AND at <= ? AND type = 'swept' ORDER BY id DESC").all(since, until) as Array<{ at: string; data_json: string }>;
  const stillArchived = ctx.db.prepare("SELECT 1 FROM json_each(?) j JOIN memories m ON m.id = j.value WHERE m.status = 'archived' LIMIT 1");
  const items = rows.slice(0, SHOWN).map((r): Item => {
    const data = JSON.parse(r.data_json) as { sweepId: string; kind: string; count: number; ids: string[] };
    if (data.kind !== 'archive') return { type: 'deleted', at: r.at, memoryIds: [], count: data.count };
    const item: Item = { type: 'archived', at: r.at, memoryIds: data.ids.slice(0, SHOWN), count: data.count };
    if (stillArchived.get(JSON.stringify(data.ids))) item.undo = { sweepId: data.sweepId };
    return item;
  });
  return { id: 'tidied', total: rows.length, items };
}

function lastSeen(ctx: Ctx, now: string): string | null {
  const stored = readMeta(ctx.db, SEEN_KEY);
  return stored && stored <= now ? stored : null; // a clock that once ran ahead must not hide what is new
}

/** What happened since the user last looked: counted here, put into words by the window. */
export function catchUp(ctx: Ctx, p: ParamsOf<'catchup.get'>) {
  const now = ctx.now();
  const until = now.toISOString();
  const since = p.since ? new Date(p.since).toISOString() : lastSeen(ctx, until) ?? new Date(now.getTime() - FIRST_LOOK_MS).toISOString();
  const sections = [needsYou(ctx), reflected(ctx, since, until), learned(ctx, since, until), used(ctx, since, until), tidied(ctx, since, until)].filter((s) => s.total > 0);
  return { since, until, sections };
}

export function catchUpSeen(ctx: Ctx, p: ParamsOf<'catchup.seen'>) {
  const now = ctx.now().toISOString();
  const until = new Date(p.until).toISOString();
  const next = until < now ? until : now;
  const current = lastSeen(ctx, now);
  if (!current || next > current) writeMeta(ctx.db, SEEN_KEY, next);
  return { ok: true as const };
}

export function catchUpHandlers(): Handlers {
  return {
    'catchup.get': (p, ctx) => catchUp(ctx, p),
    'catchup.seen': (p, ctx) => catchUpSeen(ctx, p)
  };
}
