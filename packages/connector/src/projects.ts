import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, parse, resolve, sep } from 'node:path';

export interface Project {
  id: string;
  name: string;
  /** Nothing of it is read or written. */
  excluded: boolean;
}
interface Entry { name: string; root: string; excluded: boolean }

/** The folder as the system spells it, so that one folder has one name. */
function real(folder: string): string {
  const full = resolve(folder);
  try { return realpathSync.native(full); } catch { return full; }
}
/** The same for a path that may not be there yet: as far as it is. */
function realNear(path: string, seen: Map<string, string>): string {
  let found = seen.get(path);
  if (found === undefined) {
    // From the top: most of the words asked about are no files, and lie in the same folder.
    const [up, name] = [dirname(path), basename(path)];
    const at = up === path ? path : join(realNear(up, seen), name);
    try { found = lstatSync(at).isSymbolicLink() ? realpathSync.native(at) : at; } catch { found = at; }
    seen.set(path, found);
  }
  return found;
}
const key = (folder: string) => (process.platform === 'win32' ? folder.toLowerCase() : folder);
const idOf = (root: string) => createHash('sha256').update(key(root)).digest('hex').slice(0, 16);

function* upwards(folder: string): Generator<string> {
  for (let at = folder; ; at = dirname(at)) {
    yield at;
    if (dirname(at) === at) return;
  }
}

/** The main folder of the git repository, also for a folder deep in it or a worktree of it. Null outside git. */
export function rootOf(folder: string): string | null {
  for (const at of upwards(real(folder))) {
    const git = join(at, '.git');
    try {
      if (statSync(git).isDirectory()) return at;
      // A worktree says where its part of the repository lies, and that part says where the repository is.
      const gitDir = resolve(at, /^gitdir: (.+)$/m.exec(readFileSync(git, 'utf8'))![1].trim());
      try {
        const common = resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim());
        return basename(common) === '.git' ? real(dirname(common)) : at;
      } catch { return at; } // a submodule: a project of its own
    } catch { /* look one folder up */ }
  }
  return null;
}

/** The projects of this home folder, kept in projects.json. */
export function projectList(home: string, { gitRoot = rootOf } = {}) {
  const file = join(home, 'projects.json');
  const entries = new Map<string, Entry>();
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { projects: Record<string, Entry> };
    for (const [id, e] of Object.entries(saved.projects)) {
      if (/^[0-9a-f]{16}$/.test(id) && typeof e?.root === 'string') entries.set(id, { name: String(e.name), root: e.root, excluded: e.excluded === true });
    }
  } catch (error) {
    // Only names and what is left out are lost: a folder finds its vault by itself.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') renameSync(file, `${file}.damaged-${Date.now()}`);
  }

  const save = () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(`${file}.new`, `${JSON.stringify({ projects: Object.fromEntries(entries) }, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${file}.new`, file);
  };
  const show = (id: string): Project => { const e = entries.get(id)!; return { id, name: e.name, excluded: e.excluded }; };
  const swallowsNothing = (folder: string) => dirname(folder) === folder || key(folder) === key(real(homedir()));

  function root(folder: string): string {
    const at = real(folder);
    const repository = gitRoot(at);
    if (repository) return repository;
    for (const up of upwards(at)) if ((up === at || !swallowsNothing(up)) && entries.has(idOf(up))) return up;
    return at;
  }

  return {
    /** The project a folder belongs to; a new one is added. */
    of(folder: string): Project {
      const at = root(folder);
      const id = idOf(at);
      if (!entries.has(id)) {
        entries.set(id, { name: basename(at) || parse(at).root, root: at, excluded: false });
        save();
      }
      return show(id);
    },
    /** Whether a folder's project is left out. Adds nothing. */
    excluded: (folder: string): boolean => entries.get(idOf(root(folder)))?.excluded === true,
    /** Whether one of these paths, there or not, lies in a project that is left out. Quick when none is. */
    leftOut(paths: Iterable<string>): boolean {
      const roots = [...entries.values()].filter((e) => e.excluded).map((e) => key(e.root));
      if (!roots.length) return false;
      const seen = new Map<string, string>();
      for (const path of new Set(paths)) {
        const at = key(realNear(path, seen));
        if (roots.some((r) => at === r || at.startsWith(r.endsWith(sep) ? r : r + sep)) && entries.get(idOf(root(path)))?.excluded) return true;
      }
      return false;
    },
    get: (id: string): Project | undefined => (entries.has(id) ? show(id) : undefined),
    all: (): Project[] => [...entries.keys()].map(show),
    change({ id, name, excluded }: { id: string; name?: string; excluded?: boolean }): Project | undefined {
      const e = entries.get(id);
      if (!e) return undefined;
      if (name?.trim()) e.name = name.trim().slice(0, 200);
      if (excluded !== undefined) e.excluded = excluded;
      save();
      return show(id);
    }
  };
}
