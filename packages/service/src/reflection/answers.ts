import { REFLECTION_ACCEPTS, ReflectionAnswerSchema, type Memory, type ParamsOf, type ReflectionAnswer, type ResultOf } from '@hypersynapse/protocol';
import { appendEvent } from '../events/events.js';
import { isProven } from '../learning/state.js';
import { storeMatches } from '../proof/match.js';
import { addLink, findNearMatches } from '../memory/links.js';
import { findMemory, requireMemory, writeMemory } from '../memory/memories.js';
import { scanSecrets } from '../safety/secrets.js';
import { tx } from '../store/db.js';
import type { Db } from '../store/sqlite.js';
import { labelLink, labelMemory } from './labels.js';
import { contentHash, expireOld, takeFromDay, todayCount, type TaskRow } from './ledger.js';
import type { Ctx } from '../rpc/dispatch.js';

type Result = ResultOf<'reflection.answer'>;
type Embedding = { modelId: string; vector: number[] };
const CONFIDENCE = 0.3;
const RULES_PER_DAY = 1;
/** Two notes of trouble are no pattern yet. */
const RULE_NEEDS = 3;

/** Everything the model reads counts, not only what it names: outside text may ask for a rule. */
function allOwn(ctx: Ctx, ids: readonly string[]): boolean {
  return ids.map((id) => findMemory(ctx.db, id)).every((m) => m && m.kind !== 'source' && m.origin !== 'import' && m.appId === ctx.appId);
}

/** Whether to offer the model a rule as an answer: a good finding is lost when it picks one that is refused. */
export function mayOfferRule(ctx: Ctx, ids: readonly string[]): boolean {
  return ids.length >= RULE_NEEDS && todayCount(ctx, 'reflection.rules') < RULES_PER_DAY && allOwn(ctx, ids);
}
/** The model's mistake, not the caller's: it ends the task and is reported, never thrown at the app. */
class Refusal extends Error {}

const idsOf = (a: ReflectionAnswer): string[] => {
  switch (a.type) {
    case 'nothing': return [];
    case 'connection': return [a.from, a.to];
    case 'same': return [a.keep, a.drop];
    case 'contradiction': return [a.a, a.b];
    case 'matches': return []; // its names are not ids: see proof/match.ts
    default: return [...new Set(a.sources)];
  }
};

/** Whether the user ever changed its words. Restoring or confirming it is not that. */
export function revisedByUser(db: Db, id: string): boolean {
  return db.prepare(`SELECT 1 FROM revisions WHERE memory_id = ? AND actor = 'user' AND
    (json_extract(changes_json, '$.title') IS NOT NULL OR json_extract(changes_json, '$.body') IS NOT NULL OR json_extract(changes_json, '$.tags') IS NOT NULL) LIMIT 1`).get(id) !== undefined;
}

/** One of the answer forms, and one that this question takes. */
function read(task: TaskRow, raw: unknown): ReflectionAnswer {
  const parsed = ReflectionAnswerSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Refusal(`not one of the answer forms (${[...issue.path.map(String), issue.message].join(': ')})`.slice(0, 300));
  }
  const answer = parsed.data;
  if (!REFLECTION_ACCEPTS[task.finder].includes(answer.type)) throw new Refusal(`this question does not take the answer "${answer.type}"`);
  return answer;
}

function check(ctx: Ctx, task: TaskRow, answer: ReflectionAnswer): Memory[] {
  const ids = idsOf(answer);
  if (answer.type !== 'nothing' && new Set(ids).size < 2) throw new Refusal('it must name two different memories');
  const belongs = ctx.db.prepare('SELECT 1 FROM reflection_members WHERE reflection_id = ? AND memory_id = ?');
  if (!ids.every((id) => belongs.get(task.id, id))) throw new Refusal('it names a memory that is not part of the task');
  const members = ids.map((id) => findMemory(ctx.db, id));
  if (!members.every((m) => m?.status === 'active')) throw new Refusal('a memory it names is no longer active');
  if (answer.type === 'same' || answer.type === 'contradiction') {
    // What the model compared must still be what they say.
    const shown = ctx.db.prepare('SELECT content_hash AS hash FROM reflection_members WHERE reflection_id = ? AND memory_id = ?');
    if (!members.every((m) => (shown.get(task.id, m!.id) as { hash: string }).hash === contentHash(m!))) throw new Refusal('a memory it compares was changed meanwhile');
  }
  const text = [('title' in answer && answer.title), ('body' in answer && answer.body), ('reason' in answer && answer.reason)].filter(Boolean).join('\n');
  const secret = scanSecrets(text);
  if (secret) throw new Refusal(`it contains a credential (${secret.type})`);
  return members as Memory[];
}

/** Put what passed the checks into the vault, labelled. Links here are no use of a memory. */
function store(ctx: Ctx, task: TaskRow, answer: Exclude<ReflectionAnswer, { type: 'matches' }>, members: Memory[], embedding?: Embedding): Result & { type: string; ids: string[] } {
  const { db } = ctx;
  if (answer.type === 'nothing') return { stored: 'nothing', type: 'nothing', ids: [] };
  const ids = idsOf(answer);
  const label = { reflectionId: task.id, reason: answer.reason, at: ctx.now().toISOString() };
  const link = (from: string, to: string, type: Parameters<typeof addLink>[1]['type']) => {
    const { link: made, created } = addLink(ctx, { from, to, type }, { touch: false, actor: 'model' });
    if (created) labelLink(db, made.id, label);
    return created;
  };

  switch (answer.type) {
    case 'connection': {
      const back = answer.link === 'related' && db.prepare("SELECT 1 FROM links WHERE from_id = ? AND to_id = ? AND type = 'related'").get(answer.to, answer.from);
      if (back || !link(answer.from, answer.to, answer.link)) return { stored: 'nothing', type: 'nothing', ids: [] };
      return { stored: 'connection', type: 'connection', ids };
    }
    case 'contradiction':
      if (!link(answer.a, answer.b, 'contradicts')) return { stored: 'nothing', type: 'nothing', ids: [] };
      return { stored: 'waiting', type: 'contradiction', ids };
    case 'same': {
      const drop = members[1];
      // Only what the model wrote and nobody has made their own; anything else is the user's to decide.
      if (drop.origin !== 'model' || drop.trust === 'trusted' || isProven(db, drop.id) || revisedByUser(db, drop.id)) return { stored: 'waiting', type: 'same', ids };
      link(answer.keep, answer.drop, 'supersedes');
      // It stands for both now: without the later use of the two it could be archived right after.
      db.prepare('UPDATE memories SET last_used_at = max(coalesce(last_used_at, ?), ?) WHERE id = ?').run(lastUsed(db, drop.id), lastUsed(db, drop.id), answer.keep);
      return { stored: 'merged', type: 'merged', memoryId: answer.keep, ids };
    }
    case 'rule': {
      const read = db.prepare('SELECT memory_id AS id FROM reflection_members WHERE reflection_id = ?').all(task.id) as Array<{ id: string }>;
      if (!allOwn(ctx, read.map((r) => r.id))) throw new Refusal('a rule may not come from outside text');
      if (!takeFromDay(ctx, 'reflection.rules', RULES_PER_DAY)) throw new Refusal('a rule was already proposed today');
      break;
    }
    default: {
      const known = findNearMatches(db, { title: answer.title, body: answer.body, embedding }, 50).find((m) => m.kind === answer.type && findMemory(db, m.id)?.status === 'active');
      if (known) {
        // More support for it, but no use: reflection never helps a lesson prove itself.
        const has = db.prepare("SELECT 1 FROM links WHERE from_id = ? AND to_id = ? AND type IN ('derived_from', 'learned_from')");
        const added = ids.filter((id) => id !== known.id && !has.get(known.id, id)).map((id) => link(known.id, id, 'derived_from'));
        if (!added.length) return { stored: 'nothing', type: 'nothing', ids: [] };
        return { stored: 'known', type: 'known', memoryId: known.id, ids: [known.id, ...ids.filter((id) => id !== known.id)] };
      }
    }
  }
  const { memory } = writeMemory(ctx, { kind: answer.type, title: answer.title, body: answer.body, origin: 'model', trust: 'untrusted', embedding }, { confidence: CONFIDENCE });
  labelMemory(db, memory.id, label);
  for (const id of ids) link(memory.id, id, 'derived_from');
  return { stored: answer.type, type: answer.type, memoryId: memory.id, ids: [memory.id, ...ids] };
}

const lastUsed = (db: Db, id: string) => (db.prepare('SELECT coalesce(last_used_at, updated_at) AS t FROM memories WHERE id = ?').get(id) as { t: string }).t;

/** A vector the vault could not store is left out: words decide then. */
function fitting(db: Db, embedding?: Embedding): Embedding | undefined {
  if (!embedding) return undefined;
  const known = db.prepare('SELECT dims FROM embeddings WHERE model_id = ? LIMIT 1').get(embedding.modelId) as { dims: number } | undefined;
  return known && known.dims !== embedding.vector.length ? undefined : embedding;
}

export function answerTask(ctx: Ctx, p: ParamsOf<'reflection.answer'>): Result {
  const { db } = ctx;
  const refuse = (error: unknown): Result => {
    if (error instanceof Refusal) return { stored: 'refused', why: error.message };
    throw error;
  };
  expireOld(ctx);
  const task = db.prepare("SELECT * FROM reflections WHERE id = ? AND state = 'out'").get(p.taskId) as TaskRow | undefined;
  if (!task) return { stored: 'refused', why: 'this task is no longer open' };
  try {
    return tx(db, () => {
      const answer = read(task, p.answer);
      const now = ctx.now();
      if (answer.type === 'matches' || task.finder === 'same_kind') {
        const judged = storeMatches(ctx, task.id, answer.type === 'matches' ? answer.ids : []);
        if (judged.stored === 'refused') throw new Refusal(judged.why);
        // No event: it is no news. What the counts then say is.
        db.prepare("UPDATE reflections SET state = ?, type = 'matches', answered_at = ? WHERE id = ?").run(judged.stored === 'matched' ? 'done' : 'nothing', now.toISOString(), task.id);
        return judged;
      }
      const { type, ids, ...result } = store(ctx, task, answer, check(ctx, task, answer), fitting(db, p.embedding));
      const state = result.stored === 'nothing' || result.stored === 'waiting' ? result.stored : 'done';
      db.prepare('UPDATE reflections SET state = ?, type = ?, answer_json = ?, reason = ?, answered_at = ? WHERE id = ?')
        .run(state, type, JSON.stringify({ answer, ids }), 'reason' in answer ? answer.reason : null, now.toISOString(), task.id);
      if (state !== 'nothing') appendEvent(db, { type: 'reflected', memoryId: ids[0], data: { reflectionId: task.id, sessionId: task.session_id, stored: result.stored, ids }, at: now });
      return result;
    });
  } catch (error) {
    const refused = refuse(error);
    // What the refusal rolled back includes the day's date: write it down, or a clock that ran ahead blocks rules for years.
    takeFromDay(ctx, 'reflection.rules', 0);
    // Not its words: they may hold what was refused.
    db.prepare("UPDATE reflections SET state = 'refused', answered_at = ? WHERE id = ?").run(ctx.now().toISOString(), task.id);
    return refused;
  }
}
