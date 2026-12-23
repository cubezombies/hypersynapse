// @vitest-environment jsdom
import { test, expect, beforeEach } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { renderRules } from '../src/views/rules.js';
import { boot } from '../src/main.js';
import { mem, mockBridge, flush, byText, type } from './fixtures.js';

let root: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  root = document.createElement('div');
  document.body.append(root);
});

const active = { ...mem, id: 'R1', kind: 'rule', title: 'Never push to main', priority: 1, motivatedBy: [] };
const proposed = { ...mem, id: 'R2', kind: 'rule', title: 'Run tests first', status: 'proposed', origin: 'model', motivatedBy: [{ id: 'L1', title: 'Broke the build', kind: 'lesson' }] };

function rulesBridge(extra: Record<string, unknown> = {}) {
  let approved = false;
  return mockBridge({
    'rules.list': (p: any) => ({
      items: p.status === 'active' ? (approved ? [active, { ...proposed, status: 'active' }] : [active]) : (approved ? [] : [proposed])
    }),
    'rules.approve': () => { approved = true; return { memory: { ...proposed, status: 'active' } }; },
    ...extra
  });
}

test('shows active and proposed lists with motivation', async () => {
  rulesBridge();
  const nav: string[] = [];
  await renderRules(root, { onNavigate: (id) => nav.push(id) });
  expect(root.textContent).toContain('Never push to main');
  expect(root.textContent).toContain('Run tests first');
  byText(root, 'button', 'Broke the build')!.click();
  expect(nav).toEqual(['L1']);
});

test('approve calls rules.approve and refreshes', async () => {
  const spy = rulesBridge();
  await renderRules(root);
  byText(root, 'button', 'Approve')!.click();
  await flush(); await flush();
  expect(spy.mock.calls.find(([m]) => m === 'rules.approve')![1]).toEqual({ id: 'R2' });
  expect(spy.mock.calls.filter(([m]) => m === 'rules.list').length).toBeGreaterThanOrEqual(4);
  expect(byText(root, 'button', 'Approve')).toBeNull();
});

test('reject asks for an optional reason', async () => {
  const spy = rulesBridge({ 'rules.reject': { memory: { ...proposed, status: 'archived' } } });
  await renderRules(root);
  byText(root, 'button', 'Reject')!.click();
  type(root.querySelector<HTMLInputElement>('input[name="reject-reason"]')!, 'too strict');
  byText(root, 'button', 'Confirm reject')!.click();
  await flush();
  expect(spy.mock.calls.find(([m]) => m === 'rules.reject')![1]).toEqual({ id: 'R2', reason: 'too strict' });
});

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? tsFiles(p) : p.endsWith('.ts') ? [p] : [];
  });
}

test('no innerHTML in ui source', () => {
  const files = tsFiles(resolve(import.meta.dirname, '..', 'src'));
  expect(files.length).toBeGreaterThan(3);
  for (const f of files) expect(readFileSync(f, 'utf8')).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});

test('index.html carries the strict CSP', () => {
  const html = readFileSync(resolve(import.meta.dirname, '..', 'index.html'), 'utf8');
  expect(html).toContain("default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
});

test('missing bridge shows the host message', async () => {
  delete (window as any).vaultCall;
  await boot();
  expect(document.body.textContent).toContain('must be opened by an app with a HyperSynapse');
});
