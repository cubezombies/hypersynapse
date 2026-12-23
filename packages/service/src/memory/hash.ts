import { createHash } from 'node:crypto';

/** Text as the database gives it back: half a surrogate pair is stored as U+FFFD. */
const stored = (s: string) => Buffer.from(s, 'utf8').toString('utf8');

/**
 * The fingerprint of what a memory says, kept beside it so that a change nobody made is noticed. `tags` is the stored
 * JSON text. The health worker computes the same thing (health-worker.cjs); a test holds the two together.
 */
export function memoryHash(m: { kind: string; title: string; body: string; tags: string }): string {
  return createHash('sha256').update(JSON.stringify([m.kind, m.title, m.body, m.tags].map(stored))).digest('hex');
}
