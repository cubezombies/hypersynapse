import { test, expect } from 'vitest';
import { KINDS } from '@hypersynapse/protocol/constants';
import { HOME, project, flyTo, zoomAt } from '../src/brain/camera.js';
import { position } from '../src/brain/layout.js';
import { pick, inView, pivotAt, type Dots } from '../src/brain/pick.js';

const S = { w: 1000, h: 700 };
const dots = (points: number[][], recalls: number[] = []): Dots => ({
  count: points.length, pos: new Float32Array(points.flat()), shown: new Uint8Array(points.length).fill(1),
  recalls: Uint32Array.from(points, (_, i) => recalls[i] ?? 0)
});
const px = (d: Dots, i: number, c = HOME) => { const o = new Float32Array(3); project(c, S, d.pos[i * 3], d.pos[i * 3 + 1], d.pos[i * 3 + 2], o); return o; };

test('one dot, a crowd or nothing', () => {
  const d = dots([[0, 0, 0], [0.5, 0, 0], [0.501, 0, 0], [0.5, 0.001, 0]], [0, 1, 9, 4]);
  const a = px(d, 0), b = px(d, 1);
  expect(pick(d, HOME, S, a[0] + 3, a[1])).toEqual([0]);
  expect(pick(d, HOME, S, b[0], b[1])).toEqual([2, 3, 1]); // most used first
  expect(pick(d, HOME, S, 5, 5)).toEqual([]);
});

test('hidden dots cannot be picked', () => {
  const d = dots([[0, 0, 0]]);
  d.shown[0] = 0;
  expect(pick(d, HOME, S, 500, 350)).toEqual([]);
  expect(inView(d, HOME, S, 10)).toEqual({ items: [], total: 0 });
});

test('the far side cannot be picked when zoomed in', () => {
  const d = dots([[0, 0, -0.8], [0, 0, 0.8]]);
  const flat = { ...HOME, yaw: 0, pitch: 0 };
  expect(pick(d, flat, S, 500, 350)).toHaveLength(2);
  const near = zoomAt(flat, S, 10, 500, 350);
  expect(pick(d, near, S, 500, 350)).toEqual([1]);
});

test('what is in view is counted whole and listed most used first', () => {
  const d = dots([[0, 0, 0.1], [0.1, 0, 0.1], [0, 0.1, 0.1], [0, 50, 0]], [1, 5, 3, 99]);
  expect(inView(d, HOME, S, 2)).toEqual({ items: [1, 2], total: 3 });
});

test('the pivot is the near dot closest to the middle', () => {
  const flat = { ...HOME, yaw: 0, pitch: 0 };
  expect(pivotAt(dots([[0.6, 0, 0.5], [0.02, 0, 0.5], [0, 0, -0.5]]), flat, S)).toBe(1);
  expect(pivotAt(dots([]), flat, S)).toBe(-1);
});

// From any one side about 1 dot in 100 has another almost exactly in front of or behind it at 40x.
// Those open as a list that names both, and a closer look tells them apart.
test('at 40x a sampled dot is picked alone or from a short list, and at 80x alone (50,000)', () => {
  const N = 50_000;
  const pos = new Float32Array(N * 3);
  for (let i = 0; i < N; i += 1) pos.set(position(`01SEED${String(i).padStart(20, '0')}`, KINDS[i % KINDS.length], 'brain'), i * 3);
  const d: Dots = { count: N, pos, shown: new Uint8Array(N).fill(1), recalls: new Uint32Array(N) };
  const at = (i: number, zoom: number) => {
    const c = flyTo(HOME, S, [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]], zoom);
    const o = px(d, i, c);
    return pick(d, c, S, o[0], o[1]);
  };
  const shared: number[][] = [];
  for (let n = 0; n < 100; n += 1) {
    const i = n * 499 + 7;
    const got = at(i, 40);
    expect(got).toContain(i);
    if (got.length > 1) shared.push(got);
    expect(at(i, 80)).toEqual([i]);
  }
  expect(shared.length).toBeLessThanOrEqual(3);
  expect(shared.every((s) => s.length <= 3)).toBe(true);
});
