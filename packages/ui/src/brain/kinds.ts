import type { Kind } from '@hypersynapse/protocol/constants';

export interface KindMeta { label: string; dark: string; light: string; region: readonly [number, number, number] }

/** What each kind is called, its colour on dark and on light, and where in the brain it gathers (x is mirrored). */
export const KIND_META: Record<Kind, KindMeta> = {
  rule: { label: 'Rules', dark: '#f97316', light: '#c2410c', region: [0, 0.25, 1] },
  goal: { label: 'Goals', dark: '#2dd4bf', light: '#0f766e', region: [0.4, 0.65, 0.75] },
  preference: { label: 'Preferences', dark: '#a78bfa', light: '#6d28d9', region: [0.5, 0.05, 0.85] },
  lesson: { label: 'Lessons', dark: '#f472b6', light: '#be185d', region: [0.3, 0.85, 0.1] },
  knowledge: { label: 'Knowledge', dark: '#38bdf8', light: '#0369a1', region: [0.6, 0.4, -0.35] },
  episode: { label: 'Episodes', dark: '#eab308', light: '#a16207', region: [0.7, -0.3, 0.2] },
  skill: { label: 'Skills', dark: '#22c55e', light: '#15803d', region: [0.3, -0.65, -0.75] },
  entity: { label: 'People and things', dark: '#94a3b8', light: '#475569', region: [0.3, 0.6, -0.75] },
  source: { label: 'Sources', dark: '#84cc16', light: '#4d7c0f', region: [0.2, 0.05, -1.1] }
};

/** The word for one memory of a kind, in a sentence. */
export const KIND_WORD: Record<Kind, string> = {
  rule: 'rule', goal: 'goal', preference: 'preference', lesson: 'lesson', knowledge: 'knowledge',
  episode: 'experience', skill: 'skill', entity: 'person or thing', source: 'source'
};
