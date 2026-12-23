import { getSetting } from '../settings/settings.js';
import { removeLink } from '../memory/links.js';
import { setStatus } from '../memory/memories.js';
import { recordSweep } from '../retention/sweep.js';
import { tx } from '../store/db.js';
import { revisedByUser } from './answers.js';
import { ON_TRIAL_SQL, TAUGHT_SQL, UNPROVEN_REFLECTION_SQL } from './labels.js';
import type { Ctx } from '../rpc/dispatch.js';

const DAY_MS = 86_400_000;
/** As many as learnTogether takes: more in one call says little about any two of them. */
const MAX_TOGETHER = 10;
const BATCH = 200;

/** These helped together: links reflection made between them have borne out and become ordinary. */
export function settleTrials(ctx: Ctx, ids: readonly string[]): void {
  const distinct = [...new Set(ids)];
  if (distinct.length < 2 || distinct.length > MAX_TOGETHER) return;
  const list = JSON.stringify(distinct);
  ctx.db.prepare(`UPDATE reflected_links SET trial = 0 WHERE trial = 1 AND link_id IN (SELECT id FROM links
    WHERE from_id IN (SELECT value FROM json_each(?)) AND to_id IN (SELECT value FROM json_each(?)) AND type != 'contradicts')`).run(list, list);
}

/**
 * Archive what reflection wrote and nobody used, and remove the connections it tried out in vain. The source links
 * of a memory it wrote stay as long as that memory does.
 */
export async function tidyReflections(ctx: Ctx, now: Date): Promise<{ archived: number; unlinked: number }> {
  const { db } = ctx;
  if (!getSetting(db, 'retention.enabled')) return { archived: 0, unlinked: 0 };
  const days = getSetting(db, 'reflection.keepDays');
  const before = new Date(now.getTime() - days * DAY_MS).toISOString();
  const reason = `archived: an idea from reflection that went unused for ${days} days`;

  const old = (db.prepare(`SELECT m.id FROM memories m WHERE m.status = 'active' AND m.last_used_at < ? AND ${UNPROVEN_REFLECTION_SQL} AND NOT ${TAUGHT_SQL}
    AND m.id IN (SELECT memory_id FROM reflected_memories)`).all(before) as Array<{ id: string }>).map((r) => r.id).filter((id) => !revisedByUser(db, id));
  const links = (db.prepare(`SELECT l.id FROM links l JOIN reflected_links r ON r.link_id = l.id
    WHERE r.made_at < ? AND ${ON_TRIAL_SQL} AND l.type NOT IN ('contradicts', 'supersedes')
      AND NOT (l.type = 'derived_from' AND EXISTS (SELECT 1 FROM reflected_memories x WHERE x.memory_id = l.from_id))`).all(before) as Array<{ id: string }>).map((r) => r.id);

  for (let i = 0; i < Math.max(old.length, links.length); i += BATCH) {
    tx(db, () => {
      for (const id of old.slice(i, i + BATCH)) setStatus(ctx, id, 'archived', { actor: 'policy', reason, event: null });
      for (const id of links.slice(i, i + BATCH)) removeLink(ctx, { id });
    });
    await new Promise((resolve) => { setImmediate(resolve); });
  }
  if (old.length) recordSweep(ctx, 'archive', old, now);
  return { archived: old.length, unlinked: links.length };
}
