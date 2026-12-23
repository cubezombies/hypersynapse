import { associationsOf, fadedStrength } from '../learning/associations.js';
import { ON_TRIAL_SQL } from '../reflection/labels.js';
import { getSetting } from '../settings/settings.js';
import { HELD_SQL } from '../wrong/held.js';
import type { Ctx } from '../rpc/dispatch.js';

/** Links that say "this belongs with that", the most telling first. Never `contradicts` or `supersedes`. */
const FOLLOWED = ['learned_from', 'derived_from', 'part_of', 'about', 'related'];
/** Most linked, and most associated, neighbours per source: a hub cannot crowd associations out. */
const PER_SOURCE = 10;
/** Most rows looked at per source, link type and direction to find them, the newest first: a hub cannot slow recall. */
const SCAN = 50;
/** What a link made by reflection passes on until its two ends have helped together. */
const ON_TRIAL = 0.5;

/**
 * One step of association from the memories a query reached to their active neighbours (in `kinds`, if given;
 * never rules), each with its best score and the source it came through.
 */
export function spread(ctx: Ctx, sources: Array<{ id: string; score: number }>, kinds: readonly string[] = []): Map<string, { score: number; via: string }> {
  const { db } = ctx;
  const found = new Map<string, { score: number; via: string }>();
  const factor = getSetting(db, 'associations.spread');
  if (!getSetting(db, 'associations.enabled') || factor <= 0 || !sources.length) return found;

  const fadeDays = getSetting(db, 'associations.fadeDays');
  const now = ctx.now();
  const usableRow = db.prepare(`SELECT 1 FROM memories WHERE id = ? AND status = 'active' AND kind != 'rule' AND damaged = 0 AND NOT ${HELD_SQL('memories')}
    ${kinds.length ? `AND kind IN (${kinds.map(() => '?').join(', ')})` : ''}`);
  const usable = (id: string) => usableRow.get(id, ...kinds) !== undefined;
  const outgoing = db.prepare(`SELECT l.to_id AS id, ${ON_TRIAL_SQL} AS trial FROM links l WHERE l.from_id = ? AND l.type = ? ORDER BY l.rowid DESC LIMIT ?`);
  const incoming = db.prepare(`SELECT l.from_id AS id, ${ON_TRIAL_SQL} AS trial FROM links l WHERE l.to_id = ? AND l.type = ? ORDER BY l.rowid DESC LIMIT ?`);
  for (const source of sources) {
    const reach = (id: string, strength: number) => {
      const score = source.score * strength * factor;
      if (score > (found.get(id)?.score ?? 0)) found.set(id, { score, via: source.id });
    };

    const proven = new Set<string>(); // joined by at least one link that is not on trial
    // One of each type in turn, so many links of one type leave room for the others.
    const byType = FOLLOWED.map((type) => {
      const ids = new Set<string>();
      for (const direction of [outgoing, incoming]) {
        for (const r of direction.all(source.id, type, SCAN) as Array<{ id: string; trial: number }>) {
          if (ids.size >= PER_SOURCE || !usable(r.id)) continue;
          ids.add(r.id);
          if (!r.trial) proven.add(r.id);
        }
      }
      return [...ids];
    });
    const linked = new Set<string>();
    for (let turn = 0; turn < PER_SOURCE; turn += 1) {
      for (const ids of byType) if (turn < ids.length && linked.size < PER_SOURCE) linked.add(ids[turn]);
    }
    for (const id of linked) reach(id, proven.has(id) ? 1 : ON_TRIAL);

    // The strongest as they stand today: an old strong pair may have faded below a fresh one.
    associationsOf(db, source.id, SCAN)
      .filter((a) => usable(a.id))
      .map((a) => ({ id: a.id, strength: fadedStrength(a.strength, a.updatedAt, now, fadeDays) }))
      .sort((a, b) => b.strength - a.strength)
      .slice(0, PER_SOURCE)
      .forEach((a) => reach(a.id, a.strength));
  }
  return found;
}
