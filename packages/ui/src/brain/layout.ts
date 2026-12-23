import type { Kind } from '@hypersynapse/protocol/constants';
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

/** The folds wind over the surface as waves of this; a crest is where its sine is 1 or -1. */
function phase(x: number, y: number, z: number): number {
  const wave = Math.sin(3.3 * z + 2.1 * y) + 0.7 * Math.sin(4.7 * y - 2.6 * x + 1) + 0.5 * Math.sin(5.3 * z - 3.1 * x + 2);
  return 6.4 * y + 2.6 * z + 2.3 * wave;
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
    const fold = Math.abs(Math.sin(phase(X, Y, Z)));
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

/** The folds as lines, x,y,z pairs: what a small vault shows instead of an empty space. */
export function outline(): Float32Array {
  const out: number[] = [];
  const ROWS = 64, TURNS = 128;
  // The crests of the same folds the dots follow, traced cell by cell over the surface.
  const grid: Array<{ p: Point; crest: number }> = [];
  for (let r = 0; r <= ROWS; r += 1) {
    const y = Math.cos((r / ROWS) * Math.PI), s = Math.sqrt(Math.max(0, 1 - y * y));
    for (let t = 0; t <= TURNS; t += 1) {
      const a = (t / TURNS) * TAU, x = Math.cos(a) * s, z = Math.sin(a) * s, d = surface(x, y, z);
      grid.push({ p: [x * d, y * d + 0.05, z * d], crest: phase(Math.abs(x) * d, y * d, z * d) / Math.PI - 0.5 });
    }
  }
  for (let r = 0; r < ROWS; r += 1) {
    for (let t = 0; t < TURNS; t += 1) {
      const n = r * (TURNS + 1) + t;
      const corners = [grid[n], grid[n + 1], grid[n + TURNS + 2], grid[n + TURNS + 1]];
      const low = Math.min(...corners.map((c) => c.crest)), high = Math.max(...corners.map((c) => c.crest));
      for (let level = Math.ceil(low); level <= high; level += 1) {
        const cuts: Point[] = [];
        corners.forEach((c, k) => {
          const e = corners[(k + 1) % 4];
          if ((c.crest < level) === (e.crest < level)) return;
          const f = (level - c.crest) / (e.crest - c.crest);
          cuts.push([0, 1, 2].map((q) => c.p[q] + (e.p[q] - c.p[q]) * f) as Point);
        });
        if (cuts.length >= 2) out.push(...cuts[0], ...cuts[1]);
      }
    }
  }
  const steps = Array.from({ length: 72 }, (_, k) => (k / 72) * TAU);
  const profile = Math.sqrt(1 - 0.3 ** 2);
  for (const x of [-0.3, 0.3]) {
    const ring = steps.map((a): Point => { const y = Math.sin(a) * profile, z = Math.cos(a) * profile, d = surface(x, y, z); return [x * d, y * d + 0.05, z * d]; });
    ring.forEach((p, k) => out.push(...p, ...ring[(k + 1) % ring.length]));
  }
  for (const side of [-1, 1]) {
    for (const v of [-0.8, -0.45, -0.1, 0.25, 0.6]) {
      const s = Math.sqrt(1 - v * v);
      const ring = steps.map((a): Point => [side * 0.25 + Math.cos(a) * s * 0.36, -0.6 + v * 0.27, -0.7 + Math.sin(a) * s * 0.33]);
      ring.forEach((p, k) => out.push(...p, ...ring[(k + 1) % ring.length]));
    }
  }
  return new Float32Array(out);
}
