import { test, expect } from 'vitest';
import { KINDS, type Kind } from '@hypersynapse/protocol/constants';
import { position, outline, type Shape } from '../src/brain/layout.js';

const id = (i: number) => `01SEED${String(i).padStart(20, '0')}`;
const mean = (kind: Kind, axis: 0 | 1 | 2) => {
  let sum = 0;
  for (let i = 0; i < 500; i += 1) sum += position(id(i), kind, 'brain')[axis];
  return sum / 500;
};

test('a place depends on id and kind only', () => {
  const p = position(id(1), 'lesson', 'brain');
  position(id(2), 'skill', 'brain');
  expect(position(id(1), 'lesson', 'brain')).toEqual(p);
  expect(position(id(2), 'lesson', 'brain')).not.toEqual(p);
  expect(position(id(1), 'skill', 'brain')).not.toEqual(p);
});

test('every dot lies within the shape', () => {
  for (const shape of ['brain', 'galaxy'] as Shape[]) {
    for (let i = 0; i < 5000; i += 1) {
      const p = position(id(i), KINDS[i % KINDS.length], shape);
      expect(p.every(Number.isFinite) && Math.hypot(...p) < 1.6).toBe(true);
    }
  }
});

test('kinds gather in their regions, on both sides', () => {
  expect(mean('rule', 2)).toBeGreaterThan(0.3);
  expect(mean('source', 2)).toBeLessThan(-0.3);
  expect(mean('skill', 1)).toBeLessThan(-0.2);
  expect(Math.abs(mean('episode', 0))).toBeLessThan(0.15);
});

test('the outline is a set of finite line segments on the surface', () => {
  const o = outline();
  expect(o.length % 6).toBe(0);
  expect(o.length).toBeGreaterThan(600);
  expect(o.every(Number.isFinite)).toBe(true);
});

test('50,000 places are computed in under 1.5 s', () => {
  const t = performance.now();
  for (let i = 0; i < 50_000; i += 1) position(id(i), KINDS[i % KINDS.length], 'brain');
  expect(performance.now() - t).toBeLessThan(1500);
});
