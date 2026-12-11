/** Word tokens: runs of Unicode letters and digits, lower-cased. */
export function wordTokens(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

/**
 * An FTS5 query built from the text's word tokens, each double-quoted so the text never becomes FTS syntax,
 * joined with OR. Returns null when the text has no tokens.
 */
export function ftsQuery(text: string): string | null {
  const tokens = [...new Set(wordTokens(text))];
  return tokens.length ? tokens.map((t) => `"${t}"`).join(' OR ') : null;
}

/** Dice coefficient over two texts' word-token sets: 2|A∩B| / (|A|+|B|), in 0..1. */
export function tokenDice(a: string, b: string): number {
  const A = new Set(wordTokens(a));
  const B = new Set(wordTokens(b));
  if (A.size === 0 || B.size === 0) return 0;
  let shared = 0;
  for (const t of A) if (B.has(t)) shared += 1;
  return (2 * shared) / (A.size + B.size);
}
