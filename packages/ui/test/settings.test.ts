// @vitest-environment jsdom
import { test, expect, beforeEach } from 'vitest';
import { renderSettings } from '../src/views/settings.js';
import { mockBridge, flush, byText, type } from './fixtures.js';

let root: HTMLElement;
beforeEach(() => { document.body.replaceChildren(); root = document.createElement('div'); document.body.append(root); });

const settings = (over: Record<string, { value: unknown; source: string }> = {}) => ({
  items: Object.entries({
    'retention.enabled': { value: true, source: 'builtin' },
    'retention.kinds': { value: ['episode', 'source'], source: 'builtin' },
    'retention.archiveAfterDays': { value: 30, source: 'host' },
    'deletion.enabled': { value: false, source: 'builtin' },
    'deletion.afterDays': { value: 180, source: 'builtin' },
    'deletion.kinds': { value: ['episode', 'source'], source: 'builtin' },
    'events.compactRecallsAfterDays': { value: 30, source: 'builtin' },
    'backup.enabled': { value: true, source: 'builtin' },
    'backup.keepDaily': { value: 5, source: 'user' },
    'backup.keepWeekly': { value: 4, source: 'builtin' },
    ...over
  }).map(([key, v]) => ({ key, ...v }))
});
const lastRun = { at: '2026-12-20T03:00:00.000Z', skipped: false, backup: { file: 'vy-20261220030000.db' }, archived: 12, deleted: 0, compactedDays: 2, warnings: [] as string[] };
const table = (over: Record<string, unknown> = {}) => ({
  'settings.get': settings(),
  'housekeeping.status': { lastRun, nextRunAt: '2026-12-21T03:00:00.000Z', warnings: [] },
  'backup.list': { items: [{ file: 'vy-20261220030000.db', kind: 'scheduled', at: '2026-12-20T03:00:00.000Z', bytes: 2048 }] },
  'settings.set': (p: unknown) => ({ ...settings(), echo: p }),
  ...over
});
const field = (name: string) => root.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
const rowOf = (name: string) => field(name).closest('.setting')!;

test('each setting shows its value and source, and saving calls settings.set', async () => {
  const spy = mockBridge(table());
  await renderSettings(root);
  expect(field('retention.archiveAfterDays').value).toBe('30');
  expect(rowOf('retention.archiveAfterDays').textContent).toContain('app default');
  expect(rowOf('backup.keepDaily').textContent).toContain('your choice');
  expect(rowOf('backup.keepWeekly').textContent).toContain('default');
  expect(root.querySelector<HTMLInputElement>('[name="retention.kinds"][value="episode"]')!.checked).toBe(true);
  expect(root.querySelector<HTMLInputElement>('[name="retention.kinds"][value="knowledge"]')!.checked).toBe(false);
  // Protected kinds are never offered.
  expect(root.querySelector('[name="retention.kinds"][value="lesson"]')).toBeNull();

  type(field('retention.archiveAfterDays'), '45');
  root.querySelector<HTMLInputElement>('[name="retention.kinds"][value="knowledge"]')!.click();
  byText(root, 'button', 'Save settings')!.click();
  await flush(); await flush();
  expect(spy).toHaveBeenCalledWith('settings.set', { values: { 'retention.archiveAfterDays': 45, 'retention.kinds': ['episode', 'knowledge', 'source'] } });
});

test('turning deletion on shows the preview count and only saves after confirm', async () => {
  const spy = mockBridge(table({ 'housekeeping.previewDeletion': { count: 7 } }));
  await renderSettings(root);
  expect(root.textContent).toContain('Delete memories the retention policy archived after they stay unused');
  expect(root.textContent).toContain('Deleted memories are gone from the vault. Backups keep them for about 4 weeks.');
  field('deletion.enabled').click();
  await flush(); await flush();
  expect(root.textContent).toContain('Turn on deletion? The next run would delete 7 memories.');
  expect(field('deletion.enabled').checked).toBe(false);
  expect(spy.mock.calls.some(([m]) => m === 'settings.set')).toBe(false);

  byText(root, 'button', 'Cancel')!.click();
  expect(root.textContent).not.toContain('Turn on deletion?');
  field('deletion.enabled').click();
  await flush(); await flush();
  byText(root, 'button', 'Turn on deletion')!.click();
  await flush(); await flush();
  expect(spy).toHaveBeenCalledWith('settings.set', { values: { 'deletion.enabled': true } });
});

test('Run now, Back up now and Restore call their methods; Restore confirms first', async () => {
  const spy = mockBridge(table({
    'housekeeping.run': lastRun,
    'backup.now': { file: 'vy-20261222100000.db', bytes: 4096 },
    'backup.restore': { restoredFrom: 'vy-20261220030000.db', savedCurrentAs: 'vy-before-restore-20261222100000.db' }
  }));
  await renderSettings(root);
  byText(root, 'button', 'Run now')!.click();
  await flush(); await flush();
  expect(spy).toHaveBeenCalledWith('housekeeping.run', {});
  byText(root, 'button', 'Back up now')!.click();
  await flush(); await flush();
  expect(spy).toHaveBeenCalledWith('backup.now', {});

  byText(root, 'button', 'Restore')!.click();
  expect(root.textContent).toMatch(/Restore this backup\? The current vault is saved first as vy-before-restore-\d{14}\.db\./);
  expect(spy.mock.calls.some(([m]) => m === 'backup.restore')).toBe(false);
  byText(root, 'button', 'Restore this backup')!.click();
  await flush(); await flush();
  expect(spy).toHaveBeenCalledWith('backup.restore', { file: 'vy-20261220030000.db' });
});

test('a housekeeping warning is shown as an alert', async () => {
  mockBridge(table({ 'housekeeping.status': { lastRun: { ...lastRun, warnings: ['backup: the backup could not be written: EACCES'] }, nextRunAt: null, warnings: ['backup: the backup could not be written: EACCES'] } }));
  await renderSettings(root);
  const alerts = [...root.querySelectorAll('[role="alert"]')].map((a) => a.textContent);
  expect(alerts).toContain('backup: the backup could not be written: EACCES');
});

test('setting values are rendered as text', async () => {
  mockBridge(table({
    'housekeeping.status': { lastRun: null, nextRunAt: null, warnings: ['<img src=x onerror="alert(1)">'] },
    'backup.list': { items: [{ file: '<b>evil</b>.db', kind: 'scheduled', at: '2026-12-20T03:00:00.000Z', bytes: 1 }] }
  }));
  await renderSettings(root);
  expect(root.querySelector('img')).toBeNull();
  expect(root.querySelector('b')).toBeNull();
  expect(root.textContent).toContain('<img src=x onerror="alert(1)">');
  expect(root.textContent).toContain('<b>evil</b>.db');
});
