import { KINDS, LIMITS } from '@hypersynapse/protocol/constants';
import { api } from '../bridge.js';
import { el, append, button, alertBox } from '../text.js';

export interface ComposeOptions {
  onSaved(id: string): void;
}

/** A form for a memory the user writes themselves: stored as origin user, trusted (a user rule is active at once). */
export function renderCompose(container: HTMLElement, opts: ComposeOptions): void {
  const kind = el('select', { name: 'kind', id: 'c-kind' }, ...KINDS.map((k) => el('option', { value: k }, k)));
  kind.value = 'knowledge';
  const title = el('input', { name: 'title', id: 'c-title', maxlength: LIMITS.titleMax, autocomplete: 'off' });
  const body = el('textarea', { name: 'body', id: 'c-body', rows: 8 });
  const tags = el('input', { name: 'tags', id: 'c-tags', autocomplete: 'off', placeholder: 'comma, separated' });
  const status = el('div', { role: 'status' });
  let saving = false;

  const save = async () => {
    if (saving) return;
    status.replaceChildren();
    const t = title.value.trim();
    const b = body.value.trim();
    if (!t || !b) {
      status.replaceChildren(el('p', { class: 'alert', role: 'alert' }, 'Title and text are required.'));
      return;
    }
    const tagList = tags.value.split(',').map((x) => x.trim()).filter(Boolean);
    saving = true;
    try {
      const res = await api.write({
        kind: kind.value as (typeof KINDS)[number], title: t, body: b,
        ...(tagList.length ? { tags: tagList } : {}), origin: 'user', trust: 'trusted'
      });
      title.value = ''; body.value = ''; tags.value = '';
      status.replaceChildren(el('p', { class: 'muted' }, `Saved "${res.memory.title}".`),
        ...res.nearMatches.map((m) => el('p', { class: 'muted' }, `Similar memory: ${m.title}`)));
      opts.onSaved(res.memory.id);
    } catch (error) {
      status.replaceChildren(alertBox(error));
    } finally {
      saving = false;
    }
  };

  append(container,
    el('h2', {}, 'New memory'),
    el('p', { class: 'muted' }, 'Rules and preferences you write here apply to the model at once.'),
    el('div', { class: 'form' },
      el('label', { for: 'c-kind' }, 'Kind'), kind,
      el('label', { for: 'c-title' }, 'Title'), title,
      el('label', { for: 'c-body' }, 'Text'), body,
      el('label', { for: 'c-tags' }, 'Tags'), tags,
      button('Save memory', () => void save(), 'primary')),
    status);
}
