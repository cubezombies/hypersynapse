export const PROTOCOL_VERSION = '1.8.0';
export const FORMAT_VERSION = 6;

export const KINDS = ['rule', 'preference', 'knowledge', 'skill', 'episode', 'lesson', 'goal', 'entity', 'source'] as const;
export const STATUSES = ['active', 'proposed', 'superseded', 'archived'] as const;
export const ORIGINS = ['user', 'model', 'import'] as const;
/** Who made a change: the three origins, plus HyperSynapse's own retention policy. */
export const ACTORS = ['user', 'model', 'import', 'policy'] as const;
/** Kinds housekeeping never archives or deletes, whatever the settings say. */
export const PROTECTED_KINDS = ['rule', 'preference', 'lesson', 'goal'] as const;
export const TRUST = ['trusted', 'untrusted'] as const;
export const LINK_TYPES = ['about', 'learned_from', 'supersedes', 'contradicts', 'derived_from', 'part_of', 'related'] as const;
export const EVENT_TYPES = [
  'written', 'revised', 'archived', 'deleted', 'recalled',
  'rule_approved', 'rule_rejected', 'linked', 'unlinked', 'imported',
  'swept', 'recalls_compacted', 'restored', 'lesson_promoted', 'lesson_demoted', 'reflected', 'repaired',
  'wrong_marked', 'wrong_undone', 'wrong_resolved'
] as const;

/** Bits of a memory's `flags` in `brain.page`. */
export const BRAIN_FLAGS = { proven: 1, trusted: 2, reflected: 4 } as const;

/** What reflection looks for while the user is away. */
export const FINDERS = ['repeated_trouble', 'worked_before', 'used_together', 'unlikely_pair', 'close_call', 'same_kind'] as const;
export type Finder = (typeof FINDERS)[number];
export const REFLECTION_ANSWERS = ['nothing', 'connection', 'lesson', 'skill', 'rule', 'same', 'contradiction', 'matches'] as const;
export type ReflectionAnswerType = (typeof REFLECTION_ANSWERS)[number];
/** The answers each finder's question allows. */
export const REFLECTION_ACCEPTS: Readonly<Record<Finder, readonly ReflectionAnswerType[]>> = {
  repeated_trouble: ['nothing', 'lesson', 'connection', 'rule'],
  worked_before: ['nothing', 'skill', 'lesson', 'connection'],
  used_together: ['nothing', 'connection'],
  unlikely_pair: ['nothing', 'connection', 'lesson'],
  close_call: ['nothing', 'same', 'contradiction', 'connection'],
  same_kind: ['nothing', 'matches']
};
/** The question of a `same_kind` task, by what its first memory is. The others are the choices. */
export const MATCH_QUESTIONS = {
  lesson: 'Which of these tasks could run into the trouble this lesson is about? Not only the same topic: the same trouble.',
  task: 'Which of these lessons is about trouble this task could run into? Not only the same topic: the same trouble.'
} as const;

/** Built-in housekeeping, recall and learning settings. A vault stores only what the host or the user changed. */
export const SETTING_DEFAULTS = Object.freeze({
  'retention.enabled': true,
  'retention.kinds': ['episode', 'source'],
  'retention.archiveAfterDays': 90,
  'deletion.enabled': false,
  'deletion.afterDays': 180,
  'deletion.kinds': ['episode', 'source'],
  'events.compactRecallsAfterDays': 30,
  'backup.enabled': true,
  'backup.keepDaily': 7,
  'backup.keepWeekly': 4,
  'recall.tokenBudget': 2000,
  'recall.limit': 20,
  'recall.weights': { similarity: 0.5, text: 0.3, confidence: 0.1, recency: 0.1 },
  'recall.recencyDays': 90,
  'feedback.helpfulStep': 0.05,
  'feedback.unhelpfulStep': 0.1,
  'lessons.promoteAfter': 3,
  'lessons.demoteAfterUnhelpful': 2,
  'lessons.promotePerDay': 5,
  'lessons.reserved': 3,
  'lessons.share': 0.15,
  'associations.enabled': true,
  'associations.step': 0.2,
  'associations.spread': 0.3,
  'associations.spreadFrom': 5,
  'associations.fadeDays': 60,
  'reflection.enabled': true,
  'reflection.perDay': 10,
  'reflection.idleMinutes': 10,
  'reflection.keepDays': 30,
  'answers.keepDays': 90,
  'proof.enabled': true,
  'proof.perDay': 20
} as const);
export type RecallWeights = { similarity: number; text: number; confidence: number; recency: number };
export type SettingKey = keyof typeof SETTING_DEFAULTS;
export const SETTING_KEYS = Object.keys(SETTING_DEFAULTS) as SettingKey[];

export const LIMITS = {
  titleMax: 300,
  bodyMax: 65536,
  tagsMax: 32,
  tagMax: 64,
  lineMaxBytes: 1048576
} as const;

export type Kind = (typeof KINDS)[number];
export type Status = (typeof STATUSES)[number];
export type Origin = (typeof ORIGINS)[number];
export type Actor = (typeof ACTORS)[number];
export type Trust = (typeof TRUST)[number];
export type LinkType = (typeof LINK_TYPES)[number];
export type EventType = (typeof EVENT_TYPES)[number];
