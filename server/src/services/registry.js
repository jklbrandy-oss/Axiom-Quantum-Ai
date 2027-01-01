// Registry of configurable strategies, API providers and the token universe.
import { execute, query, queryOne, transaction } from '../db/index.js';
import { config, providerStatus } from '../config/index.js';
import { STRATEGY_DEFINITIONS, STRATEGY_MAP, isStrategyUnavailable } from './strategies.js';
import { TOKENS } from '../data/universe.js';
import { seedDefaults } from './settings.js';

function parse(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function seedStrategies() {
  const now = Date.now();
  transaction(() => {
    for (const def of STRATEGY_DEFINITIONS) {
      const existing = queryOne('SELECT * FROM strategies WHERE id = ?', [def.id]);
      // Unavailable strategies (UNKNOWN input feed) can never be enabled, not
      // even by a stale DB row - the seed forces them off on every boot.
      const forcedOff = isStrategyUnavailable(def.id);
      if (!existing) {
        execute(
          'INSERT INTO strategies (id, name, description, enabled, weight, params, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [def.id, def.name, def.description, def.enabled && !forcedOff ? 1 : 0, def.weight, JSON.stringify(def.params), now]
        );
      } else {
        const params = { ...def.params, ...parse(existing.params, {}) };
        if (forcedOff) {
          execute('UPDATE strategies SET name = ?, description = ?, params = ?, enabled = 0, updated_at = ? WHERE id = ?', [
            def.name,
            def.description,
            JSON.stringify(params),
            now,
            def.id,
          ]);
        } else {
          execute('UPDATE strategies SET name = ?, description = ?, params = ? WHERE id = ?', [
            def.name,
            def.description,
            JSON.stringify(params),
            def.id,
          ]);
        }
      }
    }
  });
}

export function getStrategyConfigs() {
  const rows = query('SELECT * FROM strategies ORDER BY rowid ASC');
  return rows.map((row) => {
    const def = STRATEGY_MAP.get(row.id);
    const unavailable = isStrategyUnavailable(row.id);
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      enabled: unavailable ? false : Boolean(row.enabled),
      unavailable,
      unavailableReason: unavailable ? 'Input feed is UNKNOWN (simulated/absent) - strategy excluded from every vote' : null,
      weight: row.weight,
      params: { ...(def?.params || {}), ...parse(row.params, {}) },
      defaultParams: def?.params || {},
      updatedAt: row.updated_at,
    };
  });
}

export function updateStrategy(id, patch = {}) {
  const def = STRATEGY_MAP.get(id);
  if (!def) {
    const error = new Error(`Unknown strategy "${id}"`);
    error.status = 404;
    throw error;
  }
  const row = queryOne('SELECT * FROM strategies WHERE id = ?', [id]);
  const nextParams = { ...def.params, ...parse(row?.params, {}) };
  if (patch.params && typeof patch.params === 'object') {
    for (const key of Object.keys(def.params)) {
      const value = Number(patch.params[key]);
      if (Number.isFinite(value)) nextParams[key] = value;
    }
  }
  let weight = row?.weight ?? def.weight;
  if (patch.weight !== undefined) {
    const value = Number(patch.weight);
    if (Number.isFinite(value)) weight = Math.max(0, Math.min(5, value));
  }
  let enabled = row ? Boolean(row.enabled) : def.enabled;
  if (patch.enabled !== undefined) enabled = Boolean(patch.enabled);
  // Unavailable strategies (UNKNOWN input feed) stay locked off.
  if (isStrategyUnavailable(id)) enabled = false;
  execute('UPDATE strategies SET enabled = ?, weight = ?, params = ?, updated_at = ? WHERE id = ?', [
    enabled ? 1 : 0,
    weight,
    JSON.stringify(nextParams),
    Date.now(),
    id,
  ]);
  return getStrategyConfigs().find((s) => s.id === id);
}

export function seedProviders() {
  const now = Date.now();
  for (const p of providerStatus()) {
    execute(
      `INSERT INTO api_providers (id, name, category, description, status, enabled, env_keys, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, category = excluded.category,
         description = excluded.description, status = excluded.status, enabled = excluded.enabled,
         env_keys = excluded.env_keys, updated_at = excluded.updated_at`,
      [p.id, p.name, p.category, p.description, p.status, p.configured ? 1 : 0, JSON.stringify(p.envKeys), now]
    );
  }
}

export function getProviders() {
  const meta = new Map(config.providers.map((p) => [p.id, p]));
  return query('SELECT * FROM api_providers ORDER BY category, name').map((p) => {
    const def = meta.get(p.id);
    return {
      id: p.id,
      name: p.name,
      category: p.category,
      description: p.description,
      status: p.status,
      enabled: Boolean(p.enabled),
      keyless: Boolean(def?.keyless),
      mode: def?.keyless ? 'keyless' : p.status === 'ready' ? 'api-key' : 'unconfigured',
      envKeys: parse(p.env_keys, []),
      updatedAt: p.updated_at,
    };
  });
}

export function seedTokens() {
  const now = Date.now();
  transaction(() => {
    for (const token of TOKENS) {
      execute(
        `INSERT INTO tokens (symbol, name, chain, category, mint, data_source, metadata, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(symbol) DO UPDATE SET name = excluded.name, chain = excluded.chain, category = excluded.category,
           mint = excluded.mint, metadata = excluded.metadata, updated_at = excluded.updated_at`,
        [token.symbol, token.name, token.chain, token.category, token.mint, 'simulated', JSON.stringify({ simulated: true }), now, now]
      );
    }
  });
}

export function getTokens() {
  return query('SELECT * FROM tokens ORDER BY symbol').map((t) => ({
    symbol: t.symbol,
    name: t.name,
    chain: t.chain,
    category: t.category,
    mint: t.mint,
    dataSource: t.data_source,
    createdAt: t.created_at,
  }));
}

export function seedCore() {
  seedDefaults();
  seedStrategies();
  seedProviders();
  seedTokens();
}
