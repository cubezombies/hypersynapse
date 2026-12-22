import { el } from '../text.js';

export interface Label { index: number; title: string; colour: string }
export interface Labels {
  element: HTMLElement;
  /** Which names to show, most important first. */
  set(labels: Label[]): void;
  /** Put each name beside its dot; a name that would cover another, or whose dot is not in the picture, hides. */
  place(w: number, h: number, at: (index: number) => { x: number; y: number; visible: boolean }): void;
}

const GAP = 14;
const HEIGHT = 24;

export function createLabels(onClick: (index: number) => void): Labels {
  // The same memories are in the list beside the picture, so the keyboard and screen readers skip these.
  const element = el('div', { class: 'brain-labels', 'aria-hidden': 'true' });
  let shown: Array<{ index: number; node: HTMLElement; width: number }> = [];
  let key = '';
  return {
    element,
    set(labels) {
      const next = labels.map((l) => `${l.index}:${l.title}:${l.colour}`).join('\n');
      if (next === key) return;
      key = next;
      element.replaceChildren();
      shown = labels.map((l) => {
        const node = el('button', { type: 'button', class: 'brain-label', tabindex: -1, dir: 'auto' }, l.title);
        node.style.borderColor = l.colour;
        node.addEventListener('click', () => onClick(l.index));
        element.append(node);
        return { index: l.index, node, width: 0 };
      });
      for (const s of shown) s.width = s.node.offsetWidth;
    },
    place(w, h, at) {
      const taken: Array<[number, number, number]> = [];
      for (const s of shown) {
        const p = at(s.index);
        const x = p.x + GAP + s.width > w ? p.x - GAP - s.width : p.x + GAP;
        const y = p.y - HEIGHT / 2;
        const free = p.visible && x >= 0 && y >= 0 && y + HEIGHT <= h && !taken.some(([tx, ty, tw]) => Math.abs(ty - y) < HEIGHT + 4 && x < tx + tw + 6 && tx < x + s.width + 6);
        s.node.style.visibility = free ? 'visible' : 'hidden';
        if (!free) continue;
        taken.push([x, y, s.width]);
        s.node.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
      }
    }
  };
}
