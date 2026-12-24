import { z } from 'zod';
import { KINDS, STATUSES, ORIGINS, ACTORS, TRUST, LINK_TYPES, EVENT_TYPES, LIMITS, PROTECTED_KINDS, SETTING_KEYS, FINDERS, REFLECTION_ANSWERS } from './constants.js';

// ---- shared pieces -------------------------------------------------------------------------------

const Id = z.string().min(1).max(128);
const Iso = z.iso.datetime({ offset: true });
export const KindSchema = z.enum(KINDS);
export const StatusSchema = z.enum(STATUSES);
export const OriginSchema = z.enum(ORIGINS);
export const TrustSchema = z.enum(TRUST);
export const LinkTypeSchema = z.enum(LINK_TYPES);
export const EventTypeSchema = z.enum(EVENT_TYPES);

const Title = z.string().min(1).max(LIMITS.titleMax);
const Body = z.string().max(LIMITS.bodyMax);
const Tags = z.array(z.string().min(1).max(LIMITS.tagMax)).max(LIMITS.tagsMax);
const Vector = z.array(z.number().finite()).min(1);
const Embedding = z.object({ modelId: z.string().min(1), vector: Vector });
const Priority = z.number().int().nullable();
const Confidence = z.number().min(0).max(1);
const Cursor = z.string().min(1).optional();

/** What one finished task was and how it went. */
export const ExperienceSchema = z.object({
  situation: z.string().max(2000).regex(/\S/, 'must not be blank'),
  approach: z.string().max(4000),
  failed: z.array(z.object({ tried: z.string().max(1000), why: z.string().max(1000) })).max(10).optional(),
  worked: z.string().max(4000).optional(),
  outcome: z.enum(['success', 'partial', 'failure']),
  // How often something went wrong on the way, when that was counted. Since 1.8.0.
  slips: z.number().int().min(0).optional()
});
export type Experience = z.infer<typeof ExperienceSchema>;

export const MemorySchema = z.object({
  id: Id,
  kind: KindSchema,
  title: z.string(),
  body: z.string(),
  tags: z.array(z.string()),
  status: StatusSchema,
  origin: OriginSchema,
  trust: TrustSchema,
  confidence: Confidence,
  priority: Priority,
  createdAt: Iso,
  updatedAt: Iso,
  appId: z.string(),
  recallCount: z.number().int(),
  lastRecalledAt: Iso.nullable(),
  helpfulCount: z.number().int(),
  unhelpfulCount: z.number().int(),
  // Only memory.get fills this, for lessons: how far the lesson has earned its place in "Lessons learned".
  lesson: z.object({ proven: z.boolean(), net: z.number().int(), unhelpfulStreak: z.number().int(), reinforced: z.number().int() }).optional(),
  // Only memory.get and exports fill this, for an episode recorded with memory.writeExperience.
  experience: ExperienceSchema.optional(),
  // Set only when the app's model made it while the user was away.
  fromReflection: z.literal(true).optional(),
  // Set when the stored text is not what was written. Such a memory is never recalled. Since 1.6.0.
  damaged: z.literal(true).optional(),
  // Only memory.get fills these two. The user said it was wrong, and so many memories learned from it wait for a look
  // (held: not recalled meanwhile; listed: confirmed by the user, so still in use). Since 1.7.0.
  wrong: z.object({ at: Iso, held: z.number().int(), listed: z.number().int() }).optional(),
  // It was learned from something wrong, and is not recalled until the user has looked. Since 1.7.0.
  heldBack: z.literal(true).optional(),
  // Only memory.get and exports fill this: which reflection, when and why. `id` is null after an import.
  reflection: z.object({ id: Id.nullable(), at: Iso, reason: z.string() }).optional()
});

export const LinkSchema = z.object({ id: Id, from: Id, to: Id, type: LinkTypeSchema, createdAt: Iso, fromReflection: z.literal(true).optional() });

export const RevisionSchema = z.object({
  id: Id,
  memoryId: Id,
  at: Iso,
  actor: z.enum(ACTORS),
  changes: z.record(z.string(), z.object({ from: z.unknown(), to: z.unknown() })),
  reason: z.string().nullable()
});

export const NearMatchSchema = z.object({ id: Id, title: z.string(), kind: KindSchema, score: z.number() });

/** Why a memory was recalled: its score by signal (the parts add up to it), and what brought it in by association. */
export const WhySchema = z.object({
  similarity: z.number(),
  text: z.number(),
  confidence: z.number(),
  recency: z.number(),
  association: z.number(),
  via: Id.nullable()
});

export const RecallItemSchema = z.object({
  id: Id,
  kind: KindSchema,
  title: z.string(),
  body: z.string(),
  trust: TrustSchema,
  confidence: Confidence,
  score: z.number().optional(),
  // Null for what no query reached: rules and reserved lessons.
  why: WhySchema.nullable().optional(),
  fromReflection: z.literal(true).optional()
});

/** One memory an answer was given. `with`: brought along by the memory `via`. `app`: the app added it itself. */
export const RecallRecordItemSchema = z.object({
  id: Id,
  role: z.enum(['rule', 'lesson', 'memory']),
  how: z.enum(['always', 'meaning', 'words', 'both', 'with', 'app']),
  via: Id.optional()
});
export type RecallRecordItem = z.infer<typeof RecallRecordItemSchema>;

/** `less`: so few would have trouble by chance at most once in ten. `no_help`: ten or more since, with no less trouble than before. */
export const VerdictSchema = z.enum(['too_early', 'less', 'unclear', 'no_help']);
export type Verdict = z.infer<typeof VerdictSchema>;
const TallySchema = z.object({ tasks: z.number().int(), trouble: z.number().int() });
export type Tally = z.infer<typeof TallySchema>;
export const ProofSchema = z.object({
  lessonId: Id,
  verdict: VerdictSchema,
  // Without the task that taught the lesson.
  before: TallySchema,
  since: TallySchema,
  // Tasks since that are known not to have been given the lesson. They are not in `since`.
  notGiven: TallySchema,
  // Whether the app says which answers a task used, for at least one task since.
  givenKnown: z.boolean(),
  votes: z.object({ helpful: z.number().int(), unhelpful: z.number().int() }),
  // Recent tasks nobody has judged yet.
  waiting: z.number().int(),
  // The newest 500.
  tasks: z.array(z.object({
    id: Id, title: z.string(), at: Iso, when: z.enum(['before', 'since', 'taught']), given: z.boolean().nullable(),
    outcome: ExperienceSchema.shape.outcome, triedInVain: z.number().int(), trouble: z.boolean(), by: z.enum(['model', 'user'])
  }))
});
export type Proof = z.infer<typeof ProofSchema>;

export const EventSchema = z.object({
  id: Id,
  at: Iso,
  type: EventTypeSchema,
  memoryId: Id.nullable(),
  data: z.unknown()
});

export const GraphFiltersSchema = z.object({
  kinds: z.array(KindSchema).optional(),
  status: z.array(StatusSchema).optional(),
  trust: z.array(TrustSchema).optional(),
  tags: z.array(z.string()).optional(),
  from: Iso.optional(),
  to: Iso.optional(),
  search: z.string().max(LIMITS.titleMax * 4).optional()
});

export const GNodeSchema = z.object({
  id: z.string(),
  type: z.enum(['memory', 'cluster']),
  kind: KindSchema.optional(),
  title: z.string(),
  confidence: Confidence.optional(),
  recallCount: z.number().int().optional(),
  status: StatusSchema.optional(),
  trust: TrustSchema.optional(),
  memberCount: z.number().int().optional(),
  fromReflection: z.literal(true).optional()
});

export const GEdgeSchema = z.object({
  id: z.string(),
  from: z.string(),
  to: z.string(),
  type: z.union([LinkTypeSchema, z.literal('cluster_member')])
});

// ---- settings --------------------------------------------------------------------------------------

const Days = z.number().int().min(1).max(36500);
const Keep = z.number().int().min(0).max(100);
const SweepKinds = z.array(KindSchema.refine((k) => !(PROTECTED_KINDS as readonly string[]).includes(k), {
  message: `protected kinds (${PROTECTED_KINDS.join(', ')}) are never archived or deleted`
})).max(KINDS.length);

const Fraction = (min: number, max: number) => z.number().min(min).max(max);
const Count = (min: number, max: number) => z.number().int().min(min).max(max);
const Weights = z.object({ similarity: Fraction(0, 1), text: Fraction(0, 1), confidence: Fraction(0, 1), recency: Fraction(0, 1) }).strict()
  .refine((w) => w.similarity + w.text + w.confidence + w.recency > 0, { message: 'at least one weight must be above 0' });

/** One schema per setting key; a value outside it is refused. */
export const SETTING_SCHEMAS = {
  'retention.enabled': z.boolean(),
  'retention.kinds': SweepKinds,
  'retention.archiveAfterDays': Days,
  'deletion.enabled': z.boolean(),
  'deletion.afterDays': Days.min(7),
  'deletion.kinds': SweepKinds,
  'events.compactRecallsAfterDays': z.number().int().min(0).max(36500),
  'backup.enabled': z.boolean(),
  'backup.keepDaily': Keep,
  'backup.keepWeekly': Keep,
  'recall.tokenBudget': Count(0, 200_000),
  'recall.limit': Count(1, 50),
  'recall.weights': Weights,
  'recall.recencyDays': Count(1, 3650),
  'feedback.helpfulStep': Fraction(0, 0.5),
  'feedback.unhelpfulStep': Fraction(0, 0.5),
  'lessons.promoteAfter': Count(1, 100),
  'lessons.demoteAfterUnhelpful': Count(1, 100),
  'lessons.promotePerDay': Count(0, 100),
  'lessons.reserved': Count(0, 20),
  'lessons.share': Fraction(0, 0.5),
  'associations.enabled': z.boolean(),
  'associations.step': Fraction(0.01, 1),
  'associations.spread': Fraction(0, 1),
  'associations.spreadFrom': Count(0, 20),
  'associations.fadeDays': Count(1, 3650),
  'reflection.enabled': z.boolean(),
  'reflection.perDay': Count(1, 100),
  'reflection.idleMinutes': Count(1, 240),
  'reflection.keepDays': Count(7, 365),
  // How long to remember which memories each answer was given. 0 remembers none.
  'answers.keepDays': Count(0, 3650),
  'proof.enabled': z.boolean(),
  'proof.perDay': Count(1, 200)
} as const;
export const SettingValuesSchema = z.object(
  Object.fromEntries(SETTING_KEYS.map((k) => [k, SETTING_SCHEMAS[k].optional()])) as { [K in keyof typeof SETTING_SCHEMAS]: z.ZodOptional<(typeof SETTING_SCHEMAS)[K]> }
).strict();
export const SettingKeySchema = z.enum(SETTING_KEYS as [string, ...string[]]);
const SettingsResult = z.object({
  items: z.array(z.object({ key: SettingKeySchema, value: z.unknown(), source: z.enum(['builtin', 'host', 'user']) }))
});

export const HousekeepingResultSchema = z.object({
  at: Iso,
  skipped: z.boolean(),
  backup: z.union([z.object({ file: z.string() }), z.object({ error: z.string() })]).nullable(),
  archived: z.number().int(),
  deleted: z.number().int(),
  compactedDays: z.number().int(),
  /** Lessons promoted by this run (absent in results stored before 1.2.0). */
  promoted: z.number().int().optional(),
  /** What reflection made and nobody used: memories archived, connections removed (absent before 1.5.0). */
  reflections: z.object({ archived: z.number().int(), unlinked: z.number().int() }).optional(),
  warnings: z.array(z.string())
});

const Ok = z.object({ ok: z.literal(true) });

export const HealthCheckSchema = z.object({
  at: Iso,
  ok: z.boolean(),
  /** What is wrong with the file itself, in the database engine's words. */
  problems: z.array(z.string())
});

/** What one repair kept and lost. Lists of ids hold at most 500; the counts beside them are whole. */
export const RepairSummarySchema = z.object({
  id: Id,
  at: Iso,
  kept: z.number().int(),
  lost: z.number().int(),
  /** Some of the file could not be read, so more may be gone than `lost` says. */
  lostAtLeast: z.boolean(),
  /** Memories taken from the backup: later changes to them may be missing. */
  fromBackup: z.array(Id),
  fromBackupCount: z.number().int(),
  /** Memories the user may have deleted before the damage. */
  maybeDeleted: z.array(Id),
  maybeDeletedCount: z.number().int(),
  /** The backup used, by file name. */
  backup: z.string().nullable(),
  /** The damaged file, in `damaged/` beside the vault, or null once it has been removed. It holds memories. */
  damagedFile: z.string().nullable(),
  dismissed: z.boolean()
});
const MemoryResult = z.object({ memory: MemorySchema });
const NewLinks = z.array(z.object({ to: Id, type: LinkTypeSchema })).max(64);
const ById = z.object({ id: Id });

// ---- reflection ----------------------------------------------------------------------------------

const Reason = z.string().max(500).regex(/\S/, 'must not be blank');
const Finding = { title: Title.regex(/\S/, 'must not be blank'), body: z.string().max(2000).regex(/\S/, 'must not be blank'), sources: z.array(Id).min(2).max(8), reason: Reason };
/** What the model may answer. Every id must belong to the task. */
export const ReflectionAnswerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('nothing') }),
  z.object({ type: z.literal('connection'), from: Id, to: Id, link: z.enum(['related', 'about', 'part_of']), reason: Reason }),
  z.object({ type: z.literal('lesson'), ...Finding }),
  z.object({ type: z.literal('skill'), ...Finding }),
  z.object({ type: z.literal('rule'), ...Finding }),
  z.object({ type: z.literal('same'), keep: Id, drop: Id, reason: Reason }),
  z.object({ type: z.literal('contradiction'), a: Id, b: Id, reason: Reason }),
  z.object({ type: z.literal('matches'), ids: z.array(Id).min(1).max(20) })
]);
export type ReflectionAnswer = z.infer<typeof ReflectionAnswerSchema>;

export const ReflectionTaskSchema = z.object({
  id: Id,
  sessionId: Id,
  finder: z.enum(FINDERS),
  question: z.string(),
  accepts: z.array(z.enum(REFLECTION_ANSWERS)),
  expiresAt: Iso,
  memories: z.array(z.object({ id: Id, kind: KindSchema, title: z.string(), body: z.string(), outcome: z.enum(['success', 'partial', 'failure']).optional() }))
});
export type ReflectionTask = z.infer<typeof ReflectionTaskSchema>;

// ---- methods -------------------------------------------------------------------------------------

export const METHODS = {
  hello: {
    scope: 'model',
    params: z.object({ clientProtocol: z.string().min(1) }),
    result: z.object({
      serviceVersion: z.string(),
      protocolVersion: z.string(),
      formatVersion: z.number().int(),
      appId: z.string(),
      readOnly: z.boolean(),
      // Absent before 1.3.0.
      encrypted: z.boolean().optional(),
      // The last repair the user has not dismissed. Absent before 1.6.0.
      repaired: z.object({ at: Iso, kept: z.number().int(), lost: z.number().int() }).nullable().optional()
    })
  },
  shutdown: { scope: 'user', params: z.object({}), result: Ok },

  'settings.get': { scope: 'model', params: z.object({}), result: SettingsResult },
  'settings.set': {
    scope: 'user',
    params: z.object({ values: SettingValuesSchema, clear: z.array(SettingKeySchema).optional() }),
    result: SettingsResult
  },
  'settings.defaults': { scope: 'user', params: z.object({ values: SettingValuesSchema }), result: SettingsResult },

  'housekeeping.undo': { scope: 'user', params: z.object({ sweepId: Id }), result: z.object({ restored: z.number().int() }) },
  'housekeeping.previewDeletion': { scope: 'user', params: z.object({}), result: z.object({ count: z.number().int() }) },

  // Since 1.6.0.
  'health.status': {
    scope: 'user',
    params: z.object({}),
    result: z.object({
      lastCheck: HealthCheckSchema.nullable(),
      // Memories whose text is damaged and could not be put back.
      damaged: z.array(Id),
      repairs: z.array(RepairSummarySchema),
      /** Why the damage in `lastCheck` is still there: the last repair that did not work. */
      notRepaired: z.object({ at: Iso, message: z.string() }).nullable(),
      damagedFolder: z.string(),
      blocked: z.enum(['repeated_damage']).nullable()
    })
  },
  'health.check': { scope: 'user', params: z.object({}), result: HealthCheckSchema },
  'health.dismiss': { scope: 'user', params: z.object({ id: Id, deleteFile: z.boolean().optional() }), result: Ok },

  'housekeeping.run': { scope: 'user', params: z.object({}), result: HousekeepingResultSchema },
  'housekeeping.status': {
    scope: 'user',
    params: z.object({}),
    result: z.object({ lastRun: HousekeepingResultSchema.nullable(), nextRunAt: Iso.nullable(), warnings: z.array(z.string()) })
  },

  'retention.candidates': {
    scope: 'model',
    params: z.object({ limit: z.number().int().min(1).max(50).optional(), minGroupSize: z.number().int().min(2).max(500).optional() }),
    result: z.object({
      groups: z.array(z.object({ basis: z.enum(['goal', 'entity', 'similarity']), anchorId: Id.nullable(), memoryIds: z.array(Id) }))
    })
  },
  'retention.consolidate': {
    scope: 'model',
    params: z.object({
      summary: z.object({ kind: z.enum(['lesson', 'knowledge']), title: Title, body: Body, tags: Tags.optional() }),
      sourceIds: z.array(Id).min(2).max(500)
    }),
    result: z.object({ memory: MemorySchema, archived: z.number().int() })
  },

  'backup.now': { scope: 'user', params: z.object({}), result: z.object({ file: z.string(), bytes: z.number().int() }) },
  'backup.list': {
    scope: 'user',
    params: z.object({}),
    result: z.object({ items: z.array(z.object({ file: z.string(), kind: z.enum(['scheduled', 'before-restore']), at: Iso, bytes: z.number().int(),
      // Whether the backup was read back when it was made; null for one that never was. Absent before 1.6.0.
      checked: z.boolean().nullable().optional() })) })
  },
  'backup.restore': {
    scope: 'user',
    params: z.object({ file: z.string().min(1).max(255) }),
    result: z.object({ restoredFrom: z.string(), savedCurrentAs: z.string() })
  },

  'memory.write': {
    scope: 'model',
    params: z.object({
      kind: KindSchema,
      title: Title,
      body: Body,
      tags: Tags.optional(),
      origin: OriginSchema,
      trust: TrustSchema,
      priority: Priority.optional(),
      // Only read for origin 'import', which keeps the imported value.
      confidence: Confidence.optional(),
      links: NewLinks.optional(),
      embedding: Embedding.optional()
    }),
    result: z.object({ memory: MemorySchema, nearMatches: z.array(NearMatchSchema) })
  },
  // One finished task: stored as an episode, plus the lesson it taught (new, or an existing one made stronger).
  'memory.writeExperience': {
    scope: 'model',
    params: ExperienceSchema.extend({
      takeaway: z.object({ title: Title, body: z.string().max(2000), embedding: Embedding.optional() }).optional(),
      tags: Tags.optional(),
      links: NewLinks.optional(),
      // Of the situation text.
      embedding: Embedding.optional(),
      // Trust follows it; default 'model'.
      origin: z.enum(['user', 'model']).optional(),
      // The `recallId` of every recall made for this task. Since 1.7.0.
      recallIds: z.array(Id).max(100).optional()
    }),
    result: z.object({
      memory: MemorySchema,
      lesson: z.object({ memory: MemorySchema, reinforced: z.boolean() }).nullable(),
      nearMatches: z.array(NearMatchSchema)
    })
  },
  // The user puts right how a finished task was recorded; everything else about it stays. Since 1.8.0.
  'experience.correct': {
    scope: 'user',
    params: z.object({
      id: Id,
      outcome: ExperienceSchema.shape.outcome.optional(),
      notFailed: z.array(z.number().int().min(0).max(9)).max(10).optional().describe('Which entries of `failed` were no failure, by their place, counted from 0')
    }),
    result: MemoryResult
  },
  'memory.get': { scope: 'model', params: ById, result: MemorySchema },
  'memory.list': {
    scope: 'model',
    params: z.object({
      kinds: z.array(KindSchema).optional(),
      status: z.array(StatusSchema).optional(),
      trust: z.array(TrustSchema).optional(),
      tags: z.array(z.string()).optional(),
      ids: z.array(Id).max(500).optional(),
      limit: z.number().int().min(1).max(500).optional(),
      cursor: Cursor
    }),
    result: z.object({ items: z.array(MemorySchema), nextCursor: z.string().nullable() })
  },
  'memory.revise': {
    scope: 'user',
    params: z.object({
      id: Id,
      title: Title.optional(),
      body: Body.optional(),
      tags: Tags.optional(),
      priority: Priority.optional(),
      reason: z.string().min(1).max(LIMITS.titleMax * 4),
      actor: z.enum(['user', 'model'])
    }),
    result: MemoryResult
  },
  'memory.history': { scope: 'user', params: ById, result: z.object({ items: z.array(RevisionSchema) }) },
  'memory.archive': { scope: 'user', params: ById, result: MemoryResult },
  'memory.restore': { scope: 'user', params: ById, result: MemoryResult },
  'memory.confirm': { scope: 'user', params: ById, result: MemoryResult },
  'memory.delete': { scope: 'user', params: ById, result: Ok },

  'links.add': {
    scope: 'model',
    params: z.object({ from: Id, to: Id, type: LinkTypeSchema }),
    result: z.object({ link: LinkSchema })
  },
  'links.remove': { scope: 'user', params: ById, result: Ok },
  'links.list': {
    scope: 'user',
    params: z.object({ memoryId: Id }),
    result: z.object({
      items: z.array(LinkSchema.extend({
        direction: z.enum(['out', 'in']),
        other: z.object({ id: Id, title: z.string(), kind: KindSchema, status: StatusSchema }),
        // Why reflection made the link.
        reason: z.string().optional()
      }))
    })
  },

  recall: {
    scope: 'model',
    params: z.object({
      query: z.string().max(LIMITS.bodyMax),
      queryEmbedding: Vector.optional(),
      modelId: z.string().min(1).optional(),
      // Omitted: the vault's recall.tokenBudget (and recall.limit) settings apply.
      tokenBudget: z.number().int().min(0).optional(),
      kinds: z.array(KindSchema).optional(),
      limit: z.number().int().min(1).max(50).optional(),
      charsPerToken: z.number().positive().optional()
    }),
    result: z.object({
      rules: z.array(RecallItemSchema),
      rulesTokenEstimate: z.number().int(),
      rulesExceedBudget: z.boolean(),
      // Lessons that earned their place (or the user confirmed), to put above reference memories. Empty for a
      // client older than 1.2, which finds them in memories.
      lessons: z.array(RecallItemSchema).optional(),
      memories: z.array(RecallItemSchema),
      usedTokens: z.number().int(),
      searchMode: z.enum(['hybrid', 'text', 'hybrid-partial']),
      // Names the record of what this recall gave; null when none is kept. Since 1.7.0.
      recallId: Id.nullable().optional()
    })
  },
  // The app gave the model something else than recall returned: exactly these memories. Since 1.7.0.
  'recall.given': {
    scope: 'model',
    params: z.object({ recallId: Id, memoryIds: z.array(Id).max(500) }),
    result: Ok
  },
  // What one answer was given, and what has become of it. A deleted memory has no title. Since 1.7.0.
  'recall.explain': {
    scope: 'user',
    params: z.object({ recallId: Id }),
    result: z.object({
      at: Iso,
      items: z.array(RecallRecordItemSchema.extend({ title: z.string().nullable(), kind: KindSchema.nullable(), status: StatusSchema.nullable(), changedSince: z.boolean() }))
    })
  },
  // The user says a memory is wrong: it is corrected or archived, and what was learned from it, through any number of
  // steps, is not recalled until the user has looked at it. What the user confirmed stays in use and is only listed.
  'wrong.mark': {
    scope: 'user',
    params: z.object({ id: Id, title: Title.optional(), body: Body.optional(), archive: z.literal(true).optional() })
      .refine((p) => (p.title !== undefined || p.body !== undefined) !== (p.archive === true), 'give either the corrected text or `archive`'),
    result: z.object({ held: z.number().int(), listed: z.number().int() })
  },
  // `restored` is false when the memory was changed since: then it stays as it is.
  'wrong.undo': { scope: 'user', params: ById, result: z.object({ released: z.number().int(), restored: z.boolean() }) },
  // Keep or archive what was built on something wrong. `causeId`: only what this one wrong memory held up.
  'wrong.resolve': { scope: 'user', params: z.object({ id: Id, causeId: Id.optional(), keep: z.boolean() }), result: Ok },
  // What happened with a lesson's kind of task before it and since. Which tasks are of its kind is judged by the app's own
  // model, which is not told how they ended; how they ended comes from the recorded experiences. Since 1.7.0.
  'lessons.proof': { scope: 'user', params: ById, result: ProofSchema },
  'lessons.overview': {
    scope: 'user',
    params: z.object({}),
    result: z.object({
      items: z.array(ProofSchema.omit({ tasks: true }).extend({ title: z.string(), proven: z.boolean(), trusted: z.boolean() })),
      counts: z.record(VerdictSchema, z.number().int()),
      /** What there must be before anything can be counted. */
      missing: z.array(z.enum(['tasks', 'off', 'reflection', 'lessons']))
    })
  },
  // The user keeps a lesson of their own that doesn't seem to help. Asked again only after ten more tasks.
  'lessons.keep': { scope: 'user', params: ById, result: Ok },
  'lessons.setMatch': { scope: 'user', params: z.object({ lessonId: Id, taskId: Id, belongs: z.boolean() }), result: Ok },
  'lessons.demote': { scope: 'user', params: ById, result: MemoryResult },

  'recall.feedback': {
    scope: 'model',
    params: z.object({ memoryIds: z.array(Id).min(1).max(500), helpful: z.boolean() }),
    result: z.object({ updated: z.number().int() })
  },

  'rules.list': {
    scope: 'model',
    params: z.object({ status: z.enum(['active', 'proposed']).optional() }),
    result: z.object({
      items: z.array(MemorySchema.extend({
        // Built on something the user marked wrong. Since 1.7.0.
        heldBack: z.literal(true).optional(),
        motivatedBy: z.array(z.object({ id: Id, title: z.string(), kind: KindSchema }))
      }))
    })
  },
  'rules.approve': { scope: 'user', params: ById, result: MemoryResult },
  'rules.reject': {
    scope: 'user',
    params: z.object({ id: Id, reason: z.string().max(LIMITS.titleMax * 4).optional() }),
    result: MemoryResult
  },

  'embeddings.missing': {
    scope: 'model',
    params: z.object({ modelId: z.string().min(1), limit: z.number().int().min(1).max(256) }),
    result: z.object({ items: z.array(z.object({ memoryId: Id, text: z.string() })), remaining: z.number().int() })
  },
  'embeddings.put': {
    scope: 'model',
    params: z.object({
      items: z.array(z.object({ memoryId: Id, modelId: z.string().min(1), vector: Vector })).min(1).max(256)
    }),
    result: z.object({ stored: z.number().int() })
  },

  'events.list': {
    scope: 'user',
    params: z.object({
      from: Iso.optional(),
      to: Iso.optional(),
      types: z.array(EventTypeSchema).optional(),
      memoryId: Id.optional(),
      limit: z.number().int().min(1).max(1000),
      cursor: Cursor,
      after: z.string().min(1).max(100).optional().describe('A `head` from an earlier answer: only what arrived since, newest arrival first, whatever the clock did meanwhile. Not together with `cursor`. When `nextCursor` is not null, more arrived than fits: read everything again')
    }),
    result: z.object({
      items: z.array(EventSchema), nextCursor: z.string().nullable(),
      head: z.string().describe('Marks the newest event now; give it back as `after`'),
      reset: z.boolean().describe('True when `after` does not fit this log, for example after a restore: read everything again')
    })
  },

  'graph.snapshot': {
    scope: 'user',
    params: z.object({
      filters: GraphFiltersSchema.optional(),
      mode: z.enum(['clusters', 'full']),
      limit: z.number().int().min(1).max(5000).optional()
    }),
    result: z.object({
      nodes: z.array(GNodeSchema),
      edges: z.array(GEdgeSchema),
      truncated: z.boolean(),
      totalMatching: z.number().int()
    })
  },
  'graph.expand': {
    scope: 'user',
    params: z.object({
      clusterId: z.string().min(1),
      filters: GraphFiltersSchema.optional(),
      limit: z.number().int().min(1).max(2000).optional()
    }),
    result: z.object({ nodes: z.array(GNodeSchema), edges: z.array(GEdgeSchema) })
  },

  // The brain window's data: parallel columns, one entry per memory. Kind and status index the given tables, times are seconds.
  'brain.page': {
    scope: 'user',
    params: z.object({
      after: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(10_000),
      statuses: z.array(StatusSchema).optional(),
      ids: z.array(Id).min(1).max(200).optional()
    }),
    result: z.object({
      kinds: z.array(z.string()),
      statuses: z.array(z.string()),
      columns: z.object({
        seq: z.array(z.number().int()),
        id: z.array(Id),
        kind: z.array(z.number().int()),
        status: z.array(z.number().int()),
        flags: z.array(z.number().int()),
        createdAt: z.array(z.number().int()),
        lastUsedAt: z.array(z.number().int().nullable()),
        recallCount: z.array(z.number().int())
      }),
      next: z.number().int().nullable(),
      total: z.number().int()
    })
  },
  'brain.titles': {
    scope: 'user',
    params: z.object({ ids: z.array(Id).min(1).max(200) }),
    result: z.object({ items: z.array(z.object({ id: Id, title: z.string() })) })
  },
  'brain.connections': {
    scope: 'user',
    params: z.object({ ids: z.array(Id).min(1).max(50), limit: z.number().int().min(1).max(1000) }),
    result: z.object({
      links: z.array(z.object({ id: Id, from: Id, to: Id, type: LinkTypeSchema, fromReflection: z.literal(true).optional() })),
      associations: z.array(z.object({ a: Id, b: Id, strength: z.number() })),
      total: z.number().int()
    })
  },
  // Which memories the filters keep; best match first when there is a search.
  'brain.match': {
    scope: 'user',
    params: z.object({ filters: GraphFiltersSchema }),
    result: z.object({ seqs: z.array(z.number().int()), total: z.number().int() })
  },

  // What happened since the user last looked. Section ids and item types are open: a client skips those it does not know.
  'catchup.get': {
    scope: 'user',
    params: z.object({ since: Iso.optional() }),
    result: z.object({
      since: Iso,
      until: Iso,
      sections: z.array(z.object({
        id: z.string(),
        total: z.number().int(),
        items: z.array(z.object({
          type: z.string(),
          at: Iso,
          memoryIds: z.array(Id),
          count: z.number().int(),
          undo: z.object({ sweepId: Id }).optional(),
          // What reflection found or asks. `keep` is the one a suggested merge would keep.
          reflection: z.object({
            id: Id, sessionId: Id, finder: z.enum(FINDERS), reason: z.string(), sourceIds: z.array(Id), keep: Id.optional(), canUndo: z.boolean()
          }).optional()
        }))
      }))
    })
  },
  'catchup.seen': { scope: 'user', params: z.object({ until: Iso }), result: Ok },

  // Reflection: while the user is away the app's own model goes over what the vault holds, one task at a time.
  'reflection.next': {
    scope: 'model',
    params: z.object({ sessionId: Id.optional().describe('From the first task of this stretch of idleness; leave it out to start a session') }),
    result: z.object({
      task: ReflectionTaskSchema.nullable(),
      sessionId: Id.nullable(),
      reason: z.enum(['off', 'limit', 'nothing', 'read_only', 'busy', 'stopped']).optional()
    })
  },
  'reflection.answer': {
    scope: 'model',
    // Any JSON: an answer in no known form is counted as refused, not returned as an error.
    params: z.object({ taskId: Id, answer: z.unknown(), embedding: Embedding.optional() }),
    result: z.object({
      stored: z.enum(['nothing', 'connection', 'lesson', 'skill', 'rule', 'known', 'merged', 'waiting', 'matched', 'refused']),
      why: z.string().optional(),
      memoryId: Id.optional()
    })
  },
  'reflection.release': {
    scope: 'model',
    params: z.object({ taskId: Id, why: z.enum(['user_active', 'model_error', 'unusable', 'closing']) }),
    result: Ok
  },
  'reflection.stop': { scope: 'user', params: z.object({}), result: z.object({ stopped: z.boolean() }) },
  'reflection.undo': {
    scope: 'user',
    params: z.union([z.object({ reflectionId: Id }).strict(), z.object({ sessionId: Id }).strict()]),
    result: z.object({
      undone: z.number().int(),
      // Left alone, because the user or use has made it their own.
      kept: z.array(z.object({ reflectionId: Id, why: z.enum(['edited', 'confirmed', 'proven', 'taught']) }))
    })
  },
  'reflection.resolve': {
    scope: 'user',
    params: z.object({ reflectionId: Id, keep: z.string().min(1).max(128).describe("The id of the memory to keep, or 'both'") }),
    result: Ok
  },
  'reflection.status': {
    scope: 'user',
    params: z.object({}),
    result: z.object({ enabled: z.boolean(), running: z.boolean(), today: z.number().int(), perDay: z.number().int(), sessionId: Id.nullable() })
  },

  'vault.export': {
    scope: 'user',
    params: z.object({ path: z.string().min(1), includeEmbeddings: z.boolean().optional() }),
    result: z.object({ path: z.string(), counts: z.record(z.string(), z.number().int()) })
  },
  'vault.import': {
    scope: 'user',
    params: z.object({ path: z.string().min(1) }),
    result: z.object({ imported: z.number().int(), skipped: z.number().int(), counts: z.record(z.string(), z.number().int()) })
  }
} as const satisfies Record<string, { scope: 'model' | 'user'; params: z.ZodType; result: z.ZodType }>;

export type MethodName = keyof typeof METHODS;
export type Scope = 'model' | 'user';
export type ParamsOf<M extends MethodName> = z.input<(typeof METHODS)[M]['params']>;
export type ResultOf<M extends MethodName> = z.output<(typeof METHODS)[M]['result']>;

export type HealthCheck = z.infer<typeof HealthCheckSchema>;
export type RepairSummary = z.infer<typeof RepairSummarySchema>;
export type Memory = z.infer<typeof MemorySchema>;
export type Link = z.infer<typeof LinkSchema>;
export type Revision = z.infer<typeof RevisionSchema>;
export type NearMatch = z.infer<typeof NearMatchSchema>;
export type RecallItem = z.infer<typeof RecallItemSchema>;
export type VaultEvent = z.infer<typeof EventSchema>;
export type GraphFilters = z.infer<typeof GraphFiltersSchema>;
export type GNode = z.infer<typeof GNodeSchema>;
export type GEdge = z.infer<typeof GEdgeSchema>;

export const METHOD_NAMES = Object.keys(METHODS) as MethodName[];
export const METHOD_SCOPES: Record<MethodName, Scope> = Object.fromEntries(
  METHOD_NAMES.map((name) => [name, METHODS[name].scope])
) as Record<MethodName, Scope>;
export const MODEL_METHODS = METHOD_NAMES.filter((name) => METHODS[name].scope === 'model');

// Methods that change the vault; everything else may run on a read-only vault.
const READ_METHODS: readonly MethodName[] = [
  'hello', 'settings.get', 'retention.candidates', 'housekeeping.previewDeletion', 'housekeeping.status', 'backup.now', 'backup.list', 'health.status', 'health.check', 'memory.get', 'memory.list', 'memory.history', 'links.list', 'recall', 'recall.explain', 'lessons.proof', 'lessons.overview', 'rules.list',
  'embeddings.missing', 'events.list', 'graph.snapshot', 'graph.expand', 'vault.export',
  'brain.page', 'brain.titles', 'brain.connections', 'brain.match', 'catchup.get', 'reflection.status'
];
export const WRITE_METHODS = METHOD_NAMES.filter((name) => !READ_METHODS.includes(name));
