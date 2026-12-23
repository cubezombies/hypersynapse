import type { Db } from '../store/sqlite.js';
import { PROTECTED_KINDS } from '@hypersynapse/protocol';
import { ON_TRIAL_SQL } from '../reflection/labels.js';
import { getSetting } from '../settings/settings.js';

const DAY_MS = 86_400_000;
const list = (values: readonly string[]) => values.map((v) => `'${v.replace(/'/g, "''")}'`).join(', ');
const PROTECTED = list(PROTECTED_KINDS);

/** SQL: memory `m` is protected (housekeeping never archives or deletes it). */
const PROTECTED_SQL = `(
  m.kind IN (${PROTECTED}) OR m.origin = 'user' OR m.trust = 'trusted'
  OR EXISTS (
    SELECT 1 FROM links l JOIN memories s ON s.id = l.from_id
    WHERE l.to_id = m.id AND l.type NOT IN ('derived_from', 'learned_from') AND NOT ${ON_TRIAL_SQL}
      AND (s.kind IN (${PROTECTED}) OR s.origin = 'user' OR s.trust = 'trusted')
  )
)`;

/** SQL: the actor and time of `m`'s latest status change. */
const LAST_STATUS = (column: 'actor' | 'at') => `(
  SELECT r.${column} FROM revisions r
  WHERE r.memory_id = m.id AND json_extract(r.changes_json, '$.status') IS NOT NULL
  ORDER BY r.at DESC, r.id DESC LIMIT 1
)`;

const cutoff = (now: Date, days: number) => new Date(now.getTime() - days * DAY_MS).toISOString();
const kindsIn = (kinds: string[]) => (kinds.length ? `m.kind IN (${list(kinds)})` : '0');

export function isProtected(db: Db, id: string): boolean {
  const row = db.prepare(`SELECT ${PROTECTED_SQL} AS p FROM memories m WHERE m.id = ?`).get(id) as { p: number } | undefined;
  return row?.p === 1;
}

function archiveWhere(db: Db, now: Date): { sql: string; args: string[] } | null {
  if (!getSetting(db, 'retention.enabled')) return null;
  const sql = `m.status = 'active' AND ${kindsIn(getSetting(db, 'retention.kinds'))} AND m.helpful_count = 0 AND m.damaged = 0
    AND m.last_used_at < ? AND NOT ${PROTECTED_SQL}`;
  return { sql, args: [cutoff(now, getSetting(db, 'retention.archiveAfterDays'))] };
}

/** Ids the next archive sweep would take (in no particular order). */
export function archiveCandidates(db: Db, now: Date, limit: number): string[] {
  const where = archiveWhere(db, now);
  if (!where) return [];
  // No ORDER BY: every eligible memory goes in the same run, and an unsorted LIMIT stops early on big vaults.
  return (db.prepare(`SELECT m.id FROM memories m WHERE ${where.sql} LIMIT ?`)
    .all(...where.args, limit) as Array<{ id: string }>).map((r) => r.id);
}

export function isArchiveCandidate(db: Db, id: string, now: Date): boolean {
  const where = archiveWhere(db, now);
  if (!where) return false;
  return db.prepare(`SELECT 1 FROM memories m WHERE m.id = ? AND ${where.sql}`).get(id, ...where.args) !== undefined;
}

/**
 * Ids the next deletion sweep would take: archived by the policy (never by hand), of a deletion kind,
 * unprotected, archived and unused for `deletion.afterDays`. `ignoreEnabled` previews before the switch is on.
 */
export function deletionCandidates(db: Db, now: Date, limit: number, opts: { ignoreEnabled?: boolean } = {}): string[] {
  if (!opts.ignoreEnabled && !getSetting(db, 'deletion.enabled')) return [];
  const before = cutoff(now, getSetting(db, 'deletion.afterDays'));
  return (db.prepare(`SELECT m.id FROM memories m
    WHERE m.status = 'archived' AND m.damaged = 0 AND ${kindsIn(getSetting(db, 'deletion.kinds'))}
      AND ${LAST_STATUS('actor')} = 'policy' AND ${LAST_STATUS('at')} < ?
      AND m.last_used_at <= ${LAST_STATUS('at')} AND NOT ${PROTECTED_SQL}
    LIMIT ?`).all(before, limit) as Array<{ id: string }>).map((r) => r.id);
}
