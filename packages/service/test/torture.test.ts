import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');

/** The torture run in a program of its own, as people start it. */
function torture(...args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    execFile(process.execPath, ['--import', 'tsx', join(ROOT, 'scripts', 'torture.mjs'), '--source', '--jobs', '4', ...args], { cwd: ROOT, maxBuffer: 1 << 26, windowsHide: true },
      (error, out) => done({ code: error ? Number(error.code) : 0, out }));
  });
}

test('a short torture run loses nothing', async () => {
  const { code, out } = await torture('--seed', '1', '--kills', '20', '--damage', '40', '--full', '10', '--cuts', '10');
  expect(out).not.toContain('FAILED');
  expect(code).toBe(0);
  const { parts } = JSON.parse(readFileSync(join(ROOT, 'tmp', 'torture-1.json'), 'utf8'));
  expect(Object.values(parts as Record<string, { rounds: number }>).map((p) => p.rounds).sort((a, b) => a - b)).toEqual([10, 10, 20, 40]);
}, 180_000);

test.each(['kills', 'full', 'damage', 'cuts'])('a lost memory is noticed: %s', async (part) => {
  const { code, out } = await torture('--seed', '2', '--part', part, `--${part}`, '4', '--inject', 'lost');
  expect(code).toBe(1);
  expect(out).toMatch(new RegExp(`FAILED ${part} round \\d+ .*(gone|neither)`));
}, 120_000);

test.each(['kills', 'full'])('a lost decision of the user is noticed: %s', async (part) => {
  const { code, out } = await torture('--seed', '2', '--part', part, `--${part}`, '12', '--inject', 'decision');
  expect(code).toBe(1);
  expect(out).toMatch(/the user (took|called) .* gone/);
}, 120_000);
