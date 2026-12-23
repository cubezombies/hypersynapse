import { test, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { ERROR_CODES, METHODS } from '@hypersynapse/protocol';
import { catchErr } from './memHarness.js';
import { freshDir } from './helpers.js';
import { reflectVault, DAY, type ReflectVault } from './reflectHarness.js';
import { answerTask } from '../src/reflection/answers.js';
import { recordTask, mayAsk } from '../src/reflection/ledger.js';
import { loadCandidates } from '../src/reflection/pool.js';
import { undoReflection, resolveReflection } from '../src/reflection/settle.js';
import { catchUp } from '../src/catchup/catchup.js';
import { archiveMemory, confirmMemory, deleteMemory, getMemory, reviseMemory } from '../src/memory/memories.js';
import { listLinks, removeLink } from '../src/memory/links.js';
import { approveRule } from '../src/rules/rules.js';
import { exportVault, importVault } from '../src/vault/transfer.js';
import { takeBackup, restoreBackup } from '../src/backup/backups.js';
import { onTrial } from '../src/reflection/labels.js';
import { tidyReflections } from '../src/reflection/tidy.js';
import { writeExperience } from '../src/learning/experiences.js';
import { recallFeedback } from '../src/recall/recall.js';

let v: ReflectVault;
beforeEach(() => { v = reflectVault(); });
afterEach(() => v.close());

let n = 0;
function reflect(finder: any, ids: string[], a: any, sessionId = 's1') {
  const id = recordTask(v.ctx, { finder, sessionId, members: loadCandidates(v.ctx, ids) });
  return { id, ...answerTask(v.ctx, { taskId: id, answer: { reason: 'because', ...a } }) };
}
const pair = (over: any = {}) => [v.mem(`p${++n}`, over), v.mem(`q${++n}`, over)];
const finding = (type: string, sessionId?: string) => {
  const sources = [v.exp(`one ${++n}`), v.exp(`two ${++n}`)];
  const finder = type === 'skill' ? 'worked_before' : 'repeated_trouble';
  return { sources, ...reflect(finder, sources, { type, title: `idea${n}`, body: `text${n}`, sources }, sessionId) };
};
const made: Record<string, () => { id: string }> = {
  connection: () => { const [a, b] = pair(); return reflect('used_together', [a, b], { type: 'connection', from: a, to: b, link: 'related' }); },
  lesson: () => finding('lesson'),
  skill: () => finding('skill'),
  rule: () => finding('rule'),
  known: () => { const k = v.mem('shared words here', { kind: 'lesson', body: 'the very same' }); const s = [v.exp('k1'), v.exp('k2')]; const r = reflect('repeated_trouble', s, { type: 'lesson', title: 'shared words here', body: 'the very same', sources: s }); expect(r.memoryId).toBe(k); return r; },
  merged: () => { const [a, b] = pair({ kind: 'lesson' }); return reflect('close_call', [a, b], { type: 'same', keep: a, drop: b }); },
  contradiction: () => { const [a, b] = pair(); return reflect('close_call', [a, b], { type: 'contradiction', a, b }); },
  'merge suggestion': () => { const [a, b] = pair({ kind: 'lesson', origin: 'user', trust: 'trusted' }); return reflect('close_call', [a, b], { type: 'same', keep: a, drop: b }); }
};
const reflected = () => v.count('reflected_memories') + v.count('reflected_links');
const undo = (reflectionId: string) => undoReflection(v.ctx, { reflectionId });
const section = (id: string) => catchUp(v.ctx, {}).sections.find((s) => s.id === id);
const active = () => v.count("memories WHERE status = 'active'");

test.each(Object.keys(made))('undo takes back a %s completely', (form) => {
  const r = made[form]();
  // Whatever is left without its labels is what was there before the answer.
  expect(undo(r.id)).toEqual({ undone: 1, kept: [] });
  expect(reflected()).toBe(0);
  expect(v.count('links')).toBe(0);
  expect(v.count("memories WHERE status != 'active'")).toBe(0);
  expect(active()).toBe(form === 'known' ? 3 : 2);
  expect(undo(r.id)).toEqual({ undone: 0, kept: [] });
  expect([section('reflected'), section('needs_you')]).toEqual([undefined, undefined]);
});

test('undo keeps what became the user\'s own', () => {
  const [edited, confirmed, proven, rule] = [finding('lesson'), finding('lesson'), finding('lesson'), finding('rule')];
  reviseMemory(v.ctx, { id: edited.memoryId!, body: 'mine', reason: 'r', actor: 'user' });
  confirmMemory(v.ctx, { id: confirmed.memoryId! });
  v.db.prepare('INSERT INTO lesson_state(memory_id, proven) VALUES(?, 1) ON CONFLICT(memory_id) DO UPDATE SET proven = 1').run(proven.memoryId!);
  approveRule(v.ctx, { id: rule.memoryId! });
  const items = section('reflected')!.items;
  expect(items.map((i) => i.reflection!.canUndo)).toEqual([false, false, false, false]);
  for (const [r, why] of [[edited, 'edited'], [confirmed, 'confirmed'], [proven, 'proven'], [rule, 'confirmed']] as const) {
    expect(undo(r.id)).toEqual({ undone: 0, kept: [{ reflectionId: r.id, why }] });
    expect(getMemory(v.ctx, { id: r.memoryId! }).status).toBe('active');
    expect(listLinks(v.ctx, { memoryId: r.memoryId! }).items).toHaveLength(2);
  }
});

test('undo copes with what is already gone', () => {
  const lesson = finding('lesson');
  deleteMemory(v.ctx, { id: lesson.memoryId! });
  expect(undo(lesson.id)).toEqual({ undone: 1, kept: [] });
  const link = made.connection();
  removeLink(v.ctx, { id: (v.db.prepare('SELECT link_id AS id FROM reflected_links').get() as { id: string }).id });
  expect(undo(link.id)).toEqual({ undone: 1, kept: [] });
  const [a, b] = pair({ kind: 'lesson' });
  const merged = reflect('close_call', [a, b], { type: 'same', keep: a, drop: b });
  archiveMemory(v.ctx, { id: b });
  expect(undo(merged.id).undone).toBe(1);
  expect(getMemory(v.ctx, { id: b }).status).toBe('archived');
  expect(catchErr(() => undo('nope')).code).toBe(ERROR_CODES.NOT_FOUND);
  expect(catchErr(() => undoReflection(v.ctx, { sessionId: 'nope' })).code).toBe(ERROR_CODES.NOT_FOUND);
});

test('undo all takes one session, and its groups are not asked about again', () => {
  const first = [finding('lesson', 'A'), finding('lesson', 'A'), finding('lesson', 'A')];
  const second = finding('lesson', 'B');
  confirmMemory(v.ctx, { id: first[1].memoryId! });
  expect(undoReflection(v.ctx, { sessionId: 'A' })).toEqual({ undone: 2, kept: [{ reflectionId: first[1].id, why: 'confirmed' }] });
  expect(getMemory(v.ctx, { id: second.memoryId! }).status).toBe('active');
  expect(mayAsk(v.ctx, 'repeated_trouble', loadCandidates(v.ctx, first[0].sources))).toBe(false);
});

test('settling a contradiction: keep either one, or both', () => {
  for (const choice of ['a', 'b', 'both'] as const) {
    // The user may drop even what they once wrote themselves.
    const [a, b] = pair({ origin: 'user', trust: 'trusted' });
    const r = reflect('close_call', [a, b], { type: 'contradiction', a, b });
    const keep = choice === 'a' ? a : choice === 'b' ? b : 'both';
    expect(resolveReflection(v.ctx, { reflectionId: r.id, keep })).toEqual({ ok: true });
    const status = [a, b].map((id) => getMemory(v.ctx, { id }).status);
    expect(status).toEqual(choice === 'both' ? ['active', 'active'] : choice === 'a' ? ['active', 'superseded'] : ['superseded', 'active']);
    expect(listLinks(v.ctx, { memoryId: a }).items.map((l) => l.type)).toEqual(choice === 'both' ? [] : ['supersedes']);
    expect(catchErr(() => resolveReflection(v.ctx, { reflectionId: r.id, keep })).code).toBe(ERROR_CODES.INVALID_PARAMS);
    expect(undo(r.id)).toEqual({ undone: 0, kept: [] });
    expect(section('needs_you')).toBeUndefined();
  }
  expect(section('reflected')).toBeUndefined();
});

test('settling refuses a stranger, an unknown id, and a pair that is no longer whole', () => {
  const [a, b] = pair();
  const r = reflect('close_call', [a, b], { type: 'contradiction', a, b });
  expect(catchErr(() => resolveReflection(v.ctx, { reflectionId: r.id, keep: v.mem('other') })).code).toBe(ERROR_CODES.INVALID_PARAMS);
  expect(catchErr(() => resolveReflection(v.ctx, { reflectionId: 'nope', keep: 'both' })).code).toBe(ERROR_CODES.NOT_FOUND);
  expect(section('needs_you')!.total).toBe(1);
  archiveMemory(v.ctx, { id: b });
  expect(section('needs_you')).toBeUndefined();
  expect(catchErr(() => resolveReflection(v.ctx, { reflectionId: r.id, keep: b })).code).toBe(ERROR_CODES.INVALID_PARAMS);
  expect(getMemory(v.ctx, { id: a }).status).toBe('active');
});

test('Catch up tells each kind of news, with its reason and sources', () => {
  const lesson = finding('lesson');
  const [a, b] = pair();
  const joined = reflect('used_together', [a, b], { type: 'connection', from: b, to: a, link: 'about' }, 's2');
  made.merged();
  made.known();
  made.nothing = () => reflect('used_together', pair(), { type: 'nothing' });
  made.nothing();
  const result = catchUp(v.ctx, {});
  expect(METHODS['catchup.get'].result.parse(result)).toEqual(result);
  const s = result.sections.find((x) => x.id === 'reflected')!;
  expect(s.total).toBe(4);
  expect(s.items.map((i) => i.type)).toEqual(['reflected_known', 'reflected_merged', 'reflected_connection', 'reflected_lesson']);
  expect(s.items[3]).toEqual({
    type: 'reflected_lesson', at: v.iso(), memoryIds: [lesson.memoryId], count: 1,
    reflection: { id: lesson.id, sessionId: 's1', finder: 'repeated_trouble', reason: 'because', sourceIds: lesson.sources, canUndo: true }
  });
  expect(s.items[2]).toMatchObject({ memoryIds: [b, a], reflection: { id: joined.id, sessionId: 's2', sourceIds: [b, a] } });
  const learned = result.sections.find((x) => x.id === 'learned')!;
  expect(learned.items.flatMap((i) => i.memoryIds)).not.toContain(lesson.memoryId);
  expect(result.sections.map((x) => x.id)).toEqual(['reflected', 'learned']);
});

test('what waits for the user stays however old it is', () => {
  const contradiction = made.contradiction();
  const merge = made['merge suggestion']();
  finding('rule');
  v.pass(400 * DAY);
  const { items, total } = section('needs_you')!;
  expect(total).toBe(3);
  expect(items.map((i) => i.type)).toEqual(['rule_proposed', 'merge_suggested', 'contradiction']);
  expect(items[1].reflection).toMatchObject({ id: merge.id, keep: items[1].memoryIds[0] });
  expect(items[2]).toMatchObject({ reflection: { id: contradiction.id, reason: 'because' } });
});

test('an export carries the labels, and an import keeps them without the session', () => {
  const lesson = finding('lesson');
  const joined = made.connection();
  const path = join(freshDir('reflect-export'), 'out.json');
  exportVault(v.ctx, { path });
  const other = reflectVault('other');
  importVault(other.ctx, { path });
  const m = getMemory(other.ctx, { id: lesson.memoryId! });
  expect(m).toMatchObject({ fromReflection: true, reflection: { id: null, reason: 'because', at: v.iso() } });
  const link = v.db.prepare('SELECT link_id AS id FROM reflected_links WHERE reflection_id = ?').get(joined.id) as { id: string };
  expect(onTrial(other.db, link.id)).toBe(true);
  expect(other.db.prepare('SELECT reason, made_at FROM reflected_links WHERE link_id = ?').get(link.id)).toEqual({ reason: 'because', made_at: v.iso() });
  other.close();

  // One from before reflection has no labels; one with a credential in a reason is refused whole.
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  const save = (d: unknown) => { const p = join(freshDir('reflect-import'), 'in.json'); writeFileSync(p, JSON.stringify(d)); return p; };
  const old = reflectVault('old');
  importVault(old.ctx, { path: save({ ...doc, formatVersion: 3, memories: doc.memories.map(({ fromReflection, reflection, ...x }: any) => x), links: doc.links.map(({ fromReflection, reflection, ...x }: any) => x) }) });
  expect(old.count('reflected_memories')).toBe(0);
  old.close();
  const bad = reflectVault('bad');
  const leak = save({ ...doc, links: doc.links.map((l: any) => ({ ...l, reflection: { ...l.reflection, reason: `ghp_${'a1B2'.repeat(9)}` } })) });
  expect(catchErr(() => importVault(bad.ctx, { path: leak })).code).toBe(ERROR_CODES.IMPORT_INVALID);
  expect(bad.count('memories')).toBe(0);
  bad.close();
});

test('a backup keeps labels, history and what waits', () => {
  const lesson = finding('lesson');
  made.contradiction();
  const before = catchUp(v.ctx, {});
  const { file } = takeBackup(v.ctx, v.ctx.now());
  undo(lesson.id);
  restoreBackup(v.ctx, file, v.ctx.now());
  expect(catchUp({ ...v.ctx }, {}).sections.filter((s) => s.id !== 'learned')).toEqual(before.sections.filter((s) => s.id !== 'learned'));
  expect(getMemory(v.ctx, { id: lesson.memoryId! }).fromReflection).toBe(true);
  v = { ...v, close: () => v.ctx.vault!.close() } as ReflectVault;
});

test('a lesson that real work taught again is no longer reflection\'s to take back or put away', async () => {
  const r = finding('lesson');
  const { title, body } = getMemory(v.ctx, { id: r.memoryId! });
  const { lesson } = writeExperience(v.ctx, { situation: 'it happened for real', approach: 'a', outcome: 'success', takeaway: { title, body } });
  expect(lesson).toMatchObject({ reinforced: true, memory: { id: r.memoryId } });
  expect(section('reflected')!.items[0].reflection!.canUndo).toBe(false);
  expect(undoReflection(v.ctx, { sessionId: 's1' })).toEqual({ undone: 0, kept: [{ reflectionId: r.id, why: 'taught' }] });
  v.pass(31 * DAY);
  expect((await tidyReflections(v.ctx, v.ctx.now())).archived).toBe(0);
  expect(getMemory(v.ctx, { id: r.memoryId! }).status).toBe('active');
});

test('a connection that has borne out stays, and says so', () => {
  const r = made.connection();
  const { from_id: a, to_id: b } = v.db.prepare('SELECT from_id, to_id FROM links').get() as { from_id: string; to_id: string };
  recallFeedback(v.ctx, { memoryIds: [a, b], helpful: true });
  expect(section('reflected')!.items[0].reflection!.canUndo).toBe(false);
  expect(undo(r.id)).toEqual({ undone: 0, kept: [{ reflectionId: r.id, why: 'proven' }] });
  expect(v.count('links')).toBe(1);
});

test('undoing a merge brings the other back even after the kept one was deleted', () => {
  const [keep, drop] = pair({ kind: 'lesson' });
  reflect('close_call', [keep, drop], { type: 'same', keep, drop });
  deleteMemory(v.ctx, { id: keep });
  expect(getMemory(v.ctx, { id: drop }).status).toBe('superseded');
  expect(undoReflection(v.ctx, { sessionId: 's1' })).toEqual({ undone: 1, kept: [] });
  expect(getMemory(v.ctx, { id: drop }).status).toBe('active');
});

test('an imported connection on trial gets its full time here', async () => {
  made.connection();
  const path = join(freshDir('reflect-export'), 'out.json');
  exportVault(v.ctx, { path });
  const other = reflectVault('other');
  other.pass(60 * DAY);
  importVault(other.ctx, { path });
  expect((await tidyReflections(other.ctx, other.ctx.now())).unlinked).toBe(0);
  other.pass(31 * DAY);
  expect((await tidyReflections(other.ctx, other.ctx.now())).unlinked).toBe(1);
  other.close();
});
