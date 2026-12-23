import type { Db } from '../store/sqlite.js';
import type { EventType } from '@hypersynapse/protocol';
import { newId } from '../ids.js';

/**
 * Append to the event log. `data` must never carry a memory's title or body, so a hard delete leaves no
 * content behind.
 */
export function appendEvent(
  db: Db,
  { type, memoryId = null, data = {}, at = new Date() }: { type: EventType; memoryId?: string | null; data?: unknown; at?: Date }
): string {
  const id = newId();
  db.prepare('INSERT INTO events(id, at, type, memory_id, data_json) VALUES(?, ?, ?, ?, ?)')
    .run(id, at.toISOString(), type, memoryId, JSON.stringify(data ?? {}));
  return id;
}

export function listEvents(
  ctx: { db: Db },
  p: { from?: string; to?: string; types?: string[]; memoryId?: string; limit: number; cursor?: string; after?: string }
) {
  const parts: string[] = [];
  const args: Array<string | number> = [];
  if (p.from) { parts.push('at >= ?'); args.push(p.from); }
  if (p.to) { parts.push('at <= ?'); args.push(p.to); }
  if (p.types?.length) { parts.push(`type IN (${p.types.map(() => '?').join(', ')})`); args.push(...p.types); }
  if (p.memoryId) { parts.push('memory_id = ?'); args.push(p.memoryId); }
  if (p.cursor) { parts.push('id < ?'); args.push(p.cursor); }
  // Events are followed by the order they arrived in: times and ids go backwards when the clock is set back.
  const newest = ctx.db.prepare('SELECT rowid AS seq, id FROM events ORDER BY rowid DESC LIMIT 1').get() as { seq: number; id: string } | undefined;
  const head = newest ? `${newest.seq}:${newest.id}` : '0:';
  if (p.after !== undefined) {
    const [, seq, id] = /^(\d{1,15}):(.*)$/s.exec(p.after) ?? [];
    const known = seq === '0' || (seq !== undefined && (ctx.db.prepare('SELECT id FROM events WHERE rowid = ?').get(Number(seq)) as { id: string } | undefined)?.id === id);
    if (!known) return { items: [], nextCursor: null, head, reset: true };
    parts.push('rowid > ?');
    args.push(Number(seq));
  }
  const rows = ctx.db.prepare(`SELECT id, at, type, memory_id, data_json FROM events ${parts.length ? `WHERE ${parts.join(' AND ')}` : ''} ORDER BY ${p.after === undefined ? 'id' : 'rowid'} DESC LIMIT ?`)
    .all(...args, p.limit + 1) as Array<{ id: string; at: string; type: EventType; memory_id: string | null; data_json: string }>;
  const items = rows.slice(0, p.limit).map((r) => ({ id: r.id, at: r.at, type: r.type, memoryId: r.memory_id, data: JSON.parse(r.data_json) }));
  return { items, nextCursor: rows.length > p.limit ? items[items.length - 1].id : null, head, reset: false };
}
