import { test, expect } from 'vitest';
import { nextQuality, type Quality } from '../src/brain/renderer.js';

test('slow frames first cost sharpness, then glow, and never dots', () => {
  const best: Quality = { scale: 1, glow: true };
  expect(nextQuality(best, 1999)).toBe(best);
  const steps = [best];
  for (let i = 0; i < 5; i += 1) steps.push(nextQuality(steps.at(-1)!, 2000));
  expect(steps.slice(1)).toEqual([
    { scale: 0.75, glow: true }, { scale: 0.5, glow: true }, { scale: 0.5, glow: false }, { scale: 0.5, glow: false }, { scale: 0.5, glow: false }]);
});
