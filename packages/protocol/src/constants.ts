export const PROTOCOL_VERSION = '1.0.0';
export const FORMAT_VERSION = 1;

export const KINDS = ['rule', 'preference', 'knowledge', 'skill', 'episode', 'lesson', 'goal', 'entity', 'source'] as const;
export const STATUSES = ['active', 'proposed', 'superseded', 'archived'] as const;
export const ORIGINS = ['user', 'model', 'import'] as const;
export const TRUST = ['trusted', 'untrusted'] as const;
export const LINK_TYPES = ['about', 'learned_from', 'supersedes', 'contradicts', 'derived_from', 'part_of', 'related'] as const;
export const EVENT_TYPES = [
  'written', 'revised', 'archived', 'deleted', 'recalled',
  'rule_approved', 'rule_rejected', 'linked', 'unlinked', 'imported'
] as const;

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
export type Trust = (typeof TRUST)[number];
export type LinkType = (typeof LINK_TYPES)[number];
export type EventType = (typeof EVENT_TYPES)[number];
