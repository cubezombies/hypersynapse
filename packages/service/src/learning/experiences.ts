import type { Experience, Memory, ParamsOf } from '@hypersynapse/protocol';
import { ERROR_CODES, LIMITS, VaultError } from '@hypersynapse/protocol';
import { tx } from '../store/db.js';
import { appendEvent } from '../events/events.js';
import { assertNoSecrets, recordRevision, renewHash, requireMemory, textIsDamaged, writeMemory } from '../memory/memories.js';
import { addLink, findNearMatches } from '../memory/links.js';
import { lessonsGiven } from '../answers/answers.js';
import { reinforceLesson } from './lessons.js';
import { experienceOf, saveExperience, saveGivenLessons } from './state.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';

type Input = ParamsOf<'memory.writeExperience'>;

/** The situation's first line, cut to the title limit without splitting a character. */
const titleOf = (situation: string) =>
  situation.trim().split(/\r?\n/)[0].slice(0, LIMITS.titleMax).replace(/[\uD800-\uDBFF]$/, '');

/** The fields as readable text, so recall, the UI and exports treat an experience like any other memory. */
function bodyOf(e: Experience): string {
  const sections: Array<[string, string | undefined]> = [
    ['Situation', e.situation],
    ['Approach', e.approach],
    ['What failed', e.failed?.map((f) => `- ${f.tried} — ${f.why}`).join('\n')],
    ['What worked', e.worked],
    ['Outcome', e.outcome]
  ];
  return sections.filter(([, text]) => text).map(([label, text]) => `${label}:\n${text}`).join('\n\n');
}

/**
 * The takeaway strengthens the active lesson it repeats, or becomes a new one; both are learned from the episode.
 * The user's words only ever strengthen a trusted lesson: a near match can say the opposite.
 */
function learnTakeaway(ctx: Ctx, takeaway: NonNullable<Input['takeaway']>, episode: Memory): { memory: Memory; reinforced: boolean } {
  const { db } = ctx;
  const known = findNearMatches(db, takeaway, 50)
    .map((m) => requireMemory(db, m.id))
    .find((m) => m.kind === 'lesson' && m.status === 'active' && (episode.trust !== 'trusted' || m.trust === 'trusted'));
  if (known) {
    addLink(ctx, { from: known.id, to: episode.id, type: 'learned_from' });
    reinforceLesson(ctx, known.id);
    return { memory: requireMemory(db, known.id), reinforced: true };
  }
  const { memory } = writeMemory(ctx, {
    kind: 'lesson', title: takeaway.title, body: takeaway.body, embedding: takeaway.embedding,
    origin: episode.origin, trust: episode.trust, links: [{ to: episode.id, type: 'learned_from' }]
  });
  return { memory, reinforced: false };
}

/** Record one finished task: an episode holding the gist, and the lesson it taught, if any. All or nothing. */
export function writeExperience(ctx: Ctx, p: Input) {
  const { takeaway, tags, links, embedding, origin = 'model', situation, approach, failed, worked, outcome, slips, recallIds = [] } = p;
  // Checked even when the takeaway only strengthens a lesson already known and is not stored itself.
  if (takeaway) assertNoSecrets(takeaway.title, takeaway.body, []);
  const experience: Experience = { situation, approach, outcome, ...(failed && { failed }), ...(worked !== undefined && { worked }), ...(slips !== undefined && { slips }) };
  return tx(ctx.db, () => {
    const { memory, nearMatches } = writeMemory(ctx, {
      kind: 'episode', title: titleOf(situation), body: bodyOf(experience), tags, links, embedding,
      origin, trust: origin === 'user' ? 'trusted' : 'untrusted'
    });
    saveExperience(ctx.db, memory.id, experience);
    saveGivenLessons(ctx.db, memory.id, lessonsGiven(ctx, recallIds));
    const lesson = takeaway ? learnTakeaway(ctx, takeaway, memory) : null;
    return { memory, lesson, nearMatches };
  });
}

/** The user says how it really was. The text follows the fields, and the history keeps what stood there before. */
export function correctExperience(ctx: Ctx, { id, outcome, notFailed = [] }: ParamsOf<'experience.correct'>) {
  return tx(ctx.db, () => {
    const { db } = ctx;
    const memory = requireMemory(db, id);
    const before = experienceOf(db, id);
    if (!before) throw new VaultError(ERROR_CODES.INVALID_PARAMS, 'this memory is not a finished task, or its text was edited');
    const failed = before.failed?.filter((_, i) => !notFailed.includes(i));
    const less = (before.failed?.length ?? 0) - (failed?.length ?? 0);
    const after: Experience = {
      ...before, outcome: outcome ?? before.outcome, failed: failed?.length ? failed : undefined,
      ...(before.slips !== undefined && { slips: Math.max(0, before.slips - less) })
    };
    if (after.outcome === before.outcome && !less) return { memory: { ...memory, experience: before } };
    const now = ctx.now();
    const body = bodyOf(after);
    const wasDamaged = textIsDamaged(db, id);
    db.prepare('UPDATE experiences SET outcome = ?, data_json = ? WHERE memory_id = ?').run(after.outcome, JSON.stringify(after), id);
    db.prepare('UPDATE memories SET body = ?, updated_at = ? WHERE id = ?').run(body, now.toISOString(), id);
    renewHash(db, id, wasDamaged, true);
    recordRevision(db, id, now, 'user', {
      ...(after.outcome !== before.outcome && { outcome: { from: before.outcome, to: after.outcome } }),
      ...(less && { failed: { from: before.failed, to: after.failed ?? [] } })
    }, 'corrected how the task went');
    appendEvent(db, { type: 'revised', memoryId: id, data: { fields: ['body'], actor: 'user' }, at: now });
    return { memory: { ...requireMemory(db, id), experience: after } };
  });
}

export function experienceHandlers(): Handlers {
  return { 'memory.writeExperience': (p, ctx) => writeExperience(ctx, p), 'experience.correct': (p, ctx) => correctExperience(ctx, p) };
}
