import { vi } from 'vitest';

export const mem = {
  id: '01MEM', kind: 'knowledge', title: 'Rust ownership', body: 'Each value has one owner.', tags: ['rust'],
  status: 'active', origin: 'user', trust: 'trusted', confidence: 0.9, priority: null,
  createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-02T10:00:00.000Z', appId: 'vy',
  recallCount: 3, lastRecalledAt: '2026-12-03T10:00:00.000Z', helpfulCount: 2, unhelpfulCount: 0
};

/** Install window.vaultCall answering from a table (functions get the params). Returns the spy. */
export function mockBridge(table: Record<string, unknown>) {
  const spy = vi.fn(async (method: string, params: unknown) => {
    if (!(method in table)) throw Object.assign(new Error(`unmocked ${method}`), { code: -32601 });
    const v = table[method];
    return typeof v === 'function' ? (v as (p: unknown) => unknown)(params) : structuredClone(v);
  });
  (window as any).vaultCall = spy;
  return spy;
}

export function mockCall(method: string, value: unknown, table: Record<string, unknown> = {}) {
  return mockBridge({ 'memory.history': { items: [] }, 'links.list': { items: [] }, ...table, [method]: value });
}

export const flush = () => new Promise((r) => setTimeout(r, 0));
export const byText = (root: ParentNode, tag: string, text: string) =>
  [...root.querySelectorAll<HTMLElement>(tag)].find((e) => e.textContent?.trim() === text) ?? null;
export function type(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Answers `events.list` as the service does, from a list kept newest first: with `after`, what arrived since that mark. */
export const eventLog = (events: () => any[]) => (p: any) => {
  const all = events();
  const [n, id] = String(p.after ?? '0:').split(/:(.*)/s);
  const seq = Number(n);
  const reset = p.after !== undefined && seq > 0 && all[all.length - seq]?.id !== id;
  const items = p.after === undefined ? all : reset ? [] : all.slice(0, all.length - seq);
  return { items: items.slice(0, p.limit), nextCursor: items.length > p.limit ? 'more' : null, head: `${all.length}:${all[0]?.id ?? ''}`, reset };
};
