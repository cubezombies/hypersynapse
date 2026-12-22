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
