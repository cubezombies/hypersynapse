import { test, expect } from 'vitest';
import { scanSecrets } from '../src/safety/secrets.js';

// Fixtures are assembled at runtime so no literal credential-shaped string sits in the repo.
const j = (...parts: string[]) => parts.join('');
const cases: Array<[string, string, string]> = [
  ['aws_access_key', j('AK', 'IA', 'IOSFODNN7EXAMPLE'), j('AK', 'IA', 'IOSFODNN7EXAMP')],
  ['openai_key', j('s', 'k-', 'abcdefghijklmnopqrstuvwx'), j('s', 'k-', 'short')],
  ['github_token', j('gh', 'p_', 'a'.repeat(36)), j('gh', 'p_', 'a'.repeat(20))],
  ['github_token', j('github', '_pat_', 'A1'.repeat(11)), j('github', '_pat_', 'A1')],
  ['slack_token', j('xo', 'xb-', '1234567890-abc'), j('xo', 'xb-', '123')],
  ['private_key', j('-----BEGIN ', 'RSA PRIVATE', ' KEY-----'), '-----BEGIN PUBLIC KEY-----'],
  ['google_key', j('AI', 'za', 'B'.repeat(35)), j('AI', 'za', 'B'.repeat(20))],
  ['credential_assignment', j('Pass', 'word = ', 'hunter2hunter2'), 'password = short'],
  ['credential_assignment', j('API_', 'KEY: ', 'abcdefgh1234'), 'the api key is in the vault']
];

for (const [type, hit, miss] of cases) {
  test(`${type}: match and near-miss (${miss.slice(0, 12)}…)`, () => {
    expect(scanSecrets(`text before ${hit} text after`)).toEqual({ type });
    expect(scanSecrets(`text before ${miss} text after`)).toBeNull();
  });
}

test('plain prose is clean', () => {
  expect(scanSecrets('Prefer small commits; run the tests before pushing.')).toBeNull();
});
