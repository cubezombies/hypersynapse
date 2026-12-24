import type { Memory } from '@hypersynapse/protocol';
import { api } from '../bridge.js';
import { mountProof } from './proof.js';
import { taskBlock } from './task.js';
import { heldWords, wrongControl } from './wrong.js';
import { el, clear, button, fmtDate, alertBox } from '../text.js';

export interface DetailOptions {
  onNavigate?: (id: string) => void;
  onDeleted?: () => void;
  onChanged?: (memory?: Memory) => void;
  /** Whether the service lets a memory be called wrong. */
  wrong?: boolean;
  /** Whether the service counts what a lesson changed. */
  proof?: boolean;
  /** Whether the service lets the user correct how a task went. */
  correct?: boolean;
}

type History = Awaited<ReturnType<typeof api.history>>['items'];
type Links = Awaited<ReturnType<typeof api.listLinks>>['items'];

const badge = (text: string, tone = '') => el('span', { class: `badge ${tone}`.trim() }, text);
const OUTCOME_TONE = { success: 'ok', partial: '', failure: 'warn' };
const field = (label: string, value: string) => el('div', { class: 'field' }, el('dt', {}, label), el('dd', {}, value));
const show = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

/** The full record for one memory, with edit, confirm, archive, restore, link removal and delete. */
export async function renderDetail(container: HTMLElement, memoryId: string, opts: DetailOptions = {}): Promise<void> {
  clear(container);
  container.append(el('p', { class: 'muted', 'aria-live': 'polite' }, 'Loading…'));

  let memory: Memory;
  let history: History;
  let links: Links;
  try {
    const [m, h, l] = await Promise.all([api.get({ id: memoryId }), api.history({ id: memoryId }), api.listLinks({ memoryId })]);
    memory = m;
    history = h.items;
    links = l.items;
  } catch (error) {
    clear(container);
    container.append(alertBox(error));
    return;
  }

  const rerender = () => renderDetail(container, memoryId, opts);
  const status = el('div', { class: 'status', role: 'status', 'aria-live': 'polite' });
  const work = el('div', { class: 'work' });

  const run = async (task: () => Promise<unknown>, after: () => void) => {
    status.replaceChildren();
    try {
      await task();
      after();
    } catch (error) {
      status.replaceChildren(alertBox(error));
    }
  };

  const edit = () => {
    const title = el('input', { name: 'title', id: 'edit-title', value: memory.title, maxlength: 300 });
    const body = el('textarea', { name: 'body', id: 'edit-body', rows: 8 });
    body.value = memory.body;
    const tags = el('input', { name: 'tags', id: 'edit-tags', value: memory.tags.join(', ') });
    const reason = el('input', { name: 'reason', id: 'edit-reason', required: true, 'aria-describedby': 'edit-reason-help' });
    const reasonError = el('p', { class: 'field-error', id: 'edit-reason-help' });
    const save = button('Save', () => {
      if (!reason.value.trim()) {
        reasonError.textContent = 'A reason is required, so the history says why this changed.';
        reason.focus();
        return;
      }
      void run(
        () => api.revise({
          id: memory.id,
          title: title.value,
          body: body.value,
          tags: tags.value.split(',').map((t) => t.trim()).filter(Boolean),
          reason: reason.value.trim(),
          actor: 'user'
        }).then((r) => opts.onChanged?.(r.memory)),
        rerender
      );
    }, 'primary');
    work.replaceChildren(el('form', { class: 'stack', onsubmit: ((e: Event) => e.preventDefault()) as EventListener },
      el('label', { for: 'edit-title' }, 'Title'), title,
      el('label', { for: 'edit-body' }, 'Body'), body,
      el('label', { for: 'edit-tags' }, 'Tags (comma separated)'), tags,
      el('label', { for: 'edit-reason' }, 'Reason for the change'), reason, reasonError,
      el('div', { class: 'actions' }, save, button('Cancel', () => work.replaceChildren()))
    ));
    title.focus();
  };

  const del = () => {
    const confirm = el('input', { name: 'confirm-title', id: 'confirm-title', autocomplete: 'off' });
    const err = el('p', { class: 'field-error' });
    const go = button('Delete permanently', () => {
      if (confirm.value !== memory.title) {
        err.textContent = 'The title does not match. Nothing was deleted.';
        return;
      }
      void run(() => api.delete({ id: memory.id }), () => {
        clear(container);
        container.append(el('p', { class: 'muted' }, 'Deleted. Only a content-free entry remains in the timeline.'));
        opts.onDeleted?.();
      });
    }, 'danger');
    work.replaceChildren(el('div', { class: 'stack danger-zone' },
      el('p', {}, 'This removes the memory, its history, links and vectors for good. Type its title to confirm:'),
      el('p', { class: 'mono' }, memory.title),
      el('label', { for: 'confirm-title' }, 'Title'), confirm, err,
      el('div', { class: 'actions' }, go, button('Cancel', () => work.replaceChildren()))
    ));
    confirm.focus();
  };

  const changed = () => { opts.onChanged?.(); void rerender(); };
  const wrong = opts.wrong && memory.status !== 'archived' ? wrongControl(memory.id, { changed }) : null;
  const { lesson, experience } = memory;
  const proven = !!lesson?.proven && memory.status === 'active';

  const actions = el('div', { class: 'actions' },
    button('Edit', edit),
    // A lesson the user confirmed is always proven, so there is nothing to demote.
    proven && memory.trust !== 'trusted' ? button('Demote', () => void run(() => api.demoteLesson({ id: memory.id }), rerender)) : null,
    memory.status === 'superseded' || memory.status === 'archived'
      ? button('Restore', () => void run(() => api.restore({ id: memory.id }), rerender)) : null,
    memory.trust === 'untrusted' && memory.kind !== 'rule'
      ? button('Confirm as trusted', () => void run(() => api.confirm({ id: memory.id }), rerender)) : null,
    wrong?.open ?? null,
    memory.status !== 'archived' ? button('Archive', () => void run(() => api.archive({ id: memory.id }), rerender)) : null,
    button('Delete', del, 'danger-quiet')
  );

  const linkList = links.length
    ? el('ul', { class: 'links' }, ...links.map((l) =>
        el('li', {},
          el('span', { class: 'muted' }, l.direction === 'out' ? `${l.type} →` : `← ${l.type}`), ' ',
          button(l.other.title, () => opts.onNavigate?.(l.other.id), 'link'), ' ',
          badge(l.other.kind), ' ',
          l.fromReflection ? badge('from reflection') : null, ' ',
          button('Remove link', () => void run(() => api.removeLink({ id: l.id }), rerender), 'danger-quiet'),
          l.reason ? el('p', { class: 'muted why', dir: 'auto' }, l.reason) : null)))
    : el('p', { class: 'muted' }, 'No links.');

  // What reflection made this memory from: its own links to where it came from.
  const why = memory.reflection;
  const sources = links.filter((l) => l.direction === 'out' && l.type === 'derived_from' && l.fromReflection);
  const reflected = why ? el('section', {},
    el('h3', {}, 'From reflection'),
    el('p', { class: 'why', dir: 'auto' }, why.reason),
    el('p', { class: 'muted' }, sources.length ? `Found on ${fmtDate(why.at)}, from:` : `Found on ${fmtDate(why.at)}. The memories it came from are gone.`),
    sources.length ? el('ul', { class: 'links' }, ...sources.map((l) => {
      const b = button(l.other.title, () => opts.onNavigate?.(l.other.id), 'link');
      b.setAttribute('dir', 'auto');
      return el('li', {}, b, ' ', badge(l.other.kind));
    })) : null) : null;

  const revisions = history.length
    ? el('ol', { class: 'revisions' }, ...history.map((r) =>
        el('li', {},
          el('div', { class: 'muted' }, `${fmtDate(r.at)} · ${r.actor}${r.reason ? ` · ${r.reason}` : ''}`),
          ...Object.entries(r.changes).map(([name, c]) =>
            el('div', { class: 'change' }, el('span', { class: 'mono' }, name), ': ', el('del', {}, show(c.from)), ' → ', el('ins', {}, show(c.to)))))))
    : el('p', { class: 'muted' }, 'No revisions.');

  const proof = opts.proof && memory.kind === 'lesson' && memory.status === 'active' ? el('div', {}) : null;
  if (proof) void mountProof(proof, memory.id, { open: (id) => opts.onNavigate?.(id), changed: () => opts.onChanged?.() });

  clear(container);
  container.append(
    el('header', { class: 'detail-head' },
      el('h2', {}, memory.title),
      el('div', { class: 'badges' },
        badge(memory.kind),
        badge(memory.status, `status-${memory.status}`),
        badge(memory.trust, memory.trust === 'untrusted' ? 'warn' : 'ok'),
        proven ? badge('proven lesson', 'ok') : null,
        memory.fromReflection ? badge('From reflection') : null,
        experience ? badge(experience.outcome, OUTCOME_TONE[experience.outcome]) : null)),
    actions,
    ...(wrong ? [wrong.place] : []),
    status,
    work,
    el('dl', { class: 'fields' },
      field('Confidence', memory.confidence.toFixed(2)),
      field('Origin', memory.origin),
      field('Created', fmtDate(memory.createdAt)),
      field('Updated', fmtDate(memory.updatedAt)),
      field('Tags', memory.tags.length ? memory.tags.join(', ') : '—'),
      field('Usage', `Recalled ${memory.recallCount} · helpful ${memory.helpfulCount} · unhelpful ${memory.unhelpfulCount} · last ${fmtDate(memory.lastRecalledAt)}`),
      lesson ? field('Lesson', `Net helpful: ${lesson.net} · reinforced ${lesson.reinforced} ${lesson.reinforced === 1 ? 'time' : 'times'}`) : null),
    memory.wrong ? el('div', { class: 'banner' }, el('p', {}, `You said on ${fmtDate(memory.wrong.at)} that this was wrong. ${heldWords(memory.wrong.held, memory.wrong.listed)}`),
      button('Undo', () => void run(() => api.undoWrong({ id: memory.id }), changed))) : '',
    memory.heldBack ? el('div', { class: 'banner' }, el('p', {}, 'This was learned from something wrong. The app leaves it out until you have looked at it.'),
      button('Keep', () => void run(() => api.resolveWrong({ id: memory.id, keep: true }), changed))) : '',
    memory.damaged ? el('p', { class: 'banner' }, 'The text of this memory is damaged, so the app doesn’t use it. Edit it to put it right.') : '',
    el('section', {}, el('h3', {}, 'Body'), el('div', { class: 'body-text' }, memory.body)),
    ...(experience && opts.correct ? [taskBlock(memory.id, experience, changed)] : []),
    ...(proof ? [proof] : []),
    ...(reflected ? [reflected] : []),
    el('section', {}, el('h3', {}, 'Links'), linkList),
    el('section', {}, el('h3', {}, 'Revisions'), revisions)
  );
}
