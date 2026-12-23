import type { Db } from '../store/sqlite.js';
import type { Experience } from '@hypersynapse/protocol';
import { HELD_SQL } from '../wrong/held.js';

/** How far a lesson has earned its place. `net` counts from creation or the last demotion. */
export interface LessonState { proven: boolean; net: number; unhelpfulStreak: number; reinforced: number }

/** SQL: active lesson `m` (joined to lesson_state `s`) is proven. A lesson the user confirmed always is. */
const PROVEN_SQL = `m.kind = 'lesson' AND m.status = 'active' AND m.damaged = 0 AND NOT ${HELD_SQL('m')} AND (m.trust = 'trusted' OR s.proven = 1)`;

export function lessonState(db: Db, id: string): LessonState {
  const r = db.prepare(`SELECT m.trust, s.proven, s.net, s.unhelpful_streak AS streak, s.reinforced_count AS reinforced
    FROM memories m LEFT JOIN lesson_state s ON s.memory_id = m.id WHERE m.id = ?`)
    .get(id) as { trust: string; proven: number | null; net: number | null; streak: number | null; reinforced: number | null } | undefined;
  return { proven: r?.trust === 'trusted' || r?.proven === 1, net: r?.net ?? 0, unhelpfulStreak: r?.streak ?? 0, reinforced: r?.reinforced ?? 0 };
}

export function isProven(db: Db, id: string): boolean {
  return db.prepare(`SELECT 1 FROM memories m LEFT JOIN lesson_state s ON s.memory_id = m.id WHERE m.id = ? AND ${PROVEN_SQL}`).get(id) !== undefined;
}

/** Proven lessons: the user's own first, then the most helpful. */
export function provenLessons(db: Db, limit = -1): string[] {
  return (db.prepare(`SELECT m.id FROM memories m LEFT JOIN lesson_state s ON s.memory_id = m.id WHERE ${PROVEN_SQL}
    ORDER BY m.trust = 'trusted' DESC, coalesce(s.net, 0) DESC, m.id LIMIT ?`).all(limit) as Array<{ id: string }>).map((r) => r.id);
}

/** The fields of an experience, or undefined for any other memory. */
export function experienceOf(db: Db, id: string): Experience | undefined {
  const r = db.prepare('SELECT data_json FROM experiences WHERE memory_id = ?').get(id) as { data_json: string } | undefined;
  return r && (JSON.parse(r.data_json) as Experience);
}

export function saveExperience(db: Db, id: string, e: Experience): void {
  db.prepare('INSERT INTO experiences(memory_id, situation, outcome, data_json) VALUES(?, ?, ?, ?)').run(id, e.situation, e.outcome, JSON.stringify(e));
}

/** The lessons that the answers for a finished task were given. A lesson deleted since is left out. */
export function saveGivenLessons(db: Db, taskId: string, given: { ids: readonly string[]; whole: boolean }): void {
  const add = db.prepare('INSERT OR IGNORE INTO task_lessons(task_id, lesson_id) SELECT ?, id FROM memories WHERE id = ?');
  for (const id of given.ids) add.run(taskId, id);
  if (given.whole) db.prepare('UPDATE experiences SET recalls_known = 1 WHERE memory_id = ?').run(taskId);
}
