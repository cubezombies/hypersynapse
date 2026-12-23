import type { GraphFilters, GNode, GEdge, ParamsOf, LinkType } from '@hypersynapse/protocol';
import { ftsQuery } from '../search/fts.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';

interface NodeRow { id: string; kind: GNode['kind']; title: string; confidence: number; recall_count: number; status: GNode['status']; trust: GNode['trust']; reflected: number }
interface LinkRow { id: string; from_id: string; to_id: string; type: LinkType }

const KIND_CLUSTER = 'cluster:kind:';
const NODE_COLUMNS = 'm.id, m.kind, m.title, m.confidence, m.recall_count, m.status, m.trust, EXISTS (SELECT 1 FROM reflected_memories x WHERE x.memory_id = m.id) AS reflected';

/** The filters as SQL over `memories m`; also used by the brain's search. */
export function filterSql(filters: GraphFilters = {}): { sql: string; args: Array<string | number> } {
  const parts: string[] = [];
  const args: Array<string | number> = [];
  const inList = (column: string, values?: readonly string[]) => {
    if (values && values.length) {
      parts.push(`${column} IN (${values.map(() => '?').join(', ')})`);
      args.push(...values);
    }
  };
  inList('m.kind', filters.kinds);
  inList('m.status', filters.status ?? ['active', 'proposed']);
  inList('m.trust', filters.trust);
  for (const tag of filters.tags ?? []) {
    parts.push('EXISTS (SELECT 1 FROM json_each(m.tags) WHERE value = ?)');
    args.push(tag);
  }
  if (filters.from) { parts.push('m.created_at >= ?'); args.push(filters.from); }
  if (filters.to) { parts.push('m.created_at <= ?'); args.push(filters.to); }
  if (filters.search !== undefined) {
    const q = ftsQuery(filters.search);
    if (q) {
      parts.push('m.seq IN (SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?)');
      args.push(q);
    } else {
      parts.push('0');
    }
  }
  return { sql: parts.length ? parts.join(' AND ') : '1', args };
}

const toNode = (r: NodeRow): GNode => ({
  id: r.id, type: 'memory', kind: r.kind, title: r.title, confidence: r.confidence, recallCount: r.recall_count, status: r.status, trust: r.trust,
  ...(r.reflected ? { fromReflection: true as const } : {})
});
const toEdge = (r: LinkRow): GEdge => ({ id: r.id, from: r.from_id, to: r.to_id, type: r.type });

function linksAmong(ctx: Ctx, ids: Set<string>): GEdge[] {
  if (ids.size === 0) return [];
  // One pass over the link table; vault link counts are small enough to filter in memory.
  const rows = ctx.db.prepare('SELECT id, from_id, to_id, type FROM links ORDER BY id').all() as unknown as LinkRow[];
  return rows.filter((r) => ids.has(r.from_id) && ids.has(r.to_id)).map(toEdge);
}

/** Matching memories, split into entities, members of each entity (via `about`), and loose memories by kind. */
function partition(ctx: Ctx, filters?: GraphFilters) {
  const w = filterSql(filters);
  const rows = ctx.db.prepare(`SELECT ${NODE_COLUMNS} FROM memories m WHERE ${w.sql} ORDER BY m.updated_at DESC, m.id DESC`).all(...w.args) as unknown as NodeRow[];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const entities = rows.filter((r) => r.kind === 'entity');
  const entityIds = new Set(entities.map((e) => e.id));
  const members = new Map<string, string[]>(entities.map((e) => [e.id, []]));
  const tied = new Set<string>();
  const about = ctx.db.prepare("SELECT from_id, to_id FROM links WHERE type = 'about'").all() as Array<{ from_id: string; to_id: string }>;
  for (const l of about) {
    if (entityIds.has(l.to_id) && byId.has(l.from_id) && !entityIds.has(l.from_id)) {
      members.get(l.to_id)!.push(l.from_id);
      tied.add(l.from_id);
    }
  }
  const loose = new Map<string, NodeRow[]>();
  for (const r of rows) {
    if (r.kind === 'entity' || tied.has(r.id)) continue;
    const list = loose.get(r.kind!) ?? [];
    list.push(r);
    loose.set(r.kind!, list);
  }
  return { rows, byId, entities, members, loose };
}

export function graphSnapshot(ctx: Ctx, p: ParamsOf<'graph.snapshot'>) {
  const limit = p.limit ?? 2000;

  if (p.mode === 'full') {
    const w = filterSql(p.filters);
    const total = (ctx.db.prepare(`SELECT count(*) AS n FROM memories m WHERE ${w.sql}`).get(...w.args) as { n: number }).n;
    const rows = ctx.db.prepare(`SELECT ${NODE_COLUMNS} FROM memories m WHERE ${w.sql} ORDER BY m.updated_at DESC, m.id DESC LIMIT ?`)
      .all(...w.args, limit) as unknown as NodeRow[];
    const nodes = rows.map(toNode);
    return { nodes, edges: linksAmong(ctx, new Set(rows.map((r) => r.id))), truncated: total > rows.length, totalMatching: total };
  }

  const { rows, entities, members, loose } = partition(ctx, p.filters);
  const shown = entities.slice(0, limit);
  const nodes: GNode[] = shown.map((e) => ({ ...toNode(e), memberCount: members.get(e.id)!.length }));
  for (const [kind, list] of loose) {
    nodes.push({ id: `${KIND_CLUSTER}${kind}`, type: 'cluster', kind: kind as GNode['kind'], title: kind, memberCount: list.length });
  }
  return { nodes, edges: linksAmong(ctx, new Set(shown.map((e) => e.id))), truncated: shown.length < entities.length, totalMatching: rows.length };
}

export function graphExpand(ctx: Ctx, p: ParamsOf<'graph.expand'>) {
  const limit = p.limit ?? 2000;
  const { byId, members, loose } = partition(ctx, p.filters);

  if (p.clusterId.startsWith(KIND_CLUSTER)) {
    const list = (loose.get(p.clusterId.slice(KIND_CLUSTER.length)) ?? []).slice(0, limit);
    const ids = new Set(list.map((r) => r.id));
    const edges: GEdge[] = list.map((r) => ({ id: `cm:${p.clusterId}:${r.id}`, from: p.clusterId, to: r.id, type: 'cluster_member' }));
    return { nodes: list.map(toNode), edges: [...edges, ...linksAmong(ctx, ids)] };
  }

  const entity = byId.get(p.clusterId);
  const memberIds = (members.get(p.clusterId) ?? []).slice(0, limit);
  const nodes = memberIds.map((id) => toNode(byId.get(id)!));
  if (entity) nodes.unshift(toNode(entity));
  return { nodes, edges: linksAmong(ctx, new Set(nodes.map((n) => n.id))) };
}

export function graphHandlers(): Handlers {
  return {
    'graph.snapshot': (p, ctx) => graphSnapshot(ctx, p),
    'graph.expand': (p, ctx) => graphExpand(ctx, p)
  };
}
