import { ERROR_CODES, VaultError, type Finder, type ParamsOf, type ResultOf } from '@hypersynapse/protocol';
import { isProven } from '../learning/state.js';
import { addLink, removeLink } from '../memory/links.js';
import { findMemory, removeMemory, setStatus } from '../memory/memories.js';
import { TAUGHT_SQL } from './labels.js';
import { tx } from '../store/db.js';
import { revisedByUser } from './answers.js';
import type { Ctx } from '../rpc/dispatch.js';

interface Row { rowid: number; id: string; session_id: string; at: string; answered_at: string; finder: Finder; state: string; type: string; answer_json: string; reason: string }
type Undone = ResultOf<'reflection.undo'>;
type Why = Undone['kept'][number]['why'];

/** What the task came to, and the memories it concerns: a new one first, then the two of a pair or the sources. */
const idsOf = (row: Row) => (JSON.parse(row.answer_json) as { ids: string[] }).ids;
/** The user decided about it, so it is theirs and no longer something to undo. Which task a lesson is about is corrected at the lesson. */
const settled = (row: Row) => row.finder === 'same_kind' || row.state === 'done' && (row.type === 'contradiction' || row.type === 'same');

/** Why a memory reflection wrote is no longer reflection's to take back. */
function ownedBecause(ctx: Ctx, memoryId: string): Why | null {
  const m = findMemory(ctx.db, memoryId);
  if (!m) return null;
  if (revisedByUser(ctx.db, memoryId)) return 'edited';
  if (m.trust === 'trusted') return 'confirmed';
  if (isProven(ctx.db, memoryId)) return 'proven';
  return ctx.db.prepare(`SELECT 1 FROM memories m WHERE m.id = ? AND ${TAUGHT_SQL}`).get(memoryId) ? 'taught' : null;
}

/** Links it made that are still only tried out. A merge or an open contradiction never bears out by use. */
const triedLinks = (ctx: Ctx, row: Row) => ctx.db.prepare(`SELECT l.id FROM links l JOIN reflected_links r ON r.link_id = l.id
  WHERE r.reflection_id = ? AND (r.trial = 1 OR ? NOT IN ('connection', 'known'))`).all(row.id, row.type) as Array<{ id: string }>;

/** Why this result stays when the user asks to undo it, or null when it can go. */
function stays(ctx: Ctx, row: Row): Why | null {
  const memoryId = createdBy(ctx, row.id);
  if (memoryId) return ownedBecause(ctx, memoryId);
  const has = ctx.db.prepare('SELECT 1 FROM reflected_links WHERE reflection_id = ?').get(row.id) !== undefined;
  return has && !triedLinks(ctx, row).length ? 'proven' : null;
}

const createdBy = (ctx: Ctx, reflectionId: string) =>
  (ctx.db.prepare('SELECT memory_id AS id FROM reflected_memories WHERE reflection_id = ?').get(reflectionId) as { id: string } | undefined)?.id;

function undoOne(ctx: Ctx, row: Row): Why | null {
  const { db } = ctx;
  const why = stays(ctx, row);
  if (why) return why;
  const memoryId = createdBy(ctx, row.id);
  if (memoryId) removeMemory(ctx, memoryId, { reason: 'reflection undone' });
  for (const link of triedLinks(ctx, row)) removeLink(ctx, { id: link.id });
  if (row.type === 'merged') {
    // Asked of the answer and not of the link: that is gone when the kept one was deleted.
    const gone = idsOf(row)[1];
    const replaced = db.prepare("SELECT 1 FROM links WHERE to_id = ? AND type = 'supersedes'").get(gone);
    if (!replaced && findMemory(db, gone)?.status === 'superseded') setStatus(ctx, gone, 'active', { actor: 'user', reason: 'undo reflection', event: 'revised' });
  }
  db.prepare("UPDATE reflections SET state = 'undone' WHERE id = ?").run(row.id);
  return null;
}

/** Take back one result or a whole session. What the user or use has made their own stays, and is named. */
export function undoReflection(ctx: Ctx, p: ParamsOf<'reflection.undo'>): Undone {
  return tx(ctx.db, () => {
    const [column, id] = 'reflectionId' in p ? ['id', p.reflectionId] : ['session_id', p.sessionId];
    const rows = ctx.db.prepare(`SELECT rowid, * FROM reflections WHERE ${column} = ? ORDER BY rowid DESC`).all(id) as unknown as Row[];
    if (!rows.length) throw new VaultError(ERROR_CODES.NOT_FOUND, `no reflection with id ${id}`, { id });
    const result: Undone = { undone: 0, kept: [] };
    for (const row of rows) {
      if ((row.state !== 'done' && row.state !== 'waiting') || settled(row)) continue;
      const why = undoOne(ctx, row);
      if (why) result.kept.push({ reflectionId: row.id, why });
      else result.undone += 1;
    }
    return result;
  });
}

/** The user settles a contradiction or a suggested merge: one of the two gives way, or both stay. */
export function resolveReflection(ctx: Ctx, p: ParamsOf<'reflection.resolve'>): { ok: true } {
  return tx(ctx.db, () => {
    const { db } = ctx;
    const row = db.prepare('SELECT rowid, * FROM reflections WHERE id = ?').get(p.reflectionId) as Row | undefined;
    if (!row) throw new VaultError(ERROR_CODES.NOT_FOUND, `no reflection with id ${p.reflectionId}`, { id: p.reflectionId });
    if (row.state !== 'waiting') throw new VaultError(ERROR_CODES.INVALID_PARAMS, 'this is already settled', { id: row.id });
    const ids = idsOf(row);
    if (p.keep !== 'both' && !ids.includes(p.keep)) throw new VaultError(ERROR_CODES.INVALID_PARAMS, 'keep names neither of the two memories', { keep: p.keep });
    if (!ids.every((id) => findMemory(db, id)?.status === 'active')) throw new VaultError(ERROR_CODES.INVALID_PARAMS, 'one of the two memories is no longer in use', { id: row.id });
    for (const link of db.prepare('SELECT link_id AS id FROM reflected_links WHERE reflection_id = ?').all(row.id) as Array<{ id: string }>) removeLink(ctx, link);
    if (p.keep !== 'both') addLink(ctx, { from: p.keep, to: ids.find((id) => id !== p.keep)!, type: 'supersedes' }, { actor: 'user', byUser: true });
    db.prepare("UPDATE reflections SET state = 'done' WHERE id = ?").run(row.id);
    return { ok: true as const };
  });
}

// ---- what Catch up tells -------------------------------------------------------------------------

type Item = ResultOf<'catchup.get'>['sections'][number]['items'][number];

function toItem(ctx: Ctx, row: Row): Item {
  const ids = idsOf(row);
  const createdId = createdBy(ctx, row.id);
  const single = createdId !== undefined || row.type === 'known';
  const type = row.type === 'contradiction' ? 'contradiction' : row.type === 'same' ? 'merge_suggested' : `reflected_${row.type}`;
  return {
    type, at: row.answered_at, memoryIds: single ? ids.slice(0, 1) : ids, count: 1,
    reflection: {
      id: row.id, sessionId: row.session_id, finder: row.finder, reason: row.reason, sourceIds: single ? ids.slice(1) : ids,
      ...(row.type === 'same' && { keep: ids[0] }),
      canUndo: stays(ctx, row) === null
    }
  };
}

/** News from reflection in a stretch of time, newest first. What was undone, or has left the vault, is none. */
export function reflectedNews(ctx: Ctx, since: string, until: string, limit: number): { total: number; items: Item[] } {
  const from = `FROM reflections r WHERE r.state = 'done' AND r.type NOT IN ('contradiction', 'same') AND r.answered_at > ? AND r.answered_at <= ?
    AND CASE WHEN r.type IN ('lesson', 'skill', 'rule')
      THEN EXISTS (SELECT 1 FROM reflected_memories x JOIN memories m ON m.id = x.memory_id WHERE x.reflection_id = r.id AND m.status IN ('active', 'proposed'))
      ELSE EXISTS (SELECT 1 FROM reflected_links x WHERE x.reflection_id = r.id) END`;
  const { n } = ctx.db.prepare(`SELECT count(*) AS n ${from}`).get(since, until) as { n: number };
  const rows = n ? ctx.db.prepare(`SELECT r.rowid, r.* ${from} ORDER BY r.rowid DESC LIMIT ?`).all(since, until, limit) as unknown as Row[] : [];
  return { total: n, items: rows.map((r) => toItem(ctx, r)) };
}

/** Contradictions and suggested merges only the user can settle, newest first, while both memories are in use. */
export function waitingForUser(ctx: Ctx, limit: number): { total: number; items: Item[] } {
  const rows = (ctx.db.prepare("SELECT rowid, * FROM reflections WHERE state = 'waiting' ORDER BY rowid DESC").all() as unknown as Row[])
    .filter((r) => idsOf(r).every((id) => findMemory(ctx.db, id)?.status === 'active'));
  return { total: rows.length, items: rows.slice(0, limit).map((r) => toItem(ctx, r)) };
}
