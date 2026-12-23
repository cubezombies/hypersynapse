import { createHash } from 'node:crypto';
import type { Finder } from '@hypersynapse/protocol';
import { newId } from '../ids.js';
import { readMeta, writeMeta } from '../store/db.js';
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
  return !resting(ctx, members);
}

/** Whether this group was tried in vain so often, and so lately, that it is left alone for now. */
export function resting(ctx: Ctx, members: readonly Member[]): boolean {
  const tries = ctx.db.prepare(`SELECT at FROM reflections WHERE fingerprint = ? AND state IN ${IN_VAIN} ORDER BY rowid DESC`).all(fingerprint(members)) as Array<{ at: string }>;
  if (!tries.length || tries.length % TRIES !== 0) return false;
  const age = ctx.now().getTime() - Date.parse(tries[0].at);
  return age >= 0 && age < REST_DAYS * DAY_MS;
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

/**
 * Something counted per UTC day. A later day starts from zero. An earlier one, a clock set back, keeps the count
 * and takes over the date: setting it back wins nothing, and one that ran ahead for years blocks nothing.
 */
function onDay(ctx: Ctx, key: string): { count: number; save(count: number): void } {
  const today = ctx.now().toISOString().slice(0, 10);
  const stored = JSON.parse(readMeta(ctx.db, key) ?? '{"day":"","count":0}') as { day: string; count: number };
  return { count: stored.day < today ? 0 : stored.count, save: (count) => writeMeta(ctx.db, key, JSON.stringify({ day: today, count })) };
}

export type DayKey = 'reflection.tasks' | 'reflection.matches' | 'reflection.rules';
/** Count one more today, unless `most` are counted already. */
export function takeFromDay(ctx: Ctx, key: DayKey, most: number): boolean {
  const day = onDay(ctx, key);
  const free = day.count < most;
  day.save(free ? day.count + 1 : day.count);
  return free;
}

export function todayCount(ctx: Ctx, key: DayKey = 'reflection.tasks'): number {
  return onDay(ctx, key).count;
}

/** End the task that is out when its time is up, or when the clock says it has not begun yet. */
export function expireOld(ctx: Ctx): void {
  const now = ctx.now().toISOString();
  ctx.db.prepare("UPDATE reflections SET state = 'expired' WHERE state = 'out' AND (expires_at < ? OR at > ?)").run(now, now);
}

export interface TaskRow { id: string; session_id: string; at: string; expires_at: string; finder: Finder; state: string; session_ended: number }

export function latestTask(ctx: Ctx): TaskRow | undefined {
  return ctx.db.prepare('SELECT * FROM reflections ORDER BY rowid DESC LIMIT 1').get() as TaskRow | undefined;
}
