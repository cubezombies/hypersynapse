import { ERROR_CODES, VaultError, type Kind, type ParamsOf, type RecallRecordItem, type ResultOf, type Status } from '@hypersynapse/protocol';
import { newId } from '../ids.js';
import { getSetting } from '../settings/settings.js';
import { tx } from '../store/db.js';
import { parsedOrNull } from '../store/stored.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';

const DAY_MS = 86_400_000;

export const roleOf = (kind: Kind): RecallRecordItem['role'] => (kind === 'rule' || kind === 'lesson' ? kind : 'memory');

/** Remember what one recall gave: ids and how each was found, never a word of the question or of a memory. */
export function recordAnswer(ctx: Ctx, items: readonly RecallRecordItem[]): string | null {
  if (ctx.readOnly || getSetting(ctx.db, 'answers.keepDays') === 0) return null;
  const id = newId();
  ctx.db.prepare('INSERT INTO answers(id, at, items_json) VALUES(?, ?, ?)').run(id, ctx.now().toISOString(), JSON.stringify(items));
  return id;
}

function read(ctx: Ctx, id: string): { at: string; items: RecallRecordItem[] } | null {
  const row = ctx.db.prepare('SELECT at, items_json AS items FROM answers WHERE id = ?').get(id) as { at: string; items: string } | undefined;
  const items = row && parsedOrNull<RecallRecordItem[]>(row.items);
  return items ? { at: row.at, items } : null;
}

function require(ctx: Ctx, id: string) {
  const found = read(ctx, id);
  if (!found) throw new VaultError(ERROR_CODES.NOT_FOUND, 'nothing is known about this answer any more');
  return found;
}

/** The app put its own choice in front of the model: that, and not what recall offered, is what the answer had. */
export function setGiven(ctx: Ctx, { recallId, memoryIds }: ParamsOf<'recall.given'>) {
  return tx(ctx.db, () => {
    const offered = new Map(require(ctx, recallId).items.map((i) => [i.id, i]));
    const kindOf = ctx.db.prepare('SELECT kind FROM memories WHERE id = ?');
    const items = [...new Set(memoryIds)].flatMap((id): RecallRecordItem[] => {
      const known = offered.get(id);
      if (known) return [known];
      const kind = (kindOf.get(id) as { kind: Kind } | undefined)?.kind;
      return kind ? [{ id, role: roleOf(kind), how: 'app' }] : [];
    });
    ctx.db.prepare('UPDATE answers SET items_json = ? WHERE id = ?').run(JSON.stringify(items), recallId);
    return { ok: true as const };
  });
}

/** What an answer was given, as those memories are now. */
export function explainRecall(ctx: Ctx, { recallId }: ParamsOf<'recall.explain'>): ResultOf<'recall.explain'> {
  const { at, items } = require(ctx, recallId);
  const memory = ctx.db.prepare('SELECT title, kind, status FROM memories WHERE id = ?');
  const revised = ctx.db.prepare(`SELECT 1 FROM revisions WHERE memory_id = ? AND at > ? AND json_valid(changes_json) AND
    (json_extract(changes_json, '$.title') IS NOT NULL OR json_extract(changes_json, '$.body') IS NOT NULL) LIMIT 1`);
  return {
    at,
    items: items.map((i) => {
      const now = memory.get(i.id) as { title: string; kind: Kind; status: Status } | undefined;
      return { ...i, title: now?.title ?? null, kind: now?.kind ?? null, status: now?.status ?? null, changedSince: now !== undefined && revised.get(i.id, at) !== undefined };
    })
  };
}

/** The lessons these answers were given. `whole` only if every record is still here, and there was at least one. */
export function lessonsGiven(ctx: Ctx, recallIds: readonly string[]): { ids: string[]; whole: boolean } {
  const records = [...new Set(recallIds)].map((id) => read(ctx, id));
  const ids = new Set(records.flatMap((r) => r?.items.filter((i) => i.role === 'lesson').map((i) => i.id) ?? []));
  return { ids: [...ids], whole: records.length > 0 && records.every((r) => r !== null) };
}

export function expireAnswers(ctx: Ctx, now: Date): void {
  const days = getSetting(ctx.db, 'answers.keepDays');
  if (days === 0) ctx.db.exec('DELETE FROM answers');
  else ctx.db.prepare('DELETE FROM answers WHERE at < ?').run(new Date(now.getTime() - days * DAY_MS).toISOString());
}

export function answerHandlers(): Handlers {
  return {
    'recall.given': (p, ctx) => setGiven(ctx, p),
    'recall.explain': (p, ctx) => explainRecall(ctx, p)
  };
}
