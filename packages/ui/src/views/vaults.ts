import type { Vault } from '../bridge.js';
import { el, button, alertBox } from '../text.js';

type Host = NonNullable<Window['vaultHost']>;

/** Choosing among the host's vaults, and what can be said about the one that is open. */
export async function mountVaults(host: Host, { leave, again }: { leave(): void; again(): Promise<void> }) {
  let current: string;
  let items: Vault[];
  try { ({ current, items } = await host('vaults', {})); } catch (error) {
    return { switcher: alertBox(error), settings: null, leftOut: false, page: null };
  }
  const here = items.find((v) => v.id === current);
  const status = el('div', { role: 'status', 'aria-live': 'polite' });
  const select = el('select', { id: 'vault-choice' }, ...items.map((v) => el('option', { value: v.id, selected: v.id === current }, v.leftOut ? `${v.name} (left out)` : v.name)));
  const act = async (task: () => Promise<unknown>) => {
    leave();
    document.body.inert = true; // nothing said meanwhile may land in the other vault
    try { await task(); await again(); } catch (error) { select.value = current; status.replaceChildren(alertBox(error)); } finally { document.body.inert = false; }
  };

  select.addEventListener('change', () => void act(() => host('choose', { id: select.value })));
  const switcher = el('div', { class: 'vaults' }, el('label', { for: 'vault-choice' }, 'Project'), select, status);

  const page = here?.leftOut ? el('div', { class: 'stack' },
    el('h2', {}, `${here.name} is left out`),
    el('p', {}, 'Nothing of this project is read or stored. What was stored before is still there and is used again when you take it back in.'),
    el('div', { class: 'actions' }, button('Take it back in', () => void act(() => host('change', { id: current, leftOut: false })), 'primary'))) : null;

  let settings: HTMLElement | null = null;
  if (here && !here.fixed) {
    const name = el('input', { id: 'vault-name', value: here.name, maxlength: 200, autocomplete: 'off' });
    settings = el('section', { class: 'stack' },
      el('h2', {}, 'This project'),
      el('form', { class: 'stack', onsubmit: ((e: Event) => { e.preventDefault(); if (name.value.trim()) void act(() => host('change', { id: current, name: name.value.trim() })); }) as EventListener },
        el('label', { for: 'vault-name' }, 'Name'), name,
        el('div', { class: 'actions' }, el('button', { type: 'submit' }, 'Rename'))),
      el('p', { class: 'muted' }, 'Leave a project out and nothing of it is read or stored any more. What is stored already stays.'),
      el('div', { class: 'actions' }, button('Leave this project out', () => void act(() => host('change', { id: current, leftOut: true })))));
  }
  return { switcher, settings, leftOut: !!here?.leftOut, page };
}
