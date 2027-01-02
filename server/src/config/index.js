// AXIOM QUANTUM AI - central configuration.
// All paths resolve relative to this project only. Nothing outside the
// AXIOM QUANTUM AI folder is read or written.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../core/logger.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SERVER_ROOT = path.resolve(here, '..', '..');
export const PROJECT_ROOT = path.resolve(SERVER_ROOT, '..');

// Load .env from the project root if it exists (requires Node >= 20.12).
const envFile = path.join(PROJECT_ROOT, '.env');
if (fs.existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(envFile);
  } catch {
    /* ignore malformed .env */
  }
}

const toInt = (value, fallback) => {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
};
const toNum = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};
const toBool = (value, fallback) => {
  if (value === undefined || value === null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
};

// AI analyst providers. "deepseek" is the external DeepSeek analyst (falls
// back to the local heuristic on missing key / 401 / 402 / 429 / parse error),
// "heuristic" is the deterministic local analyst with no external calls.
export const AI_PROVIDER_IDS = ['deepseek', 'heuristic'];

export function normalizeAiProvider(value, fallback = 'heuristic') {
  const candidate = String(value ?? '').trim().toLowerCase();
  if (AI_PROVIDER_IDS.includes(candidate)) return candidate;
  const fb = String(fallback ?? '').trim().toLowerCase();
  return AI_PROVIDER_IDS.includes(fb) ? fb : 'heuristic';
}

// Provider pinned by the deployment environment. Both AXIOM_AI_PROVIDER and the
// shorter AXIOM_PROVIDER alias are accepted; only a RECOGNISED provider id
// counts as pinned (a typo must not override a working stored setting).
const AI_PROVIDER_ENV_RAW = String(process.env.AXIOM_AI_PROVIDER || process.env.AXIOM_PROVIDER || '')
  .trim()
  .toLowerCase();
const AI_PROVIDER_FROM_ENV = AI_PROVIDER_IDS.includes(AI_PROVIDER_ENV_RAW);

// ---------------------------------------------------------------------------
// Data directory (where the SQLite file lives).
// AXIOM_DATA_DIR is honoured whenever it is actually writable (a Render
// persistent disk mounted at /var/data, a temp dir in tests, ...). It is NOT
// assumed to exist: on Render a disk is only mounted when one is attached to
// the service (paid instance + dashboard attachment); otherwise the path is
// absent, its parent (/var) is root-owned and the unprivileged app user gets
// EACCES from mkdir - which used to kill the boot inside getDb().
// So the directory is probed once here and falls back to <project>/data (the
// dev default, writable because the deploy owns the checkout), then the OS
// temp dir. The choice is logged and surfaced by /api/health -> storage.
// ---------------------------------------------------------------------------
const log = createLogger('config');
const DEFAULT_DATA_DIR = path.join(PROJECT_ROOT, 'data');

function ensureWritableDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.accessSync(dir, fs.constants.W_OK);
}

function resolveDataDir() {
  const requested = process.env.AXIOM_DATA_DIR
    ? path.resolve(PROJECT_ROOT, process.env.AXIOM_DATA_DIR)
    : DEFAULT_DATA_DIR;
  const candidates = [...new Set([requested, DEFAULT_DATA_DIR, path.join(os.tmpdir(), 'axiom-quantum-ai')])];
  let reason = null;
  for (const dir of candidates) {
    try {
      ensureWritableDir(dir);
      return { requested, dir, reason };
    } catch (error) {
      reason = error?.code || error?.message || String(error);
    }
  }
  // Unreachable in practice (the OS temp dir is writable). Keep the requested
  // path so the DB layer fails loudly instead of writing somewhere unknown.
  return { requested, dir: requested, reason };
}

const dataDirResolution = resolveDataDir();
const dataDir = dataDirResolution.dir;
const dataDirRel = path.relative(PROJECT_ROOT, dataDir) || '.';
const dataDirFallback = dataDir !== dataDirResolution.requested;
if (dataDirFallback) {
  log.warn(
    `AXIOM_DATA_DIR ${dataDirResolution.requested} is not writable (${dataDirResolution.reason}) - ` +
      `using ${dataDirRel} instead. Data is ephemeral (lost on redeploy/restart) until a persistent ` +
      `disk is attached at ${dataDirRel} or AXIOM_DATA_DIR points at a writable mount.`
  );
}

const webDist = path.join(PROJECT_ROOT, 'web', 'dist');
// Sampled once at boot. Surfaced as /api/health -> dashboard.built so a deploy
// that never built the frontend (wrong Root Directory, skipped `npm run build`)
// is visible instead of silently running API-only.
const dashboardBuilt = fs.existsSync(path.join(webDist, 'index.html'));

// Bind address. Managed hosts (Render and most container platforms) reach the
// process over the instance network and REQUIRE 0.0.0.0, while local loopback
// keeps the dev API off the LAN. HOST always wins when set explicitly.
const defaultHost = process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1';

export const config = {
  appName: 'AXIOM QUANTUM AI',
  version: '0.1.0',
  env: process.env.NODE_ENV || 'development',
  // PORT is injected by managed hosts; falls back to 4000 locally.
  port: toInt(process.env.PORT, 4000),
  host: process.env.HOST || defaultHost,
  paths: {
    projectRoot: PROJECT_ROOT,
    serverRoot: SERVER_ROOT,
    dataDir,
    dbFile: path.join(dataDir, process.env.AXIOM_DB_FILE || 'axiom-quantum.db'),
    webDist,
  },
  // SQLite storage location, sampled once at boot (see resolveDataDir above).
  // Surfaces as /api/health -> storage so a deploy that lost its persistent
  // disk reports `fallback: true` instead of looking healthy while writing to
  // an ephemeral folder. Paths are relative to the project root.
  storage: {
    dataDir: dataDirRel,
    requestedDir: path.relative(PROJECT_ROOT, dataDirResolution.requested) || '.',
    fallback: dataDirFallback,
    reason: dataDirResolution.reason,
  },
  // Built frontend presence (web/dist/index.html), fixed at boot.
  dashboard: {
    built: dashboardBuilt,
  },
  // ---------------------------------------------------------------------
  // SAFETY: This foundation build is paper-trading only. Live trading is
  // deliberately not implemented and cannot be toggled via env or API.
  // ---------------------------------------------------------------------
  trading: {
    mode: 'paper',
    liveTradingSupported: false,
    allowLiveTrading: false,
    paperOnly: true,
  },
  engine: {
    tickIntervalMs: Math.max(1500, toInt(process.env.AXIOM_TICK_MS, 4000)),
    historyBars: Math.max(120, toInt(process.env.AXIOM_HISTORY_BARS, 320)),
    barIntervalMs: 5 * 60 * 1000, // simulated 5m bars
    autoTrade: toBool(process.env.AXIOM_AUTO_TRADE, true),
    // Market-data provider: 'dexscreener' (keyless public API, default) or
    // 'simulated' (offline deterministic feed). Runtime changeable through
    // PATCH /api/settings { engine: { dataSource } }.
    dataSource: process.env.AXIOM_MARKET_DATA_PROVIDER || 'dexscreener',
    dexRefreshMs: Math.max(5000, toInt(process.env.AXIOM_DEX_REFRESH_MS, 20000)),
    dexTimeoutMs: Math.max(2000, toInt(process.env.AXIOM_DEX_TIMEOUT_MS, 8000)),
  },
  // Solana JSON-RPC (on-chain reads alongside the keyless DEX Screener feed).
  // The credential lives only in SOLANA_RPC_URL and is never logged: status
  // output exposes the endpoint redacted (see services/solanaRpcReader.js).
  solanaRpc: {
    url: process.env.SOLANA_RPC_URL || '',
    refreshMs: Math.max(30000, toInt(process.env.AXIOM_RPC_REFRESH_MS, 120000)),
    timeoutMs: Math.max(2000, toInt(process.env.AXIOM_RPC_TIMEOUT_MS, 8000)),
  },
  // Axiom.trade READ-ONLY market data (price fallback only). Only presence flags
  // live in config - the tokens are read from env by services/axiomData.js, kept
  // in class-private fields and never stored, returned or logged. No order /
  // swap / signing endpoint is ever referenced by the adapter.
  axiomData: {
    enabled: toBool(process.env.AXIOM_DATA_ENABLED, true),
    accessTokenConfigured: Boolean(process.env.AXIOM_ACCESS_TOKEN),
    refreshTokenConfigured: Boolean(process.env.AXIOM_REFRESH_TOKEN),
    baseUrl: (process.env.AXIOM_API_BASE_URL || 'https://api.axiom.trade').replace(/\/+$/, ''),
    paths: {
      price: process.env.AXIOM_PRICE_PATH || '/price',
      refresh: process.env.AXIOM_REFRESH_PATH || '/auth/refresh',
      // DORMANT migration-list slot (Phase 2). Empty = disabled. It is validated
      // by assertReadOnlyPath() like every other Axiom path and is only used by
      // scripts/axiomProbe.js - the desk does not read it until a probe actually
      // returns a 200 JSON migration list (api.axiom.trade currently answers 425
      // on every path, so the field stays empty and the pasted list is the feed).
      migrated: process.env.AXIOM_MIGRATED_PATH || '',
    },
    refreshMs: Math.max(15000, toInt(process.env.AXIOM_DATA_REFRESH_MS, 30000)),
    timeoutMs: Math.max(2000, toInt(process.env.AXIOM_DATA_TIMEOUT_MS, 8000)),
  },
  paper: {
    startingBalance: toNum(process.env.AXIOM_STARTING_BALANCE, 100000),
    feeBps: toNum(process.env.AXIOM_FEE_BPS, 10),
    slippageBps: toNum(process.env.AXIOM_SLIPPAGE_BPS, 5),
  },
  ai: {
    // AXIOM_AI_PROVIDER (alias: AXIOM_PROVIDER) is authoritative at BOOT: the
    // stored settings row `ai.provider` is what runs at runtime (services/
    // settings.js getAiSettings + services/aiIntelligence.js
    // describeIntelligence), but an explicit env value is re-applied on every
    // start (applyAiProviderEnv) so a row left behind by an older deploy - or a
    // wiped ephemeral database - cannot silently revert the deploy.
    provider: AI_PROVIDER_FROM_ENV ? AI_PROVIDER_ENV_RAW : 'heuristic',
    // True when the deploy pinned a RECOGNISED provider id in the environment.
    providerFromEnv: AI_PROVIDER_FROM_ENV,
    model: process.env.AXIOM_AI_MODEL || '',
    apiKeyConfigured: Boolean(process.env.DEEPSEEK_API_KEY || process.env.AXIOM_AI_API_KEY),
    deepseek: {
      model: process.env.DEEPSEEK_MODEL || 'deepseek-chat',
      endpoint: process.env.DEEPSEEK_ENDPOINT || 'https://api.deepseek.com/chat/completions',
      timeoutMs: Math.min(30000, Math.max(2000, toInt(process.env.DEEPSEEK_TIMEOUT_MS, 8000))),
      retries: Math.min(3, Math.max(0, toInt(process.env.DEEPSEEK_MAX_RETRIES, 2))),
      backoffMs: Math.min(3000, Math.max(100, toInt(process.env.DEEPSEEK_BACKOFF_MS, 400))),
    },
    // Trade-analysis brain policy (services/tradeBrain.js). DeepSeek is the sole
    // AI trade-analysis brain for the desk + scanner. FAIL-CLOSED by default:
    // while DeepSeek is degraded (missing key, 401/402/429, timeout, invalid
    // JSON) no entry is opened and the local heuristic verdict is advisory-only.
    // AXIOM_AI_FALLBACK_ON_DEGRADED=true is the only escape hatch (logged).
    tradeBrain: {
      fallbackOnDegraded: toBool(process.env.AXIOM_AI_FALLBACK_ON_DEGRADED, false),
    },
    // Scanner/analyst overlay (paper-only). The budget + cache keep the LLM off
    // the hot tick path: at most maxSymbolsPerTick calls per tick, at most
    // maxCallsPerMinute overall, one call per symbol per ttlMinutes.
    analyst: {
      enabled: toBool(process.env.AXIOM_ANALYST_ENABLED, true),
      ttlMinutes: Math.min(60, Math.max(1, toInt(process.env.AXIOM_ANALYST_TTL_MINUTES, 5))),
      minRereviewMs: 60000,
      maxCallsPerMinute: Math.min(60, Math.max(1, toInt(process.env.AXIOM_ANALYST_MAX_CALLS_PER_MINUTE, 12))),
      maxSymbolsPerTick: Math.min(10, Math.max(1, toInt(process.env.AXIOM_ANALYST_MAX_SYMBOLS_PER_TICK, 3))),
      insightRefreshMinutes: Math.min(120, Math.max(1, toInt(process.env.AXIOM_INSIGHT_REFRESH_MINUTES, 5))),
    },
  },
  // Provider registry metadata. Credentials are read from env by future
  // adapters and are never persisted in the database.
  providers: [
    {
      id: 'solana-rpc',
      name: 'Solana RPC',
      category: 'blockchain',
      description: 'On-chain reads for Solana wallets, tokens and transactions.',
      envKeys: ['SOLANA_RPC_URL'],
    },
    {
      id: 'birdeye',
      name: 'Birdeye',
      category: 'market-data',
      description: 'Solana token prices, OHLCV and holder analytics.',
      envKeys: ['BIRDEYE_API_KEY'],
    },
    {
      id: 'jupiter',
      name: 'Jupiter',
      category: 'routing',
      description: 'Swap routing and quote aggregation on Solana.',
      envKeys: ['JUPITER_API_KEY'],
    },
    {
      id: 'dexscreener',
      name: 'DEX Screener',
      category: 'market-data',
      description: 'DEX pair discovery, liquidity and volume feeds. Keyless public API - no API key required.',
      envKeys: ['DEXSCREENER_API_KEY'],
      keyless: true, // works without DEXSCREENER_API_KEY; the key is optional and never sent
    },
    {
      id: 'axiom-data',
      name: 'Axiom.trade (read-only market data)',
      category: 'market-data',
      description:
        'Token prices from Axiom.trade used as a read-only price fallback. Prices only - no order, swap, signing, withdrawal or transfer endpoint is ever called.',
      envKeys: ['AXIOM_ACCESS_TOKEN', 'AXIOM_REFRESH_TOKEN'],
    },
    {
      id: 'ai-model',
      name: 'AI Intelligence Model',
      category: 'ai',
      description: 'External AI market analyst (DeepSeek when configured, local heuristic analyst otherwise).',
      envKeys: ['DEEPSEEK_API_KEY'],
      envKeysAny: ['AXIOM_AI_API_KEY'],
    },
    {
      id: 'deepseek',
      name: 'DeepSeek',
      category: 'ai',
      description:
        'DeepSeek chat-completions analyst (JSON mode) for the intelligence engine and the new-listing approval layer. Paper-only: it reviews, it never places orders.',
      envKeys: ['DEEPSEEK_API_KEY'],
    },
  ],
};

export function providerStatus() {
  return config.providers.map((p) => {
    const envConfigured = p.envKeys.every((k) => Boolean(process.env[k]));
    // Optional aliases (e.g. legacy AXIOM_AI_API_KEY) also satisfy the provider.
    const aliasConfigured = Array.isArray(p.envKeysAny) && p.envKeysAny.some((k) => Boolean(process.env[k]));
    // Keyless providers (DEX Screener) are ready without any credential.
    const configured = Boolean(p.keyless) || envConfigured || aliasConfigured;
    return {
      id: p.id,
      name: p.name,
      category: p.category,
      description: p.description,
      envKeys: p.envKeys,
      keyless: Boolean(p.keyless),
      mode: p.keyless ? 'keyless' : envConfigured ? 'api-key' : 'unconfigured',
      envConfigured,
      configured,
      status: configured ? 'ready' : 'not_configured',
    };
  });
}
