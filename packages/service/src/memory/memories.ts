import type { Db } from '../store/sqlite.js';
import { VaultError, ERROR_CODES, type Memory, type Actor, type ParamsOf, type Kind, type LinkType } from '@hypersynapse/protocol';
import { tx } from '../store/db.js';
import { newId } from '../ids.js';
import { memoryHash } from './hash.js';
import { scanSecrets } from '../safety/secrets.js';
import { appendEvent } from '../events/events.js';
import { experienceOf, lessonState } from '../learning/state.js';
import { memoryLabel } from '../reflection/labels.js';
import { isHeld, letGo, wrongMark } from '../wrong/held.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';

// ---- rows ----------------------------------------------------------------------------------------

interface MemoryRow {
  id: string; kind: string; title: string; body: string; tags: string; status: string; origin: string; trust: string;
  confidence: number; priority: number | null; created_at: string; updated_at: string; app_id: string;
  recall_count: number; last_recalled_at: string | null; helpful_count: number; unhelpful_count: number;
  reflected?: number; damaged?: number;
}

/** Build the search index again from the memories. Needed once text was damaged: the index cannot unlearn what it never held. */
export function rebuildSearch(db: Db): void {
  db.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')");
}

/** Tags whose stored text was damaged cannot be read; the memory still can. */
function readTags(text: string): string[] {
  try { return JSON.parse(text); } catch { return []; }
}

export function rowToMemory(r: MemoryRow): Memory {
  return {
    id: r.id,
    kind: r.kind as Memory['kind'],
    title: r.title,
    body: r.body,
    tags: readTags(r.tags),
    status: r.status as Memory['status'],
    origin: r.origin as Memory['origin'],
    trust: r.trust as Memory['trust'],
    confidence: r.confidence,
    priority: r.priority,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    appId: r.app_id,
    recallCount: r.recall_count,
    lastRecalledAt: r.last_recalled_at,
    helpfulCount: r.helpful_count,
    unhelpfulCount: r.unhelpful_count,
    ...(r.reflected ? { fromReflection: true as const } : {}),
    ...(r.damaged ? { damaged: true as const } : {})
  };
}

export const MEMORY_COLUMNS =
  'id, kind, title, body, tags, status, origin, trust, confidence, priority, created_at, updated_at, app_id, recall_count, last_recalled_at, helpful_count, unhelpful_count';
/** The columns to read a memory with: the stored ones, and whether it came from reflection. */
export const MEMORY_SELECT = `${MEMORY_COLUMNS}, EXISTS (SELECT 1 FROM reflected_memories x WHERE x.memory_id = memories.id) AS reflected, damaged`;

export function findMemory(db: Db, id: string): Memory | null {
  const row = db.prepare(`SELECT ${MEMORY_SELECT} FROM memories WHERE id = ?`).get(id) as MemoryRow | undefined;
  return row ? rowToMemory(row) : null;
}

export function requireMemory(db: Db, id: string): Memory {
  const m = findMemory(db, id);
  if (!m) throw new VaultError(ERROR_CODES.NOT_FOUND, `no memory with id ${id}`, { id });
  return m;
}

interface HashedRow { kind: string; title: string; body: string; tags: string; content_hash: string; damaged: number }
const hashedRow = (db: Db, id: string) => db.prepare('SELECT kind, title, body, tags, content_hash, damaged FROM memories WHERE id = ?').get(id) as HashedRow;

/** Whether the stored text is not what was written, as far as the fingerprint can tell. */
export function textIsDamaged(db: Db, id: string): boolean {
  const r = hashedRow(db, id);
  return r.damaged === 1 || (r.content_hash !== '' && r.content_hash !== memoryHash(r));
}

/**
 * After an edit: a new fingerprint. Text that was damaged before the edit keeps its mark, or the new fingerprint would
 * vouch for it. The user changing the text settles it: they have seen what it says.
 */
function renewHash(db: Db, id: string, wasDamaged: boolean, byUser: boolean): void {
  if (wasDamaged) rebuildSearch(db);
  if (wasDamaged && !byUser) db.prepare('UPDATE memories SET damaged = 1 WHERE id = ?').run(id);
  else db.prepare('UPDATE memories SET content_hash = ?, damaged = 0 WHERE id = ?').run(memoryHash(hashedRow(db, id)), id);
}

export function assertNoSecrets(title: string, body: string, tags: string[]): void {
  const hit = scanSecrets([title, body, ...tags].join('\n'));
  if (hit) throw new VaultError(ERROR_CODES.SECRET_DETECTED, `the memory contains a credential (${hit.type}) and was not stored`, { type: hit.type });
}

/** A reason is stored in the history, so it is held to the same rule as the memory itself. */
export function assertNoSecretInReason(reason: string | undefined): void {
  const hit = reason ? scanSecrets(reason) : null;
  if (hit) throw new VaultError(ERROR_CODES.SECRET_DETECTED, `the reason contains a credential (${hit.type}) and was not stored`, { type: hit.type });
}

/**
 * Record that memories were used now (written, revised, recalled, given feedback, linked or imported).
 * Setting the time outright also pulls a future timestamp back to now, so clock skew never shields a memory.
 */
export function markUsed(db: Db, ids: Iterable<string>, at: Date): void {
  const stmt = db.prepare('UPDATE memories SET last_used_at = ? WHERE id = ?');
  for (const id of ids) stmt.run(at.toISOString(), id);
}

export function recordRevision(
  db: Db,
  memoryId: string,
  at: Date,
  actor: Actor,
  changes: Record<string, { from: unknown; to: unknown }>,
  reason: string | null
): void {
  db.prepare('INSERT INTO revisions(id, memory_id, at, actor, changes_json, reason) VALUES(?, ?, ?, ?, ?, ?)')
    .run(newId(), memoryId, at.toISOString(), actor, JSON.stringify(changes), reason);
}

// ---- hooks later modules attach -------------------------------------------------------------------

/** Links named in memory.write; replaced by the links module's full add (supersede semantics, events). */
export type LinkAdder = (ctx: Ctx, link: { from: string; to: string; type: LinkType }) => unknown;
export type EmbeddingPutter = (db: Db, memoryId: string, modelId: string, vector: number[]) => void;
export type NearMatcher = (db: Db, input: { title: string; body: string; embedding?: { modelId: string; vector: number[] }; excludeId?: string }) => Array<{ id: string; title: string; kind: Kind; score: number }>;

const hooks: { addLink: LinkAdder; putEmbedding: EmbeddingPutter | null; nearMatches: NearMatcher | null } = {
  addLink: (ctx, { from, to, type }) => {
    requireMemory(ctx.db, to);
    ctx.db.prepare('INSERT OR IGNORE INTO links(id, from_id, to_id, type, created_at) VALUES(?, ?, ?, ?, ?)')
      .run(newId(), from, to, type, ctx.now().toISOString());
  },
  putEmbedding: null,
  nearMatches: null
};

export function setMemoryHooks(next: Partial<typeof hooks>): void {
  Object.assign(hooks, next);
}

// ---- operations ----------------------------------------------------------------------------------

function initialConfidence(p: ParamsOf<'memory.write'>): number {
  if (p.origin === 'import') return p.confidence ?? (p.trust === 'trusted' ? 0.6 : 0.4);
  if (p.trust === 'untrusted') return 0.4;
  return p.origin === 'user' ? 0.9 : 0.6;
}

export function writeMemory(ctx: Ctx, p: ParamsOf<'memory.write'>, opts: { confidence?: number } = {}) {
  const tags = p.tags ?? [];
  assertNoSecrets(p.title, p.body, tags);
  // The model cannot vouch for itself: whatever it writes is untrusted until the user approves or confirms it.
  if (p.origin === 'model') p = { ...p, trust: 'untrusted' };
  // A rule that would bind at once (a user rule) must be trusted; a model rule only becomes a proposal.
  if (p.kind === 'rule' && p.trust === 'untrusted' && p.origin !== 'model') {
    throw new VaultError(ERROR_CODES.UNTRUSTED_RULE, 'a rule cannot come from untrusted content');
  }
  const status = p.kind === 'rule' && p.origin === 'model' ? 'proposed' : 'active';
  const confidence = opts.confidence ?? initialConfidence(p);
  const now = ctx.now().toISOString();
  const id = newId();

  return tx(ctx.db, () => {
    ctx.db.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, priority, created_at, updated_at, app_id, content_hash)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, p.kind, p.title, p.body, JSON.stringify(tags), status, p.origin, p.trust, confidence, p.priority ?? null, now, now, ctx.appId,
        memoryHash({ kind: p.kind, title: p.title, body: p.body, tags: JSON.stringify(tags) }));
    markUsed(ctx.db, [id], new Date(now));
    if (p.embedding && hooks.putEmbedding) hooks.putEmbedding(ctx.db, id, p.embedding.modelId, p.embedding.vector);
    for (const link of p.links ?? []) hooks.addLink(ctx, { from: id, to: link.to, type: link.type });
    appendEvent(ctx.db, { type: 'written', memoryId: id, data: { kind: p.kind, origin: p.origin, trust: p.trust, status }, at: ctx.now() });
    const nearMatches = hooks.nearMatches
      ? hooks.nearMatches(ctx.db, { title: p.title, body: p.body, embedding: p.embedding, excludeId: id })
      : [];
    return { memory: requireMemory(ctx.db, id), nearMatches };
  });
}

export function getMemory(ctx: Ctx, { id }: { id: string }): Memory {
  const memory = requireMemory(ctx.db, id);
  if (memory.kind === 'lesson') memory.lesson = lessonState(ctx.db, id);
  if (memory.kind === 'episode') memory.experience = experienceOf(ctx.db, id);
  if (isHeld(ctx.db, id)) memory.heldBack = true;
  const wrong = wrongMark(ctx.db, id);
  if (wrong) memory.wrong = wrong;
  if (memory.fromReflection) {
    const { reflectionId, at, reason } = memoryLabel(ctx.db, id)!;
    memory.reflection = { id: reflectionId, at, reason };
  }
  return memory;
}

export function listMemories(ctx: Ctx, p: ParamsOf<'memory.list'>) {
  const where: string[] = [];
  const args: Array<string | number> = [];
  const inList = (column: string, values?: readonly string[]) => {
    if (values && values.length) {
      where.push(`${column} IN (${values.map(() => '?').join(', ')})`);
      args.push(...values);
    }
  };
  inList('kind', p.kinds);
  inList('status', p.status);
  inList('trust', p.trust);
  inList('id', p.ids);
  for (const tag of p.tags ?? []) {
    where.push('EXISTS (SELECT 1 FROM json_each(memories.tags) WHERE value = ?)');
    args.push(tag);
  }
  if (p.cursor) {
    where.push('id < ?');
    args.push(p.cursor);
  }
  const limit = p.limit ?? 100;
  const sql = `SELECT ${MEMORY_SELECT} FROM memories ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
  const rows = ctx.db.prepare(sql).all(...args, limit + 1) as unknown as MemoryRow[];
  const items = rows.slice(0, limit).map(rowToMemory);
  return { items, nextCursor: rows.length > limit ? items[items.length - 1].id : null };
}

export function reviseMemory(ctx: Ctx, p: ParamsOf<'memory.revise'>) {
  return tx(ctx.db, () => {
    const before = requireMemory(ctx.db, p.id);
    const after = {
      title: p.title ?? before.title,
      body: p.body ?? before.body,
      tags: p.tags ?? before.tags,
      priority: p.priority === undefined ? before.priority : p.priority
    };
    assertNoSecrets(after.title, after.body, after.tags);
    assertNoSecretInReason(p.reason);

    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const field of ['title', 'body', 'tags', 'priority'] as const) {
      if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) changes[field] = { from: before[field], to: after[field] };
    }
    if (Object.keys(changes).length === 0) return { memory: before };

    const now = ctx.now();
    const wasDamaged = textIsDamaged(ctx.db, p.id);
    ctx.db.prepare('UPDATE memories SET title = ?, body = ?, tags = ?, priority = ?, updated_at = ? WHERE id = ?')
      .run(after.title, after.body, JSON.stringify(after.tags), after.priority, now.toISOString(), p.id);
    renewHash(ctx.db, p.id, wasDamaged, p.actor === 'user' && Boolean(changes.title || changes.body || changes.tags));
    // The fields described the old text.
    if (changes.body) ctx.db.prepare('DELETE FROM experiences WHERE memory_id = ?').run(p.id);
    recordRevision(ctx.db, p.id, now, p.actor, changes, p.reason);
    markUsed(ctx.db, [p.id], now);
    appendEvent(ctx.db, { type: 'revised', memoryId: p.id, data: { fields: Object.keys(changes), actor: p.actor }, at: now });
    return { memory: requireMemory(ctx.db, p.id) };
  });
}

export function memoryHistory(ctx: Ctx, { id }: { id: string }) {
  requireMemory(ctx.db, id);
  const rows = ctx.db.prepare('SELECT id, memory_id, at, actor, changes_json, reason FROM revisions WHERE memory_id = ? ORDER BY at DESC, id DESC')
    .all(id) as Array<{ id: string; memory_id: string; at: string; actor: string; changes_json: string; reason: string | null }>;
  return {
    items: rows.map((r) => ({
      id: r.id, memoryId: r.memory_id, at: r.at, actor: r.actor as Actor, changes: JSON.parse(r.changes_json), reason: r.reason
    }))
  };
}

/** Change a memory's status with a revision and an event. Used by archive, supersede and rule decisions. */
export function setStatus(
  ctx: Ctx,
  id: string,
  status: Memory['status'],
  opts: { actor: Actor; reason: string; event: 'archived' | 'revised' | 'rule_approved' | 'rule_rejected' | null; extra?: Record<string, unknown> }
): Memory {
  const before = requireMemory(ctx.db, id);
  const now = ctx.now();
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  if (before.status !== status) changes.status = { from: before.status, to: status };
  for (const [key, value] of Object.entries(opts.extra ?? {})) {
    if ((before as Record<string, unknown>)[key] !== value) changes[key] = { from: (before as Record<string, unknown>)[key], to: value };
  }
  if (Object.keys(changes).length === 0) return before;
  const sets = Object.keys(changes).map((k) => `${k} = ?`).join(", ");
  ctx.db.prepare(`UPDATE memories SET ${sets}, updated_at = ? WHERE id = ?`)
    .run(...Object.values(changes).map((c) => c.to as string), now.toISOString(), id);
  recordRevision(ctx.db, id, now, opts.actor, changes, opts.reason);
  // A sweep passes null: it records one event for the whole run instead of one per memory.
  if (opts.event) appendEvent(ctx.db, { type: opts.event, memoryId: id, data: { status, fields: Object.keys(changes) }, at: now });
  return requireMemory(ctx.db, id);
}

export function archiveMemory(ctx: Ctx, { id }: { id: string }) {
  return tx(ctx.db, () => ({ memory: setStatus(ctx, id, 'archived', { actor: 'user', reason: 'archived', event: 'archived' }) }));
}

/** User action: bring a superseded or archived memory back. An untrusted rule returns as a proposal, never binding. */
export function restoreMemory(ctx: Ctx, { id }: { id: string }) {
  return tx(ctx.db, () => {
    const m = requireMemory(ctx.db, id);
    if (m.status !== 'superseded' && m.status !== 'archived') {
      throw new VaultError(ERROR_CODES.INVALID_PARAMS, `only a superseded or archived memory can be restored (status is ${m.status})`, { id });
    }
    const status = m.kind === 'rule' && m.trust !== 'trusted' ? 'proposed' : 'active';
    return { memory: setStatus(ctx, id, status, { actor: 'user', reason: 'restored', event: 'revised' }) };
  });
}

/** User action: vouch for a memory the model wrote or learned. Rules are confirmed by rules.approve instead. */
export function confirmMemory(ctx: Ctx, { id }: { id: string }) {
  return tx(ctx.db, () => {
    const m = requireMemory(ctx.db, id);
    if (m.kind === 'rule') throw new VaultError(ERROR_CODES.INVALID_PARAMS, 'a rule is confirmed by approving it (rules.approve)', { id });
    letGo(ctx.db, id);
    return { memory: setStatus(ctx, id, m.status, { actor: 'user', reason: 'confirmed by the user', event: 'revised', extra: { trust: 'trusted' } }) };
  });
}

/** Hard delete: the memory, its revisions, links and vectors go; a content-free tombstone event stays. */
export function removeMemory(ctx: Ctx, id: string, extra: Record<string, unknown> = {}): void {
  const m = requireMemory(ctx.db, id);
  ctx.db.prepare('DELETE FROM memories WHERE id = ?').run(id);
  appendEvent(ctx.db, { type: 'deleted', memoryId: id, data: { kind: m.kind, ...extra }, at: ctx.now() });
}

export function deleteMemory(ctx: Ctx, { id }: { id: string }) {
  return tx(ctx.db, () => {
    removeMemory(ctx, id);
    return { ok: true as const };
  });
}

export function memoryHandlers(): Handlers {
  return {
    'memory.write': (p, ctx) => writeMemory(ctx, p),
    'memory.get': (p, ctx) => getMemory(ctx, p),
    'memory.list': (p, ctx) => listMemories(ctx, p),
    'memory.revise': (p, ctx) => reviseMemory(ctx, p),
    'memory.history': (p, ctx) => memoryHistory(ctx, p),
    'memory.archive': (p, ctx) => archiveMemory(ctx, p),
    'memory.restore': (p, ctx) => restoreMemory(ctx, p),
    'memory.confirm': (p, ctx) => confirmMemory(ctx, p),
    'memory.delete': (p, ctx) => deleteMemory(ctx, p)
  };
}
