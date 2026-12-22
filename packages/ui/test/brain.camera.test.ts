import { test, expect } from 'vitest';
import { HOME, MAX_ZOOM, project, zoomAt, turn, pan, flyTo, ease, settled, type Camera } from '../src/brain/camera.js';

const S = { w: 1000, h: 700 };
const at = (c: Camera, p: readonly number[]) => { const o = new Float32Array(3); project(c, S, p[0], p[1], p[2], o); return o; };
const P: [number, number, number] = [0.4, 0.3, 0.6];

test('home shows the middle in the middle', () => {
  const o = at(HOME, [0, 0, 0]);
  expect(o[0]).toBeCloseTo(500);
  expect(o[1]).toBeCloseTo(350);
});

test('zooming keeps the point under the pointer', () => {
  const o = at(HOME, P);
  const after = at(zoomAt(HOME, S, 4, o[0], o[1]), P);
  expect(Math.hypot(after[0] - o[0], after[1] - o[1])).toBeLessThan(0.5);
});

test('zoom stays between 1 and 80, and 1 is centred', () => {
  let c = HOME;
  for (let i = 0; i < 20; i += 1) c = zoomAt(c, S, 3, 200, 100);
  expect(c.zoom).toBe(MAX_ZOOM);
  for (let i = 0; i < 20; i += 1) c = zoomAt(c, S, 1 / 3, 200, 100);
  expect(c).toEqual(HOME);
});

test('turning keeps the pivot in place', () => {
  const c = flyTo(HOME, S, P, 20);
  const before = at(c, P);
  const turned = turn(c, S, 40, 25, P);
  const after = at(turned, P);
  expect(turned.yaw).not.toBe(c.yaw);
  expect(Math.hypot(after[0] - before[0], after[1] - before[1])).toBeLessThan(1);
});

test('panning moves the picture with the pointer', () => {
  const c = zoomAt(HOME, S, 5, 500, 350);
  const before = at(c, P), after = at(pan(c, S, 30, -20), P);
  expect(after[0] - before[0]).toBeCloseTo(30, 1);
  expect(after[1] - before[1]).toBeCloseTo(-20, 1);
});

test('flyTo centres the memory on the near side', () => {
  for (const p of [P, [-0.5, -0.2, -0.9], [0.05, 0.9, -0.1]] as Array<[number, number, number]>) {
    const o = at(flyTo(HOME, S, p, 40), p);
    expect(Math.hypot(o[0] - 500, o[1] - 350)).toBeLessThan(2);
    expect(o[2]).toBeGreaterThan(0);
  }
});

test('flyTo never zooms out', () => {
  expect(flyTo(zoomAt(HOME, S, 60, 500, 350), S, P, 12).zoom).toBe(60);
});

test('easing arrives and settles', () => {
  const goal = flyTo(HOME, S, P, 30);
  let c = HOME;
  let steps = 0;
  while (!settled(c, goal) && steps < 600) { c = ease(c, goal, 1 / 60); steps += 1; }
  expect(steps).toBeLessThan(200);
  expect(c.zoom).toBeCloseTo(goal.zoom, 1);
});
