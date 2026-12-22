import { project, type Camera, type Size } from './camera.js';

/** The columns picking needs; `pos` holds x,y,z per dot. */
export interface Dots { count: number; pos: Float32Array; shown: Uint8Array; recalls: Uint32Array }

/** How near the pointer a dot must be, and how much nearer than the next one to be clearly meant. */
const REACH = 14;
const CLEAR = 5;
/** From this zoom on the far side is not drawn, so it cannot be picked either. */
const FRONT_ONLY = 3.5;

const byUse = (d: Dots) => (a: number, b: number) => d.recalls[b] - d.recalls[a] || a - b;

/** The dot under the pointer; every dot there, most used first, when no single one is clearly meant; or none. */
export function pick(d: Dots, c: Camera, s: Size, px: number, py: number): number[] {
  const o = new Float32Array(3);
  const found: Array<[number, number]> = [];
  for (let i = 0; i < d.count; i += 1) {
    if (!d.shown[i]) continue;
    project(c, s, d.pos[i * 3], d.pos[i * 3 + 1], d.pos[i * 3 + 2], o);
    const dist = Math.hypot(o[0] - px, o[1] - py);
    if (dist < REACH && (c.zoom < FRONT_ONLY || o[2] > 0)) found.push([dist, i]);
  }
  if (!found.length) return [];
  found.sort((a, b) => a[0] - b[0]);
  return found.filter((f) => f[0] - found[0][0] <= CLEAR).map((f) => f[1]).sort(byUse(d));
}

/** The dots a person can see now on the near side, most used first, and how many there are in all. */
export function inView(d: Dots, c: Camera, s: Size, max: number): { items: number[]; total: number } {
  const o = new Float32Array(3);
  const items: number[] = [];
  for (let i = 0; i < d.count; i += 1) {
    if (!d.shown[i]) continue;
    project(c, s, d.pos[i * 3], d.pos[i * 3 + 1], d.pos[i * 3 + 2], o);
    if (o[0] >= 0 && o[0] <= s.w && o[1] >= 0 && o[1] <= s.h && (c.zoom < FRONT_ONLY || o[2] > 0)) items.push(i);
  }
  const total = items.length;
  return { items: items.sort(byUse(d)).slice(0, max), total };
}

/** The near dot closest to the middle: what a turn should go around when zoomed in. */
export function pivotAt(d: Dots, c: Camera, s: Size): number {
  const o = new Float32Array(3);
  let best = -1;
  let score = Infinity;
  for (let i = 0; i < d.count; i += 1) {
    if (!d.shown[i]) continue;
    project(c, s, d.pos[i * 3], d.pos[i * 3 + 1], d.pos[i * 3 + 2], o);
    const v = Math.hypot(o[0] - s.w / 2, o[1] - s.h / 2) - o[2] * 40;
    if (o[2] > 0 && v < score) { score = v; best = i; }
  }
  return best;
}
