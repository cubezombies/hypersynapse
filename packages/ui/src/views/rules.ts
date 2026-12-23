import { api } from '../bridge.js';
import { el, clear, button, alertBox } from '../text.js';

export interface RulesOptions { onNavigate?: (id: string) => void }

/** Proposals awaiting the user's decision, and the active (binding) rules in priority order. */
export async function renderRules(container: HTMLElement, opts: RulesOptions = {}): Promise<void> {
  let active: Awaited<ReturnType<typeof api.listRules>>['items'];
  let proposed: typeof active;
  try {
    const [a, p] = await Promise.all([api.listRules({ status: 'active' }), api.listRules({ status: 'proposed' })]);
    active = a.items;
    proposed = p.items;
  } catch (error) {
    clear(container);
    container.append(alertBox(error));
    return;
  }

  const refresh = () => renderRules(container, opts);
  const status = el('div', { class: 'status', role: 'status', 'aria-live': 'polite' });
  const act = async (task: () => Promise<unknown>) => {
    try {
      await task();
      await refresh();
    } catch (error) {
      status.replaceChildren(alertBox(error));
    }
  };
  const nav = (id: string, label: string) => button(label, () => opts.onNavigate?.(id), 'link');

  const activeList = active.length
    ? el('ol', { class: 'rules' }, ...active.map((r) => el('li', {},
        el('div', { class: 'rule-title' }, nav(r.id, r.title), r.priority !== null ? el('span', { class: 'badge' }, `priority ${r.priority}`) : null),
        el('div', { class: 'body-text' }, r.body))))
    : el('p', { class: 'muted' }, 'No active rules.');

  const proposedList = proposed.length
    ? el('ul', { class: 'rules' }, ...proposed.map((r) => {
        const work = el('div', { class: 'work' });
        const reject = () => {
          const id = `reject-${r.id}`;
          const reason = el('input', { name: 'reject-reason', id, placeholder: 'optional' });
          const confirm = button('Confirm reject', () => {
            const why = reason.value.trim();
            void act(() => api.rejectRule(why ? { id: r.id, reason: why } : { id: r.id }));
          }, 'danger');
          work.replaceChildren(el('div', { class: 'stack' }, el('label', { for: id }, 'Why reject? (optional)'), reason, el('div', { class: 'actions' }, confirm)));
          reason.focus();
        };
        return el('li', {},
          el('div', { class: 'rule-title' }, nav(r.id, r.title), el('span', { class: 'badge' }, r.origin), r.heldBack ? el('span', { class: 'badge warn' }, 'built on something wrong') : null),
          el('div', { class: 'body-text' }, r.body),
          r.motivatedBy.length
            ? el('div', { class: 'motivated' }, el('span', { class: 'muted' }, 'Learned from: '), ...r.motivatedBy.map((m) => nav(m.id, m.title)))
            : null,
          el('div', { class: 'actions' }, button('Approve', () => void act(() => api.approveRule({ id: r.id })), 'primary'), button('Reject', reject)),
          work
        );
      }))
    : el('p', { class: 'muted' }, 'No proposals waiting.');

  clear(container);
  container.append(
    status,
    el('section', {}, el('h2', {}, `Proposed (${proposed.length})`),
      el('p', { class: 'muted' }, 'Rules the model suggested. They bind nothing until you approve them.'), proposedList),
    el('section', {}, el('h2', {}, `Active (${active.length})`),
      el('p', { class: 'muted' }, 'Always given to the model, in this order.'), activeList)
  );
}
