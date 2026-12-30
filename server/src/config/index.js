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
    provider: process.env.AXIOM_AI_PROVIDER || 'heuristic',
    model: process.env.AXIOM_AI_MODEL || 'axiom-quantum-local',
    apiKeyConfigured: Boolean(process.env.AXIOM_AI_API_KEY),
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
      description: 'External AI market analyst (heuristic analyst used when absent).',
      envKeys: ['AXIOM_AI_API_KEY'],
    },
  ],
};

export function providerStatus() {
  return config.providers.map((p) => {
    const envConfigured = p.envKeys.every((k) => Boolean(process.env[k]));
    // Keyless providers (DEX Screener) are ready without any credential.
    const configured = Boolean(p.keyless) || envConfigured;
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
