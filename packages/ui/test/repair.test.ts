// @vitest-environment jsdom
import { test, expect, beforeEach, vi } from 'vitest';
import { renderDetail } from '../src/views/detail.js';
import { createHealthNotes, repairCard } from '../src/views/repair.js';
import { renderSettings } from '../src/views/settings.js';
import { renderTimeline } from '../src/views/timeline.js';
import { byText, flush, mem, mockBridge } from './fixtures.js';

const today = new Date(); today.setHours(14, 2, 0, 0);
const summary = (over: any = {}) => ({
  id: 'R1', at: today.toISOString(), kept: 1204, lost: 0, lostAtLeast: false, fromBackup: [], fromBackupCount: 0, maybeDeleted: [], maybeDeletedCount: 0,
  backup: null, damagedFile: 'vault-20261223140200.db', dismissed: false, ...over
});
const card = (over: any = {}, o: any = {}) => {
  const does = { open: vi.fn(), dismiss: vi.fn(async () => {}) };
  const node = repairCard(summary(over), { folder: '/data/damaged', readOnly: false, ...does, ...o });
  document.body.replaceChildren(node);
  return { node, ...does, press: (label: string) => byText(node, 'button', label)!.click() };
};
beforeEach(() => document.body.replaceChildren());

test('what was kept and what was lost, in words', () => {
  const says = (over: any) => card(over).node.textContent!;
  expect(says({})).toContain('Repaired today at 14:02');
  expect(says({ lost: 2 })).toContain('1,204 memories kept. 2 could not be recovered.');
  expect(says({ kept: 1, lost: 1 })).toContain('1 memory kept. 1 could not be recovered.');
  expect(says({ lost: 2, lostAtLeast: true })).toContain('At least 2 could not be recovered.');
  expect(says({})).toContain('Nothing was lost.');
  expect(says({ lostAtLeast: true })).toContain('No losses found, but some of the file could not be read.');
  expect(says({ at: new Date(today.getTime() - 86_400_000).toISOString() })).toContain('Repaired yesterday at 14:02');
  expect(says({ at: new Date(2020, 11, 22, 9, 5).toISOString() })).toMatch(/Repaired on .*2020 at 09:05/);
});

test('memories from the backup, and ones that may have been deleted, can be shown', () => {
  const many = card({ fromBackup: ['a', 'b', 'c'], fromBackupCount: 3, maybeDeleted: ['d', 'e'], maybeDeletedCount: 4, backup: 'vault-20261222120000.db' });
  expect(many.node.textContent).toMatch(/3 came from the backup of .*22.*, so later changes to them may be missing\./);
  expect(many.node.textContent).toContain('4 memories may be ones you had deleted. Look through them.');
  const [first, second] = [...many.node.querySelectorAll('button')].filter((b) => b.textContent === 'Show them');
  first.click(); second.click();
  expect(many.open.mock.calls).toEqual([[['a', 'b', 'c'], 3], [['d', 'e'], 4]]);
  expect(first.getAttribute('aria-label')).not.toBe(second.getAttribute('aria-label'));
  const one = card({ fromBackup: ['a'], fromBackupCount: 1, maybeDeleted: ['d'], maybeDeletedCount: 1, backup: 'vault-20261222120000.db' }).node.textContent!;
  expect(one).toContain('so later changes to it may be missing.');
  expect(one).toContain('1 memory may be one you had deleted. Look at it.');
  expect(byText(card().node, 'button', 'Show them')).toBeNull();
});

test('the damaged file is named with its folder, and can be deleted', async () => {
  const c = card();
  expect(c.node.textContent).not.toContain('/data/damaged');
  c.press('Show the damaged file');
  expect(c.node.textContent).toContain('/data/damaged/vault-20261223140200.db');
  expect(c.node.textContent).toContain('It holds your memories. It is removed after 90 days, or you can delete it now.');
  expect(byText(c.node, 'button', 'Show the damaged file')!.getAttribute('aria-expanded')).toBe('true');
  c.press('Delete it and dismiss');
  expect(c.dismiss).toHaveBeenCalledWith(true);
  expect(card({}, { folder: 'C:\\data\\damaged' }).node.querySelectorAll('button')).toHaveLength(2);
  expect(byText(card({ damagedFile: null }).node, 'button', 'Show the damaged file')).toBeNull();
});

test('dismiss calls its function, says what went wrong, and is not offered in a read-only vault', async () => {
  const c = card();
  c.press('Dismiss');
  expect(c.dismiss).toHaveBeenCalledWith(false);
  const failing = card({}, { dismiss: async () => { throw new Error('busy'); } });
  failing.press('Dismiss');
  await flush();
  expect(failing.node.querySelector('[role=alert]')!.textContent).toContain('busy');
  expect(byText(card({}, { readOnly: true }).node, 'button', 'Dismiss')).toBeNull();
});

test('the card is a named region', () => {
  const { node } = card();
  expect(node.getAttribute('role') ?? node.tagName).toBe('SECTION');
  expect(document.getElementById(node.getAttribute('aria-labelledby')!)!.textContent).toBe('Repaired today at 14:02');
});

const health = (over: any = {}) => ({ lastCheck: null, damaged: [], repairs: [], damagedFolder: '/data/damaged', blocked: null, notRepaired: null, ...over });
async function notes(state: any, over: any = {}) {
  const spy = mockBridge({ 'health.status': () => structuredClone(state), 'health.dismiss': () => { state.repairs[0].dismissed = true; return { ok: true }; } });
  const n = createHealthNotes({ readOnly: false, open: vi.fn(), ...over });
  document.body.replaceChildren(n.element);
  expect(await n.refresh()).toBe(state.repairs.some((r: any) => !r.dismissed) || state.damaged.length || state.blocked || state.notRepaired ? 1 : 0);
  return { ...n, spy, state };
}

test('only repairs that were not dismissed are shown, and dismissing takes one away', async () => {
  const n = await notes(health({ repairs: [summary({ id: 'R2' }), summary({ id: 'R1', dismissed: true })] }));
  expect(n.element.querySelectorAll('section')).toHaveLength(1);
  const before = n.element.firstElementChild;
  await n.refresh();
  expect(n.element.firstElementChild).toBe(before); // nothing changed, so what has the focus stays
  byText(n.element, 'button', 'Dismiss')!.click();
  await flush(); await flush();
  expect(n.spy).toHaveBeenCalledWith('health.dismiss', { id: 'R2' });
  expect(n.element.children).toHaveLength(0);
});

test('a vault that keeps getting damaged says so', async () => {
  const n = await notes(health({ blocked: 'repeated_damage' }));
  expect(n.element.textContent).toContain('This vault was damaged again after two repairs in a week. The disk may be failing. Copy the vault folder to another disk. Until then the vault is read-only.');
});

test('a repair that did not work is told, with the reason', async () => {
  const n = await notes(health({ notRepaired: { at: '2026-06-10T12:00:00.000Z', message: 'the vault is damaged, and repairing it needs 900 bytes of free space' } }));
  expect(n.element.textContent).toContain('It could not be repaired: the vault is damaged, and repairing it needs 900 bytes of free space.');
  expect(n.element.textContent).toContain('Until it works there are no new backups.');
});

test('memories with damaged text are counted and can be shown', async () => {
  const open = vi.fn();
  const n = await notes(health({ damaged: ['a', 'b'] }), { open });
  expect(n.element.textContent).toContain('The text of 2 memories is damaged, so the app doesn’t use them.');
  byText(n.element, 'button', 'Show them')!.click();
  expect(open).toHaveBeenCalledWith(['a', 'b'], 2);
  expect((await notes(health({ damaged: ['a'] }))).element.textContent).toContain('The text of 1 memory is damaged, so the app doesn’t use it.');
});

test('a service that cannot say leaves the panel as it is', async () => {
  mockBridge({});
  const n = createHealthNotes({ readOnly: false, open() {} });
  expect(await n.refresh()).toBe(0);
  expect(n.element.textContent).toBe('');
});

test('a memory with damaged text says so, and its text is only ever text', async () => {
  mockBridge({ 'memory.get': { ...mem, body: '<img src=x onerror=alert(1)>', damaged: true }, 'memory.history': { items: [] }, 'links.list': { items: [] } });
  const root = document.createElement('div');
  await renderDetail(root, mem.id);
  expect(root.textContent).toContain('The text of this memory is damaged, so the app doesn’t use it. Edit it to put it right.');
  expect(root.querySelector('img')).toBeNull();
});

test('a repair has its line in the timeline', async () => {
  mockBridge({ 'events.list': { items: [{ id: 'e', at: today.toISOString(), type: 'repaired', memoryId: null, data: { id: 'R1' } }], nextCursor: null }, 'memory.list': { items: [], nextCursor: null } });
  const root = document.createElement('div');
  await renderTimeline(root, { onOpenMemory() {} });
  expect(root.textContent).toContain('The vault was damaged and has been repaired');
});

test('settings show the last check, run one, and say which backups were checked', async () => {
  let state: any = health();
  const backup = (file: string, checked: boolean | null) => ({ file, kind: 'scheduled', at: today.toISOString(), bytes: 2048, checked });
  mockBridge({
    'settings.get': { items: [{ key: 'backup.enabled', value: true, source: 'builtin' }] }, 'housekeeping.status': { lastRun: null, nextRunAt: null, warnings: [] },
    'backup.list': { items: [backup('vy-1.db', true), backup('vy-2.db', false), backup('vy-3.db', null)] },
    'health.status': () => structuredClone(state), 'health.check': () => (state = health({ lastCheck: { at: new Date().toISOString(), ok: true, problems: [] } })).lastCheck
  });
  const root = document.createElement('div');
  document.body.append(root);
  await renderSettings(root);
  expect(root.textContent).toContain('Not checked yet');
  expect([...root.querySelectorAll('.backup')].map((r) => r.querySelector('.checked')!.textContent)).toEqual(['checked', 'not checked', 'not checked']);
  byText(root, 'button', 'Check now')!.click();
  await flush(); await flush(); await flush();
  expect(root.textContent).toContain('Last checked today: healthy');
  state = health({ lastCheck: { at: new Date().toISOString(), ok: false, problems: ['row 7 missing'] } });
  await renderSettings(root);
  expect(root.textContent).toContain('Last checked today: problems found');
  expect(root.textContent).toContain('row 7 missing');
});
