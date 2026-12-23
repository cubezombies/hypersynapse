// @vitest-environment jsdom
import { test, expect, beforeEach } from 'vitest';
import { renderCompose } from '../src/views/compose.js';
import { mockBridge, flush, byText, type, mem } from './fixtures.js';

let root: HTMLElement;
beforeEach(() => { document.body.replaceChildren(); root = document.createElement('div'); document.body.append(root); });

test('writes a trusted user memory and opens it', async () => {
  const spy = mockBridge({ 'memory.write': { memory: { ...mem, id: '01NEW' }, nearMatches: [] } });
  const opened: string[] = [];
  renderCompose(root, { onSaved: (id) => opened.push(id) });
  (root.querySelector('select[name=kind]') as HTMLSelectElement).value = 'preference';
  type(root.querySelector('input[name=title]')!, 'Tabs not spaces');
  type(root.querySelector('textarea[name=body]')!, 'Indent with tabs in every project.');
  type(root.querySelector('input[name=tags]')!, 'style, editor');
  byText(root, 'button', 'Save memory')!.click();
  await flush(); await flush();
  expect(spy).toHaveBeenCalledWith('memory.write', {
    kind: 'preference', title: 'Tabs not spaces', body: 'Indent with tabs in every project.',
    tags: ['style', 'editor'], origin: 'user', trust: 'trusted'
  });
  expect(opened).toEqual(['01NEW']);
});

test('requires a title and body, and shows service errors', async () => {
  const spy = mockBridge({ 'memory.write': () => { throw Object.assign(new Error('looks like a secret (api key)'), { code: -32010 }); } });
  renderCompose(root, { onSaved: () => {} });
  byText(root, 'button', 'Save memory')!.click();
  await flush();
  expect(spy).not.toHaveBeenCalled();
  expect(root.textContent).toContain('Title and text are required');
  type(root.querySelector('input[name=title]')!, 't');
  type(root.querySelector('textarea[name=body]')!, 'b');
  byText(root, 'button', 'Save memory')!.click();
  await flush(); await flush();
  expect(root.querySelector('[role=alert]')!.textContent).toContain('looks like a secret');
});

test('warns about near matches after saving', async () => {
  mockBridge({ 'memory.write': { memory: { ...mem, id: '01NEW' }, nearMatches: [{ id: '01OLD', title: 'Use tabs', score: 0.8 }] } });
  renderCompose(root, { onSaved: () => {} });
  type(root.querySelector('input[name=title]')!, 'Tabs');
  type(root.querySelector('textarea[name=body]')!, 'tabs');
  byText(root, 'button', 'Save memory')!.click();
  await flush(); await flush();
  expect(root.textContent).toContain('Similar memory: Use tabs');
});

// Review 2026-12-22, item 18: the form allows what the service allows.
test('the title field allows the full title length', async () => {
  const { LIMITS } = await import('@hypersynapse/protocol/constants');
  mockBridge({});
  const root = document.createElement('div');
  document.body.append(root);
  await renderCompose(root, { onSaved: () => {} } as any);
  expect(root.querySelector('#c-title')!.getAttribute('maxlength')).toBe(String(LIMITS.titleMax));
});
