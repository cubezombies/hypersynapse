// Builds everything a release consists of into release/: the service with the vault window, both clients, and their
// checksums. Then it unpacks them into an empty folder outside the repository's packages and uses them from there.
//   node scripts/release.mjs [--skip-build] [--program-only]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { build } from 'esbuild';

const root = resolve(import.meta.dirname, '..');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const windows = process.platform === 'win32';
const exe = windows ? 'hypersynapse-service.exe' : 'hypersynapse-service';
const python = process.env.PYTHON ?? (windows ? 'python' : 'python3');
const release = join(root, 'release');
const stage = join(root, 'tmp', 'release');
const run = (command, args, options = {}) => execFileSync(command, args, { cwd: root, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', ...options });
// npm is a script on Windows: run its JavaScript instead of a shell.
const npm = (args, options) => (process.env.npm_execpath ? run(process.execPath, [process.env.npm_execpath, ...args], options) : run('npm', args, { shell: windows, ...options }));
const write = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };

for (const dir of [release, stage]) { rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true }); }

/** The licence of the Node.js inside the program: from its installation, or from its own release. */
async function nodeLicence() {
  for (const file of [join(dirname(process.execPath), 'LICENSE'), join(dirname(process.execPath), '..', 'LICENSE')]) {
    if (existsSync(file) && readFileSync(file, 'utf8').startsWith('Node.js is licensed')) return readFileSync(file, 'utf8');
  }
  const answer = await fetch(`https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`);
  if (!answer.ok) throw new Error(`no licence for Node.js ${process.version}: ${answer.status}`);
  return answer.text();
}

async function program() {
  const name = `hypersynapse-${version}-${windows ? 'windows' : process.platform}-${process.arch}`;
  const dir = join(stage, name);
  for (const file of [exe, 'hypersynapse-sqlite.node']) cpSync(join(root, 'packages', 'service', 'dist', file), join(dir, file));
  cpSync(join(root, 'packages', 'ui', 'dist'), join(dir, 'vault-window'), { recursive: true });
  for (const file of ['LICENSE', 'THIRD-PARTY-NOTICES.md']) cpSync(join(root, file), join(dir, file));
  write(join(dir, 'NODE-LICENSE.txt'), await nodeLicence());
  write(join(dir, 'README.txt'), `HyperSynapse ${version}

${exe} and hypersynapse-sqlite.node belong together: ship both, in the same folder.

For your coding tools: put this folder where it can stay, then run one of these in it.
  ${windows ? '.\\' : './'}${exe} setup claude-code
  ${windows ? '.\\' : './'}${exe} setup opencode
  ${windows ? '.\\' : './'}${exe} setup grok
Guide: https://github.com/cubezombies/hypersynapse/blob/v${version}/docs/coding-tools.md

For your own app: vault-window is the page your app shows the user. It needs a bridge to the vault.
Guide: https://github.com/cubezombies/hypersynapse/blob/v${version}/docs/integration.md
`);
  const archive = `${name}${windows ? '.zip' : '.tar.gz'}`;
  // Windows has a tar that writes zip files. Name it in full: Git's own tar cannot.
  if (windows) run(join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-a', '-cf', join(release, archive), '-C', stage, name]);
  else run('tar', ['-czf', join(release, archive), '-C', stage, name]);
  return archive;
}

async function typescriptClient() {
  const dir = join(stage, 'client');
  const entry = join(root, 'packages', 'client-ts', 'src', 'index.ts');
  const common = { entryPoints: [entry], bundle: true, platform: 'node', target: 'node22', logLevel: 'warning' };
  await Promise.all([build({ ...common, format: 'cjs', outfile: join(dir, 'dist', 'index.js') }), build({ ...common, format: 'esm', outfile: join(dir, 'dist', 'index.mjs') })]);

  // The types of both packages, with the inner package named by its place.
  const types = join(dir, 'types');
  run(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '--declaration', '--emitDeclarationOnly', '--strict', '--skipLibCheck', '--target', 'ES2022',
    '--module', 'NodeNext', '--types', 'node', '--rootDir', join(root, 'packages'), '--outDir', types, entry, join(root, 'packages', 'protocol', 'src', 'index.ts')]);
  for (const file of readdirSync(types, { recursive: true }).filter((f) => f.endsWith('.d.ts'))) {
    const at = join(types, file);
    const to = relative(dirname(at), join(types, 'protocol', 'src', 'index.js')).split(sep).join('/');
    writeFileSync(at, readFileSync(at, 'utf8').replaceAll(/(['"])@hypersynapse\/protocol\1/g, `'${to.startsWith('.') ? to : `./${to}`}'`));
  }

  for (const file of ['LICENSE', 'THIRD-PARTY-NOTICES.md']) cpSync(join(root, file), join(dir, file));
  cpSync(join(root, 'packages', 'client-ts', 'README.md'), join(dir, 'README.md'));
  const { zod } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).devDependencies;
  write(join(dir, 'package.json'), `${JSON.stringify({
    name: '@hypersynapse/client', version, license: 'Apache-2.0',
    description: 'TypeScript client for HyperSynapse, a local memory vault for apps that use a language model',
    repository: { type: 'git', url: 'git+https://github.com/cubezombies/hypersynapse.git', directory: 'packages/client-ts' },
    engines: { node: '>=22' },
    main: 'dist/index.js', module: 'dist/index.mjs', types: 'types/client-ts/src/index.d.ts',
    exports: { '.': { types: './types/client-ts/src/index.d.ts', import: './dist/index.mjs', require: './dist/index.js' } },
    files: ['dist', 'types', 'THIRD-PARTY-NOTICES.md'],
    dependencies: { zod } // for the types only: the code has it built in
  }, null, 2)}\n`);
  npm(['pack', '--silent', '--pack-destination', release], { cwd: dir });
  return `hypersynapse-client-${version}.tgz`;
}

function pythonClient() {
  // From a copy: building leaves folders behind.
  const from = join(root, 'packages', 'client-py');
  const dir = join(stage, 'client-py');
  cpSync(from, dir, { recursive: true, filter: (f) => !/__pycache__|egg-info|[\\/]tests/.test(relative(from, f)) });
  cpSync(join(root, 'LICENSE'), join(dir, 'LICENSE'));
  run(python, ['-m', 'pip', 'wheel', '--quiet', '--disable-pip-version-check', '--no-deps', '--wheel-dir', release, dir]);
  return `hypersynapse_client-${version}-py3-none-any.whl`;
}

/** Use the files the way someone who downloaded them would. */
function tryOut([archive, client, wheel]) {
  const dir = join(stage, 'try');
  mkdirSync(dir, { recursive: true });
  run(windows ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar', ['-xf', join(release, archive), '-C', dir]);
  const service = join(dir, archive.replace(/\.(zip|tar\.gz)$/, ''), exe);
  write(join(dir, 'package.json'), '{"private":true}\n');
  npm(['install', '--silent', '--no-audit', '--no-fund', '--ignore-scripts', join(release, client)], { cwd: dir });
  const use = (given, text) => `const vault = await createVault({ command: ${given}[2], vaultPath: ${given}[3], appId: 'try' });
  await vault.modelApi.write({ kind: 'knowledge', title: 'Released', body: 'and it works' });
  const text${text} = formatForPrompt(await vault.modelApi.recall({ query: 'released' }));
  if (!text.includes('and it works') || vault.info.serviceVersion !== '${version}') throw new Error('wrong answer: ' + text);
  await vault.close();`;
  const script = use('process.argv', '');
  write(join(dir, 'types.mts'), `import { createVault, formatForPrompt } from '@hypersynapse/client';\n${use('(process.argv as string[])', ': string')}\n// @ts-expect-error: the types are real\nvault.modelApi.approveRule;\n`);
  write(join(dir, 'esm.mjs'), `import { createVault, formatForPrompt } from '@hypersynapse/client';\n${script}\n`);
  write(join(dir, 'cjs.cjs'), `const { createVault, formatForPrompt } = require('@hypersynapse/client');\n(async () => {\n${script}\n})().catch((e) => { console.error(e); process.exit(1); });\n`);
  write(join(dir, 'use.py'), `import sys
sys.path.insert(0, sys.argv[3])
from hypersynapse_client import create_vault, format_for_prompt
with create_vault(command=sys.argv[1], vault_path=sys.argv[2], app_id="try") as vault:
    vault.model_api.write(kind="knowledge", title="Released", body="and it works")
    assert "and it works" in format_for_prompt(vault.model_api.recall(query="released"))
    assert vault.info["serviceVersion"] == "${version}"
`);
  run(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit', '--strict', '--target', 'ES2022', '--module', 'NodeNext', '--types', 'node',
    '--typeRoots', join(root, 'node_modules', '@types'), 'types.mts'], { cwd: dir });
  run(process.execPath, ['esm.mjs', service, join(dir, 'esm.db')], { cwd: dir });
  run(process.execPath, ['cjs.cjs', service, join(dir, 'cjs.db')], { cwd: dir });
  run(python, ['-I', 'use.py', service, join(dir, 'py.db'), join(release, wheel)], { cwd: dir });
}

if (!process.argv.includes('--skip-build')) for (const what of ['service', 'ui']) npm(['run', '--silent', `build:${what}`]);
run(process.execPath, [join(root, 'scripts', 'notices.mjs'), '--check']);
const only = process.argv.includes('--program-only');
const files = only ? [await program()] : [await program(), await typescriptClient(), pythonClient()];
if (!only) tryOut(files);
write(join(release, 'SHA256SUMS.txt'), files.map((f) => `${createHash('sha256').update(readFileSync(join(release, f))).digest('hex')}  ${f}\n`).join(''));
console.log(readFileSync(join(release, 'SHA256SUMS.txt'), 'utf8'));
