// Credential patterns, by type name. A hit is reported by type only, never with the matched value.
const PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ['aws_access_key', /AKIA[0-9A-Z]{16}/],
  ['openai_key', /sk-[A-Za-z0-9_-]{20,}/],
  ['github_token', /gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{20,}/],
  ['slack_token', /xox[abprs]-[A-Za-z0-9-]{10,}/],
  ['private_key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['google_key', /AIza[0-9A-Za-z_-]{35}/],
  ['credential_assignment', /\b(password|passwd|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*\S{8,}/i]
];

export function scanSecrets(text: string): { type: string } | null {
  for (const [type, pattern] of PATTERNS) {
    if (pattern.test(text)) return { type };
  }
  return null;
}

/** What nobody decided to write down is hidden more broadly than what is refused: a false alarm costs a word. */
const ALSO_HIDDEN: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /(?<=:\/\/)[^\s/:@]*:[^\s/@]+(?=@)/g,
  /[\w-]*(password|passwd|secret|token|api[_-]?key)[\w-]*["']?\s*[:=]\s*("[^"]*"|'[^']*'|\S+)/gi,
  /--?[\w-]*(password|passwd|secret|token|api[_-]?key)\s+("[^"]*"|'[^']*'|\S+)/gi
];

/** The text without anything that looks like a credential. `scanSecrets` finds nothing in it. */
export function hideSecrets(text: string): string {
  const all = [...ALSO_HIDDEN, ...PATTERNS.map(([, p]) => new RegExp(p.source, p.flags.includes('i') ? 'gi' : 'g'))];
  return all.reduce((t, p) => t.replace(p, '[hidden]'), text);
}
