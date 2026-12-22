import type { Db } from '../store/sqlite.js';
import { getSetting } from '../settings/settings.js';
import type { Ctx } from '../rpc/dispatch.js';

const DAY_MS = 86_400_000;
/** More than this in one feedback call says little about which memories belong together. */
const MAX_TOGETHER = 10;
/** A pair that has faded below this is forgotten. */
const FORGET_BELOW = 0.05;

/** What is left of a strength last changed at `updatedAt`. Only use refreshes it. */
export function fadedStrength(strength: number, updatedAt: string, now: Date, fadeDays: number): number {
  return strength * Math.exp(-Math.max(0, now.getTime() - Date.parse(updatedAt)) / DAY_MS / fadeDays);
}

/**
 * Memories that helped together grow an association; ones that were no help together lose some of theirs, and
 * never start one. Rules are always in the prompt, so they associate with nothing. Call it inside a transaction.
 */
export function learnTogether(ctx: Ctx, ids: string[], helpful: boolean): void {
  const { db } = ctx;
  const distinct = [...new Set(ids)];
  if (distinct.length < 2 || distinct.length > MAX_TOGETHER || !getSetting(db, 'associations.enabled')) return;
  const usable = db.prepare("SELECT 1 FROM memories WHERE id = ? AND status = 'active' AND kind != 'rule'");
  const real = distinct.filter((id) => usable.get(id)).sort();

  const step = getSetting(db, 'associations.step');
  const fadeDays = getSetting(db, 'associations.fadeDays');
  const now = ctx.now();
  const find = db.prepare('SELECT strength, updated_at FROM associations WHERE a = ? AND b = ?');
  const save = db.prepare(`INSERT INTO associations(a, b, strength, uses, updated_at) VALUES(?, ?, ?, 1, ?)
    ON CONFLICT(a, b) DO UPDATE SET strength = excluded.strength, uses = uses + ?, updated_at = excluded.updated_at`);
  for (let i = 0; i < real.length; i += 1) {
    for (let j = i + 1; j < real.length; j += 1) {
      const row = find.get(real[i], real[j]) as { strength: number; updated_at: string } | undefined;
      if (!row && !helpful) continue;
      const s = row ? fadedStrength(row.strength, row.updated_at, now, fadeDays) : 0;
      save.run(real[i], real[j], helpful ? s + step * (1 - s) : s - step * s, now.toISOString(), helpful ? 1 : 0);
    }
  }
}

/** The strongest associations of a memory, as stored (see fadedStrength). Reads at most `limit` from each side. */
export function associationsOf(db: Db, id: string, limit: number): Array<{ id: string; strength: number; updatedAt: string }> {
  return db.prepare(`SELECT * FROM (
      SELECT * FROM (SELECT b AS id, strength, updated_at AS updatedAt FROM associations WHERE a = ? ORDER BY strength DESC LIMIT ?)
      UNION ALL
      SELECT * FROM (SELECT a AS id, strength, updated_at AS updatedAt FROM associations WHERE b = ? ORDER BY strength DESC LIMIT ?)
    ) ORDER BY strength DESC, id LIMIT ?`).all(id, limit, id, limit, limit) as Array<{ id: string; strength: number; updatedAt: string }>;
}

/** Forget pairs that faded away or touch a memory no longer active. Returns how many. */
export function pruneAssociations(ctx: Ctx): number {
  return Number(ctx.db.prepare(`DELETE FROM associations
    WHERE strength * exp(-max(0, julianday(?) - julianday(updated_at)) / ?) < ?
       OR EXISTS (SELECT 1 FROM memories m WHERE m.id IN (a, b) AND m.status != 'active')`)
    .run(ctx.now().toISOString(), getSetting(ctx.db, 'associations.fadeDays'), FORGET_BELOW).changes);
}
