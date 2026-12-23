/** A stored JSON text, or null when it is not there or damaged: for what the vault can do without. */
export function parsedOrNull<T>(text: string | null | undefined): T | null {
  if (text == null) return null;
  try { return JSON.parse(text) as T; } catch { return null; }
}

/** What a log or a warning may say about an error. The engine quotes a piece of a JSON text it cannot read, and that may be a memory. */
export const describe = (error: unknown): string =>
  error instanceof SyntaxError ? 'a stored text cannot be read' : error instanceof Error ? error.message : String(error);
