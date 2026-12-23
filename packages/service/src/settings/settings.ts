import type { Db } from '../store/sqlite.js';
import { SETTING_DEFAULTS, SETTING_KEYS, SettingValuesSchema, VaultError, ERROR_CODES, type SettingKey, type RecallWeights } from '@hypersynapse/protocol';
import { parsedOrNull } from '../store/stored.js';
import { tx } from '../store/db.js';
import type { Ctx, Handlers } from '../rpc/dispatch.js';

type Source = 'builtin' | 'host' | 'user';
type Values = Partial<Record<SettingKey, unknown>>;
type Value<K extends SettingKey> = K extends 'recall.weights' ? RecallWeights : (typeof SETTING_DEFAULTS)[K] extends readonly unknown[]
  ? string[]
  : (typeof SETTING_DEFAULTS)[K] extends boolean ? boolean : number;

/** A stored value, or undefined if it is damaged: it then counts as not set. */
function usable(key: string, text: string): unknown {
  const parsed = SettingValuesSchema.safeParse({ [key]: parsedOrNull(text) });
  return parsed.success ? (parsed.data as Record<string, unknown>)[key] : undefined;
}

function stored(db: Db): Map<string, { value: unknown; source: 'host' | 'user' }> {
  const rows = db.prepare('SELECT key, value_json, source FROM settings').all() as Array<{ key: string; value_json: string; source: 'host' | 'user' }>;
  return new Map(rows.flatMap((r) => {
    const value = usable(r.key, r.value_json);
    return value === undefined ? [] : [[r.key, { value, source: r.source }] as const];
  }));
}

/** The value in force for one key: the user's, else the host's, else the built-in default. */
export function getSetting<K extends SettingKey>(db: Db, key: K): Value<K> {
  const row = db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key) as { value_json: string } | undefined;
  return ((row && usable(key, row.value_json)) ?? SETTING_DEFAULTS[key]) as Value<K>;
}

export function getSettings(db: Db) {
  const rows = stored(db);
  return {
    items: SETTING_KEYS.map((key) => {
      const row = rows.get(key);
      return { key, value: row ? row.value : SETTING_DEFAULTS[key], source: (row ? row.source : 'builtin') as Source };
    })
  };
}

function validated(values: Values): Values {
  const parsed = SettingValuesSchema.safeParse(values);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => ({ path: i.path.map(String), message: i.message }));
    throw new VaultError(ERROR_CODES.INVALID_PARAMS, 'invalid settings', { issues });
  }
  return parsed.data as Values;
}

/** User action: change keys (source 'user'); `clear` returns keys to the host or built-in default. */
export function setSettings(ctx: Ctx, { values, clear = [] }: { values: Values; clear?: SettingKey[] }) {
  const ok = validated(values);
  return tx(ctx.db, () => {
    const put = ctx.db.prepare(`INSERT INTO settings(key, value_json, source) VALUES(?, ?, 'user')
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, source = 'user'`);
    for (const [key, value] of Object.entries(ok)) if (value !== undefined) put.run(key, JSON.stringify(value));
    const drop = ctx.db.prepare('DELETE FROM settings WHERE key = ?');
    for (const key of clear) drop.run(key);
    return getSettings(ctx.db);
  });
}

/** Host defaults: replace values the host set before, never values the user chose. */
export function setHostDefaults(ctx: Ctx, { values }: { values: Values }) {
  const ok = validated(values);
  return tx(ctx.db, () => {
    const put = ctx.db.prepare(`INSERT INTO settings(key, value_json, source) VALUES(?, ?, 'host')
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json WHERE settings.source = 'host'`);
    for (const [key, value] of Object.entries(ok)) if (value !== undefined) put.run(key, JSON.stringify(value));
    return getSettings(ctx.db);
  });
}

export function settingsHandlers(): Handlers {
  return {
    'settings.get': (_p, ctx) => getSettings(ctx.db),
    'settings.set': (p, ctx) => setSettings(ctx, p),
    'settings.defaults': (p, ctx) => setHostDefaults(ctx, p)
  };
}
