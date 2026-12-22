import { associationsOf, fadedStrength } from '../learning/associations.js';
import { getSetting } from '../settings/settings.js';
import type { Ctx } from '../rpc/dispatch.js';

/** Links that say "this belongs with that", the most telling first. Never `contradicts` or `supersedes`. */
const FOLLOWED = ['learned_from', 'derived_from', 'part_of', 'about', 'related'];
/** Most links, and most associations, read per source: a hub cannot slow recall or crowd associations out. */
const PER_SOURCE = 10;

/**
 * One step of association from the memories a query reached to their neighbours, each with its best score and
 * the source it came through. Neighbours are not filtered by status or kind yet.
 */
export function spread(ctx: Ctx, sources: Array<{ id: string; score: number }>): Map<string, { score: number; via: string }> {
  const { db } = ctx;
  const found = new Map<string, { score: number; via: string }>();
  const factor = getSetting(db, 'associations.spread');
  if (!getSetting(db, 'associations.enabled') || factor <= 0 || !sources.length) return found;

  const fadeDays = getSetting(db, 'associations.fadeDays');
  const now = ctx.now();
  const outgoing = db.prepare('SELECT to_id AS id FROM links WHERE from_id = ? AND type = ? LIMIT ?');
  const incoming = db.prepare('SELECT from_id AS id FROM links WHERE to_id = ? AND type = ? LIMIT ?');
  for (const source of sources) {
    const reach = (id: string, strength: number) => {
      const score = source.score * strength * factor;
      if (id !== source.id && score > (found.get(id)?.score ?? 0)) found.set(id, { score, via: source.id });
    };
    let left = PER_SOURCE;
    for (const type of FOLLOWED) {
      for (const direction of [outgoing, incoming]) {
        if (left <= 0) break;
        const rows = direction.all(source.id, type, left) as Array<{ id: string }>;
        left -= rows.length;
        for (const r of rows) reach(r.id, 1);
      }
    }
    for (const a of associationsOf(db, source.id, PER_SOURCE)) reach(a.id, fadedStrength(a.strength, a.updatedAt, now, fadeDays));
  }
  return found;
}
