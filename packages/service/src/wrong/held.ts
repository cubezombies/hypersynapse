import type { Db } from '../store/sqlite.js';

/** SQL: the memory in table `alias` is held back, because it was learned from something the user marked wrong. */
export const HELD_SQL = (alias: string) => `EXISTS (SELECT 1 FROM held h WHERE h.memory_id = ${alias}.id AND h.state = 'held')`;

/** The user has decided about it: it no longer waits, whatever was wrong. */
export function letGo(db: Db, id: string): void {
  db.prepare('DELETE FROM held WHERE memory_id = ?').run(id);
}

/** How many usable memories wait because of this one, or undefined when it is not marked wrong. */
export function wrongMark(db: Db, id: string): { at: string; held: number; listed: number } | undefined {
  const mark = db.prepare('SELECT at FROM wrong_marks WHERE memory_id = ?').get(id) as { at: string } | undefined;
  return mark && { at: mark.at, ...waiting(db, id) };
}

export function waiting(db: Db, causeId: string): { held: number; listed: number } {
  return db.prepare(`SELECT coalesce(sum(h.state = 'held'), 0) AS held, coalesce(sum(h.state = 'listed'), 0) AS listed
    FROM held h JOIN memories m ON m.id = h.memory_id WHERE h.cause_id = ? AND m.status IN ('active', 'proposed')`).get(causeId) as { held: number; listed: number };
}

export function isHeld(db: Db, id: string): boolean {
  return db.prepare(`SELECT 1 FROM memories m WHERE m.id = ? AND ${HELD_SQL('m')}`).get(id) !== undefined;
}
