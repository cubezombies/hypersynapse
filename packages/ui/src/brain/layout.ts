import type { Kind } from '@engram/protocol/constants';
import { KIND_META } from './kinds.js';

export type Shape = 'brain' | 'galaxy';
type Rnd = () => number;
type Point = [number, number, number];

const TAU = Math.PI * 2;
const CANDIDATES = 48;

/** FNV-1a over the text, then mulberry32: the same id always draws the same numbers. */
function random(text: string): Rnd {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  let s = h >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const bump = (x: number, y: number, z: number, s: number) => Math.exp(-(x * x + y * y + z * z) / s);

/** Distance from the middle to the cerebrum's surface in a direction: two halves, temples, flat below. */
function surface(x: number, y: number, z: number): number {
  const ax = Math.abs(x);
  let r = 1 / Math.sqrt((x * x) / 0.58 + (y * y) / 0.62 + (z * z) / 1.2);
  if (y < 0) r *= 1 - 0.3 * y * y;
  r += 0.17 * bump(ax - 0.82, y + 0.42, z - 0.3, 0.13) - 0.12 * bump(ax - 0.86, y + 0.08, z - 0.45, 0.035);
  if (y > -0.2) r *= 1 - 0.17 * Math.exp((-x * x) / 0.006);
  return r;
}

/** One point of a brain: cerebellum, stem, or the folded cerebrum with a few points inside. */
function brainPoint(rnd: Rnd): Point {
  const part = rnd();
  if (part < 0.115) {
    for (;;) {
      const a = rnd() * TAU, v = rnd() * 2 - 1, s = Math.sqrt(1 - v * v), y = v * 0.27;
      if (rnd() > 0.12 + 0.88 * Math.abs(Math.cos(y * 52 + Math.sin(a * 2))) ** 3) continue;
      const side = rnd() < 0.5 ? -1 : 1;
      return [side * 0.25 + Math.cos(a) * s * 0.36, -0.6 + y, -0.7 + Math.sin(a) * s * 0.33];
    }
  }
  if (part < 0.14) {
    const t = rnd(), a = rnd() * TAU, r = 0.12 - 0.05 * t;
    return [Math.cos(a) * r, -0.5 - 0.62 * t, -0.28 - 0.2 * t + Math.sin(a) * r];
  }
  for (;;) {
    const y = rnd() * 2 - 1, a = rnd() * TAU, s = Math.sqrt(1 - y * y), x = Math.cos(a) * s, z = Math.sin(a) * s;
    const r = surface(x, y, z);
    const X = Math.abs(x) * r, Y = y * r, Z = z * r;
    const wave = Math.sin(3.3 * Z + 2.1 * Y) + 0.7 * Math.sin(4.7 * Y - 2.6 * X + 1) + 0.5 * Math.sin(5.3 * Z - 3.1 * X + 2);
    const fold = Math.abs(Math.sin(6.4 * Y + 2.6 * Z + 2.3 * wave));
    if (rnd() > 0.035 + 0.965 * fold ** 5) continue;
    const k = (1 + 0.09 * (fold - 0.7)) * (rnd() < 0.08 ? 0.55 + 0.4 * rnd() : 1);
    return [x * r * k, Y * k + 0.05, Z * k];
  }
}

function galaxyPoint(rnd: Rnd, kind: Kind): Point {
  const arm = Object.keys(KIND_META).indexOf(kind);
  const R = 0.12 + 1.15 * rnd() ** 0.7 + rnd() * 0.1;
  const a = (((arm * 4) % 9) / 9) * TAU + R * 3.1 + (rnd() + rnd() - 1) * 0.55;
  return [Math.cos(a) * R * 1.15, (rnd() + rnd() + rnd() - 1.5) * 0.16 * Math.exp(-R * 1.3), Math.sin(a) * R * 1.15];
}

/** Where a memory lives. It depends on its id and kind alone, so nothing else in the vault can ever move it. */
export function position(id: string, kind: Kind, shape: Shape): Point {
  const rnd = random(id);
  if (shape === 'galaxy') return galaxyPoint(rnd, kind);
  const [rx, ry, rz] = KIND_META[kind].region;
  let best: Point = [0, 0, 0];
  let nearest = Infinity;
  for (let i = 0; i < CANDIDATES; i += 1) {
    const p = brainPoint(rnd);
    const d = (Math.abs(p[0]) - rx) ** 2 + (p[1] - ry) ** 2 + (p[2] - rz) ** 2;
    if (rnd() < Math.max(0.02, Math.exp(-d / 0.45))) return p;
    if (d < nearest) { nearest = d; best = p; }
  }
  return best;
}

/** Contour lines of the same shape, as x,y,z pairs: what a small vault shows instead of an empty space. */
export function outline(): Float32Array {
  const out: number[] = [];
  const ring = (points: Point[]) => points.forEach((p, i) => out.push(...p, ...points[(i + 1) % points.length]));
  const steps = Array.from({ length: 72 }, (_, i) => (i / 72) * TAU);
  const on = (x: number, y: number, z: number): Point => { const r = surface(x, y, z); return [x * r, y * r + 0.05, z * r]; };
  for (const y of [-0.8, -0.55, -0.3, -0.05, 0.2, 0.45, 0.7, 0.9]) {
    const s = Math.sqrt(1 - y * y);
    ring(steps.map((a) => on(Math.cos(a) * s, y, Math.sin(a) * s)));
  }
  for (const x of [-0.45, 0, 0.45]) {
    const s = Math.sqrt(1 - x * x);
    ring(steps.map((a) => on(x, Math.sin(a) * s, Math.cos(a) * s)));
  }
  for (const side of [-1, 1]) {
    for (const v of [-0.7, 0, 0.7]) {
      const s = Math.sqrt(1 - v * v);
      ring(steps.map((a): Point => [side * 0.25 + Math.cos(a) * s * 0.36, -0.6 + v * 0.27, -0.7 + Math.sin(a) * s * 0.33]));
    }
  }
  return new Float32Array(out);
}
