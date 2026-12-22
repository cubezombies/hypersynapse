/**
 * One housekeeping run per vault at a time, and nothing that swaps the vault (a restore) while one is going.
 * Keyed by the call context, which a restore updates in place.
 */
const running = new WeakMap<object, Promise<unknown>>();

/** Run `fn` after any run already in flight for `key`. */
export function serialized<T>(key: object, fn: () => Promise<T>): Promise<T> {
  const next = (running.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  const tail = next.catch(() => {});
  running.set(key, tail);
  void tail.then(() => { if (running.get(key) === tail) running.delete(key); });
  return next;
}

/** Resolves once no housekeeping run is in flight for `key`. */
export async function housekeepingIdle(key: object): Promise<void> {
  while (running.has(key)) await running.get(key);
}
