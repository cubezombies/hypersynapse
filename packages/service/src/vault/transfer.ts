import { memoryHash } from '../memory/hash.js';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { FORMAT_VERSION, VaultError, ERROR_CODES, ExperienceSchema, MemorySchema, LinkSchema, RevisionSchema, EventSchema, type ParamsOf, type Memory } from '@hypersynapse/protocol';
import { tx } from '../store/db.js';
import { MEMORY_COLUMNS, MEMORY_SELECT, rowToMemory, markUsed } from '../memory/memories.js';
import { experienceOf, saveExperience, saveGivenLessons } from '../learning/state.js';
import { labelLink, labelMemory, memoryLabel } from '../reflection/labels.js';
import { scanSecrets } from '../safety/secrets.js';
import { appendEvent } from '../events/events.js';
import { fromBlob, putEmbedding } from '../embeddings/embeddings.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';

const FORMAT = 'hypersynapse-export';
/** What exports were called while the project was named Engram (up to 0.7.0). They still come in. */
const OLD_FORMAT = 'engram-export';
const Iso = z.iso.datetime({ offset: true });

export function exportVault(ctx: Ctx, { path, includeEmbeddings = false }: ParamsOf<'vault.export'>) {
  const full = resolve(path);
  const db = ctx.db;
  const memories = (db.prepare(`SELECT ${MEMORY_SELECT} FROM memories ORDER BY id`).all() as any[]).map(rowToMemory)
    .map((m) => (m.kind === 'episode' ? { ...m, experience: experienceOf(db, m.id) } : m))
    .map((m) => {
      const label = m.fromReflection && memoryLabel(db, m.id);
      return label ? { ...m, reflection: { id: label.reflectionId, at: label.at, reason: label.reason } } : m;
    });
  const revisions = (db.prepare('SELECT id, memory_id, at, actor, changes_json, reason FROM revisions ORDER BY id').all() as any[])
    .map((r) => ({ id: r.id, memoryId: r.memory_id, at: r.at, actor: r.actor, changes: JSON.parse(r.changes_json), reason: r.reason }));
  const links = (db.prepare(`SELECT l.id, l.from_id, l.to_id, l.type, l.created_at, r.reason, r.made_at, r.trial FROM links l LEFT JOIN reflected_links r ON r.link_id = l.id ORDER BY l.id`).all() as any[])
    .map((r) => ({ id: r.id, from: r.from_id, to: r.to_id, type: r.type, createdAt: r.created_at,
      ...(r.reason !== null && { fromReflection: true, reflection: { at: r.made_at, reason: r.reason, trial: r.trial === 1 } }) }));
  const events = (db.prepare('SELECT id, at, type, memory_id, data_json FROM events ORDER BY id').all() as any[])
    .map((r) => ({ id: r.id, at: r.at, type: r.type, memoryId: r.memory_id, data: JSON.parse(r.data_json) }));

  const doc: Record<string, unknown> = {
    format: FORMAT, formatVersion: FORMAT_VERSION, appId: ctx.appId, exportedAt: ctx.now().toISOString(),
    memories, revisions, links, events, proof: exportProof(ctx)
  };
  const counts: Record<string, number> = { memories: memories.length, revisions: revisions.length, links: links.length, events: events.length };
  if (includeEmbeddings) {
    const embeddings = (db.prepare('SELECT memory_id, model_id, vector FROM embeddings ORDER BY memory_id, model_id').all() as any[])
      .map((r) => ({ memoryId: r.memory_id, modelId: r.model_id, vector: Array.from(fromBlob(r.vector)) }));
    doc.embeddings = embeddings;
    counts.embeddings = embeddings.length;
  }

  mkdirSync(dirname(full), { recursive: true });
  try {
    // 'wx' refuses an existing file atomically.
    writeFileSync(full, JSON.stringify(doc), { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new VaultError(ERROR_CODES.INVALID_PARAMS, 'the export file already exists and is not overwritten', { path: full });
    }
    throw error;
  }
  return { path: full, counts };
}

/** What stands behind the proof of a lesson, and what is marked wrong. What answers were given stays behind: it is about this vault's answers. */
function exportProof(ctx: Ctx): z.input<typeof ProofPart> {
  const all = <T>(sql: string) => ctx.db.prepare(sql).all() as T[];
  return {
    matches: all<{ lessonId: string; taskId: string; belongs: number; by: 'model' | 'user'; at: string }>('SELECT lesson_id AS lessonId, task_id AS taskId, belongs, by, at FROM task_matches ORDER BY lesson_id, task_id')
      .map((m) => ({ ...m, belongs: m.belongs === 1 })),
    given: all<{ taskId: string; whole: number; lessonIds: string }>(`SELECT x.memory_id AS taskId, x.recalls_known AS whole, json_group_array(l.lesson_id) FILTER (WHERE l.lesson_id IS NOT NULL) AS lessonIds
      FROM experiences x LEFT JOIN task_lessons l ON l.task_id = x.memory_id GROUP BY x.memory_id HAVING whole OR count(l.lesson_id) ORDER BY x.memory_id`)
      .map((g) => ({ taskId: g.taskId, whole: g.whole === 1, lessonIds: JSON.parse(g.lessonIds) as string[] })),
    kept: all<{ lessonId: string; at: string }>('SELECT memory_id AS lessonId, doubt_kept_at AS at FROM lesson_state WHERE doubt_kept_at IS NOT NULL ORDER BY memory_id'),
    wrong: all<{ memoryId: string; at: string; undo: string }>('SELECT memory_id AS memoryId, at, undo_json AS undo FROM wrong_marks ORDER BY memory_id'),
    held: all<{ memoryId: string; causeId: string; at: string; state: 'held' | 'listed' }>('SELECT memory_id AS memoryId, cause_id AS causeId, at, state FROM held ORDER BY memory_id, cause_id')
  };
}

const Id = z.string().min(1).max(128);
/** Text holding JSON of this form. */
const jsonOf = <T extends z.ZodType>(form: T) => z.string().refine((s) => { try { return form.safeParse(JSON.parse(s)).success; } catch { return false; } }, 'is not what it should hold');
const State = MemorySchema.pick({ title: true, body: true, status: true });
const Undo = z.object({
  before: State, after: State,
  experience: z.object({ situation: z.string(), outcome: ExperienceSchema.shape.outcome, data_json: jsonOf(ExperienceSchema), recalls_known: z.number() }).nullable()
});
/** Exports before 0.10.0 have none of this. */
const ProofPart = z.object({
  matches: z.array(z.object({ lessonId: Id, taskId: Id, belongs: z.boolean(), by: z.enum(['model', 'user']), at: Iso })),
  given: z.array(z.object({ taskId: Id, whole: z.boolean(), lessonIds: z.array(Id) })),
  kept: z.array(z.object({ lessonId: Id, at: Iso })),
  wrong: z.array(z.object({ memoryId: Id, at: Iso, undo: jsonOf(Undo) })),
  held: z.array(z.object({ memoryId: Id, causeId: Id, at: Iso, state: z.enum(['held', 'listed']) }))
});

/** Only what is about memories that came with it: this vault's own judgements stay as they are. */
function importProof(ctx: Ctx, part: z.output<typeof ProofPart>, added: ReadonlySet<string>, foreign: boolean): void {
  const { db } = ctx;
  const kindOf = db.prepare('SELECT kind FROM memories WHERE id = ?');
  const task = db.prepare('SELECT 1 FROM experiences WHERE memory_id = ?');
  const isLesson = (id: string) => (kindOf.get(id) as { kind: string } | undefined)?.kind === 'lesson';
  const isTask = (id: string) => task.get(id) !== undefined;
  const utc = (at: string) => new Date(at).toISOString();
  const match = db.prepare('INSERT OR IGNORE INTO task_matches(lesson_id, task_id, belongs, by, at) VALUES(?, ?, ?, ?, ?)');
  for (const m of part.matches) if ((added.has(m.lessonId) || added.has(m.taskId)) && isLesson(m.lessonId) && isTask(m.taskId)) match.run(m.lessonId, m.taskId, m.belongs ? 1 : 0, m.by, utc(m.at));
  for (const g of part.given) if (added.has(g.taskId) && isTask(g.taskId)) saveGivenLessons(db, g.taskId, { ids: g.lessonIds.filter(isLesson), whole: g.whole });
  const kept = db.prepare('INSERT INTO lesson_state(memory_id, doubt_kept_at) VALUES(?, ?) ON CONFLICT(memory_id) DO UPDATE SET doubt_kept_at = excluded.doubt_kept_at');
  for (const k of part.kept) if (added.has(k.lessonId) && isLesson(k.lessonId)) kept.run(k.lessonId, utc(k.at));
  const wrong = db.prepare('INSERT OR IGNORE INTO wrong_marks(memory_id, at, undo_json) VALUES(?, ?, ?)');
  const rule = db.prepare("SELECT 1 FROM memories WHERE id = ? AND kind = 'rule' AND (? OR trust != 'trusted')");
  for (const w of part.wrong) {
    if (!added.has(w.memoryId)) continue;
    const undo = Undo.parse(JSON.parse(w.undo));
    // A rule that would come in as a proposal is brought back as one: undoing a mark is no approval.
    if (rule.get(w.memoryId, foreign ? 1 : 0)) for (const s of [undo.before, undo.after]) if (s.status === 'active') s.status = 'proposed';
    wrong.run(w.memoryId, utc(w.at), JSON.stringify(undo));
  }
  const held = db.prepare('INSERT OR IGNORE INTO held(memory_id, cause_id, at, state) VALUES(?, ?, ?, ?)');
  for (const h of part.held) if (added.has(h.memoryId)) held.run(h.memoryId, h.causeId, utc(h.at), h.state);
}

const ExportFile = z.object({
  format: z.literal([FORMAT, OLD_FORMAT]),
  formatVersion: z.number().int().min(0).max(FORMAT_VERSION),
  appId: z.string(),
  memories: z.array(MemorySchema),
  revisions: z.array(RevisionSchema).default([]),
  // A link reflection made says when, why, and whether it has borne out yet.
  links: z.array(LinkSchema.extend({ reflection: z.object({ at: Iso, reason: z.string().max(500), trial: z.boolean() }).optional() })).default([]),
  events: z.array(EventSchema).default([]),
  embeddings: z.array(z.object({ memoryId: z.string(), modelId: z.string().min(1), vector: z.array(z.number()).min(1) })).optional(),
  proof: ProofPart.optional()
});

const experienceText = (e: Memory['experience']) =>
  e ? [e.situation, e.approach, e.worked ?? '', ...(e.failed ?? []).flatMap((f) => [f.tried, f.why])] : [];

function invalid(message: string, data?: unknown): never {
  throw new VaultError(ERROR_CODES.IMPORT_INVALID, message, data);
}

export function importVault(ctx: Ctx, { path }: ParamsOf<'vault.import'>) {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(resolve(path), 'utf8'));
  } catch (error) {
    invalid(`the import file cannot be read as JSON: ${(error as Error).message}`);
  }
  const parsed = ExportFile.safeParse(raw);
  if (!parsed.success) {
    invalid('the import file is not a HyperSynapse export this version can read', { issues: parsed.error.issues.slice(0, 10).map((i) => ({ path: i.path.map(String), message: i.message })) });
  }
  const file = parsed.data;

  // Nothing is imported if any memory carries a credential.
  for (const m of file.memories) {
    const hit = scanSecrets([m.title, m.body, m.reflection?.reason ?? '', ...m.tags, ...experienceText(m.experience)].join('\n'));
    if (hit) invalid(`memory ${m.id} contains a credential (${hit.type}); nothing was imported`, { memoryId: m.id, type: hit.type });
  }

  for (const l of file.links) {
    const hit = l.reflection && scanSecrets(l.reflection.reason);
    if (hit) invalid(`link ${l.id} contains a credential (${hit.type}); nothing was imported`, { linkId: l.id, type: hit.type });
  }

  for (const w of file.proof?.wrong ?? []) {
    const hit = scanSecrets(w.undo);
    if (hit) invalid(`memory ${w.memoryId} contained a credential before it was corrected (${hit.type}); nothing was imported`, { memoryId: w.memoryId, type: hit.type });
  }

  const foreign = file.appId !== ctx.appId;
  return tx(ctx.db, () => {
    const db = ctx.db;
    const exists = db.prepare('SELECT 1 FROM memories WHERE id = ?');
    const insert = db.prepare(`INSERT INTO memories(${MEMORY_COLUMNS}, content_hash, damaged) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insLesson = db.prepare('INSERT INTO lesson_state(memory_id, net) VALUES(?, ?)');
    const added = new Set<string>();
    let skipped = 0;

    for (const m of file.memories as Memory[]) {
      if (exists.get(m.id)) { skipped += 1; continue; }
      // An approval belongs to the app that gave it, and only trusted rules bind: another app's active rule, or
      // an untrusted one from anywhere, comes in as a proposal for this vault's user to approve.
      const status = m.kind === 'rule' && m.status === 'active' && (foreign || m.trust !== 'trusted') ? 'proposed' : m.status;
      insert.run(m.id, m.kind, m.title, m.body, JSON.stringify(m.tags), status, m.origin, m.trust, m.confidence, m.priority,
        m.createdAt, m.updatedAt, m.appId, m.recallCount, m.lastRecalledAt, m.helpfulCount, m.unhelpfulCount,
        memoryHash({ kind: m.kind, title: m.title, body: m.body, tags: JSON.stringify(m.tags) }), m.damaged ? 1 : 0);
      // The app's own lessons keep their progress but earn their place here; another app's start from nothing.
      if (m.kind === 'lesson' && !foreign) insLesson.run(m.id, m.helpfulCount - m.unhelpfulCount);
      if (m.kind === 'episode' && m.experience) saveExperience(db, m.id, m.experience);
      // The label comes along; the session it belonged to does not.
      if (m.reflection) labelMemory(db, m.id, { reflectionId: null, reason: m.reflection.reason, at: new Date(m.reflection.at).toISOString() });
      added.add(m.id);
    }

    // Arriving counts as use: old dates in an export must not make memories eligible for retention at once.
    markUsed(db, added, ctx.now());

    let revisions = 0;
    const insRev = db.prepare('INSERT OR IGNORE INTO revisions(id, memory_id, at, actor, changes_json, reason) VALUES(?, ?, ?, ?, ?, ?)');
    for (const r of file.revisions) {
      if (added.has(r.memoryId)) revisions += Number(insRev.run(r.id, r.memoryId, r.at, r.actor, JSON.stringify(r.changes), r.reason).changes);
    }

    let links = 0;
    const insLink = db.prepare('INSERT OR IGNORE INTO links(id, from_id, to_id, type, created_at) VALUES(?, ?, ?, ?, ?)');
    for (const l of file.links) {
      if (!exists.get(l.from) || !exists.get(l.to)) continue;
      const made = Number(insLink.run(l.id, l.from, l.to, l.type, l.createdAt).changes);
      // One still on trial starts its time again, as an imported memory does.
      if (made && l.reflection) labelLink(db, l.id, { reflectionId: null, reason: l.reflection.reason, at: (l.reflection.trial ? ctx.now() : new Date(l.reflection.at)).toISOString(), trial: l.reflection.trial });
      links += made;
    }

    // The timeline of each imported memory comes with it; events of memories not imported stay behind.
    let events = 0;
    const insEvent = db.prepare('INSERT OR IGNORE INTO events(id, at, type, memory_id, data_json) VALUES(?, ?, ?, ?, ?)');
    for (const e of file.events) {
      // Marked, so it does not count against this vault's promotions for the day.
      const data = e.type === 'lesson_promoted' ? { ...(e.data as object), imported: true } : e.data ?? {};
      if (e.memoryId && added.has(e.memoryId)) events += Number(insEvent.run(e.id, e.at, e.type, e.memoryId, JSON.stringify(data)).changes);
    }

    if (file.proof) importProof(ctx, file.proof, added, foreign);

    let embeddings = 0;
    for (const e of file.embeddings ?? []) {
      if (!added.has(e.memoryId)) continue;
      try {
        putEmbedding(db, e.memoryId, e.modelId, e.vector);
        embeddings += 1;
      } catch (error) {
        if (error instanceof VaultError) invalid(`the vector for ${e.memoryId} does not fit this vault: ${error.message}`, { memoryId: e.memoryId, reason: 'embedding' });
        throw error;
      }
    }

    const counts = { memories: added.size, revisions, links, events, embeddings };
    appendEvent(db, { type: 'imported', data: { counts, sourceAppId: file.appId }, at: ctx.now() });
    return { imported: added.size, skipped, counts };
  });
}

export function transferHandlers(): Handlers {
  return {
    'vault.export': (p, ctx) => exportVault(ctx, p),
    'vault.import': (p, ctx) => importVault(ctx, p)
  };
}
