import { api } from '../bridge.js';
import { alertBox, button, el } from '../text.js';

/** What a memory being wrong meant for what was learned from it. */
export function heldWords(held: number, listed: number): string {
  if (!held && !listed) return 'Nothing was learned from this.';
  const confirmed = listed === 1 ? '1 that you confirmed stays in use' : `${listed.toLocaleString()} that you confirmed stay in use`;
  if (!held) return `${listed === 1 ? '1 thing was' : `${listed.toLocaleString()} things were`} learned from this. You confirmed ${listed === 1 ? 'it, so it stays' : 'them, so they stay'} in use. Catch up lists ${listed === 1 ? 'it' : 'them'}.`;
  const first = held === 1 ? '1 thing was learned from this. The app leaves it out until you have looked at it.' : `${held.toLocaleString()} things were learned from this. The app leaves them out until you have looked at them.`;
  return listed ? `${first} Another ${confirmed}. Catch up lists them all.` : `${first} Catch up lists ${held === 1 ? 'it' : 'them'}.`;
}

let forms = 0;

/**
 * "This is wrong": a button, and the place where its form and what came of it appear. `changed` is called after each
 * step that changed the vault; with `stays`, what came of it is shown here instead of by the caller.
 */
export function wrongControl(id: string, o: { changed(): void; stays?: boolean; label?: string }): { open: HTMLButtonElement; place: HTMLElement } {
  const place = el('div', { class: 'wrong' });
  const open = button('This is wrong', () => void ask());
  if (o.label) open.setAttribute('aria-label', o.label);

  /** Run one step with its buttons off; a failure is told beside them. */
  const step = (buttons: HTMLButtonElement[], error: HTMLElement, task: () => Promise<void>) => async () => {
    for (const b of buttons) b.disabled = true;
    error.replaceChildren();
    try { await task(); o.changed(); } catch (e) { error.replaceChildren(alertBox(e)); } finally { for (const b of buttons) b.disabled = false; }
  };
  const close = () => { place.replaceChildren(); open.hidden = false; open.focus(); };

  async function ask(): Promise<void> {
    let memory: Awaited<ReturnType<typeof api.get>>;
    open.disabled = true;
    try { memory = await api.get({ id }); } catch (e) { place.replaceChildren(alertBox(e)); return; } finally { open.disabled = false; }
    const n = forms += 1;
    const title = el('input', { id: `wrong-title-${n}`, value: memory.title, maxlength: 300, dir: 'auto' });
    const body = el('textarea', { id: `wrong-body-${n}`, rows: 6, dir: 'auto' });
    body.value = memory.body;
    const error = el('div', {});
    const buttons: HTMLButtonElement[] = [];
    const told = (r: { held: number; listed: number }) => {
      if (!o.stays) return;
      const undo = button('Undo', () => void step([undo], failed, async () => { await api.undoWrong({ id }); close(); })());
      const failed = el('div', {});
      place.replaceChildren(el('p', { role: 'status' }, heldWords(r.held, r.listed)), undo, failed);
      undo.focus({ preventScroll: true });
    };
    buttons.push(
      button('Correct it', () => void step(buttons, error, async () => told(await api.markWrong({ id, title: title.value, body: body.value })))(), 'primary'),
      ...(memory.status === 'archived' ? [] : [button('Archive it', () => void step(buttons, error, async () => told(await api.markWrong({ id, archive: true })))())]),
      button('Cancel', close));
    open.hidden = true;
    place.replaceChildren(el('form', { class: 'stack', onsubmit: ((e: Event) => e.preventDefault()) as EventListener },
      el('p', { class: 'muted' }, 'Put it right, or archive it. What the app learned from it is left out until you have looked at it.'),
      el('label', { for: title.id }, 'Title'), title, el('label', { for: body.id }, 'Text'), body, el('div', { class: 'actions' }, ...buttons), error));
    title.focus();
  }
  return { open, place };
}
