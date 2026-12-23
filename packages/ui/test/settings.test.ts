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

// ---- recall and learning ----

const learning = {
  'recall.tokenBudget': 2000, 'recall.limit': 20, 'recall.weights': { similarity: 0.5, text: 0.3, confidence: 0.1, recency: 0.1 }, 'recall.recencyDays': 90,
  'feedback.helpfulStep': 0.05, 'feedback.unhelpfulStep': 0.1,
  'lessons.promoteAfter': 3, 'lessons.demoteAfterUnhelpful': 2, 'lessons.promotePerDay': 5, 'lessons.reserved': 3, 'lessons.share': 0.15,
  'associations.enabled': true, 'associations.step': 0.2, 'associations.spread': 0.3, 'associations.spreadFrom': 5, 'associations.fadeDays': 60
};
const withLearning = (over: Record<string, unknown> = {}) => table({
  'settings.get': settings(Object.fromEntries(Object.entries(learning).map(([k, value]) => [k, { value, source: k === 'lessons.reserved' ? 'host' : 'builtin' }]))),
  ...over
});

test('recall and learning settings show and save', async () => {
  const spy = mockBridge(withLearning());
  await renderSettings(root);
  expect([...root.querySelectorAll('h2')].map((h) => h.textContent)).toContain('Recall and learning');
  for (const key of Object.keys(learning).filter((k) => k !== 'recall.weights')) expect(field(key), key).not.toBeNull();
  expect(rowOf('lessons.reserved').textContent).toContain('app default');
  expect(field('recall.weights.text').value).toBe('0.3');
  // Every input has a visible label.
  for (const input of root.querySelectorAll('input')) expect(root.querySelector(`label[for="${input.id}"]`), input.name).not.toBeNull();

  byText(root, 'button', 'Save settings')!.click();
  await flush();
  expect(spy.mock.calls.some(([m]) => m === 'settings.set')).toBe(false);

  type(field('recall.weights.text'), '0.6');
  field('associations.enabled').click();
  byText(root, 'button', 'Save settings')!.click();
  await flush(); await flush();
  expect(spy).toHaveBeenCalledWith('settings.set', { values: {
    'recall.weights': { similarity: 0.5, text: 0.6, confidence: 0.1, recency: 0.1 }, 'associations.enabled': false
  } });
});

test('a service that does not know the learning settings gets no such section', async () => {
  mockBridge(table());
  await renderSettings(root);
  expect(root.textContent).not.toContain('Recall and learning');
});

test('a refused value shows the error and keeps what was typed', async () => {
  mockBridge(withLearning({ 'settings.set': () => { throw new Error('lessons.share must be at most 0.5'); } }));
  await renderSettings(root);
  type(field('lessons.share'), '0.9');
  byText(root, 'button', 'Save settings')!.click();
  await flush(); await flush();
  expect(root.querySelector('[role="alert"]')!.textContent).toContain('lessons.share must be at most 0.5');
  expect(field('lessons.share').value).toBe('0.9');
});

test('an emptied number is never saved as 0', async () => {
  const spy = mockBridge(withLearning());
  await renderSettings(root);
  type(field('backup.keepDaily'), '');
  byText(root, 'button', 'Save settings')!.click();
  await flush(); await flush();
  expect(spy.mock.calls.some(([m]) => m === 'settings.set')).toBe(false);
  expect(root.querySelector('[role="alert"]')!.textContent).toContain('Daily backups to keep needs a number.');
  expect(document.activeElement).toBe(field('backup.keepDaily'));
});

test('settings say whether the vault is encrypted', async () => {
  const YES = 'This vault is encrypted. Without its key it cannot be opened.';
  const NO = 'This vault is not encrypted.';
  const shown = async (over: Record<string, unknown>) => {
    mockBridge(table(over));
    await renderSettings(root);
    expect(root.textContent).toContain('Backups');
    return [YES, NO].filter((s) => root.textContent!.includes(s));
  };
  expect(await shown({ hello: { encrypted: true } })).toEqual([YES]);
  expect(await shown({ hello: { encrypted: false } })).toEqual([NO]);
  // A service from before 1.3.0 does not say, and a failing hello must not take the settings away.
  expect(await shown({ hello: { protocolVersion: '1.2.0' } })).toEqual([]);
  expect(await shown({})).toEqual([]);
});

test('how long answers are remembered, and never asked of an older service', async () => {
  const spy = mockBridge(table({ 'settings.get': settings({ 'answers.keepDays': { value: 90, source: 'builtin' } }) }));
  await renderSettings(root);
  expect(root.textContent).toContain('It never keeps the question or the answer.');
  expect([field('answers.keepDays').min, field('answers.keepDays').max, field('answers.keepDays').value]).toEqual(['0', '3650', '90']);
  type(field('answers.keepDays'), '0');
  byText(root, 'button', 'Save settings')!.click();
  await flush(); await flush();
  expect(spy).toHaveBeenCalledWith('settings.set', { values: { 'answers.keepDays': 0 } });
  mockBridge(table({ 'settings.get': settings({}) }));
  await renderSettings(root);
  expect(field('answers.keepDays')).toBeFalsy();
});

test('checking lessons: a switch and a limit, only where the service knows them', async () => {
  mockBridge(table({ 'settings.get': settings({ 'reflection.enabled': { value: true, source: 'builtin' }, 'proof.enabled': { value: true, source: 'builtin' }, 'proof.perDay': { value: 20, source: 'builtin' } }) }));
  await renderSettings(root);
  expect(field('proof.enabled').checked).toBe(true);
  expect([field('proof.perDay').min, field('proof.perDay').max, field('proof.perDay').value]).toEqual(['1', '200', '20']);
  mockBridge(table({ 'settings.get': settings({ 'reflection.enabled': { value: true, source: 'builtin' } }) }));
  await renderSettings(root);
  expect(field('proof.enabled')).toBeFalsy();
});

const REFLECTION = { 'reflection.enabled': { value: true, source: 'builtin' }, 'reflection.perDay': { value: 10, source: 'builtin' }, 'reflection.idleMinutes': { value: 10, source: 'host' }, 'reflection.keepDays': { value: 30, source: 'builtin' } };

test('reflection: a switch, three numbers with their ranges, and today', async () => {
  const spy = mockBridge(table({ 'settings.get': settings(REFLECTION), 'reflection.status': { enabled: true, running: false, today: 4, perDay: 10, sessionId: null } }));
  await renderSettings(root);
  expect(root.textContent).toContain('4 of 10 today');
  expect(root.textContent).toContain('Memories are sent to the model this app uses.');
  const range = (name: string) => [field(name).min, field(name).max];
  expect(range('reflection.perDay')).toEqual(['1', '100']);
  expect(range('reflection.idleMinutes')).toEqual(['1', '240']);
  expect(range('reflection.keepDays')).toEqual(['7', '365']);
  field('reflection.enabled').click();
  type(field('reflection.perDay'), '3');
  byText(root, 'button', 'Save settings')!.click();
  await flush(); await flush();
  expect(spy).toHaveBeenCalledWith('settings.set', { values: { 'reflection.enabled': false, 'reflection.perDay': 3 } });
});

test('a service without reflection has no such group and is not asked', async () => {
  const spy = mockBridge(table());
  await renderSettings(root);
  expect(root.textContent).not.toContain('Reflection');
  expect(spy.mock.calls.some(([m]) => m === 'reflection.status')).toBe(false);
});
