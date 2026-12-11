import type { DatabaseSync } from 'node:sqlite';
import type { EventType } from '@memory-vault/protocol';
import { newId } from '../ids.js';

/**
 * Append to the event log. `data` must never carry a memory's title or body, so a hard delete leaves no
 * content behind.
 */
export function appendEvent(
  db: DatabaseSync,
  { type, memoryId = null, data = {}, at = new Date() }: { type: EventType; memoryId?: string | null; data?: unknown; at?: Date }
): string {
  const id = newId();
  db.prepare('INSERT INTO events(id, at, type, memory_id, data_json) VALUES(?, ?, ?, ?, ?)')
    .run(id, at.toISOString(), type, memoryId, JSON.stringify(data ?? {}));
  return id;
}

export function listEvents(
  ctx: { db: DatabaseSync },
  p: { from?: string; to?: string; types?: string[]; memoryId?: string; limit: number; cursor?: string }
) {
  const parts: string[] = [];
  const args: Array<string | number> = [];
  if (p.from) { parts.push('at >= ?'); args.push(p.from); }
  if (p.to) { parts.push('at <= ?'); args.push(p.to); }
  if (p.types?.length) { parts.push(`type IN (${p.types.map(() => '?').join(', ')})`); args.push(...p.types); }
  if (p.memoryId) { parts.push('memory_id = ?'); args.push(p.memoryId); }
  if (p.cursor) { parts.push('id < ?'); args.push(p.cursor); }
  const rows = ctx.db.prepare(`SELECT id, at, type, memory_id, data_json FROM events ${parts.length ? `WHERE ${parts.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
    .all(...args, p.limit + 1) as Array<{ id: string; at: string; type: EventType; memory_id: string | null; data_json: string }>;
  const items = rows.slice(0, p.limit).map((r) => ({ id: r.id, at: r.at, type: r.type, memoryId: r.memory_id, data: JSON.parse(r.data_json) }));
  return { items, nextCursor: rows.length > p.limit ? items[items.length - 1].id : null };
}
