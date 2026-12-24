// @vitest-environment jsdom
import { test, expect, beforeEach } from 'vitest';
import { renderDetail } from '../src/views/detail.js';
import { mem, mockCall, flush, byText, type } from './fixtures.js';

let root: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  root = document.createElement('div');
  document.body.append(root);
});

test('memory body is rendered as text, not HTML', async () => {
  mockCall('memory.get', { ...mem, body: '<img src=x onerror="alert(1)">', title: '<b>bold?</b>' });
  await renderDetail(root, mem.id);
  expect(root.querySelector('img')).toBeNull();
  expect(root.querySelector('b')).toBeNull();
  expect(root.textContent).toContain('<img src=x');
  expect(root.textContent).toContain('<b>bold?</b>');
});

test('shows the record, stats, revisions and links', async () => {
  const navigated: string[] = [];
  mockCall('memory.get', mem, {
    'memory.history': { items: [{ id: 'r1', memoryId: mem.id, at: '2026-12-02T10:00:00.000Z', actor: 'user', changes: { body: { from: 'old', to: 'new' } }, reason: 'fix' }] },
    'links.list': { items: [{ id: 'l1', from: mem.id, to: '01OTHER', type: 'related', createdAt: 'x', direction: 'out', other: { id: '01OTHER', title: 'Borrowing', kind: 'lesson', status: 'active' } }] }
  });
  await renderDetail(root, mem.id, { onNavigate: (id) => navigated.push(id) });
  const text = root.textContent!;
  for (const s of ['Rust ownership', 'knowledge', 'active', 'trusted', '0.90', 'user', 'rust', 'Recalled 3', 'old', 'new', 'fix', 'Borrowing']) expect(text).toContain(s);
  byText(root, 'button', 'Borrowing')!.click();
  expect(navigated).toEqual(['01OTHER']);
});

test('edit requires a reason and revises as the user', async () => {
  const spy = mockCall('memory.get', mem, { 'memory.revise': { memory: { ...mem, body: 'changed' } } });
  await renderDetail(root, mem.id);
  byText(root, 'button', 'Edit')!.click();
  const body = root.querySelector<HTMLTextAreaElement>('textarea[name="body"]')!;
  type(body, 'changed');
  byText(root, 'button', 'Save')!.click();
  await flush();
  expect(spy.mock.calls.some(([m]) => m === 'memory.revise')).toBe(false);
  expect(root.textContent).toContain('A reason is required');
  type(root.querySelector<HTMLInputElement>('input[name="reason"]')!, 'clearer');
  byText(root, 'button', 'Save')!.click();
  await flush();
  const call = spy.mock.calls.find(([m]) => m === 'memory.revise')!;
  expect(call[1]).toMatchObject({ id: mem.id, body: 'changed', reason: 'clearer', actor: 'user' });
});

test('delete requires typing the title', async () => {
  let deleted = 0;
  const spy = mockCall('memory.get', mem, { 'memory.delete': { ok: true } });
  await renderDetail(root, mem.id, { onDeleted: () => { deleted += 1; } });
  byText(root, 'button', 'Delete')!.click();
  const confirm = root.querySelector<HTMLInputElement>('input[name="confirm-title"]')!;
  type(confirm, 'wrong title');
  byText(root, 'button', 'Delete permanently')!.click();
  await flush();
  expect(spy.mock.calls.some(([m]) => m === 'memory.delete')).toBe(false);
  type(confirm, mem.title);
  byText(root, 'button', 'Delete permanently')!.click();
  await flush();
  expect(spy.mock.calls.filter(([m]) => m === 'memory.delete')).toEqual([['memory.delete', { id: mem.id }]]);
  expect(deleted).toBe(1);
});

test('archive calls memory.archive', async () => {
  const spy = mockCall('memory.get', mem, { 'memory.archive': { memory: { ...mem, status: 'archived' } } });
  await renderDetail(root, mem.id);
  byText(root, 'button', 'Archive')!.click();
  await flush();
  expect(spy.mock.calls.some(([m, p]) => m === 'memory.archive' && (p as any).id === mem.id)).toBe(true);
});

test('a superseded memory offers Restore, which calls memory.restore', async () => {
  const gone = { ...mem, status: 'superseded' };
  const spy = mockCall('memory.get', gone, { 'memory.restore': { memory: { ...mem, status: 'active' } } });
  await renderDetail(root, mem.id);
  byText(root, 'button', 'Restore')!.click();
  await flush();
  expect(spy.mock.calls.some(([m, p]) => m === 'memory.restore' && (p as any).id === mem.id)).toBe(true);
});

test('an active memory has no Restore button', async () => {
  mockCall('memory.get', mem);
  await renderDetail(root, mem.id);
  expect(byText(root, 'button', 'Restore')).toBeFalsy();
});

test('an untrusted memory can be confirmed as trusted', async () => {
  const spy = mockCall('memory.get', { ...mem, trust: 'untrusted', origin: 'model' }, { 'memory.confirm': { memory: mem } });
  await renderDetail(root, mem.id);
  byText(root, 'button', 'Confirm as trusted')!.click();
  await flush();
  expect(spy.mock.calls.some(([m, p]) => m === 'memory.confirm' && (p as any).id === mem.id)).toBe(true);
});

test('a trusted memory or an untrusted rule offers no Confirm', async () => {
  mockCall('memory.get', mem);
  await renderDetail(root, mem.id);
  expect(byText(root, 'button', 'Confirm as trusted')).toBeFalsy();
  mockCall('memory.get', { ...mem, kind: 'rule', status: 'proposed', trust: 'untrusted' });
  await renderDetail(root, mem.id);
  expect(byText(root, 'button', 'Confirm as trusted')).toBeFalsy();
});

test('each link has a Remove button that calls links.remove', async () => {
  const spy = mockCall('memory.get', mem, {
    'links.list': { items: [{ id: 'l1', from: mem.id, to: '01OTHER', type: 'related', createdAt: 'x', direction: 'out', other: { id: '01OTHER', title: 'Borrowing', kind: 'lesson', status: 'active' } }] },
    'links.remove': { ok: true }
  });
  await renderDetail(root, mem.id);
  byText(root, 'button', 'Remove link')!.click();
  await flush();
  expect(spy.mock.calls.some(([m, p]) => m === 'links.remove' && (p as any).id === 'l1')).toBe(true);
});

test('a failed load shows the error in place', async () => {
  mockCall('memory.get', () => { throw Object.assign(new Error('no memory with id x'), { code: 1003 }); });
  await renderDetail(root, 'x');
  expect(root.querySelector('[role="alert"]')!.textContent).toContain('no memory with id x');
});

const lessonMem = { ...mem, kind: 'lesson', trust: 'untrusted', lesson: { proven: true, net: 4, unhelpfulStreak: 0, reinforced: 2 } };
const badges = () => [...root.querySelectorAll('.badges .badge')].map((b) => b.textContent);

test('a proven lesson shows its badge, counts and Demote', async () => {
  const spy = mockCall('memory.get', lessonMem, { 'lessons.demote': { memory: lessonMem } });
  await renderDetail(root, mem.id);
  expect(badges()).toContain('proven lesson');
  expect(root.textContent).toContain('Net helpful: 4 · reinforced 2 times');
  byText(root, 'button', 'Demote')!.click();
  await flush();
  expect(spy).toHaveBeenCalledWith('lessons.demote', { id: mem.id });
});

test('Demote is offered only where it can work', async () => {
  for (const over of [{ lesson: { ...lessonMem.lesson, proven: false } }, { trust: 'trusted' }, { status: 'archived' }]) {
    mockCall('memory.get', { ...lessonMem, ...over });
    await renderDetail(root, mem.id);
    expect(byText(root, 'button', 'Demote'), JSON.stringify(over)).toBeNull();
    expect(badges().includes('proven lesson')).toBe('trust' in over);
  }
});

test('an experience shows its outcome badge', async () => {
  mockCall('memory.get', { ...mem, kind: 'episode', experience: { situation: 's', approach: 'a', outcome: 'partial' } });
  await renderDetail(root, mem.id);
  expect(badges()).toContain('partial');
});

test('a memory from reflection says so, why, and what it was made from', async () => {
  const link = (id: string, title: string, over: any = {}) => ({ id, from: mem.id, to: id, type: 'derived_from', createdAt: 'x', direction: 'out', fromReflection: true, reason: 'why linked', other: { id, title, kind: 'episode', status: 'active' }, ...over });
  const went: string[] = [];
  mockCall('memory.get', { ...mem, kind: 'lesson', fromReflection: true, reflection: { id: 'R1', at: '2026-12-22T10:00:00.000Z', reason: 'Two <b>failed</b> builds' } },
    { 'links.list': { items: [link('s1', '<i>First</i>'), link('s2', 'שלום'), link('u1', 'By hand', { type: 'related', fromReflection: undefined, reason: undefined })] } });
  await renderDetail(root, mem.id, { onNavigate: (id) => went.push(id) });
  expect(byText(root, '.badges .badge', 'From reflection')).not.toBeNull();
  const part = [...root.querySelectorAll('section')].find((s) => s.querySelector('h3')!.textContent === 'From reflection')!;
  expect(part.textContent).toContain('Two <b>failed</b> builds');
  expect([...part.querySelectorAll('li button')].map((b) => b.textContent)).toEqual(['<i>First</i>', 'שלום']);
  part.querySelector<HTMLElement>('li button')!.click();
  expect(went).toEqual(['s1']);
  expect(root.querySelector('i, b')).toBeNull();
});

test('a connection from reflection says so and why, on a memory of any origin', async () => {
  mockCall('memory.get', mem, { 'links.list': { items: [
    { id: 'l1', from: mem.id, to: 'o', type: 'related', createdAt: 'x', direction: 'out', fromReflection: true, reason: 'They share a cause', other: { id: 'o', title: 'Other', kind: 'lesson', status: 'active' } }] } });
  await renderDetail(root, mem.id);
  const row = root.querySelector('.links li')!;
  expect(row.textContent).toContain('from reflection');
  expect(row.textContent).toContain('They share a cause');
  expect(byText(root, '.badge', 'From reflection')).toBeNull(); // the memory itself is not
});

test('a memory called wrong says what waits because of it, and can be put back', async () => {
  const undone: any[] = [];
  mockCall('memory.get', { ...mem, wrong: { at: '2026-12-02T10:00:00.000Z', held: 1, listed: 0 } }, { 'wrong.undo': (p: any) => { undone.push(p); return { released: 1, restored: true }; } });
  await renderDetail(root, mem.id, { wrong: true });
  expect(root.textContent).toContain('1 thing was learned from this.');
  byText(root, 'button', 'Undo')!.click();
  await flush();
  expect(undone).toEqual([{ id: mem.id }]);
});

test('what is held back can be kept, and only a service that knows it offers "This is wrong"', async () => {
  const kept: any[] = [];
  mockCall('memory.get', { ...mem, heldBack: true }, { 'wrong.resolve': (p: any) => { kept.push(p); return { ok: true }; } });
  await renderDetail(root, mem.id);
  expect(byText(root, 'button', 'This is wrong')).toBeNull();
  await renderDetail(root, mem.id, { wrong: true });
  expect(byText(root, 'button', 'This is wrong')).not.toBeNull();
  byText(root, 'button', 'Keep')!.click();
  await flush();
  expect(kept).toEqual([{ id: mem.id, keep: true }]);
});

const task = { ...mem, kind: 'episode', experience: { situation: 'Build', approach: '', outcome: 'success', slips: 3, failed: [{ tried: 'npm <b>run', why: 'typo' }, { tried: 'x', why: 'y' }] } };

test('how a task went can be put right', async () => {
  const spy = mockCall('memory.get', task, { 'experience.correct': { memory: task } });
  await renderDetail(root, mem.id, { correct: true });
  expect(root.textContent).toContain('3 things went wrong on the way. The first 2 are listed:');
  expect(root.querySelector('b')).toBeNull();
  const select = root.querySelector<HTMLSelectElement>('#task-outcome')!;
  expect(select.value).toBe('success');
  select.value = 'failure';
  select.dispatchEvent(new Event('change'));
  await flush();
  root.querySelector<HTMLElement>('button[aria-label="Not a slip: x"]')!.click();
  await flush();
  expect(spy.mock.calls.filter(([m]) => m === 'experience.correct').map(([, p]) => p)).toEqual([{ id: mem.id, outcome: 'failure' }, { id: mem.id, notFailed: [1] }]);
});

test('an older service, or another memory, has nothing to put right', async () => {
  mockCall('memory.get', task);
  await renderDetail(root, mem.id);
  expect(root.querySelector('#task-outcome')).toBeNull();
  mockCall('memory.get', mem);
  await renderDetail(root, mem.id, { correct: true });
  expect(root.querySelector('#task-outcome')).toBeNull();
});

test('a second click while the first is under way takes nothing else out', async () => {
  let ready!: () => void;
  const spy = mockCall('memory.get', task, { 'experience.correct': () => new Promise((r) => { ready = () => r({ memory: task }); }) });
  await renderDetail(root, mem.id, { correct: true });
  const b = root.querySelector<HTMLButtonElement>('.task-slips button')!;
  b.click();
  b.click();
  expect(spy.mock.calls.filter(([m]) => m === 'experience.correct')).toHaveLength(1);
  ready();
});
