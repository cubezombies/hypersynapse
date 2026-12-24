import { expect, test } from 'vitest';
import { hideSecrets, scanSecrets } from '../src/secrets.js';

test.each([
  'password: hunter2hunter2', 'DB_PASSWORD=hunter2', 'curl -H "Authorization: Bearer hunter2.abcdef"', 'git clone https://me:hunter2@host/x',
  'login --token hunter2', '{"api_key": "hunter2 hunter2"}', 'API_TOKEN="hunter2 hunter2"',
  '-----BEGIN PRIVATE KEY-----\nhunter2\nhunter2\n-----END PRIVATE KEY-----', '-----BEGIN PRIVATE KEY-----\nhunter2 cut off',
  'DB_PASS=hunter2', 'DB_PWD="hunter2 x"', 'curl -u me:hunter2 https://x', 'curl --user "me:hunter2" https://x', 'mysql -u root -phunter2 shop', 'sshpass -p hunter2 ssh x',
  'docker login -u me -p hunter2', 'redis-cli -a hunter2 ping', 'git clone https://hunter2hunter2@host/x',
  ...['glpat-', 'npm_', 'hf_', 'dckr_pat_', 'sk_' + 'live_', 'rk_' + 'live_'].map((p) => `${p}hunter2${'a'.repeat(36)}`), `ey${'Jhunter2abc'}.eyJhunter2abcdef.hunter2abcdefghijk`,
  `sk-hunter2${'a'.repeat(20)}`, `ghp_hunter2${'a'.repeat(36)}`
])('hides %s', (text) => {
  const hidden = hideSecrets(`before ${text} after`);
  expect(hidden).not.toContain('hunter2');
  expect(hidden).toContain('before');
  expect(scanSecrets(hidden)).toBeNull();
});

test('leaves other text alone', () => {
  const text = 'npm run build failed: src/a.ts(3,1): error TS2304: Cannot find name';
  expect(hideSecrets(text)).toBe(text);
});

test('other uses of the same options stay, and a long line takes no time', () => {
  for (const text of ['mkdir -p a/b', 'passed: 3, failed: 1', 'git clone ssh://git@host/x', 'mysql -P 3306 -u root shop', 'docker run -p 80:80 x', 'bypass=1']) expect(hideSecrets(text)).toBe(text);
  const from = performance.now();
  for (const c of ['a', 'a-', '://', 'mysql ', 'ey', ' -u ']) hideSecrets(c.repeat(20_000 / c.length));
  expect(performance.now() - from).toBeLessThan(500);
});
