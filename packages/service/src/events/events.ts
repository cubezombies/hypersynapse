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
