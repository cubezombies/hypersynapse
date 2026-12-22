export const PROTOCOL_VERSION = '1.1.0';
export const FORMAT_VERSION = 2;

export const KINDS = ['rule', 'preference', 'knowledge', 'skill', 'episode', 'lesson', 'goal', 'entity', 'source'] as const;
export const STATUSES = ['active', 'proposed', 'superseded', 'archived'] as const;
export const ORIGINS = ['user', 'model', 'import'] as const;
/** Who made a change: the three origins, plus Engram's own retention policy. */
export const ACTORS = ['user', 'model', 'import', 'policy'] as const;
/** Kinds housekeeping never archives or deletes, whatever the settings say. */
export const PROTECTED_KINDS = ['rule', 'preference', 'lesson', 'goal'] as const;
export const TRUST = ['trusted', 'untrusted'] as const;
export const LINK_TYPES = ['about', 'learned_from', 'supersedes', 'contradicts', 'derived_from', 'part_of', 'related'] as const;
export const EVENT_TYPES = [
  'written', 'revised', 'archived', 'deleted', 'recalled',
  'rule_approved', 'rule_rejected', 'linked', 'unlinked', 'imported',
  'swept', 'recalls_compacted', 'restored'
] as const;

/** Built-in housekeeping settings. A vault stores only what the host or the user changed. */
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
  'backup.keepWeekly': 4
} as const);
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
