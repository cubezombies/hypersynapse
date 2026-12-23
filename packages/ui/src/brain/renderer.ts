import { BRAIN_FLAGS } from '@hypersynapse/protocol/constants';
import { DISTANCE, FOCAL, type Camera, type Size } from './camera.js';
import type { BrainData } from './data.js';
import { KIND_META } from './kinds.js';
import { outline } from './layout.js';

export interface Quality { scale: 1 | 0.75 | 0.5; glow: boolean }

export interface Scene {
  camera: Camera;
  /** 0 is the brain, 1 the galaxy. */
  morph: number;
  /** Seconds since 1970: memories made later are not drawn yet. Infinity shows all of them. */
  now: number;
  /** How long the whole history is, in seconds, while it plays; 0 otherwise. New dots pop in only while it plays. */
  span: number;
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  /** How strongly the outline of a small vault shows, 0 to 1. */
  outline: number;
  dotScale: number;
  quality: Quality;
}
export interface Line { from: number; to: number; dashed: boolean; strength: number; danger: boolean }

/** Per dot: in the picture, pushed into the background, or left out. */
export const DIM = { shown: 0, faint: 1, hidden: 2 } as const;

export interface Renderer {
  /** Send every dot again: after a page, a reload or a change of theme. */
  setDots(d: BrainData, nowS: number): void;
  updateDots(d: BrainData, indexes: number[], nowS: number): void;
  setDim(dim: Uint8Array): void;
  setLines(lines: Line[]): void;
  /** Light these dots up at `at` (milliseconds, the clock given to `draw`). */
  flash(indexes: number[], at: number): void;
  draw(s: Scene, size: Size, at: number): void;
  /** True while a flash is still fading. */
  busy(at: number): boolean;
  dispose(): void;
}

const SLOW_MS = 2000;
/** What to give up when frames have been slow for a while: sharpness first, then glow. Never dots. */
export function nextQuality(q: Quality, slowForMs: number): Quality {
  if (slowForMs < SLOW_MS) return q;
  if (q.scale === 1) return { ...q, scale: 0.75 };
  if (q.scale === 0.75) return { ...q, scale: 0.5 };
  return { ...q, glow: false };
}

const FLASH_MS = 5000;
/** How long to wait for a lost context, in steps: after sleep one late step must not use up the whole wait. */
const WAIT_STEP_MS = 500;
const WAIT_STEPS = 10;
const HOLD_S = 3;
const DAY_S = 86_400;
const BACKGROUND = { dark: [0.0157, 0.0235, 0.043], light: [0.973, 0.98, 0.988] } as const;
const DANGER = { dark: '#ef4444', light: '#b91c1c' } as const;

const VIEW = `uniform vec2 uRot;uniform float uAspect;uniform vec3 uCam;
const float F=${FOCAL.toFixed(2)};const float D=${DISTANCE.toFixed(2)};
vec4 view(vec3 p){
  float c=cos(uRot.x),s=sin(uRot.x);p=vec3(c*p.x+s*p.z,p.y,-s*p.x+c*p.z);
  c=cos(uRot.y);s=sin(uRot.y);p=vec3(p.x,c*p.y-s*p.z,s*p.y+c*p.z);
  float w=D-p.z;return vec4((vec2(F*p.x/uAspect,F*p.y)-uCam.xy*w)*uCam.z,(w-3.)*.2*w*.5,w);
}`;

const DOT_VERTEX = `${VIEW}
layout(location=0)in vec3 a;layout(location=1)in vec3 b;layout(location=2)in vec3 col;
layout(location=3)in vec4 st;layout(location=4)in float flash;layout(location=5)in float dim;
uniform float uMorph,uNow,uSpan,uT,uH,uGain,uScale,uLight,uHold;
out vec3 vC;out float vA;out float vMark;
void main(){
  float r=fract(float(gl_VertexID)*.61803),m=smoothstep(0.,1.,clamp(uMorph*1.5-r*.5,0.,1.));
  gl_Position=view(mix(a,b,m)*(1.+sin(m*3.1416)*.35*(r-.4)));
  float born=st.x<=uNow&&dim<1.5?1.:0.,pop=uSpan>0.?exp(-(uNow-st.x)/uSpan*70.):0.,faint=min(dim,1.);
  float age=uT-flash,f=age<0.?0.:uHold>0.?1.-smoothstep(uHold,uHold+1.,age):exp(-age*.9);
  float w=gl_Position.w,near=pow(clamp((D+1.05-w)/2.1,0.,1.),1.4);
  float back=smoothstep(2.,5.,uCam.z)*(1.-smoothstep(-.15,.15,D-w));
  float mark=st.w>.5?1.25:1.;
  gl_PointSize=clamp((.026+.0115*sqrt(min(st.y,60.))+f*.075+pop*.05)*(1.-faint*.35)*uScale*mark*uH*1.3/w*pow(uCam.z,.22),1.5,110.);
  vA=(.42+.8*st.z)*mix(.14,1.3,near)*mix(1.,.13,faint)*min(1.5,uGain*pow(uCam.z,.35))*(1.-back)+f*1.1+pop*.7;
  if(uLight>.5)vA=clamp(vA,0.,1.)*mix(1.,.6,faint);
  vC=mix(col,uLight>.5?col*.6:vec3(1.),clamp(f*.45+pop*.3,0.,.7));vMark=st.w;
  if(born<.5||(back>.99&&f<.01))gl_Position=vec4(2.,2.,2.,1.);
}`;
const DOT_FRAGMENT = `uniform float uLight,uGlow;in vec3 vC;in float vA;in float vMark;out vec4 o;
void main(){
  float d=length(gl_PointCoord-.5)*2.;if(d>1.)discard;
  float hollow=step(1.5,vMark),ring=mod(vMark,2.);
  float core=uLight>.5?1.-smoothstep(.42,.58,d):exp(-d*d*14.)+(uGlow>.5?.34*pow(1.-d,2.):0.);
  core*=1.-hollow*(1.-smoothstep(.18,.34,d))*.95;
  float g=core+hollow*.8*exp(-pow((d-.45)*9.,2.))+ring*.8*exp(-pow((d-.82)*12.,2.));
  float k=clamp(g*vA,0.,uLight>.5?1.:4.);o=vec4(vC*k,uLight>.5?k:1.);
}`;
const LINE_VERTEX = `${VIEW}
layout(location=0)in vec4 p;layout(location=1)in vec4 c;out vec4 vC;out float vT;
void main(){gl_Position=view(p.xyz);vT=p.w;vC=c;}`;
const LINE_FRAGMENT = `uniform float uLight,uAlpha;in vec4 vC;in float vT;out vec4 o;
void main(){if(vT>=0.&&fract(vT*18.)>.5)discard;float k=vC.a*uAlpha;o=vec4(vC.rgb*k,uLight>.5?k:1.);}`;

const rgb = (hex: string): [number, number, number] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];

interface Program { program: WebGLProgram; at: Map<string, WebGLUniformLocation> }

/** Draw the brain on a canvas. Null when WebGL2 is not there. `onLost(false)` asks for a redraw after a recovery. */
export function createRenderer(canvas: HTMLCanvasElement, onLost: (fatal: boolean) => void): Renderer | null {
  const context = canvas.getContext('webgl2', { antialias: false, alpha: false });
  if (!context) return null;
  const gl = context;
  let dots!: Program, lines!: Program;
  let dotArray!: WebGLVertexArrayObject, lineArray!: WebGLVertexArrayObject, outlineArray!: WebGLVertexArrayObject;
  let buffers: WebGLBuffer[] = [];
  let lineBuffer!: WebGLBuffer;
  let losses = 0;
  let ready = false;

  // What is on the card, kept here too so that a lost context can be filled again.
  let data: BrainData | null = null;
  let count = 0;
  let size = 0;
  let base = 0;
  let theme: Scene['theme'] = 'dark';
  let state = new Float32Array(0);
  let colour = new Float32Array(0);
  let flashes = new Float32Array(0);
  let dim = new Uint8Array(0);
  let lit = -Infinity;
  let wanted: Line[] = [];
  let lineVertices = 0;
  let lineKey = '';
  let nowS = 0;
  const started = performance.now();
  const clock = (at: number) => (at - started) / 1000;

  function program(vertex: string, fragment: string): Program {
    const p = gl.createProgram()!;
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, `#version 300 es\nprecision highp float;\n${source}`);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(`shader: ${gl.getShaderInfoLog(shader)}`);
      gl.attachShader(p, shader);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(`program: ${gl.getProgramInfoLog(p)}`);
    const at = new Map<string, WebGLUniformLocation>();
    for (let i = 0, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) ?? 0; i < n; i += 1) {
      const name = gl.getActiveUniform(p, i)!.name;
      at.set(name, gl.getUniformLocation(p, name)!);
    }
    return { program: p, at };
  }

  function build(): void {
    dots = program(DOT_VERTEX, DOT_FRAGMENT);
    lines = program(LINE_VERTEX, LINE_FRAGMENT);
    dotArray = gl.createVertexArray()!;
    lineArray = gl.createVertexArray()!;
    outlineArray = gl.createVertexArray()!;
    buffers = Array.from({ length: 6 }, () => gl.createBuffer()!);
    lineBuffer = gl.createBuffer()!;
    const shape = outline();
    const vertices = new Float32Array((shape.length / 3) * 8);
    for (let i = 0; i < shape.length / 3; i += 1) vertices.set([shape[i * 3], shape[i * 3 + 1], shape[i * 3 + 2], -1, 0.42, 0.5, 0.62, 1], i * 8);
    lineLayout(outlineArray, gl.createBuffer()!, vertices);
    outlineCount = vertices.length / 8;
    ready = true;
  }
  let outlineCount = 0;

  function lineLayout(array: WebGLVertexArrayObject, buffer: WebGLBuffer, vertices: Float32Array): void {
    gl.bindVertexArray(array);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 32, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 16);
  }

  function fill(d: BrainData, i: number): void {
    const meta = KIND_META[d.kinds[d.kind[i]]];
    colour.set(rgb(meta[theme]), i * 3);
    state[i * 4] = d.created[i] - base;
    state[i * 4 + 1] = d.recalls[i];
    state[i * 4 + 2] = d.lastUsed[i] ? Math.exp(-Math.max(0, nowS - d.lastUsed[i]) / (21 * DAY_S)) : 0;
    state[i * 4 + 3] = (d.flags[i] & BRAIN_FLAGS.proven ? 1 : 0) + (d.statuses[d.status[i]] === 'proposed' ? 2 : 0);
  }

  function upload(): void {
    if (!ready || !data) return;
    gl.bindVertexArray(dotArray);
    const all: Array<[ArrayBufferView, number, number]> = [
      [data.pos.subarray(0, size * 3), 3, gl.FLOAT], [data.posB.subarray(0, size * 3), 3, gl.FLOAT], [colour, 3, gl.FLOAT],
      [state, 4, gl.FLOAT], [flashes, 1, gl.FLOAT], [dim, 1, gl.UNSIGNED_BYTE]];
    all.forEach(([values, width, type], i) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, buffers[i]);
      gl.bufferData(gl.ARRAY_BUFFER, values, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, width, type, false, 0, 0);
    });
  }

  function send(slot: number, values: ArrayBufferView): void {
    if (!ready) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers[slot]);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, values);
  }

  function setDots(d: BrainData, now: number): void {
    const same = data === d;
    data = d;
    nowS = now;
    count = d.count;
    size = d.shown.length;
    base = Infinity;
    for (let i = 0; i < count; i += 1) base = Math.min(base, d.created[i]);
    if (!Number.isFinite(base)) base = 0;
    state = new Float32Array(size * 4);
    colour = new Float32Array(size * 3);
    const f = new Float32Array(size).fill(-1e6);
    if (same) f.set(flashes.subarray(0, Math.min(size, flashes.length)));
    flashes = f;
    const m = new Uint8Array(size);
    if (same) m.set(dim.subarray(0, Math.min(size, dim.length)));
    dim = m;
    for (let i = 0; i < count; i += 1) fill(d, i);
    lineKey = '';
    upload();
  }

  /** Curves bowed towards the middle, coloured from one end to the other. */
  function buildLines(shape: 0 | 1): void {
    const key = `${shape}${theme}`;
    if (key === lineKey || !data || !ready) return;
    lineKey = key;
    const S = shape ? data.posB : data.pos;
    const out: number[] = [];
    const steps = 20;
    for (const l of wanted) {
      const p = S.subarray(l.from * 3, l.from * 3 + 3), q = S.subarray(l.to * 3, l.to * 3 + 3);
      const mid = [0, 1, 2].map((k) => (p[k] + q[k]) * 0.5 * (shape ? 1 : 0.45) + (shape && k === 1 ? 0.25 : 0));
      const ends = l.danger ? [rgb(DANGER[theme]), rgb(DANGER[theme])] : [l.from, l.to].map((i) => rgb(KIND_META[data!.kinds[data!.kind[i]]][theme]));
      for (let s = 0; s < steps; s += 1) {
        for (const t of [s / steps, (s + 1) / steps]) {
          const u = 1 - t;
          for (let k = 0; k < 3; k += 1) out.push(u * u * p[k] + 2 * u * t * mid[k] + t * t * q[k]);
          out.push(l.dashed ? t : -1);
          for (let k = 0; k < 3; k += 1) out.push(ends[0][k] * u + ends[1][k] * t);
          out.push(l.strength);
        }
      }
    }
    lineVertices = out.length / 8;
    lineLayout(lineArray, lineBuffer, new Float32Array(out));
  }

  let waiting: ReturnType<typeof setTimeout> | undefined;
  function wait(steps: number): void {
    waiting = setTimeout(() => {
      if (document.visibilityState !== 'visible') return wait(steps); // browsers may hold it back until the page is seen
      if (steps > 1) return wait(steps - 1);
      losses = 2;
      onLost(true);
    }, WAIT_STEP_MS);
  }
  const lost = (e: Event) => {
    e.preventDefault(); // or the browser never gives it back
    ready = false;
    losses += 1;
    clearTimeout(waiting);
    if (losses > 2) return; // given up already
    if (losses > 1) onLost(true);
    else wait(WAIT_STEPS);
  };
  const restored = () => {
    clearTimeout(waiting);
    if (losses > 1) return;
    build();
    upload();
    lineKey = '';
    onLost(false);
  };
  canvas.addEventListener('webglcontextlost', lost);
  canvas.addEventListener('webglcontextrestored', restored);
  build();

  return {
    setDots,
    updateDots(d, indexes, now) {
      if (d !== data || d.count !== count || d.shown.length !== size) return setDots(d, now);
      nowS = now;
      for (const i of indexes) fill(d, i);
      if (!ready) return; // sent with everything else once the context is back
      gl.bindVertexArray(dotArray);
      send(0, d.pos);
      send(1, d.posB);
      send(2, colour);
      send(3, state);
    },
    setDim(next) {
      dim.set(next.subarray(0, dim.length));
      send(5, dim);
    },
    setLines(next) {
      wanted = next;
      lineVertices = 0;
      lineKey = '';
    },
    flash(indexes, at) {
      for (const i of indexes) flashes[i] = clock(at);
      lit = at;
      send(4, flashes);
    },
    busy: (at) => at - lit < FLASH_MS,
    draw(s, view, at) {
      if (!ready) return;
      if (s.theme !== theme && data) {
        theme = s.theme;
        for (let i = 0; i < count; i += 1) fill(data, i);
        send(2, colour);
        lineKey = '';
      }
      theme = s.theme;
      const ratio = Math.min(2, globalThis.devicePixelRatio || 1) * s.quality.scale;
      const w = Math.max(1, Math.round(view.w * ratio)), h = Math.max(1, Math.round(view.h * ratio));
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      const light = s.theme === 'light';
      gl.viewport(0, 0, w, h);
      gl.clearColor(BACKGROUND[s.theme][0], BACKGROUND[s.theme][1], BACKGROUND[s.theme][2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, light ? gl.ONE_MINUS_SRC_ALPHA : gl.ONE);
      const use = (p: Program, values: Record<string, number>) => {
        gl.useProgram(p.program);
        gl.uniform2f(p.at.get('uRot')!, s.camera.yaw, s.camera.pitch);
        gl.uniform3f(p.at.get('uCam')!, s.camera.x, s.camera.y, s.camera.zoom);
        gl.uniform1f(p.at.get('uAspect')!, view.w / view.h);
        for (const [name, value] of Object.entries(values)) { const u = p.at.get(name); if (u) gl.uniform1f(u, value); }
      };
      if (s.outline > 0 && s.morph === 0) {
        use(lines, { uLight: light ? 1 : 0, uAlpha: s.outline * (light ? 0.45 : 0.3) });
        gl.bindVertexArray(outlineArray);
        gl.drawArrays(gl.LINES, 0, outlineCount);
      }
      if (wanted.length && (s.morph === 0 || s.morph === 1)) {
        buildLines(s.morph);
        use(lines, { uLight: light ? 1 : 0, uAlpha: light ? 0.8 : 0.7 });
        gl.bindVertexArray(lineArray);
        gl.drawArrays(gl.LINES, 0, lineVertices);
      }
      if (!count) return;
      use(dots, {
        uMorph: s.morph, uNow: Number.isFinite(s.now) ? s.now - base : 3.4e38, uSpan: s.span, uT: clock(at), uH: h,
        uGain: Math.min(1.5, (7000 / count) ** 0.62), uScale: s.dotScale, uLight: light ? 1 : 0, uGlow: s.quality.glow ? 1 : 0, uHold: s.reducedMotion ? HOLD_S : 0
      });
      gl.bindVertexArray(dotArray);
      gl.drawArrays(gl.POINTS, 0, count);
    },
    dispose() {
      clearTimeout(waiting);
      canvas.removeEventListener('webglcontextlost', lost);
      canvas.removeEventListener('webglcontextrestored', restored);
      ready = false;
      // Browsers allow only a few contexts at once: give this one back now, not when memory is next cleaned.
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  };
}
