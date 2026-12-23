import type { Db } from '../store/sqlite.js';
import { isProven } from '../learning/state.js';

/** SQL: memory `m` came from reflection and has neither proven itself nor been confirmed by the user. */
export const UNPROVEN_REFLECTION_SQL = `(m.trust != 'trusted' AND EXISTS (SELECT 1 FROM reflected_memories rm WHERE rm.memory_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM lesson_state ls WHERE ls.memory_id = m.id AND ls.proven = 1))`;

/** SQL: a real experience taught lesson `m` again, so it is the app's own by now, whoever wrote it first. */
export const TAUGHT_SQL = `(EXISTS (SELECT 1 FROM links tl WHERE tl.from_id = m.id AND tl.type = 'learned_from')
  OR EXISTS (SELECT 1 FROM lesson_state ts WHERE ts.memory_id = m.id AND ts.reinforced_count > 0))`;

/** SQL: link `l` was made by reflection and its two ends have not helped together since. */
export const ON_TRIAL_SQL = 'EXISTS (SELECT 1 FROM reflected_links rl WHERE rl.link_id = l.id AND rl.trial = 1)';

/** `reflectionId` is null for what an import brought in: the label came along, the session did not. */
export interface Label { reflectionId: string | null; reason: string; at: string }

export function labelMemory(db: Db, memoryId: string, l: Label): void {
  db.prepare('INSERT INTO reflected_memories(memory_id, reflection_id, reason, made_at) VALUES(?, ?, ?, ?)').run(memoryId, l.reflectionId, l.reason, l.at);
}

export function labelLink(db: Db, linkId: string, l: Label & { trial?: boolean }): void {
  db.prepare('INSERT INTO reflected_links(link_id, reflection_id, reason, made_at, trial) VALUES(?, ?, ?, ?, ?)').run(linkId, l.reflectionId, l.reason, l.at, l.trial === false ? 0 : 1);
}

export function memoryLabel(db: Db, memoryId: string): Label | undefined {
  return db.prepare('SELECT reflection_id AS reflectionId, reason, made_at AS at FROM reflected_memories WHERE memory_id = ?').get(memoryId) as Label | undefined;
}

/** Which of these memories came from reflection. */
export function reflectedAmong(db: Db, ids: readonly string[]): Set<string> {
  return new Set((db.prepare('SELECT memory_id AS id FROM reflected_memories WHERE memory_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)) as Array<{ id: string }>).map((r) => r.id));
}

export function isUnprovenReflection(db: Db, id: string): boolean {
  const row = db.prepare('SELECT m.trust FROM memories m JOIN reflected_memories r ON r.memory_id = m.id WHERE m.id = ?').get(id) as { trust: string } | undefined;
  return !!row && row.trust !== 'trusted' && !isProven(db, id);
}

export function onTrial(db: Db, linkId: string): boolean {
  return db.prepare('SELECT 1 FROM reflected_links WHERE link_id = ? AND trial = 1').get(linkId) !== undefined;
}
