import { ERROR_CODES, VaultError, type Memory, type ParamsOf, type ResultOf } from '@hypersynapse/protocol';
import { appendEvent } from '../events/events.js';
import { requireMemory, reviseMemory, setStatus } from '../memory/memories.js';
import { tx } from '../store/db.js';
import { parsedOrNull } from '../store/stored.js';
import { letGo, waiting } from './held.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';

type Item = ResultOf<'catchup.get'>['sections'][number]['items'][number];
type State = Pick<Memory, 'title' | 'body' | 'status'>;
type Experience = { situation: string; outcome: string; data_json: string; recalls_known: number };
/** What the mark changed, so that it can be taken back, and how it left the memory, to see whether anyone changed it since. */
interface Undo { before: State; after: State; experience: Experience | null }

const stateOf = ({ title, body, status }: Memory): State => ({ title, body, status });
const same = (a: State, b: State) => a.title === b.title && a.body === b.body && a.status === b.status;
const FROM_IT = "('learned_from', 'derived_from')";

function undoOf(ctx: Ctx, id: string): Undo | null {
  const row = ctx.db.prepare('SELECT undo_json AS undo FROM wrong_marks WHERE memory_id = ?').get(id) as { undo: string } | undefined;
  return row ? parsedOrNull<Undo>(row.undo) : null;
}

/** The user says a memory is wrong. It is corrected or archived, and what was learned from it waits until the user has looked. */
export function markWrong(ctx: Ctx, p: ParamsOf<'wrong.mark'>) {
  return tx(ctx.db, () => {
    const { db } = ctx;
    const before = stateOf(requireMemory(db, p.id));
    const experience = (db.prepare('SELECT situation, outcome, data_json, recalls_known FROM experiences WHERE memory_id = ?').get(p.id) as Experience | undefined) ?? null;
    if (p.archive) setStatus(ctx, p.id, 'archived', { actor: 'user', reason: 'it was wrong', event: 'archived' });
    else reviseMemory(ctx, { id: p.id, title: p.title, body: p.body, reason: 'it was wrong', actor: 'user' });
    const after = stateOf(requireMemory(db, p.id));
    if (same(before, after)) throw new VaultError(ERROR_CODES.INVALID_PARAMS, p.archive ? 'it is archived already' : 'the corrected text is the same as before', { id: p.id });

    // Corrected a second time: undo goes back to what it was before the first.
    const earlier = undoOf(ctx, p.id);
    const undo: Undo = earlier && same(earlier.after, before) ? { ...earlier, after } : { before, after, experience };
    const at = ctx.now();
    db.prepare('INSERT INTO wrong_marks(memory_id, at, undo_json) VALUES(?, ?, ?) ON CONFLICT(memory_id) DO UPDATE SET at = excluded.at, undo_json = excluded.undo_json')
      .run(p.id, at.toISOString(), JSON.stringify(undo));
    // UNION, not UNION ALL: a circle of links ends.
    db.prepare(`WITH RECURSIVE learned(id) AS (
        SELECT from_id FROM links WHERE to_id = ? AND type IN ${FROM_IT}
        UNION SELECT l.from_id FROM learned JOIN links l ON l.to_id = learned.id AND l.type IN ${FROM_IT})
      INSERT INTO held(memory_id, cause_id, at, state) SELECT m.id, ?, ?, CASE m.trust WHEN 'trusted' THEN 'listed' ELSE 'held' END
        FROM learned JOIN memories m ON m.id = learned.id WHERE m.id != ?
      ON CONFLICT(memory_id, cause_id) DO UPDATE SET at = excluded.at, state = excluded.state`).run(p.id, p.id, at.toISOString(), p.id);
    const counts = waiting(db, p.id);
    appendEvent(db, { type: 'wrong_marked', memoryId: p.id, data: { ...counts }, at });
    return counts;
  });
}

/** It was not wrong after all: what waited because of it is used again, and it is put back unless it was changed since. */
export function undoWrong(ctx: Ctx, { id }: ParamsOf<'wrong.undo'>) {
  return tx(ctx.db, () => {
    const { db } = ctx;
    const now = stateOf(requireMemory(db, id));
    if (!db.prepare('SELECT 1 FROM wrong_marks WHERE memory_id = ?').get(id)) throw new VaultError(ERROR_CODES.NOT_FOUND, 'this memory is not marked as wrong', { id });
    const undo = undoOf(ctx, id);
    const released = waiting(db, id).held;
    db.prepare('DELETE FROM held WHERE cause_id = ?').run(id);
    db.prepare('DELETE FROM wrong_marks WHERE memory_id = ?').run(id);
    const restored = undo !== null && same(undo.after, now);
    if (restored) {
      const { before, experience } = undo;
      const reason = 'it was not wrong after all';
      reviseMemory(ctx, { id, title: before.title, body: before.body, reason, actor: 'user' });
      setStatus(ctx, id, before.status, { actor: 'user', reason, event: 'revised' });
      if (experience) {
        db.prepare('INSERT OR IGNORE INTO experiences(memory_id, situation, outcome, data_json, recalls_known) VALUES(?, ?, ?, ?, ?)')
          .run(id, experience.situation, experience.outcome, experience.data_json, experience.recalls_known);
      }
    }
    appendEvent(db, { type: 'wrong_undone', memoryId: id, data: { released, restored }, at: ctx.now() });
    return { released, restored };
  });
}

/** The user has looked at something built on a wrong memory. Archiving settles it whatever was wrong; keeping, for one cause or for all. */
export function resolveWrong(ctx: Ctx, { id, causeId, keep }: ParamsOf<'wrong.resolve'>) {
  return tx(ctx.db, () => {
    const { db } = ctx;
    requireMemory(db, id);
    const settled = db.prepare('DELETE FROM held WHERE memory_id = ? AND cause_id = coalesce(?, cause_id)').run(id, causeId ?? null).changes;
    if (!settled) throw new VaultError(ERROR_CODES.NOT_FOUND, 'nothing about this memory is waiting', { id });
    if (!keep) {
      letGo(db, id);
      setStatus(ctx, id, 'archived', { actor: 'user', reason: 'learned from something wrong', event: 'archived' });
    }
    appendEvent(db, { type: 'wrong_resolved', memoryId: id, data: { keep }, at: ctx.now() });
    return { ok: true as const };
  });
}

/** What was built on something wrong and waits for the user, the newest first. Without a cause when that was deleted. */
export function builtOnWrong(ctx: Ctx, limit: number): { total: number; items: Item[] } {
  const from = "FROM held h JOIN memories m ON m.id = h.memory_id WHERE m.status IN ('active', 'proposed')";
  const { total } = ctx.db.prepare(`SELECT count(*) AS total ${from}`).get() as { total: number };
  const rows = total ? ctx.db.prepare(`SELECT h.memory_id AS id, (SELECT c.id FROM memories c WHERE c.id = h.cause_id) AS cause, h.at ${from} ORDER BY h.at DESC, h.rowid DESC LIMIT ?`).all(limit) as Array<{ id: string; cause: string | null; at: string }> : [];
  return { total, items: rows.map((r) => ({ type: 'built_on_wrong', at: r.at, memoryIds: r.cause ? [r.id, r.cause] : [r.id], count: 1 })) };
}

export function wrongHandlers(): Handlers {
  return {
    'wrong.mark': (p, ctx) => markWrong(ctx, p),
    'wrong.undo': (p, ctx) => undoWrong(ctx, p),
    'wrong.resolve': (p, ctx) => resolveWrong(ctx, p)
  };
}
