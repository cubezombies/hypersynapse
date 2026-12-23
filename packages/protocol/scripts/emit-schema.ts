import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { METHODS, METHOD_NAMES, PROTOCOL_VERSION, FORMAT_VERSION, ERROR_CODES, LIMITS } from '../src/index.js';

const out = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'schema', 'protocol.json');

const methods: Record<string, unknown> = {};
for (const name of METHOD_NAMES) {
  const m = METHODS[name];
  methods[name] = {
    scope: m.scope,
    params: z.toJSONSchema(m.params, { io: 'input' }),
    result: z.toJSONSchema(m.result, { io: 'output' })
  };
}

const doc = { protocolVersion: PROTOCOL_VERSION, formatVersion: FORMAT_VERSION, methods, errors: ERROR_CODES, limits: LIMITS };
await mkdir(dirname(out), { recursive: true });
await writeFile(out, JSON.stringify(doc, null, 2) + '\n', 'utf8');
console.log(`wrote ${out} (${METHOD_NAMES.length} methods)`);
