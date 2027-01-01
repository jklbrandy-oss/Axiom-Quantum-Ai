// Settings store (JSON values in SQLite). Trading mode is hard-locked to paper.
import { execute, queryOne } from '../db/index.js';
import { config, AI_PROVIDER_IDS, normalizeAiProvider } from '../config/index.js';
import { DEFAULT_RISK_CONFIG, mergeRiskConfig } from './riskManager.js';
import { DEFAULT_HONEYPOT_FILTERS } from './honeypot.js';
import { DEFAULT_SOCIAL_CONFIG } from './socialMonitor.js';
import { DEFAULT_SMART_MONEY_CONFIG } from './smartMoney.js';
import { DEFAULT_DEEPSEEK_CONFIG } from './deepSeek.js';

export const DEFAULT_DESK_CONFIG = {
  enabled: true,
  // Entry band CENTRE in hours: entries fire only when the listing is ~4h old.
  // The band is [windowHours*60 - entryAgeToleranceMinutes, windowHours*60 + entryAgeToleranceMinutes]
  // = 3h55m..4h05m by default (see entryBand() in newListingDesk.js).
  windowHours: 4,
  entryAgeToleranceMinutes: 5, // band half-width around the centre (5m -> 235m..245m)
  retainPastBandMinutes: 30, // keep a listing tracked/visible this long after its band closes
  spawnEveryMinutes: 45, // cadence for simulated fresh launches (they enter the band 3h55m later)
  maxTrackedListings: 24,
  maxRiskPill: 20, // risk pill above this is a SKIP
  paperAutoTrade: true, // paper-only execution toggle for the desk
  maxNewEntriesPerTick: 1,
  pendingTtlMinutes: 20,
  aiRefreshMinutes: 5, // re-run the DeepSeek review when the context signature changes or TTL expires
  reentryCooldownMinutes: 20, // do not re-enter the same symbol right after an exit
  // --- entry safety 1/2 (added after the QUIET stop-out, 2026-12-31) ---------
  // Core rule: entries require the symbol to be present in the LIVE market feed
  // (/api/health marketData.liveSymbols == dexScreenerProvider.live). A listing
  // without a resolved live DEX pair (live=false, dataSource=simulated) runs a
  // generated price walk: a 1.5% stop there is a coin flip on modelled noise
  // (7%/tick sigma -> P(stop on the next tick) ~ 41%), not a liquidity event.
  // Such listings stay tracked for visibility but can never open a paper
  // position (status NON_LIVE_SKIP). This is the only new key that ships ON.
  requireLiveFeed: true,
  // --- entry safety 2/2: confirmation window (0 = off, ships disabled) ------
  // A pending BUY fills only once the plan is at least `entryConfirmTicks`
  // engine ticks old AND the feed range over that same N-tick window is
  // <= `entryShockMaxPct` (no launch-window spike). Recommended when enabling:
  // entryConfirmTicks 1 / entryShockMaxPct 5 (one 4s tick + <=5% range).
  entryConfirmTicks: 0,
  entryShockMaxPct: 0,
  // --- optional conviction sizing (off by default, ships disabled) ----------
  // DeepSeek confidence may only SHRINK a desk entry:
  // scale = clamp(confidence / 100, confidenceSizingFloor, 1). Never enlarges.
  // A missing/zero confidence (heuristic fallback) fails open at 1.
  confidenceSizing: false,
  confidenceSizingFloor: 0.5,
};

// Market-data provider ids accepted by the engine (runtime selectable).
export const MARKET_DATA_PROVIDERS = ['dexscreener', 'simulated'];

export function normalizeDataSource(value, fallback = config.engine.dataSource) {
  const candidate = String(value ?? '').trim().toLowerCase();
  if (MARKET_DATA_PROVIDERS.includes(candidate)) return candidate;
  const fb = String(fallback ?? '').trim().toLowerCase();
  return MARKET_DATA_PROVIDERS.includes(fb) ? fb : 'dexscreener';
}

export const DEFAULT_SETTINGS = {
  tradingMode: 'paper', // hard locked to paper in this build
  autoTrade: true,
  risk: { ...DEFAULT_RISK_CONFIG },
  scanner: { minLiquidityUsd: 5_000_000, minVolume24hUsd: 500_000, minQuantScore: 45, maxRiskLevel: 'HIGH' },
  engine: {
    buyThreshold: 0.35,
    sellThreshold: -0.35,
    minConfidence: 35,
    autoTradeMinConfidence: 45,
    dataSource: config.engine.dataSource, // 'dexscreener' (keyless) | 'simulated'
    // New-listing-only entry policy: the general auto engine may only enter a
    // symbol that is a new listing AND inside the ~4h entry band. Everything
    // else stays monitor/exit-only (the desk is the single entry path).
    newListingsOnly: true,
    // On-chain Solana RPC reads (mint supply + slot) attached alongside the
    // DEX Screener feed. Only effective when SOLANA_RPC_URL is configured.
    solanaRpc: Boolean(config.solanaRpc.url),
    // Axiom.trade READ-ONLY price fallback (prices only, used when DEX Screener
    // has no live pair for a symbol). Runtime toggle; only effective when
    // AXIOM_ACCESS_TOKEN is present in the environment.
    axiomData: Boolean(config.axiomData.accessTokenConfigured),
  },
  ai: { provider: config.ai.provider, autoInsights: true },
  day: { key: '', startEquity: 0 },
  week: { key: '', startEquity: 0 },
  cooldowns: {},
  desk: { ...DEFAULT_DESK_CONFIG },
  honeypot: { ...DEFAULT_HONEYPOT_FILTERS },
  social: { ...DEFAULT_SOCIAL_CONFIG },
  smartMoney: { ...DEFAULT_SMART_MONEY_CONFIG },
  deepSeek: { ...DEFAULT_DEEPSEEK_CONFIG },
};

const EDITABLE_KEYS = ['autoTrade', 'risk', 'scanner', 'engine', 'ai', 'cooldowns', 'desk', 'honeypot', 'social', 'smartMoney', 'deepSeek'];

function parse(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function getSetting(key, fallback = null) {
  const row = queryOne('SELECT value FROM settings WHERE key = ?', [key]);
  if (!row) return fallback ?? DEFAULT_SETTINGS[key] ?? null;
  return parse(row.value, fallback ?? DEFAULT_SETTINGS[key] ?? null);
}

export function setSetting(key, value) {
  execute(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, JSON.stringify(value), Date.now()]
  );
  return value;
}

export function getSettings() {
  const out = {};
  for (const [key, def] of Object.entries(DEFAULT_SETTINGS)) out[key] = getSetting(key, def);
  out.tradingMode = 'paper';
  out.engine = getEngineConfig(); // merged defaults so engine.dataSource is always present + valid
  out.ai = getAiSettings(); // normalised: provider is always deepseek | heuristic
  return out;
}

function validateAiPatch(patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    const error = new Error('ai settings must be an object, for example { "provider": "deepseek" }.');
    error.status = 400;
    error.code = 'INVALID_AI_SETTINGS';
    throw error;
  }
  if (patch.provider !== undefined && !AI_PROVIDER_IDS.includes(String(patch.provider).trim().toLowerCase())) {
    const error = new Error(`Unknown AI provider "${patch.provider}". Allowed providers: ${AI_PROVIDER_IDS.join(', ')}.`);
    error.status = 400;
    error.code = 'INVALID_AI_PROVIDER';
    throw error;
  }
  if (patch.autoInsights !== undefined && typeof patch.autoInsights !== 'boolean') {
    const error = new Error('ai.autoInsights must be a boolean.');
    error.status = 400;
    error.code = 'INVALID_AI_SETTINGS';
    throw error;
  }
}

export function updateSettings(patch = {}) {
  if (patch.tradingMode && patch.tradingMode !== 'paper') {
    const error = new Error('Live trading is not supported in AXIOM QUANTUM AI. Operating mode is locked to PAPER.');
    error.status = 403;
    error.code = 'LIVE_TRADING_DISABLED';
    throw error;
  }
  // Validate before writing anything so a bad AI provider can never leave a
  // half-applied patch behind.
  if (patch.ai !== undefined) validateAiPatch(patch.ai);
  const updated = [];
  for (const key of EDITABLE_KEYS) {
    if (patch[key] === undefined) continue;
    const current = getSetting(key, DEFAULT_SETTINGS[key]);
    let next;
    if (key === 'risk') next = mergeRiskConfig({ ...current, ...patch.risk });
    else if (key === 'cooldowns') next = { ...current, ...patch.cooldowns };
    else if (key === 'ai') {
      next = { ...current, ...patch.ai };
      if (patch.ai.provider !== undefined) next.provider = String(patch.ai.provider).trim().toLowerCase();
    } else if (typeof current === 'object' && current !== null && typeof patch[key] === 'object') next = { ...current, ...patch[key] };
    else next = patch[key];
    setSetting(key, next);
    updated.push(key);
  }
  return { updated, settings: getSettings() };
}

export function seedDefaults() {
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    const exists = queryOne('SELECT key FROM settings WHERE key = ?', [key]);
    if (exists) continue;
    setSetting(key, key === 'autoTrade' ? config.engine.autoTrade : value);
  }
  migrateSettings();
  applyAiProviderEnv();
}

// Keys added to the shipped defaults AFTER a settings row was already stored
// (stored objects override defaults, so an old row would silently keep the old
// behaviour for anything it already carries). This back-fills ONLY keys that
// are missing from the stored object - a key the user has already set (for
// example engine.newListingsOnly=false) is never overwritten. Idempotent.
const MIGRATED_FIELDS = {
  desk: [
    'entryAgeToleranceMinutes',
    'retainPastBandMinutes',
    'requireLiveFeed',
    'entryConfirmTicks',
    'entryShockMaxPct',
    'confidenceSizing',
    'confidenceSizingFloor',
  ],
  engine: ['newListingsOnly', 'axiomData'],
  risk: ['minHoldBars', 'maxTradesPerDay'],
};

export function migrateSettings() {
  const migrated = [];
  for (const [key, fields] of Object.entries(MIGRATED_FIELDS)) {
    const row = queryOne('SELECT value FROM settings WHERE key = ?', [key]);
    if (!row) continue;
    const stored = parse(row.value, null);
    if (!stored || typeof stored !== 'object') continue;
    const missing = fields.filter((field) => stored[field] === undefined);
    if (!missing.length) continue;
    const defaults = key === 'risk' ? DEFAULT_RISK_CONFIG : DEFAULT_SETTINGS[key];
    const next = { ...stored };
    for (const field of missing) next[field] = defaults[field];
    setSetting(key, next);
    migrated.push(`${key}.${missing.join('+')}`);
  }
  return migrated;
}

export function getScannerConfig() {
  return { ...DEFAULT_SETTINGS.scanner, ...getSetting('scanner', DEFAULT_SETTINGS.scanner) };
}

export function getEngineConfig() {
  const merged = { ...DEFAULT_SETTINGS.engine, ...getSetting('engine', DEFAULT_SETTINGS.engine) };
  return {
    ...merged,
    dataSource: normalizeDataSource(merged.dataSource),
    // Env gate + runtime toggle: without SOLANA_RPC_URL there is no on-chain
    // reader, whatever the stored setting says.
    solanaRpc: Boolean(config.solanaRpc.url) && merged.solanaRpc !== false,
    // Same pattern for the read-only Axiom price fallback: no AXIOM_ACCESS_TOKEN
    // -> no client, whatever the stored setting says.
    axiomData: Boolean(config.axiomData.accessTokenConfigured) && merged.axiomData !== false,
  };
}

export function getRiskConfig() {
  return mergeRiskConfig(getSetting('risk', DEFAULT_RISK_CONFIG));
}

export function getDeskConfig() {
  return { ...DEFAULT_DESK_CONFIG, ...getSetting('desk', DEFAULT_DESK_CONFIG) };
}

export function getHoneypotConfig() {
  return { ...DEFAULT_HONEYPOT_FILTERS, ...getSetting('honeypot', DEFAULT_HONEYPOT_FILTERS) };
}

export function getSocialConfig() {
  return { ...DEFAULT_SOCIAL_CONFIG, ...getSetting('social', DEFAULT_SOCIAL_CONFIG) };
}

export function getSmartMoneyConfig() {
  return { ...DEFAULT_SMART_MONEY_CONFIG, ...getSetting('smartMoney', DEFAULT_SMART_MONEY_CONFIG) };
}

export function getDeepSeekConfig() {
  return { ...DEFAULT_DEEPSEEK_CONFIG, ...getSetting('deepSeek', DEFAULT_DEEPSEEK_CONFIG) };
}

// An explicitly configured AXIOM_AI_PROVIDER (alias AXIOM_PROVIDER) wins over a
// stored settings row on EVERY boot. Without this a row seeded by an older
// deploy - or a wiped ephemeral database on a host without a persistent disk -
// silently kept the app on 'heuristic' while the deployment environment asked
// for 'deepseek'. Returns the provider it forced, or null when nothing changed.
export function applyAiProviderEnv() {
  if (!config.ai.providerFromEnv) return null;
  const current = getSetting('ai', DEFAULT_SETTINGS.ai);
  if (current && current.provider === config.ai.provider) return null;
  setSetting('ai', { ...DEFAULT_SETTINGS.ai, ...(current || {}), provider: config.ai.provider });
  return config.ai.provider;
}

// Runtime AI provider selection. At runtime the stored settings row wins (the
// Settings select may change it until the next boot); applyAiProviderEnv()
// re-asserts an explicitly configured env provider at boot. providerSource
// reports which of the two is actually in effect. Unknown stored values degrade
// to the env/default provider instead of throwing.
export function getAiSettings() {
  const merged = { ...DEFAULT_SETTINGS.ai, ...getSetting('ai', DEFAULT_SETTINGS.ai) };
  const provider = normalizeAiProvider(merged.provider, config.ai.provider);
  return {
    ...merged,
    provider,
    autoInsights: merged.autoInsights !== false,
    providerSource: config.ai.providerFromEnv && provider === config.ai.provider ? 'env' : 'settings',
  };
}

