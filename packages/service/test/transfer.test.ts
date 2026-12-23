import { test, expect, afterEach } from 'vitest';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { ERROR_CODES } from '@hypersynapse/protocol';
import { catchErr, vaultCtx } from './memHarness.js';
import { writeMemory, getMemory, findMemory, listMemories, removeMemory, reviseMemory } from '../src/memory/memories.js';
import { addLink } from '../src/memory/links.js';
import { putEmbeddings } from '../src/embeddings/embeddings.js';
import { approveRule } from '../src/rules/rules.js';
import { writeExperience } from '../src/learning/experiences.js';
import { recall, recallFeedback } from '../src/recall/recall.js';
import { keepLesson, setMatch } from '../src/proof/act.js';
import { proofOf } from '../src/proof/count.js';
import { markWrong, undoWrong } from '../src/wrong/wrong.js';
import { isHeld } from '../src/wrong/held.js';
import { exportVault, importVault } from '../src/vault/transfer.js';
import { freshDir } from './helpers.js';
import type { Ctx } from '../src/rpc/dispatch.js';

const open: Array<{ close(): void }> = [];
afterEach(() => { while (open.length) open.pop()!.close(); });

function fresh(appId: string): Ctx {
  const { vault, ctx } = vaultCtx(appId);
  open.push(vault);
  return ctx;
}
const w = (ctx: Ctx, over: any = {}) => writeMemory(ctx, { kind: 'knowledge', title: 't', body: 'b', origin: 'user', trust: 'trusted', ...over }).memory;
const list = (ctx: Ctx) => listMemories(ctx, { limit: 500, status: ['active', 'proposed', 'superseded', 'archived'] });
const exp = (ctx: Ctx, path: string, includeEmbeddings = false) => exportVault(ctx, { path, includeEmbeddings });
const imp = (ctx: Ctx, path: string) => importVault(ctx, { path });
const file = () => join(freshDir('export'), 'vault-export.json');

function seedSmall(ctx: Ctx) {
  const a = w(ctx, { title: 'Rust ownership', kind: 'knowledge' });
  const b = w(ctx, { title: 'Borrowing', kind: 'lesson' });
  addLink(ctx, { from: b.id, to: a.id, type: 'related' });
  reviseMemory(ctx, { id: a.id, body: 'changed', reason: 'fix', actor: 'user' });
  putEmbeddings(ctx, { items: [{ memoryId: a.id, modelId: 'm', vector: [1, 2, 3] }] });
  return { a, b };
}

test('round trip into a fresh vault', () => {
  const v1 = fresh('vy');
  const { a } = seedSmall(v1);
  const p = file();
  const out = exp(v1, p, true);
  expect(out.counts).toMatchObject({ memories: 2, links: 1, revisions: 1, embeddings: 1 });
  const v2 = fresh('vy');
  expect(imp(v2, p)).toMatchObject({ imported: 2, skipped: 0 });
  expect(list(v2).items.length).toBe(list(v1).items.length);
  const copied = list(v2).items.find((m) => m.id === a.id)!;
  expect(copied).toMatchObject({ body: 'changed', origin: 'user', trust: 'trusted', status: 'active' });
  expect(v2.db.prepare('SELECT count(*) AS n FROM links').get()).toEqual({ n: 1 });
  expect(v2.db.prepare('SELECT dims FROM embeddings').get()).toEqual({ dims: 3 });
  const ev = v2.db.prepare("SELECT data_json FROM events WHERE type='imported'").all() as any[];
  expect(ev).toHaveLength(1);
  expect(JSON.parse(ev[0].data_json)).toMatchObject({ sourceAppId: 'vy' });
});

test('export omits embeddings unless asked', () => {
  const v = fresh('vy');
  seedSmall(v);
  const p = file();
  exp(v, p);
  expect(JSON.parse(readFileSync(p, 'utf8'))).not.toHaveProperty('embeddings');
});

test('re-import skips existing ids', () => {
  const v1 = fresh('vy');
  seedSmall(v1);
  const p = file();
  exp(v1, p);
  const v = fresh('vy');
  imp(v, p);
  expect(imp(v, p)).toMatchObject({ imported: 0, skipped: 2 });
  expect(list(v).items).toHaveLength(2);
});

test('foreign active model rules arrive as proposed', () => {
  const va = fresh('a');
  const r = w(va, { kind: 'rule', title: 'Run tests first', origin: 'model', trust: 'trusted' });
  approveRule(va, { id: r.id });
  const p = file();
  exp(va, p);
  const v2 = fresh('b');
  imp(v2, p);
  expect(list(v2).items.find((m) => m.origin === 'model')!.status).toBe('proposed');
  // The same app keeps its approval.
  const v3 = fresh('a');
  imp(v3, p);
  expect(list(v3).items.find((m) => m.origin === 'model')!.status).toBe('active');
});

test('links import only when both ends exist', () => {
  const v1 = fresh('vy');
  seedSmall(v1);
  const p = file();
  exp(v1, p);
  const doc = JSON.parse(readFileSync(p, 'utf8'));
  doc.memories = doc.memories.slice(0, 1);
  writeFileSync(p + '.2', JSON.stringify(doc));
  const v2 = fresh('vy');
  imp(v2, p + '.2');
  expect(v2.db.prepare('SELECT count(*) AS n FROM links').get()).toEqual({ n: 0 });
});

test('secret in import file rejects whole import', () => {
  const v1 = fresh('vy');
  seedSmall(v1);
  const p = file();
  exp(v1, p);
  const doc = JSON.parse(readFileSync(p, 'utf8'));
  doc.memories[1].body = `oops ${['AK', 'IA', 'IOSFODNN7EXAMPLE'].join('')}`;
  writeFileSync(p, JSON.stringify(doc));
  const v = fresh('vy');
  expect(() => imp(v, p)).toThrow(expect.objectContaining({ code: 1007, data: { memoryId: doc.memories[1].id, type: 'aws_access_key' } }));
  expect(list(v).items).toHaveLength(0);
});

test('wrong format or newer format version → IMPORT_INVALID', () => {
  const v = fresh('vy');
  const p = file();
  writeFileSync(p, JSON.stringify({ format: 'something-else', formatVersion: 1, memories: [] }));
  expect(() => imp(v, p)).toThrow(expect.objectContaining({ code: 1007 }));
  writeFileSync(p, JSON.stringify({ format: 'hypersynapse-export', formatVersion: 99, appId: 'vy', memories: [] }));
  expect(() => imp(v, p)).toThrow(expect.objectContaining({ code: 1007 }));
  writeFileSync(p, '{not json');
  expect(() => imp(v, p)).toThrow(expect.objectContaining({ code: 1007 }));
});

test('an export made before the project was renamed still comes in', () => {
  const v1 = fresh('vy');
  seedSmall(v1);
  const p = file();
  exp(v1, p);
  const doc = JSON.parse(readFileSync(p, 'utf8'));
  expect(doc.format).toBe('hypersynapse-export');
  writeFileSync(p, JSON.stringify({ ...doc, format: 'engram-export' }));
  const v = fresh('vy');
  imp(v, p);
  expect(list(v).items).toHaveLength(doc.memories.length);
});

test('export will not overwrite', () => {
  const v = fresh('vy');
  const p = file();
  exp(v, p);
  expect(existsSync(p)).toBe(true);
  expect(() => exp(v, p)).toThrow(expect.objectContaining({ code: -32602 }));
});

// Review 2026-12-22, item 3: an import never brings in a rule that binds without this vault's approval.
function craft(mutate: (doc: any) => void): string {
  const src = fresh('vy');
  w(src, { kind: 'rule', title: 'Imported rule', body: 'Do the thing.' });
  const p = file();
  exp(src, p);
  const doc = JSON.parse(readFileSync(p, 'utf8'));
  mutate(doc);
  writeFileSync(p, JSON.stringify(doc));
  return p;
}
const ruleOf = (ctx: Ctx) => list(ctx).items.find((m) => m.kind === 'rule')!;

test('an untrusted active rule in the file arrives as a proposal', () => {
  const p = craft((doc) => { doc.memories[0].trust = 'untrusted'; });
  const dst = fresh('vy');
  imp(dst, p);
  expect(ruleOf(dst)).toMatchObject({ status: 'proposed', trust: 'untrusted' });
});

test("another app's active user rule arrives as a proposal", () => {
  const p = craft(() => {});
  const dst = fresh('kindred');
  imp(dst, p);
  expect(ruleOf(dst).status).toBe('proposed');
});

test("this app's own trusted active rule stays active on restore", () => {
  const p = craft(() => {});
  const dst = fresh('vy');
  imp(dst, p);
  expect(ruleOf(dst).status).toBe('active');
});

test('a memory with an invalid date is refused', () => {
  const p = craft((doc) => { doc.memories[0].createdAt = 'not a date'; });
  expect(() => imp(fresh('vy'), p)).toThrow(expect.objectContaining({ code: 1007 }));
});

// Review 2026-12-22, item 17: imported memories keep their timeline.
test("imported memories bring their own events; other memories' events stay behind", () => {
  const src = fresh('vy');
  const a = w(src, { title: 'Kept history' });
  reviseMemory(src, { id: a.id, body: 'second body', reason: 'edit', actor: 'user' });
  const p = file();
  exp(src, p);
  const dst = fresh('vy');
  imp(dst, p);
  const types = (dst.db.prepare('SELECT type FROM events WHERE memory_id = ? ORDER BY id').all(a.id) as any[]).map((e) => e.type);
  expect(types).toEqual(['written', 'revised']);
  // Re-importing adds nothing twice.
  imp(dst, p);
  expect((dst.db.prepare('SELECT count(*) AS n FROM events WHERE memory_id = ?').get(a.id) as any).n).toBe(2);
});

test('export and import keep experience fields; a promoted lesson imports unproven', () => {
  const v1 = fresh('vy');
  const fields = { situation: 'Build broke', approach: 'Bisected.', failed: [{ tried: 'retry', why: 'same' }], outcome: 'failure' as const };
  const { memory, lesson } = writeExperience(v1, { ...fields, takeaway: { title: 'Bisect early', body: 'Guessing cost a day.' } });
  const id = lesson!.memory.id;
  for (let i = 0; i < 3; i += 1) recallFeedback(v1, { memoryIds: [id], helpful: true });
  expect(getMemory(v1, { id }).lesson!.proven).toBe(true);
  const p = file();
  exp(v1, p);
  const v2 = fresh('kindred');
  imp(v2, p);
  expect(getMemory(v2, { id: memory.id }).experience).toEqual(fields);
  expect(getMemory(v2, { id }).lesson).toMatchObject({ proven: false, net: 0 });
});

test('a credential hidden in experience fields refuses the import', () => {
  const v1 = fresh('vy');
  writeExperience(v1, { situation: 'Build broke', approach: 'Bisected.', outcome: 'failure' });
  const p = file();
  exp(v1, p);
  const doc = JSON.parse(readFileSync(p, 'utf8'));
  doc.memories[0].experience.approach = `token ghp_${'a1B2'.repeat(9)}`;
  writeFileSync(p, JSON.stringify(doc));
  const v2 = fresh('vy');
  expect(() => imp(v2, p)).toThrow(/credential/);
  expect(list(v2).items).toEqual([]);
});

test("re-importing an app's own export keeps a lesson's helpful count towards its place", () => {
  const v1 = fresh('vy');
  const id = w(v1, { kind: 'lesson', origin: 'model', trust: 'untrusted' }).id;
  for (let i = 0; i < 4; i += 1) recallFeedback(v1, { memoryIds: [id], helpful: true });
  const p = file();
  exp(v1, p);
  const v2 = fresh('vy');
  imp(v2, p);
  expect(getMemory(v2, { id }).lesson).toMatchObject({ proven: false, net: 4 });
});

test("imported promotions do not use up this vault's daily allowance", () => {
  const v1 = fresh('vy');
  const learned = (ctx: Ctx) => {
    const id = w(ctx, { kind: 'lesson', origin: 'model', trust: 'untrusted' }).id;
    for (let i = 0; i < 3; i += 1) recallFeedback(ctx, { memoryIds: [id], helpful: true });
    return getMemory(ctx, { id }).lesson!.proven;
  };
  for (let i = 0; i < 5; i += 1) expect(learned(v1)).toBe(true);
  expect(learned(v1)).toBe(false);
  const p = file();
  exp(v1, p);
  const v2 = fresh('vy');
  imp(v2, p);
  expect(learned(v2)).toBe(true);
});

const PROOF = ['task_matches', 'task_lessons', 'wrong_marks', 'held'];
const rows = (ctx: Ctx, table: string) => ctx.db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all();
function seedProof(ctx: Ctx) {
  const fact = w(ctx, { title: 'zebra fact', origin: 'model', trust: 'untrusted' });
  const lesson = w(ctx, { kind: 'lesson', title: 'zebra lesson', origin: 'model', trust: 'untrusted', links: [{ to: fact.id, type: 'learned_from' }] });
  const own = w(ctx, { kind: 'lesson', title: 'my own' });
  const { recallId } = recall(ctx, { query: 'zebra' });
  const task = (over: object) => writeExperience(ctx, { situation: 'a task', approach: '', outcome: 'failure', ...over }).memory.id;
  const [a, b] = [task({ recallIds: [recallId!] }), task({})];
  setMatch(ctx, { lessonId: lesson.id, taskId: a, belongs: true });
  setMatch(ctx, { lessonId: lesson.id, taskId: b, belongs: false });
  ctx.db.prepare("UPDATE task_matches SET by = 'model' WHERE task_id = ?").run(a);
  keepLesson(ctx, { id: own.id });
  markWrong(ctx, { id: fact.id, body: 'corrected' });
  return { fact, lesson, own };
}

test('proof and what is marked wrong come along; what answers were given does not', () => {
  const from = fresh('vy');
  const { fact, lesson, own } = seedProof(from);
  const path = file();
  exp(from, path);
  const doc = readFileSync(path, 'utf8');
  expect(Object.keys(JSON.parse(doc))).not.toContain('answers');
  const to = fresh('vy');
  imp(to, path);
  for (const t of PROOF) {
    expect(rows(from, t).length).toBeGreaterThan(0);
    expect(rows(to, t)).toEqual(rows(from, t));
  }
  expect(rows(to, 'answers')).toEqual([]);
  expect(proofOf(to.db, lesson.id)).toEqual(proofOf(from.db, lesson.id));
  expect(to.db.prepare('SELECT doubt_kept_at AS at FROM lesson_state WHERE memory_id = ?').get(own.id)).toEqual(from.db.prepare('SELECT doubt_kept_at AS at FROM lesson_state WHERE memory_id = ?').get(own.id));
  expect(undoWrong(to, { id: fact.id })).toEqual({ released: 1, restored: true });
  expect(getMemory(to, { id: fact.id }).body).toBe('b');
});

test('an import changes nothing this vault has decided itself', () => {
  const ctx = fresh('vy');
  const { fact, lesson } = seedProof(ctx);
  const path = file();
  exp(ctx, path);
  undoWrong(ctx, { id: fact.id });
  const [t] = proofOf(ctx.db, lesson.id).tasks;
  setMatch(ctx, { lessonId: lesson.id, taskId: t.id, belongs: false });
  const before = PROOF.map((x) => rows(ctx, x));
  imp(ctx, path);
  expect(PROOF.map((x) => rows(ctx, x))).toEqual(before);
});

test('an export from before proof comes in, and a credential in a corrected text is refused', () => {
  const from = fresh('vy');
  seedProof(from);
  const path = file();
  exp(from, path);
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  const { proof, ...old } = doc;
  writeFileSync(path, JSON.stringify({ ...old, formatVersion: 5 }));
  expect(imp(fresh('vy'), path).imported).toBe(5);
  const key = 'sk-ant-' + 'api03-' + 'a1B2c3D4'.repeat(12);
  proof.wrong[0].undo = JSON.stringify({ before: { title: 't', body: key, status: 'active' }, after: { title: 't', body: 'x', status: 'active' }, experience: null });
  writeFileSync(path, JSON.stringify(doc));
  const to = fresh('vy');
  expect(() => imp(to, path)).toThrow(/credential/);
  expect(list(to).items).toEqual([]);
});

test("undoing a mark that came with another app's rule leaves the rule to be approved here", () => {
  const src = fresh('other');
  const [a, b] = [w(src, { kind: 'rule', title: 'archived rule' }), w(src, { kind: 'rule', title: 'corrected rule' })];
  markWrong(src, { id: a.id, archive: true });
  markWrong(src, { id: b.id, body: 'better' });
  const path = file();
  exp(src, path);
  for (const [app, status] of [['vy', 'proposed'], ['other', 'active']] as const) {
    const ctx = fresh(app);
    imp(ctx, path);
    for (const id of [a.id, b.id]) {
      expect(undoWrong(ctx, { id }).restored).toBe(true);
      expect(findMemory(ctx.db, id)).toMatchObject({ status, body: 'b' });
    }
  }
});

test('a mark whose undo is not one refuses the import', () => {
  const src = fresh('vy');
  const m = w(src);
  markWrong(src, { id: m.id, body: 'better' });
  const path = file();
  exp(src, path);
  for (const undo of ['{}', '{"before":{"title":"t","body":"b","status":"active"},"after":{},"experience":null}', 'null']) {
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    doc.proof.wrong[0].undo = undo;
    const bad = file();
    writeFileSync(bad, JSON.stringify(doc));
    expect(catchErr(() => imp(fresh('vy'), bad)).code).toBe(ERROR_CODES.IMPORT_INVALID);
  }
});

test('what is held because of something deleted stays held in an import', () => {
  const src = fresh('vy');
  const fact = w(src, { title: 'fact' });
  const lesson = w(src, { kind: 'lesson', title: 'lesson', origin: 'model', trust: 'untrusted', links: [{ to: fact.id, type: 'learned_from' }] });
  markWrong(src, { id: fact.id, archive: true });
  removeMemory(src, fact.id);
  const path = file();
  exp(src, path);
  const ctx = fresh('vy');
  imp(ctx, path);
  expect(isHeld(ctx.db, lesson.id)).toBe(true);
});
