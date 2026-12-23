import { KINDS, STATUSES } from '@hypersynapse/protocol/constants';
import { createRenderer, type Scene } from '../../src/brain/renderer.js';
import { HOME } from '../../src/brain/camera.js';
import { position } from '../../src/brain/layout.js';
import type { BrainData } from '../../src/brain/data.js';

const N = 500;
const canvas = document.querySelector('canvas')!;
const lost: boolean[] = [];
const renderer = createRenderer(canvas, (fatal) => lost.push(fatal))!;
const ids = Array.from({ length: N }, (_, i) => `id${i}`);
const pos = new Float32Array(N * 3), posB = new Float32Array(N * 3);
ids.forEach((id, i) => { pos.set(position(id, KINDS[i % 9], 'brain'), i * 3); posB.set(position(id, KINDS[i % 9], 'galaxy'), i * 3); });
const data = {
  count: N, ids, pos, posB, kinds: [...KINDS], statuses: [...STATUSES], kind: Uint8Array.from(ids, (_, i) => i % 9), status: Uint8Array.from(ids, (_, i) => i % 2),
  flags: Uint8Array.from(ids, (_, i) => i % 4), created: Float64Array.from(ids, (_, i) => 1.7e9 + i * 1000), lastUsed: new Float64Array(N).fill(1.7e9), recalls: new Uint32Array(N).fill(4), shown: new Uint8Array(N).fill(1)
} as unknown as BrainData;
renderer.setDots(data, 1.7e9);
renderer.setLines([{ from: 0, to: 1, dashed: true, strength: 1, danger: false }, { from: 2, to: 3, dashed: false, strength: 1, danger: true }]);
const scene: Scene = { camera: HOME, morph: 0, now: Infinity, span: 0, theme: 'dark', reducedMotion: false, outline: 0, dotScale: 1, quality: { scale: 1, glow: true } };

Object.assign(window, {
  lost,
  /** Draw one frame and count the pixels that differ from the empty corner. */
  frame(over: Partial<Scene> = {}): number {
    renderer.draw({ ...scene, ...over }, { w: 600, h: 400 }, performance.now());
    const gl = canvas.getContext('webgl2')!;
    const px = new Uint8Array(canvas.width * canvas.height * 4);
    gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
    let n = 0;
    for (let i = 0; i < px.length; i += 4) if (Math.abs(px[i] - px[0]) + Math.abs(px[i + 1] - px[1]) + Math.abs(px[i + 2] - px[2]) > 24) n += 1;
    return n;
  },
  hide: () => renderer.setDim(new Uint8Array(N).fill(2)),
  show: () => renderer.setDim(new Uint8Array(N)),
  flash: () => renderer.flash([1, 2, 3], performance.now()),
  glError: () => canvas.getContext('webgl2')!.getError(),
  breakIt: () => { const e = canvas.getContext('webgl2')!.getExtension('WEBGL_lose_context')!; e.loseContext(); setTimeout(() => e.restoreContext(), 100); },
  breakForGood: () => canvas.getContext('webgl2')!.getExtension('WEBGL_lose_context')!.loseContext(),
  /** Every dot is recalled a lot, and so becomes larger. */
  grow: () => { data.recalls.fill(400); renderer.updateDots(data, ids.map((_, i) => i), 1.7e9); }
});
