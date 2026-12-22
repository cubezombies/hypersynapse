// @vitest-environment jsdom
import { test, expect, beforeEach, afterEach, vi } from 'vitest';
import { createLabels } from '../src/brain/labels.js';

const W = 800, H = 600;
beforeEach(() => { vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(100); });
afterEach(() => { vi.restoreAllMocks(); });

type P = { x: number; y: number };
/** Place the name of dot 0 among other dots; where its box ended up, or null when it is hidden. */
function box(dot: P, others: P[]): { x: number; y: number } | null {
  const labels = createLabels(() => {});
  labels.set([{ index: 0, title: 'A name', colour: '#fff' }]);
  const all = [dot, ...others];
  labels.place(W, H, (i) => ({ ...all[i], visible: true }), all.map((_, i) => i));
  const node = labels.element.querySelector<HTMLElement>('.brain-label')!;
  if (node.style.visibility === 'hidden') return null;
  const [x, y] = node.style.transform.match(/-?\d+/g)!.map(Number);
  return { x, y };
}
const covers = (b: P, d: P) => d.x >= b.x && d.x <= b.x + 100 && d.y >= b.y && d.y <= b.y + 24;

test('a name sits to the right of its dot when nothing is there', () => {
  expect(box({ x: 400, y: 300 }, [])).toEqual({ x: 414, y: 288 });
});

test('a name moves to another side rather than cover a dot, and hides when every side has one', () => {
  const dot = { x: 400, y: 300 };
  const right = { x: 460, y: 300 }, left = { x: 340, y: 305 }, above = { x: 400, y: 275 }, below = { x: 410, y: 325 };
  const others: P[] = [];
  for (const next of [right, left, above]) {
    others.push(next);
    const b = box(dot, others)!;
    expect(b).not.toBeNull();
    for (const d of [dot, ...others]) expect(covers(b, d)).toBe(false);
  }
  expect(box(dot, [right, left, above, below])).toBeNull();
});

test('a dot just outside a name can still be clicked', () => {
  const b = box({ x: 400, y: 300 }, [{ x: 460, y: 315 }])!;
  expect(covers({ x: b.x, y: b.y }, { x: 460, y: 315 })).toBe(false);
  expect(b.y === 288 && b.x === 414).toBe(false);
});
