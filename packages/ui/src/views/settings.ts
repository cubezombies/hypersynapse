import type { ResultOf } from '@hypersynapse/protocol';
import { KINDS, PROTECTED_KINDS, PROTOCOL_VERSION } from '@hypersynapse/protocol/constants';
import { api } from '../bridge.js';
import { el, append, clear, button, alertBox, fmtDate } from '../text.js';
import { dayWords } from './repair.js';

type Item = ResultOf<'settings.get'>['items'][number];
type Values = Record<string, unknown>;

/** Kinds a sweep may take: protected kinds are never offered. */
const SWEEP_KINDS = KINDS.filter((k) => !(PROTECTED_KINDS as readonly string[]).includes(k));
const SOURCE_LABEL: Record<Item['source'], string> = { builtin: 'default', host: 'app default', user: 'your choice' };

const WEIGHTS = [['similarity', 'Similar meaning'], ['text', 'Same words'], ['confidence', 'Confidence'], ['recency', 'Recently updated']] as const;

const pad = (n: number) => String(n).padStart(2, '0');
/** The service's backup stamp (UTC, 14 digits), so the restore prompt can name the copy it will save. */
const stampNow = (d = new Date()) =>
  `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
const vaultNameOf = (file: string) => file.replace(/-before-restore-\d{14}\.db$/, '').replace(/-\d{14}\.db$/, '');
const size = (bytes: number) => (bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Housekeeping status, retention, deletion and backups for this vault. */
export async function renderSettings(container: HTMLElement, notice = ''): Promise<void> {
  let items: Item[];
  let status: ResultOf<'housekeeping.status'>;
  let backups: ResultOf<'backup.list'>['items'];
  let encrypted: boolean | undefined;
  let reflection: ResultOf<'reflection.status'> | null = null;
  let health: ResultOf<'health.status'> | null;
  try {
    const [s, h, b, info, checked] = await Promise.all([api.settings({}), api.housekeepingStatus({}), api.listBackups({}),
      api.hello({ clientProtocol: PROTOCOL_VERSION }).catch(() => null),
      api.healthStatus({}).catch(() => null)]); // a service older than 1.6 does not know it
    health = checked;
    items = s.items;
    status = h;
    backups = b.items;
    encrypted = info?.encrypted;
    // A service older than 1.5 does not know reflection.
    if (s.items.some((i) => i.key === 'reflection.enabled')) reflection = await api.reflectionStatus({}).catch(() => null);
  } catch (error) {
    clear(container);
    container.append(alertBox(error));
    return;
  }

  const refresh = (text = '') => renderSettings(container, text);
  const current = new Map(items.map((i) => [i.key, i]));
  const value = (key: string) => current.get(key)?.value;
  const message = el('div', { class: 'status', role: 'status', 'aria-live': 'polite' }, notice);
  const act = async (task: () => Promise<unknown>, after?: (r: any) => string) => {
    try {
      const r = await task();
      await refresh(after ? after(r) : '');
    } catch (error) {
      message.replaceChildren(alertBox(error));
    }
  };

  // ---- form fields: each reads its own value back for Save ----
  const readers: Array<() => [string, unknown]> = [];
  const source = (key: string) => el('span', { class: 'badge' }, SOURCE_LABEL[current.get(key)?.source ?? 'builtin']);
  const fieldId = (key: string) => `setting-${key.replace(/\./g, '-')}`;

  const checkbox = (key: string, label: string) => {
    const input = el('input', { type: 'checkbox', name: key, id: fieldId(key), checked: value(key) === true });
    readers.push(() => [key, input.checked]);
    return el('div', { class: 'setting' }, input, el('label', { for: fieldId(key) }, label), source(key));
  };
  const numberInput = (name: string, label: string, shown: unknown, min: number, max: number, step: number) => {
    const input = el('input', { type: 'number', name, id: fieldId(name), min, max, step, value: String(shown ?? ''), inputmode: step < 1 ? 'decimal' : 'numeric' });
    return { input, read: () => {
      // Empty would read as 0, which can mean "keep none".
      if (!input.value.trim()) { input.focus(); throw new Error(`${label} needs a number.`); }
      return Number(input.value);
    } };
  };
  const number = (key: string, label: string, min: number, max: number, step = 1) => {
    const { input, read } = numberInput(key, label, value(key), min, max, step);
    readers.push(() => [key, read()]);
    return el('div', { class: 'setting' }, el('label', { for: fieldId(key) }, label), input, source(key));
  };
  const kinds = (key: string, legend: string) => {
    const chosen = new Set((value(key) as string[] | undefined) ?? []);
    const boxes = SWEEP_KINDS.map((k) => {
      const id = `${fieldId(key)}-${k}`;
      const input = el('input', { type: 'checkbox', name: key, value: k, id, checked: chosen.has(k) });
      return { k, input, node: el('span', {}, input, el('label', { for: id }, k)) };
    });
    readers.push(() => [key, boxes.filter((b) => b.input.checked).map((b) => b.k).sort()]);
    return el('fieldset', { class: 'setting checks' }, el('legend', {}, legend), ...boxes.map((b) => b.node), source(key));
  };

  /** The four weights are one setting: changing one saves all. Only their proportions matter. */
  const weights = () => {
    const now = value('recall.weights') as Record<string, number>;
    const inputs = WEIGHTS.map(([part, label]) => ({ part, label, ...numberInput(`recall.weights.${part}`, label, now[part], 0, 1, 0.05) }));
    readers.push(() => ['recall.weights', Object.fromEntries(Object.keys(now).map((k) => [k, inputs.find((i) => i.part === k)?.read() ?? now[k]]))]);
    return el('fieldset', { class: 'setting checks' }, el('legend', {}, 'What makes a memory worth recalling (only the proportions matter)'),
      ...inputs.map((i) => el('span', {}, el('label', { for: i.input.id }, i.label), ' ', i.input)), source('recall.weights'));
  };

  const save = () => {
    const values: Values = {};
    try {
      for (const read of readers) {
        const [key, v] = read();
        if (JSON.stringify(v) !== JSON.stringify(Array.isArray(value(key)) ? [...(value(key) as string[])].sort() : value(key))) values[key] = v;
      }
    } catch (error) {
      message.replaceChildren(alertBox(error));
      return;
    }
    if (!Object.keys(values).length) { message.replaceChildren('Nothing to save.'); return; }
    void act(() => api.setSettings({ values } as never), () => 'Settings saved.');
  };

  // ---- deletion: its own switch, saved only after the user sees what it would delete ----
  const deletionOn = value('deletion.enabled') === true;
  const deletionSwitch = el('input', { type: 'checkbox', name: 'deletion.enabled', id: fieldId('deletion.enabled'), checked: deletionOn });
  const deletionConfirm = el('div', { class: 'work' });
  deletionSwitch.addEventListener('change', () => {
    if (!deletionSwitch.checked) {
      void act(() => api.setSettings({ values: { 'deletion.enabled': false } }), () => 'Deletion is off.');
      return;
    }
    deletionSwitch.checked = false;
    void api.previewDeletion({}).then(({ count }) => {
      const cancel = button('Cancel', () => { deletionConfirm.replaceChildren(); deletionSwitch.focus(); });
      const confirm = button('Turn on deletion', () => void act(() => api.setSettings({ values: { 'deletion.enabled': true } }), () => 'Deletion is on.'), 'danger');
      deletionConfirm.replaceChildren(el('div', { class: 'danger-zone', role: 'alertdialog', 'aria-label': 'Confirm deletion' },
        el('p', {}, `Turn on deletion? The next run would delete ${plural(count, 'memory', 'memories')}.`),
        el('div', { class: 'actions' }, confirm, cancel)));
      confirm.focus();
    }).catch((error) => message.replaceChildren(alertBox(error)));
  });

  // ---- housekeeping status ----
  const last = status.lastRun;
  const statusBlock = el('section', { 'aria-labelledby': 'hk-title' },
    el('h2', { id: 'hk-title' }, 'Housekeeping'),
    el('dl', { class: 'fields' },
      el('div', { class: 'field' }, el('dt', {}, 'Last run'), el('dd', {}, last ? fmtDate(last.at) : 'Not yet')),
      last ? el('div', { class: 'field' }, el('dt', {}, 'Result'), el('dd', {},
        `${plural(last.archived, 'archived', 'archived')}, ${plural(last.deleted, 'deleted', 'deleted')}, ${plural(last.compactedDays, 'day', 'days')} of recalls compacted`)) : null,
      el('div', { class: 'field' }, el('dt', {}, 'Next run'), el('dd', {}, status.nextRunAt ? fmtDate(status.nextRunAt) : 'On next start'))),
    ...status.warnings.map((w) => el('p', { class: 'alert', role: 'alert' }, w)),
    el('div', { class: 'actions' }, button('Run now', () => void act(() => api.runHousekeeping({}), () => 'Housekeeping finished.'), '')));

  // ---- the vault file ----
  const check = health?.lastCheck;
  const checkNow = button('Check now', () => {
    checkNow.disabled = true;
    message.textContent = 'Checking the vault…';
    void act(() => api.checkHealth({}), () => 'Check finished.').finally(() => { checkNow.disabled = false; });
  });
  const healthBlock = health ? el('section', { 'aria-labelledby': 'health-title' },
    el('h2', { id: 'health-title' }, 'Vault health'),
    el('p', {}, check ? `Last checked ${dayWords(new Date(check.at))}: ${check.ok ? 'healthy' : 'problems found'}` : 'Not checked yet. The vault is checked once a day.'),
    ...(check?.problems ?? []).slice(0, 5).map((p) => el('p', { class: 'alert' }, p)),
    el('div', { class: 'actions' }, checkNow)) : null;

  // ---- backups ----
  const restorePanel = el('div', { class: 'work' });
  const askRestore = (file: string) => {
    const saved = `${vaultNameOf(file)}-before-restore-${stampNow()}.db`;
    const cancel = button('Cancel', () => restorePanel.replaceChildren());
    const confirm = button('Restore this backup', () => void act(() => api.restoreBackup({ file }),
      (r: ResultOf<'backup.restore'>) => `Restored from ${r.restoredFrom}. The previous vault is saved as ${r.savedCurrentAs}.`), 'danger');
    restorePanel.replaceChildren(el('div', { class: 'danger-zone', role: 'alertdialog', 'aria-label': 'Confirm restore' },
      el('p', {}, `Restore this backup? The current vault is saved first as ${saved}.`),
      el('div', { class: 'actions' }, confirm, cancel)));
    confirm.focus();
  };
  const backupList = backups.length
    ? el('ul', { class: 'rows' }, ...backups.map((b) => el('li', { class: 'backup' },
        el('span', { class: 'mono' }, b.file),
        el('span', { class: 'badge' }, b.kind === 'before-restore' ? 'before restore' : 'scheduled'),
        health ? el('span', { class: `badge checked${b.checked ? ' ok' : ''}` }, b.checked ? 'checked' : 'not checked') : null,
        el('span', { class: 'muted' }, `${fmtDate(b.at)} · ${size(b.bytes)}`),
        button('Restore', () => askRestore(b.file), ''))))
    : el('p', { class: 'muted' }, 'No backups yet.');

  // A service older than 1.2 does not know these settings.
  const learning = current.has('recall.weights') ? el('section', { 'aria-labelledby': 'learn-title' },
    el('h2', { id: 'learn-title' }, 'Recall and learning'),
    el('h3', {}, 'Recall'),
    number('recall.tokenBudget', 'Tokens of memory per prompt, when the app does not say', 0, 200_000),
    number('recall.limit', 'Most memories per prompt', 1, 50),
    weights(),
    number('recall.recencyDays', 'Days for a memory to lose most of its freshness', 1, 3650),
    el('h3', {}, 'Feedback'),
    number('feedback.helpfulStep', 'Confidence gained when a memory helped', 0, 0.5, 0.05),
    number('feedback.unhelpfulStep', 'Confidence lost when it did not', 0, 0.5, 0.05),
    el('h3', {}, 'Lessons learned'),
    el('p', { class: 'muted' }, 'A lesson that keeps helping earns a place in its own section of the prompt. Lessons you confirm always have one.'),
    number('lessons.promoteAfter', 'Net helpful uses to earn a place', 1, 100),
    number('lessons.demoteAfterUnhelpful', 'Unhelpful uses in a row to lose it', 1, 100),
    number('lessons.promotePerDay', 'Most lessons promoted per day', 0, 100),
    number('lessons.reserved', 'Top lessons to include whatever the question', 0, 20),
    number('lessons.share', 'Largest share of the token budget for lessons (0.15 = 15%)', 0, 0.5, 0.05),
    el('h3', {}, 'Associations'),
    checkbox('associations.enabled', 'Let memories that help together bring each other back'),
    number('associations.step', 'How fast an association grows', 0.01, 1, 0.05),
    number('associations.spread', 'How strongly a recalled memory brings back its neighbours', 0, 1, 0.05),
    number('associations.spreadFrom', 'How many top memories may bring neighbours', 0, 20),
    number('associations.fadeDays', 'Days for an unused association to lose most of its strength', 1, 3650)) : null;

  const reflecting = current.has('reflection.enabled') ? el('section', { 'aria-labelledby': 'refl-title' },
    el('h2', { id: 'refl-title' }, 'Reflection'),
    el('p', { class: 'muted' }, 'While you are away, the app can look through its memories for lessons, connections and contradictions. Everything it finds is listed in Catch up, where you can undo it. A lesson or connection that nobody uses is put away again.'),
    el('p', {}, 'Memories are sent to the model this app uses.'),
    checkbox('reflection.enabled', 'Reflect while I am away'),
    number('reflection.perDay', 'Most questions to the model per day', 1, 100),
    reflection ? el('p', { class: 'muted' }, `${reflection.today} of ${reflection.perDay} today`) : null,
    number('reflection.idleMinutes', 'Minutes you must be away before it starts', 1, 240),
    number('reflection.keepDays', 'Days to keep a result nobody uses', 7, 365),
    // A service older than 1.7 does not know these.
    ...(current.has('proof.enabled') ? [
      checkbox('proof.enabled', 'Check whether lessons help'),
      el('p', { class: 'muted' }, 'The model is asked which past tasks a lesson is about. It is not told how they ended.'),
      number('proof.perDay', 'Most of these questions per day', 1, 200)] : [])) : null;

  const answers = current.has('answers.keepDays') ? el('section', { 'aria-labelledby': 'answers-title' },
    el('h2', { id: 'answers-title' }, 'Answers'),
    el('p', { class: 'muted' }, 'The vault remembers which memories an answer was given, so that you can look them up. It never keeps the question or the answer.'),
    number('answers.keepDays', 'Days to remember it (0 = not at all)', 0, 3650)) : null;

  clear(container);
  append(container,
    el('h2', {}, 'Settings'),
    message,
    // A service older than 1.3 does not say.
    encrypted === undefined ? null : el('p', { class: 'muted' }, encrypted
      ? 'This vault is encrypted. Without its key it cannot be opened.' : 'This vault is not encrypted.'),
    statusBlock,
    healthBlock,
    el('section', { 'aria-labelledby': 'ret-title' },
      el('h2', { id: 'ret-title' }, 'Retention'),
      el('p', { class: 'muted' }, 'Unused memories of these kinds are archived. Rules, preferences, lessons, goals and anything you wrote or confirmed are never touched.'),
      checkbox('retention.enabled', 'Archive memories nobody has used'),
      number('retention.archiveAfterDays', 'Archive after this many days unused', 1, 36500),
      kinds('retention.kinds', 'Kinds to archive'),
      number('events.compactRecallsAfterDays', 'Summarise recall events older than this many days (0 = never)', 0, 36500)),
    answers,
    learning,
    reflecting,
    el('section', { 'aria-labelledby': 'del-title' },
      el('h2', { id: 'del-title' }, 'Deletion'),
      el('div', { class: 'setting' }, deletionSwitch,
        el('label', { for: fieldId('deletion.enabled') }, 'Delete memories the retention policy archived after they stay unused'), source('deletion.enabled')),
      el('p', { class: 'alert' }, 'Deleted memories are gone from the vault. Backups keep them for about 4 weeks.'),
      deletionConfirm,
      number('deletion.afterDays', 'Delete after this many days archived and unused', 7, 36500),
      kinds('deletion.kinds', 'Kinds to delete')),
    el('section', { 'aria-labelledby': 'bk-title' },
      el('h2', { id: 'bk-title' }, 'Backups'),
      checkbox('backup.enabled', 'Back up this vault every day'),
      number('backup.keepDaily', 'Daily backups to keep', 0, 100),
      number('backup.keepWeekly', 'Weekly backups to keep', 0, 100),
      el('div', { class: 'actions' }, button('Back up now', () => void act(() => api.backupNow({}), (r: ResultOf<'backup.now'>) => `Saved ${r.file}.`), '')),
      backupList,
      restorePanel),
    el('div', { class: 'actions' }, button('Save settings', save, 'primary')));
}
