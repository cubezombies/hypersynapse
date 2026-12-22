import { el, button } from '../text.js';

/** How many of the shown memories were made in each slice of time, oldest to now. */
export function histogram(created: Float64Array, shown: Uint8Array, count: number, nowS: number, bins: number): { from: number; to: number; bins: number[] } {
  let from = nowS;
  for (let i = 0; i < count; i += 1) if (shown[i]) from = Math.min(from, created[i]);
  const out = new Array<number>(bins).fill(0);
  const span = nowS - from || 1;
  for (let i = 0; i < count; i += 1) {
    // A clock that once ran ahead leaves memories dated later than now: they count as now.
    if (shown[i]) out[Math.min(bins - 1, Math.floor(((Math.min(created[i], nowS) - from) / span) * bins))] += 1;
  }
  return { from, to: nowS, bins: out };
}

const BINS = 72;
const PLAY_S = 14;
const MONTH_S = 30.44 * 86_400;
const day = (s: number) => new Date(s * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

export interface Growth {
  element: HTMLElement;
  /** Seconds shown so far; Infinity when it is not being looked back at. */
  readonly now: number;
  readonly playing: boolean;
  readonly span: number;
  update(created: Float64Array, shown: Uint8Array, count: number): void;
  /** Move the playback on by `dt` seconds; true when the moment shown changed. */
  step(dt: number, reducedMotion: boolean): boolean;
}

/** The bar under the brain: when memories were made, and a playback of the vault growing. */
export function createGrowth(onChange: () => void): Growth {
  const bars = el('div', { class: 'growth-bars', 'aria-hidden': 'true' });
  const range = el('input', { type: 'range', min: 0, max: 1000, value: 1000, 'aria-label': 'Moment shown' });
  const when = el('span', { class: 'growth-when' });
  let h = { from: 0, to: 0, bins: [] as number[] };
  let now = Infinity;
  let playing = false;
  let waited = 0;

  const play = button('Watch it grow', () => {
    playing = !playing;
    if (playing && now === Infinity) now = h.from;
    waited = 0;
    show();
    onChange();
  });
  const show = () => {
    const live = now === Infinity;
    play.textContent = playing ? 'Pause' : 'Watch it grow';
    range.value = String(live ? 1000 : Math.round(((now - h.from) / (h.to - h.from || 1)) * 1000));
    when.textContent = h.to > h.from || !live ? day(live ? h.to : now) : '';
    range.setAttribute('aria-valuetext', when.textContent);
  };
  range.addEventListener('input', () => {
    playing = false;
    now = range.value === '1000' ? Infinity : h.from + (Number(range.value) / 1000) * (h.to - h.from);
    show();
    onChange();
  });

  return {
    element: el('div', { class: 'growth' }, play, el('div', { class: 'growth-track' }, bars, range), when),
    get now() { return now; },
    get playing() { return playing; },
    get span() { return playing ? h.to - h.from : 0; },
    update(created, shown, count) {
      h = histogram(created, shown, count, Date.now() / 1000, BINS);
      const top = Math.max(1, ...h.bins);
      bars.replaceChildren(...h.bins.map((n) => {
        const bar = el('span', {});
        bar.style.height = n ? `${Math.max(6, (n / top) * 100)}%` : '0';
        return bar;
      }));
      play.disabled = range.disabled = h.to <= h.from;
      show();
    },
    step(dt, reducedMotion) {
      if (!playing) return false;
      const span = h.to - h.from;
      if (reducedMotion) {
        // No motion: whole months, one still picture after another.
        const stepS = Math.max(MONTH_S, span / 24);
        waited += dt;
        if (waited < PLAY_S / Math.max(1, span / stepS)) return false;
        waited = 0;
        now += stepS;
      } else now += (span / PLAY_S) * dt;
      if (now >= h.to) { now = Infinity; playing = false; }
      show();
      return true;
    }
  };
}
