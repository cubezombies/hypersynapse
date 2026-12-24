// Build the standalone service: dist/hypersynapse-service(.exe) and, beside it, dist/hypersynapse-sqlite.node (the database
// engine's native code, which an app must ship together with the program). Bundle src/program.ts to one CommonJS file, then wrap it in a Node single
// executable (Node 25.5+ `--build-sea`, no postject step).
import { build } from 'esbuild';
import { build as buildPage } from 'vite';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, '..');
const dist = join(pkg, 'dist');
const exe = join(dist, process.platform === 'win32' ? 'hypersynapse-service.exe' : 'hypersynapse-service');

mkdirSync(dist, { recursive: true });
rmSync(exe, { force: true });

// The engine's prebuilt file for this platform. The program only loads the exact file it was built with.
const engineRoot = resolve(dirname(createRequire(import.meta.url).resolve('better-sqlite3-multiple-ciphers')), '..');
const engine = join(engineRoot, 'prebuilds', `${process.platform}-${process.arch}.node`);
copyFileSync(engine, join(dist, 'hypersynapse-sqlite.node'));
const engineHash = createHash('sha256').update(readFileSync(engine)).digest('hex');

// The page of the memory window, all files in one.
const ui = resolve(pkg, '..', 'ui');
await buildPage({ root: ui, logLevel: 'warn' });
const page = readdirSync(join(ui, 'dist'), { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
writeFileSync(join(dist, 'ui.json'), JSON.stringify(Object.fromEntries(page.map((f) => [relative(join(ui, 'dist'), f).replaceAll('\\', '/'), readFileSync(f, 'base64')]))));

const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['node:*'],
  logLevel: 'warning'
};
await build({
  ...common,
  entryPoints: [join(pkg, 'src', 'program.ts')],
  outfile: join(dist, 'service.cjs'),
  define: { __ENGINE_SHA256__: JSON.stringify(engineHash), 'import.meta.url': '"file:///packaged"' }
});
const workers = { 'checkpoint-worker': 'store', 'health-worker': 'health' };
for (const [name, folder] of Object.entries(workers)) {
  await build({ ...common, entryPoints: [join(pkg, 'src', folder, `${name}.cjs`)], outfile: join(dist, `${name}.cjs`) });
}

const config = join(pkg, 'sea-config.json');
writeFileSync(config, JSON.stringify({
  main: join('dist', 'service.cjs'),
  output: join('dist', process.platform === 'win32' ? 'hypersynapse-service.exe' : 'hypersynapse-service'),
  disableExperimentalSEAWarning: true,
  useCodeCache: false,
  assets: { 'ui.json': join('dist', 'ui.json'), ...Object.fromEntries(Object.keys(workers).map((name) => [name, join('dist', `${name}.cjs`)])) }
}, null, 2) + '\n');

execFileSync(process.execPath, ['--build-sea', config], { cwd: pkg, stdio: 'inherit' });
// A Mac with an Apple chip starts no program whose signature does not fit. This one names nobody.
if (process.platform === 'darwin') execFileSync('codesign', ['--sign', '-', '--force', exe], { stdio: 'inherit' });
console.log(`built ${exe} and hypersynapse-sqlite.node`);
