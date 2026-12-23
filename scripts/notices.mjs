// Writes THIRD-PARTY-NOTICES.md: the licences of everything inside the built programs, taken from the packages
// themselves. `--check` only says whether the file is up to date.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const read = (...p) => readFileSync(join(root, ...p), 'utf8').replace(/\r\n/g, '\n');
const version = (name) => JSON.parse(read('node_modules', name, 'package.json')).version;
const licence = (name) => read('node_modules', name, ['LICENSE', 'LICENSE.md', 'LICENSE.txt'].find((f) => existsSync(join(root, 'node_modules', name, f)))).trim();

const engine = read('node_modules', 'better-sqlite3-multiple-ciphers', 'deps', 'sqlite3', 'sqlite3.c');
/** The comment in the engine's source that holds `text`, without its stars. */
function comment(text) {
  const at = engine.indexOf(text);
  if (at < 0) throw new Error(`the engine's source no longer has: ${text}`);
  const from = engine.lastIndexOf('/*', at);
  return engine.slice(from + 2, engine.indexOf('*/', at)).split('\n').map((l) => l.replace(/^[ *]+/, '')).join('\n').trim();
}
const miniz = comment('Copyright 2013-2014 RAD Game Tools');
const MIT = miniz.slice(miniz.indexOf('Permission is hereby granted'));
const block = (text) => `\`\`\`text\n${text}\n\`\`\``;
const mitFor = (...holders) => block(`MIT License\n\n${holders.map((h) => `Copyright ${h}`).join('\n')}\n\n${MIT}`);

const out = `# Third-party notices

HyperSynapse itself is under the [Apache License 2.0](LICENSE). The built programs also contain the work of others, under the
licences below. This file is made by \`node scripts/notices.mjs\`.

## In hypersynapse-service

**Node.js** (MIT, with parts under other licences). The program contains the whole Node.js runtime. Its licence file is
long and differs by version: each release has it beside the program as \`NODE-LICENSE.txt\`, and it is at
<https://github.com/nodejs/node/blob/main/LICENSE>.

**ulid** ${version('ulid')} (MIT)

${block(licence('ulid'))}

**zod** ${version('zod')} (MIT)

${block(licence('zod'))}

**better-sqlite3-multiple-ciphers** ${version('better-sqlite3-multiple-ciphers')} (MIT)

${block(licence('better-sqlite3-multiple-ciphers'))}

## In hypersynapse-sqlite.node

This is the native part of better-sqlite3-multiple-ciphers (above). It contains:

**SQLite**, which is in the [public domain](https://www.sqlite.org/copyright.html).

**node-addon-api** ${version('node-addon-api')} (MIT)

${block(licence('node-addon-api'))}

**SQLite3 Multiple Ciphers** by Ulrich Telle, and **libaegis** by Frank Denis (MIT)

${mitFor(...['Ulrich Telle', 'Frank Denis'].map((n) => {
    const years = [...engine.matchAll(new RegExp(`\\(c\\) (\\d{4})(?:-(\\d{4}))? ${n}`, 'g'))].flatMap((m) => [m[1], m[2] ?? m[1]]).map(Number);
    return `(c) ${Math.min(...years)}-${Math.max(...years)} ${n}`;
  }))}

**miniz** (MIT)

${block(miniz)}

**SHA-2** by Olivier Gay (BSD, 3 clauses)

${block(comment('Olivier Gay <'))}

**MD5** by Alexander Peslyak, the **Argon2** reference code and **BLAKE2** code (public domain, CC0 or Apache 2.0), and
**ChaCha20-Poly1305** and **Ascon** code in the public domain. Their authors ask for no notice; thank you all the same.

## In the clients and the vault window

The Python client and the vault window contain no third-party code. The TypeScript client contains parts of **zod** (above).
`;

const file = join(root, 'THIRD-PARTY-NOTICES.md');
if (process.argv.includes('--check')) {
  if (!existsSync(file) || readFileSync(file, 'utf8').replace(/\r\n/g, '\n') !== out) {
    console.error('THIRD-PARTY-NOTICES.md is out of date: run `node scripts/notices.mjs`');
    process.exit(1);
  }
} else writeFileSync(file, out);
