import { createHash } from 'node:crypto';
import type { Finder } from '@engram/protocol';
import { newId } from '../ids.js';
import type { Ctx } from '../rpc/dispatch.js';

const DAY_MS = 86_400_000;
export const TASK_MS = 15 * 60_000;
/** After this many tries in vain a group rests, so a model that is offline cannot use up the good ones. */
const TRIES = 3;
const REST_DAYS = 7;
/** States of a task whose question was answered, whatever became of the answer. */
const FINISHED = "('done', 'nothing', 'waiting', 'undone')";
const IN_VAIN = "('released', 'expired', 'refused')";
/** Finders that gather groups of varying size. The others offer exact pairs. */
const GATHERS: readonly Finder[] = ['repeated_trouble', 'worked_before'];

export interface Member { id: string; hash: string }

/** What a memory says. Use, status and trust do not change it. */
export function contentHash(m: { title: string; body: string; tags: string[] }): string {
  return createHash('sha256').update(JSON.stringify([m.title, m.body, m.tags])).digest('hex');
}

export function fingerprint(members: readonly Member[]): string {
  return createHash('sha256').update(members.map((m) => `${m.id}:${m.hash}`).sort().join('\n')).digest('hex');
}

/** Whether this group may be asked about: not answered before as it stands, and not resting after tries in vain. */
export function mayAsk(ctx: Ctx, finder: Finder, members: readonly Member[]): boolean {
  const { db } = ctx;
  const print = fingerprint(members);
  if (db.prepare(`SELECT 1 FROM reflections WHERE fingerprint = ? AND state IN ${FINISHED} LIMIT 1`).get(print)) return false;
  if (GATHERS.includes(finder)) {
    // Another slice of the same memories is the same question: at least one must be new to this finder.
    const known = db.prepare(`SELECT 1 FROM reflection_members g JOIN reflections r ON r.id = g.reflection_id
      WHERE g.memory_id = ? AND g.content_hash = ? AND r.finder = ? AND r.state IN ${FINISHED} LIMIT 1`);
    if (members.every((m) => known.get(m.id, m.hash, finder))) return false;
  }
  const tries = db.prepare(`SELECT at FROM reflections WHERE fingerprint = ? AND state IN ${IN_VAIN} ORDER BY rowid DESC`).all(print) as Array<{ at: string }>;
  if (tries.length && tries.length % TRIES === 0) {
    const age = ctx.now().getTime() - Date.parse(tries[0].at);
    if (age >= 0 && age < REST_DAYS * DAY_MS) return false;
  }
  return true;
}

/** Write down that this group is out for an answer. Returns the task's id. */
export function recordTask(ctx: Ctx, t: { finder: Finder; sessionId: string; members: readonly Member[] }): string {
  const id = newId();
  const now = ctx.now();
  ctx.db.prepare("INSERT INTO reflections(id, session_id, at, expires_at, finder, fingerprint, state) VALUES(?, ?, ?, ?, ?, ?, 'out')")
    .run(id, t.sessionId, now.toISOString(), new Date(now.getTime() + TASK_MS).toISOString(), t.finder, fingerprint(t.members));
  const member = ctx.db.prepare('INSERT INTO reflection_members(reflection_id, memory_id, content_hash) VALUES(?, ?, ?)');
  for (const m of t.members) member.run(id, m.id, m.hash);
  return id;
}
