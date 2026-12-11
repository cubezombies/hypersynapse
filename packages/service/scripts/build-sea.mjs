// Build the standalone service: bundle src/main.ts to one CommonJS file, then wrap it in a Node single
// executable (Node 25.5+ `--build-sea`, no postject step).
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, '..');
const dist = join(pkg, 'dist');
const exe = join(dist, process.platform === 'win32' ? 'memory-vault-service.exe' : 'memory-vault-service');

mkdirSync(dist, { recursive: true });
rmSync(exe, { force: true });

await build({
  entryPoints: [join(pkg, 'src', 'main.ts')],
  outfile: join(dist, 'service.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['node:*'],
  logLevel: 'warning'
});

const config = join(pkg, 'sea-config.json');
writeFileSync(config, JSON.stringify({
  main: join('dist', 'service.cjs'),
  output: join('dist', process.platform === 'win32' ? 'memory-vault-service.exe' : 'memory-vault-service'),
  disableExperimentalSEAWarning: true,
  useCodeCache: false
}, null, 2) + '\n');

execFileSync(process.execPath, ['--build-sea', config], { cwd: pkg, stdio: 'inherit' });
console.log(`built ${exe}`);
