// Credential patterns, by type name. A hit is reported by type only, never with the matched value.
const PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ['aws_access_key', /A[KS]IA[0-9A-Z]{16}/],
  ['openai_key', /sk-[A-Za-z0-9_-]{20,}/],
  ['github_token', /gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{20,}/],
  ['slack_token', /xox[abprs]-[A-Za-z0-9-]{10,}/],
  ['gitlab_token', /glpat-[\w-]{20,}/],
  ['stripe_key', /[sr]k_live_[A-Za-z0-9]{16,}/],
  ['npm_token', /npm_[A-Za-z0-9]{36,}/],
  ['huggingface_token', /hf_[A-Za-z0-9]{30,}/],
  ['docker_token', /dckr_pat_[\w-]{20,}/],
  ['jwt', /(?<![\w-])eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{16,}/],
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

/**
 * What nobody decided to write down is hidden more broadly than what is refused: a false alarm costs a word. A first group is
 * kept. Each pattern starts at the beginning of a word or has a limit, so that a long line takes no time.
 */
const ALSO_HIDDEN: readonly RegExp[] = [
  /()-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /()\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /(:\/\/)(?!git@)[^\s/@]{1,2000}(?=@)/g,
  /()(?<![\w-])[\w-]*(?:password|passwd|secret|token|api[_-]?key)[\w-]{0,60}["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)/gi,
  /()(?<![\w-])(?:[\w-]*[_-])?(?:pass|pwd)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)/gi,
  /()(?<![\w-])--?[\w-]*(?:password|passwd|secret|token|api[_-]?key)\s+(?:"[^"]*"|'[^']*'|\S+)/gi,
  // Programs that take a password in an option of another name.
  /((?:^|\s)(?:-u|--user|--proxy-user)(?:\s+|=))(?:"[^"\n]*:[^"\n]*"|'[^'\n]*:[^'\n]*'|[^\s:"']{1,200}:\S+)/g,
  /(\b(?:mysql|mariadb)\w*\b[^\n|;&]{0,300}?\s-p)(?:"[^"]*"|'[^']*'|[^\s"']\S*)/g,
  /(\bsshpass\s+-p\s*)(?:"[^"]*"|'[^']*'|\S+)/g,
  /(\b(?:docker|podman|helm)\b[^\n|;&]{0,200}?\blogin\b[^\n|;&]{0,200}?\s-p\s*)(?:"[^"]*"|'[^']*'|\S+)/g,
  /(\bredis-cli\b[^\n|;&]{0,200}?\s-a\s*)(?:"[^"]*"|'[^']*'|\S+)/g
];

/** The text without anything that looks like a credential. `scanSecrets` finds nothing in it. */
export function hideSecrets(text: string): string {
  const hidden = ALSO_HIDDEN.reduce((t, p) => t.replace(p, '$1[hidden]'), text);
  return PATTERNS.reduce((t, [, p]) => t.replace(new RegExp(p.source, p.flags.includes('i') ? 'gi' : 'g'), '[hidden]'), hidden);
}
