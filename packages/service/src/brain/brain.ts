import { KINDS, STATUSES, BRAIN_FLAGS, type Kind, type LinkType, type ParamsOf, type Status } from '@hypersynapse/protocol';
import { filterSql } from '../graph/graph.js';
import { ftsQuery } from '../search/fts.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';

interface Row {
  seq: number; id: string; kind: Kind; status: Status; trust: string; proven: number | null; reflected: number;
  created_at: string; last_used_at: string | null; recall_count: number;
}

const marks = (values: readonly unknown[]) => values.map(() => '?').join(', ');
const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const ALIVE = "('active', 'proposed')";

/** One page of the whole vault as parallel columns: small on the wire, and short enough that recalls run in between. */
export function brainPage(ctx: Ctx, p: ParamsOf<'brain.page'>) {
  const statuses = p.statuses?.length ? p.statuses : (['active', 'proposed'] as const);
  const total = (ctx.db.prepare(`SELECT count(*) AS n FROM memories WHERE status IN (${marks(statuses)})`).get(...statuses) as { n: number }).n;
  const where = p.ids ? `m.id IN (${marks(p.ids)})` : `m.seq > ? AND m.status IN (${marks(statuses)})`;
  const args = p.ids ?? [p.after ?? 0, ...statuses];
  const limit = p.ids ? p.ids.length : p.limit;
  const rows = ctx.db.prepare(`SELECT m.seq, m.id, m.kind, m.status, m.trust, s.proven, EXISTS (SELECT 1 FROM reflected_memories x WHERE x.memory_id = m.id) AS reflected, m.created_at, m.last_used_at, m.recall_count
    FROM memories m LEFT JOIN lesson_state s ON s.memory_id = m.id WHERE ${where} ORDER BY m.seq LIMIT ?`)
    .all(...args, limit + 1) as unknown as Row[];
  const more = rows.length > limit;
  if (more) rows.pop();
  return {
    kinds: [...KINDS],
    statuses: [...STATUSES],
    columns: {
      seq: rows.map((r) => r.seq),
      id: rows.map((r) => r.id),
      kind: rows.map((r) => KINDS.indexOf(r.kind)),
      status: rows.map((r) => STATUSES.indexOf(r.status)),
      flags: rows.map((r) => (r.proven ? BRAIN_FLAGS.proven : 0) | (r.trust === 'trusted' ? BRAIN_FLAGS.trusted : 0) | (r.reflected ? BRAIN_FLAGS.reflected : 0)),
      createdAt: rows.map((r) => seconds(r.created_at)),
      lastUsedAt: rows.map((r) => (r.last_used_at ? seconds(r.last_used_at) : null)),
      recallCount: rows.map((r) => r.recall_count)
    },
    next: more ? rows[rows.length - 1].seq : null,
    total
  };
}

export function brainTitles(ctx: Ctx, p: ParamsOf<'brain.titles'>) {
  return { items: ctx.db.prepare(`SELECT id, title FROM memories WHERE id IN (${marks(p.ids)})`).all(...p.ids) as Array<{ id: string; title: string }> };
}

/** Everything that ties the given memories to living ones: recorded links first, then what proved useful together. */
export function brainConnections(ctx: Ctx, p: ParamsOf<'brain.connections'>) {
  const inIds = marks(p.ids);
  const both = [...p.ids, ...p.ids];
  const alive = (x: string, y: string) => `EXISTS (SELECT 1 FROM memories WHERE id = ${x} AND status IN ${ALIVE})
    AND EXISTS (SELECT 1 FROM memories WHERE id = ${y} AND status IN ${ALIVE})`;
  const linkWhere = `(l.from_id IN (${inIds}) OR l.to_id IN (${inIds})) AND ${alive('l.from_id', 'l.to_id')}`;
  const tieWhere = `(t.a IN (${inIds}) OR t.b IN (${inIds})) AND ${alive('t.a', 't.b')}`;
  const count = (sql: string) => (ctx.db.prepare(sql).get(...both) as { n: number }).n;
  const total = count(`SELECT count(*) AS n FROM links l WHERE ${linkWhere}`) + count(`SELECT count(*) AS n FROM associations t WHERE ${tieWhere}`);
  const linkRows = ctx.db.prepare(`SELECT l.id, l.from_id AS "from", l.to_id AS "to", l.type,
    EXISTS (SELECT 1 FROM reflected_links x WHERE x.link_id = l.id) AS reflected FROM links l WHERE ${linkWhere}
    ORDER BY l.type = 'contradicts' DESC, l.id DESC LIMIT ?`).all(...both, p.limit) as Array<{ id: string; from: string; to: string; type: LinkType; reflected: number }>;
  const links = linkRows.map(({ reflected, ...l }) => (reflected ? { ...l, fromReflection: true as const } : l));
  const associations = ctx.db.prepare(`SELECT t.a, t.b, t.strength FROM associations t WHERE ${tieWhere} ORDER BY t.strength DESC, t.a, t.b LIMIT ?`)
    .all(...both, p.limit - links.length) as Array<{ a: string; b: string; strength: number }>;
  return { links, associations, total };
}

/** Which memories the filters keep, as `seq` numbers, so a search can dim dots that are already loaded. Best match first when searching. */
export function brainMatch(ctx: Ctx, p: ParamsOf<'brain.match'>) {
  const w = filterSql(p.filters);
  const query = p.filters.search === undefined ? null : ftsQuery(p.filters.search);
  const rows = query
    ? ctx.db.prepare(`SELECT m.seq FROM memories_fts JOIN memories m ON m.seq = memories_fts.rowid WHERE memories_fts MATCH ? AND ${w.sql} ORDER BY bm25(memories_fts), m.seq`).all(query, ...w.args)
    : ctx.db.prepare(`SELECT m.seq FROM memories m WHERE ${w.sql} ORDER BY m.seq`).all(...w.args);
  const seqs = (rows as Array<{ seq: number }>).map((r) => r.seq);
  return { seqs, total: seqs.length };
}

export function brainHandlers(): Handlers {
  return {
    'brain.page': (p, ctx) => brainPage(ctx, p),
    'brain.titles': (p, ctx) => brainTitles(ctx, p),
    'brain.connections': (p, ctx) => brainConnections(ctx, p),
    'brain.match': (p, ctx) => brainMatch(ctx, p)
  };
}
