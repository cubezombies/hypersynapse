import type { Experience, Memory, ParamsOf } from '@hypersynapse/protocol';
import { LIMITS } from '@hypersynapse/protocol';
import { tx } from '../store/db.js';
import { assertNoSecrets, requireMemory, writeMemory } from '../memory/memories.js';
import { addLink, findNearMatches } from '../memory/links.js';
import { lessonsGiven } from '../answers/answers.js';
import { reinforceLesson } from './lessons.js';
import { saveExperience, saveGivenLessons } from './state.js';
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

export function experienceHandlers(): Handlers {
  return { 'memory.writeExperience': (p, ctx) => writeExperience(ctx, p) };
}
