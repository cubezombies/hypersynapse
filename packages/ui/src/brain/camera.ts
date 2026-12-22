/** Turned by yaw and pitch, then looked at through a magnifier: x and y are the screen point (−1..1) in the middle. */
export interface Camera { yaw: number; pitch: number; x: number; y: number; zoom: number }
export interface Size { w: number; h: number }

export const MAX_ZOOM = 80;
export const DISTANCE = 4.05;
export const FOCAL = 2.6;
export const HOME: Camera = Object.freeze({ yaw: -1.45, pitch: 0.12, x: 0, y: 0, zoom: 1 });

const PAN_LIMIT = 1.2;
const PITCH_LIMIT = 1.5;
const clamp = (v: number, limit: number) => Math.max(-limit, Math.min(limit, v));

/** A point in pixels, and how far it is towards the viewer (positive is the near half). */
export function project(c: Camera, s: Size, x: number, y: number, z: number, out: Float32Array): void {
  const cy = Math.cos(c.yaw), sy = Math.sin(c.yaw), cp = Math.cos(c.pitch), sp = Math.sin(c.pitch);
  const x1 = cy * x + sy * z, z1 = -sy * x + cy * z;
  const y1 = cp * y - sp * z1, z2 = sp * y + cp * z1;
  const w = DISTANCE - z2;
  out[0] = s.w / 2 + (((FOCAL * x1) / w) * (s.h / s.w) - c.x) * c.zoom * (s.w / 2);
  out[1] = s.h / 2 - ((FOCAL * y1) / w - c.y) * c.zoom * (s.h / 2);
  out[2] = z2;
}

/** The point on the unzoomed screen, −1..1, and its depth. */
function flat(c: Camera, s: Size, p: readonly [number, number, number]): [number, number, number] {
  const o = new Float32Array(3);
  project({ ...c, x: 0, y: 0, zoom: 1 }, s, p[0], p[1], p[2], o);
  return [(2 * o[0]) / s.w - 1, 1 - (2 * o[1]) / s.h, o[2]];
}

export function zoomAt(c: Camera, s: Size, factor: number, px: number, py: number): Camera {
  const zoom = Math.max(1, Math.min(MAX_ZOOM, c.zoom * factor));
  if (zoom === 1) return { ...c, x: 0, y: 0, zoom };
  const nx = (2 * px) / s.w - 1, ny = 1 - (2 * py) / s.h, k = 1 / c.zoom - 1 / zoom;
  return { ...c, x: clamp(c.x + nx * k, PAN_LIMIT), y: clamp(c.y + ny * k, PAN_LIMIT), zoom };
}

/** Turn by a drag in pixels; with a pivot, that point stays where it is on the screen. */
export function turn(c: Camera, s: Size, dx: number, dy: number, pivot?: readonly [number, number, number]): Camera {
  const k = 0.006 / c.zoom ** 0.85;
  const next = { ...c, yaw: c.yaw + dx * k, pitch: clamp(c.pitch + dy * k, PITCH_LIMIT) };
  if (pivot) {
    const a = flat(c, s, pivot), b = flat(next, s, pivot);
    next.x = clamp(c.x + b[0] - a[0], PAN_LIMIT);
    next.y = clamp(c.y + b[1] - a[1], PAN_LIMIT);
  }
  return next;
}

export function pan(c: Camera, s: Size, dx: number, dy: number): Camera {
  return { ...c, x: clamp(c.x - (2 * dx) / s.w / c.zoom, PAN_LIMIT), y: clamp(c.y + (2 * dy) / s.h / c.zoom, PAN_LIMIT) };
}

/** Bring a point to the middle at `zoom` or closer, turning the brain when the point is on the far side. */
export function flyTo(c: Camera, s: Size, p: readonly [number, number, number], zoom: number): Camera {
  let next = c;
  let f = flat(next, s, p);
  if (f[2] < 0.25) {
    // The short way round: the target yaw nearest to where we are.
    const yaw = -Math.atan2(p[0], p[2]);
    next = { ...c, yaw: yaw + Math.round((c.yaw - yaw) / (2 * Math.PI)) * 2 * Math.PI, pitch: clamp(Math.atan2(p[1], Math.hypot(p[0], p[2])), PAN_LIMIT) };
    f = flat(next, s, p);
  }
  return { ...next, x: clamp(f[0], PAN_LIMIT), y: clamp(f[1], PAN_LIMIT), zoom: Math.min(MAX_ZOOM, Math.max(c.zoom, zoom)) };
}

/** One step towards `to`. Zoom moves evenly in scale, and the pan follows it so a point under the pointer stays put. */
export function ease(from: Camera, to: Camera, dt: number): Camera {
  const e = 1 - Math.exp(-dt * 10);
  const zoom = from.zoom * (to.zoom / from.zoom) ** e;
  const span = 1 / to.zoom - 1 / from.zoom;
  const q = Math.abs(span) > 1e-6 ? (1 / zoom - 1 / from.zoom) / span : e;
  return {
    yaw: from.yaw + (to.yaw - from.yaw) * e, pitch: from.pitch + (to.pitch - from.pitch) * e,
    x: from.x + (to.x - from.x) * q, y: from.y + (to.y - from.y) * q, zoom
  };
}

/** Close enough that another step would not move anything by a visible amount. */
export function settled(a: Camera, b: Camera): boolean {
  return Math.abs(a.zoom / b.zoom - 1) < 0.001 && Math.abs(a.yaw - b.yaw) * b.zoom < 0.001 && Math.abs(a.pitch - b.pitch) * b.zoom < 0.001
    && Math.abs(a.x - b.x) * b.zoom < 0.001 && Math.abs(a.y - b.y) * b.zoom < 0.001;
}
