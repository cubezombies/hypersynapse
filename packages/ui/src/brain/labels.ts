import { el } from '../text.js';

export interface Label { index: number; title: string; colour: string }
export interface Labels {
  element: HTMLElement;
  /** Which names to show, most important first. */
  set(labels: Label[]): void;
  /**
   * Put each name beside its dot. A name takes clicks, so it goes on a side where it covers no other name and
   * none of the `clear` dots; with no such side, or when its dot is not in the picture, it hides.
   */
  place(w: number, h: number, at: (index: number) => { x: number; y: number; visible: boolean }, clear?: readonly number[]): void;
}

const GAP = 14;
const HEIGHT = 24;
/** Room left around a dot, so it can be clicked beside a name. */
const ROOM = 6;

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
    place(w, h, at, clear = []) {
      const dots = clear.map((index) => ({ index, ...at(index) })).filter((d) => d.visible);
      const taken: Array<[number, number, number]> = [];
      for (const s of shown) {
        const p = at(s.index);
        const middle = p.y - HEIGHT / 2;
        const sides: Array<[number, number]> = [[p.x + GAP, middle], [p.x - GAP - s.width, middle], [p.x - s.width / 2, p.y - GAP - HEIGHT], [p.x - s.width / 2, p.y + GAP]];
        const spot = p.visible ? sides.find(([x, y]) => x >= 0 && y >= 0 && x + s.width <= w && y + HEIGHT <= h
          && !taken.some(([tx, ty, tw]) => Math.abs(ty - y) < HEIGHT + 4 && x < tx + tw + 6 && tx < x + s.width + 6)
          && !dots.some((d) => d.index !== s.index && d.x > x - ROOM && d.x < x + s.width + ROOM && d.y > y - ROOM && d.y < y + HEIGHT + ROOM)) : undefined;
        s.node.style.visibility = spot ? 'visible' : 'hidden';
        if (!spot) continue;
        const [x, y] = spot;
        taken.push([x, y, s.width]);
        s.node.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
      }
    }
  };
}
