import type { Db } from '../store/sqlite.js';
import { VaultError, ERROR_CODES, type Kind, type LinkType, type Link } from '@hypersynapse/protocol';
import { tx } from '../store/db.js';
import { newId } from '../ids.js';
import { appendEvent } from '../events/events.js';
import { ftsQuery, tokenDice } from '../search/fts.js';
import { requireMemory, setStatus, setMemoryHooks, markUsed } from './memories.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';

interface LinkRow { id: string; from_id: string; to_id: string; type: string; created_at: string }

const toLink = (r: LinkRow): Link => ({ id: r.id, from: r.from_id, to: r.to_id, type: r.type as LinkType, createdAt: r.created_at });

export interface AddLinkOptions {
  /** False: the link is no use of either memory. */
  touch?: false;
  /** Who made it, when that is not the author of `from`. */
  actor?: 'user' | 'model';
  /** The user decided this very thing, so nothing is protected from it. */
  byUser?: true;
}

export function addLink(ctx: Ctx, { from, to, type }: { from: string; to: string; type: LinkType }, opts: AddLinkOptions = {}): { link: Link; created: boolean } {
  if (from === to) throw new VaultError(ERROR_CODES.INVALID_PARAMS, 'a memory cannot link to itself', { from, to });
  return tx(ctx.db, () => {
    const source = requireMemory(ctx.db, from);
    const target = requireMemory(ctx.db, to);
    // Superseding switches the target off. Only a trusted user memory may do that to a rule or a trusted memory,
    // so neither the model nor learned content can unbind what the user set.
    if (type === 'supersedes' && !opts.byUser && (target.kind === 'rule' || target.trust === 'trusted') && !(source.origin === 'user' && source.trust === 'trusted')) {
      throw new VaultError(ERROR_CODES.NOT_ALLOWED, 'only a trusted user memory may supersede a rule or a trusted memory', { from, to });
    }
    const existing = ctx.db.prepare('SELECT id, from_id, to_id, type, created_at FROM links WHERE from_id = ? AND to_id = ? AND type = ?')
      .get(from, to, type) as LinkRow | undefined;
    if (existing) return { link: toLink(existing), created: false };

    const now = ctx.now();
    const id = newId();
    ctx.db.prepare('INSERT INTO links(id, from_id, to_id, type, created_at) VALUES(?, ?, ?, ?, ?)').run(id, from, to, type, now.toISOString());
    if (type === 'supersedes') {
      // The superseding memory's author is the actor of the status change.
      setStatus(ctx, to, 'superseded', { actor: opts.actor ?? source.origin, reason: `superseded by ${from}`, event: 'revised' });
    }
    if (opts.touch !== false) markUsed(ctx.db, [from, to], now);
    appendEvent(ctx.db, { type: 'linked', memoryId: from, data: { linkId: id, from, to, type }, at: now });
    return { link: { id, from, to, type, createdAt: now.toISOString() }, created: true };
  });
}

export function removeLink(ctx: Ctx, { id }: { id: string }): { ok: true } {
  return tx(ctx.db, () => {
    const row = ctx.db.prepare('SELECT id, from_id, to_id, type, created_at FROM links WHERE id = ?').get(id) as LinkRow | undefined;
    if (!row) throw new VaultError(ERROR_CODES.NOT_FOUND, `no link with id ${id}`, { id });
    ctx.db.prepare('DELETE FROM links WHERE id = ?').run(id);
    appendEvent(ctx.db, { type: 'unlinked', memoryId: row.from_id, data: { linkId: id, from: row.from_id, to: row.to_id, type: row.type }, at: ctx.now() });
    return { ok: true };
  });
}

export function listLinks(ctx: Ctx, { memoryId }: { memoryId: string }) {
  requireMemory(ctx.db, memoryId);
  const rows = ctx.db.prepare(`SELECT l.id, l.from_id, l.to_id, l.type, l.created_at, m.id AS other_id, m.title, m.kind, m.status, r.reason
    FROM links l LEFT JOIN reflected_links r ON r.link_id = l.id JOIN memories m ON m.id = CASE WHEN l.from_id = ? THEN l.to_id ELSE l.from_id END
    WHERE l.from_id = ? OR l.to_id = ? ORDER BY l.id`).all(memoryId, memoryId, memoryId) as any[];
  return {
    items: rows.map((r) => ({
      ...toLink(r),
      direction: (r.from_id === memoryId ? 'out' : 'in') as 'out' | 'in',
      other: { id: r.other_id, title: r.title, kind: r.kind, status: r.status },
      ...(r.reason === null ? {} : { fromReflection: true as const, reason: r.reason as string })
    }))
  };
}

export const NEAR_MATCH_THRESHOLD = 0.75;
const CANDIDATES = 50;

/** Extra similarity terms (the embeddings module adds cosine). Each returns memoryId → score in 0..1. */
type SimilarityTerm = (db: Db, input: NearInput, candidateIds: string[]) => Map<string, number>;
const extraTerms: SimilarityTerm[] = [];
export function addSimilarityTerm(term: SimilarityTerm): void {
  extraTerms.push(term);
}

export interface NearInput { title: string; body: string; embedding?: { modelId: string; vector: number[] }; excludeId?: string }

/**
 * Memories that look like the given text. Candidates come from full-text search (ranked by bm25); each is
 * scored by word overlap (Dice, 0..1) and by any extra term such as cosine similarity; the score is the
 * highest of these. Only scores of at least 0.75 are returned.
 */
export function findNearMatches(db: Db, input: NearInput, limit = 5): Array<{ id: string; title: string; kind: Kind; score: number }> {
  const text = `${input.title}\n${input.body}`;
  const query = ftsQuery(text);
  const scores = new Map<string, { title: string; kind: Kind; score: number }>();

  if (query) {
    const rows = db.prepare(`SELECT m.id, m.title, m.body, m.kind FROM memories_fts f JOIN memories m ON m.seq = f.rowid
      WHERE memories_fts MATCH ? AND m.status != 'archived' ORDER BY bm25(memories_fts) LIMIT ?`)
      .all(query, CANDIDATES) as Array<{ id: string; title: string; body: string; kind: Kind }>;
    for (const r of rows) {
      if (r.id === input.excludeId) continue;
      scores.set(r.id, { title: r.title, kind: r.kind, score: tokenDice(text, `${r.title}\n${r.body}`) });
    }
  }

  for (const term of extraTerms) {
    for (const [id, score] of term(db, input, [...scores.keys()])) {
      if (id === input.excludeId) continue;
      const known = scores.get(id);
      if (known) known.score = Math.max(known.score, score);
      else {
        const m = db.prepare("SELECT title, kind FROM memories WHERE id = ? AND status != 'archived'").get(id) as { title: string; kind: Kind } | undefined;
        if (m) scores.set(id, { ...m, score });
      }
    }
  }

  return [...scores.entries()]
    .map(([id, v]) => ({ id, title: v.title, kind: v.kind, score: Math.min(1, v.score) }))
    .filter((m) => m.score >= NEAR_MATCH_THRESHOLD)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

// memory.write's links and near matches go through this module.
setMemoryHooks({
  addLink: (ctx, link) => addLink(ctx, link),
  nearMatches: (db, input) => findNearMatches(db, input)
});

export function linkHandlers(): Handlers {
  return {
    'links.add': (p, ctx) => ({ link: addLink(ctx, p).link }),
    'links.remove': (p, ctx) => removeLink(ctx, p),
    'links.list': (p, ctx) => listLinks(ctx, p)
  };
}
