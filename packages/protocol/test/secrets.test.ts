import { expect, test } from 'vitest';
import { hideSecrets, scanSecrets } from '../src/secrets.js';

test.each([
  'password: hunter2hunter2', 'DB_PASSWORD=hunter2', 'curl -H "Authorization: Bearer hunter2.abcdef"', 'git clone https://me:hunter2@host/x',
  'login --token hunter2', '{"api_key": "hunter2 hunter2"}', 'API_TOKEN="hunter2 hunter2"',
  '-----BEGIN PRIVATE KEY-----\nhunter2\nhunter2\n-----END PRIVATE KEY-----', '-----BEGIN PRIVATE KEY-----\nhunter2 cut off',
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
