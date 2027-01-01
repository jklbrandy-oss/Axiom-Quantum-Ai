// Trading engine: the engine tick loop. Each tick advances the simulated
// market, updates whale flows, rescans the universe, evaluates every strategy,
// applies risk checks and executes PAPER trades. Live execution is impossible.
import { config } from '../config/index.js';
import { eventBus } from '../core/eventBus.js';
import { logEvent } from '../core/activity.js';
import { execute } from '../db/index.js';
import { SimulatedMarketProvider } from './marketProvider.js';
import { DexScreenerProvider } from './dexScreenerProvider.js';
import { computeSnapshot } from './snapshot.js';
import { evaluateSignal } from './strategyEngine.js';
import { getStrategyConfigs } from './registry.js';
import { getSettings, getScannerConfig, getEngineConfig, getRiskConfig, getSetting, setSetting, normalizeDataSource, getDeskConfig } from './settings.js';
import * as paper from './paperTrading.js';
import * as whales from './whaleTracker.js';
import { buildScan, saveScans } from './tokenScanner.js';
import { computeRegime, runInsightPass } from './aiIntelligence.js';
import { analystGate, markAnalystApplied, warmAnalystCache } from './aiAnalyst.js';
import { unknownFlow } from './tradeBrain.js';
import { canOpenPosition } from './riskManager.js';
import { bootstrapDesk, deskTick, listingAgeState } from './newListingDesk.js';
import { feedGate, noteFeedGateShadow } from './feedQuality.js';
import { getListingCatalog } from '../data/newListings.js';
import { axiomStatusLine } from './axiomData.js';
import { assertNoSecretMaterial } from '../core/security.js';

const KEEP_SIGNALS = 500;

const state = {
  running: false,
  timer: null,
  busy: false,
  tickCount: 0,
  lastTickAt: null,
  lastTickMs: null,
  startedAt: null,
  lastError: null,
  lastErrorAt: 0,
  regime: null,
};

let provider = null;
let providerKind = null;
let dataSourceNoted = false; // one-shot flag for the settled provider-status log
let rpcStateNoted = false; // one-shot flag for the first on-chain (RPC) status log
let lastRpcLive = null; // last reported Solana RPC health (null = never reported)
let lastRpcError = null; // last reported Solana RPC error (avoids repeat logs)
let axiomStateNoted = false; // one-shot flag for the first Axiom price-fallback log
let lastAxiomLive = null; // last reported Axiom feed health (null = never reported)
let lastAxiomError = null; // last reported Axiom error (avoids repeat logs)
// Throttle for the tick-failure activity log. The previous check compared
// Date.now() against state.lastErrorAt, which had just been assigned on the
// line above, so it was always ~0 and no tick failure was ever logged (the
// NOT NULL scanner write error stayed invisible outside /api/engine.lastError).
let lastTickErrorLogAt = 0;

// Active market-data provider id: runtime setting `engine.dataSource`
// ('dexscreener' keyless by default, or 'simulated'), falling back to config
// when the settings store is not readable yet.
export function activeDataSource() {
  try {
    return normalizeDataSource(getEngineConfig().dataSource);
  } catch {
    return normalizeDataSource(config.engine.dataSource);
  }
}

// Solana JSON-RPC reader config, or null when disabled / SOLANA_RPC_URL is
// unset. Only ever attached to the dexscreener provider: 'simulated' stays
// strictly offline (no network traffic).
function rpcConfigFor() {
  if (!config.solanaRpc.url) return null;
  try {
    if (getEngineConfig().solanaRpc === false) return null;
  } catch {
    /* settings not readable yet - the env var decides */
  }
  return { url: config.solanaRpc.url, refreshMs: config.solanaRpc.refreshMs, timeoutMs: config.solanaRpc.timeoutMs };
}

// Axiom.trade READ-ONLY price-fallback config, or null when disabled / the
// access token is missing. Only ever attached to the dexscreener provider:
// 'simulated' stays strictly offline (no network traffic). The tokens themselves
// are read from env inside services/axiomData.js and are never placed in config.
function axiomConfigFor() {
  const axiom = config.axiomData;
  if (!axiom.enabled || !axiom.accessTokenConfigured) return null;
  try {
    if (getEngineConfig().axiomData === false) return null;
  } catch {
    /* settings not readable yet - the env var decides */
  }
  return {
    baseUrl: axiom.baseUrl,
    paths: { ...axiom.paths },
    refreshMs: axiom.refreshMs,
    timeoutMs: axiom.timeoutMs,
    accessTokenConfigured: true,
  };
}

function createProvider(kind) {
  const base = {
    historyBars: config.engine.historyBars,
    barIntervalMs: config.engine.barIntervalMs,
  };
  if (kind === 'dexscreener') {
    return new DexScreenerProvider({
      ...base,
      refreshMs: config.engine.dexRefreshMs,
      timeoutMs: config.engine.dexTimeoutMs,
      rpcConfig: rpcConfigFor(),
      axiomConfig: axiomConfigFor(),
    });
  }
  return new SimulatedMarketProvider(base);
}

export function getProvider() {
  const kind = activeDataSource();
  if (!provider || providerKind !== kind) {
    const previous = provider;
    provider = createProvider(kind);
    providerKind = kind;
    dataSourceNoted = false; // report the new provider's settled status again
    rpcStateNoted = false;
    lastRpcLive = null;
    lastRpcError = null;
    axiomStateNoted = false;
    lastAxiomLive = null;
    lastAxiomError = null;
    if (!provider.bootstrapped) provider.bootstrap();
    // The desk's listing series live on the provider instance: re-register
    // them after a runtime data-source switch so prices / liquidity / volume
    // keep flowing from the new feed.
    if (previous) {
      for (const listing of getListingCatalog()) provider.registerListing(listing);
    }
  }
  if (!provider.bootstrapped) provider.bootstrap();
  return provider;
}

export function getMarketDataStatus() {
  const p = provider;
  if (p && typeof p.getStatus === 'function') return p.getStatus();
  const kind = providerKind ?? activeDataSource();
  return { provider: kind, keyless: kind === 'dexscreener', live: false };
}

// Solana RPC clause for the market-data status label ('' when no reader).
function describeRpc(rpc) {
  if (!rpc) return '';
  if (rpc.live) {
    return `rpc: slot ${rpc.slot ?? 'n/a'}, mints ${Number(rpc.mintResolved ?? 0)}/${Number(rpc.mintTotal ?? 0)}`;
  }
  if (rpc.refreshing || !(Number(rpc.requests) > 0)) return 'rpc: syncing';
  const reason = rpc.lastError ? ` (${rpc.lastError})` : '';
  const retry = rpc.nextAttemptAt ? `, retry in ${Math.max(0, Math.round((rpc.nextAttemptAt - Date.now()) / 1000))}s` : '';
  return `rpc: unavailable${reason}${retry}`;
}

// Real market-data status for the activity log: which provider the engine is
// configured to use AND what it is actually serving right now (live DEX pairs
// vs the deterministic simulated fallback, plus on-chain Solana RPC reads while
// they are healthy). Observability only - the tick loop never reads the text.
export function describeDataSource() {
  const kind = providerKind ?? activeDataSource();
  const status = getMarketDataStatus() ?? {};
  const provider = status.provider ?? kind;
  if (provider !== 'dexscreener') {
    return { provider, sources: [provider], rpc: null, axiom: null, live: false, text: `${provider} (offline deterministic feed)` };
  }
  const rpc = status.rpc ?? null;
  const rpcLive = Boolean(rpc?.live);
  // Read-only Axiom price fallback: only counts as a source while it is the one
  // pricing a symbol DEX Screener has no live pair for.
  const axiom = status.axiom ?? null;
  const axiomLive = Boolean(axiom?.live && Number(status.axiomFallbackSymbols?.length ?? 0) > 0);
  // The chain reader only counts as a source while its last read is healthy;
  // on failure / rate-limit the label drops back to DEX Screener alone.
  const sources = [
    ...(axiomLive ? ['axiom-data'] : []),
    ...(rpcLive ? ['solana-rpc'] : []),
    'dexscreener',
  ];
  const label = sources.join(' + ');
  const rpcInfo = rpc ? { live: rpcLive, slot: rpc.slot ?? null, lastError: rpc.lastError ?? null } : null;
  const axiomLine = axiom ? axiomStatusLine(axiom) : '';
  const axiomInfo = axiom ? { live: axiomLive, readOnly: true, line: axiomLine } : null;
  const note = describeRpc(rpc);
  const suffix = `${note ? ` | ${note}` : ''}${axiomLine ? ` | ${axiomLine}` : ''}`;
  const mode = status.keyless === false ? 'api-key' : 'keyless';
  if (status.live) {
    const resolved = Number(status.universeResolved ?? 0);
    const total = Number(status.universeTotal ?? 0);
    const listings = Number(status.listingsResolved ?? 0);
    return {
      provider,
      sources,
      rpc: rpcInfo,
      axiom: axiomInfo,
      live: true,
      text: `${label} (${mode}) - live feed: ${resolved}/${total} tokens${listings ? `, ${listings} listing pairs` : ''}${suffix}`,
    };
  }
  // The keyless adapter polls in the background: the first cycle is async, so
  // report it as pending instead of falsely claiming a fallback.
  if (status.refreshing || !(Number(status.requests) > 0)) {
    return { provider, sources, rpc: rpcInfo, axiom: axiomInfo, live: false, text: `${label} (${mode}) - first live sync in progress${suffix}` };
  }
  const reason = status.lastError ? ` (${status.lastError})` : '';
  return { provider, sources, rpc: rpcInfo, axiom: axiomInfo, live: false, text: `${label} (${mode}) - no live pairs${reason}, serving simulated fallback${suffix}` };
}

// The first keyless sync is async, so the "engine started" line can only report
// "sync in progress". Emit the settled provider status once per provider
// instance so the activity feed shows whether live pairs really resolved.
function noteMarketDataSettled() {
  if (dataSourceNoted) return;
  const status = getMarketDataStatus();
  if (!status || status.provider !== 'dexscreener') return;
  if (status.refreshing || !(Number(status.requests) > 0)) return;
  dataSourceNoted = true;
  const info = describeDataSource();
  logEvent({
    level: info.live ? 'info' : 'warn',
    category: 'engine',
    message: `Market data status: ${info.text}`,
    meta: {
      dataSource: info.provider,
      dataSourceLive: info.live,
      ...(status.lastError ? { lastError: status.lastError } : {}),
    },
  });
}

// Report Solana RPC health transitions once each (never per tick): the first
// settled state, then every live <-> down flip, or a new error while down.
// Market data keeps flowing from keyless DEX Screener when the RPC fails.
function noteRpcTransition() {
  const status = getMarketDataStatus();
  const rpc = status?.rpc ?? null;
  if (!rpc) return;
  if (rpc.refreshing || !(Number(rpc.requests) > 0)) return;
  const live = Boolean(rpc.live);
  const error = rpc.lastError ?? null;
  if (rpcStateNoted && live === lastRpcLive && (live || error === lastRpcError)) return;
  const previous = lastRpcLive;
  lastRpcLive = live;
  lastRpcError = error;
  rpcStateNoted = true;
  const info = describeDataSource();
  if (live) {
    const mints = `${Number(rpc.mintResolved ?? 0)}/${Number(rpc.mintTotal ?? 0)} mints`;
    logEvent({
      level: 'info',
      category: 'engine',
      message: `${previous === false ? 'Solana RPC recovered' : 'Solana RPC online'} (slot ${rpc.slot ?? 'n/a'}, ${mints}) - data source: ${info.text}`,
      meta: { dataSource: info.provider, dataSourceSources: info.sources, rpcSlot: rpc.slot ?? null, rpcMints: mints },
    });
    return;
  }
  const retry = rpc.nextAttemptAt ? `, retry in ${Math.max(0, Math.round((rpc.nextAttemptAt - Date.now()) / 1000))}s` : '';
  logEvent({
    level: 'warn',
    category: 'engine',
    message: `Solana RPC unavailable${error ? ` (${error})` : ''}${retry} - falling back to dexscreener only (market data continues from the keyless DEX Screener feed)`,
    meta: {
      dataSource: 'dexscreener',
      dataSourceSources: ['dexscreener'],
      rpcBackoffMs: rpc.backoffMs ?? 0,
      ...(error ? { lastError: error } : {}),
    },
  });
}

// Report the READ-ONLY Axiom price fallback once it settles, then on every
// live <-> down flip (never per tick). Axiom is a fallback only: market data
// keeps flowing from the keyless DEX Screener feed + Solana RPC either way, and
// the log line never contains token material (see services/axiomData.js).
function noteAxiomTransition() {
  const status = getMarketDataStatus();
  const axiom = status?.axiom ?? null;
  if (!axiom) return;
  if (!axiom.enabled || !axiom.accessTokenConfigured) {
    if (axiomStateNoted) return;
    axiomStateNoted = true;
    logEvent({
      level: 'info',
      category: 'engine',
      message: axiomStatusLine(axiom),
      meta: { dataSource: 'axiom-data', readOnly: true, axiomLive: false, configured: false },
    });
    return;
  }
  if (axiom.refreshing || !(Number(axiom.requests) > 0)) return;
  const live = Boolean(axiom.live);
  const error = axiom.lastError ?? null;
  if (axiomStateNoted && live === lastAxiomLive && (live || error === lastAxiomError)) return;
  lastAxiomLive = live;
  lastAxiomError = error;
  axiomStateNoted = true;
  const info = describeDataSource();
  const line = axiomStatusLine(axiom);
  const meta = {
    dataSource: 'axiom-data',
    readOnly: true,
    axiomLive: live,
    dataSourceSources: info.sources,
    ...(error ? { lastError: error } : {}),
  };
  try {
    assertNoSecretMaterial(meta);
  } catch {
    return; // never emit a payload the security guard rejects
  }
  logEvent({ level: live ? 'info' : 'warn', category: 'engine', message: line, meta });
}

// One-time bootstrap shared by the server and scripts.
export function bootstrapEngine() {
  const p = getProvider();
  whales.ensureWallets();
  paper.ensureAccount();
  const prices = p.getPrices();
  const acct = paper.ensureAccount();
  paper.ensureDayState(acct.cash);
  paper.ensureWeekState(acct.cash);
  bootstrapDesk(p); // registers new-listing series + seeds smart-money history
  if (paper.getEquityCurve(1).length === 0) paper.recordEquity(prices);
  return { tokens: p.getTokens().length, barsPerToken: config.engine.historyBars };
}

export function startEngine() {
  if (state.running) return getEngineStatus();
  bootstrapEngine();
  state.running = true;
  state.startedAt = Date.now();
  state.lastError = null;
  runTick(); // immediate first tick so data exists right away
  state.timer = setInterval(() => {
    runTick();
  }, config.engine.tickIntervalMs);
  if (typeof state.timer.unref === 'function') state.timer.unref();
  const dataStatus = describeDataSource();
  logEvent({
    level: 'info',
    category: 'engine',
    message: `Trading engine started (paper only) - tick ${config.engine.tickIntervalMs}ms, data source: ${dataStatus.text}`,
    meta: {
      tickIntervalMs: config.engine.tickIntervalMs,
      dataSource: dataStatus.provider,
      dataSourceSources: dataStatus.sources,
      dataSourceLive: dataStatus.live,
      paperOnly: true,
    },
  });
  return getEngineStatus();
}

export function stopEngine() {
  if (!state.running) return getEngineStatus();
  clearInterval(state.timer);
  state.timer = null;
  state.running = false;
  logEvent({ level: 'warn', category: 'engine', message: 'Trading engine stopped' });
  return getEngineStatus();
}

export function getEngineStatus() {
  return {
    running: state.running,
    tickCount: state.tickCount,
    tickIntervalMs: config.engine.tickIntervalMs,
    lastTickAt: state.lastTickAt,
    lastTickMs: state.lastTickMs,
    startedAt: state.startedAt,
    lastError: state.lastError,
    lastErrorAt: state.lastErrorAt,
    regime: state.regime ? { code: state.regime.code, label: state.regime.label, confidence: state.regime.confidence } : null,
    dataSource: providerKind ?? activeDataSource(),
    // Feeds actually contributing right now (e.g. ['solana-rpc','dexscreener']).
    dataSourceSources: describeDataSource().sources,
    marketData: getMarketDataStatus(),
    paperOnly: config.trading.paperOnly,
    liveTradingSupported: config.trading.liveTradingSupported,
  };
}

// Full regime object (summary + metrics) for the overview endpoint.
export function getEngineRegime() {
  return state.regime;
}

export function runTick() {
  if (state.busy) return null;
  state.busy = true;
  const t0 = Date.now();
  try {
    const p = getProvider();
    p.tick();
    noteMarketDataSettled(); // one-shot: report the real provider status once the first sync settles
    noteRpcTransition(); // one-shot per health change: on-chain feed online / degraded
    noteAxiomTransition(); // one-shot per health change: read-only Axiom price fallback
    const tickers = p.getTickers();
    const prices = p.getPrices();

    whales.whaleTick({ prices, regime: state.regime?.code ?? 'CHOP' });
    // NOTE: the tracked-wallet flows are a labelled SIMULATOR (display only).
    // Every decision path below uses an honest UNKNOWN flow placeholder instead.

    const scannerCfg = getScannerConfig();
    const snapshots = new Map();
    const scans = [];
    for (const ticker of tickers) {
      const snap = computeSnapshot(p.getCandles(ticker.symbol, 300));
      if (!snap) continue;
      snapshots.set(ticker.symbol, snap);
      scans.push(buildScan({ ticker, snapshot: snap, config: scannerCfg }));
    }
    saveScans(scans);

    const summary = p.getMarketSummary();
    const regime = computeRegime({ summary, scans });
    state.regime = regime;

    const riskConfig = getRiskConfig();
    const { closed, scaled = [] } = paper.markToMarket({ prices, riskConfig });
    const cooldowns = { ...getSetting('cooldowns', {}) };
    const now = Date.now();
    let cooldownsDirty = false;
    const cooled = new Set();
    for (const trade of closed) {
      // One re-entry cooldown per closed round trip (never per partial fill) and
      // for EVERY exit reason (stop_loss, trailing_stop, take_profit ladder
      // completion, signal_exit, ai_exit). Two fixes over the old logic:
      //  - the duration is counted in 5-minute chart bars, not in 4s ticks
      //    (cooldownBars=6 was 24 seconds before; it is 30 minutes now), and
      //  - take-profit exits used to set no cooldown at all (TNSR was re-bought
      //    205ms after a TP exit).
      if (riskConfig.cooldownBars <= 0 || cooled.has(trade.id)) continue;
      cooled.add(trade.id);
      cooldowns[trade.symbol] = now + riskConfig.cooldownBars * config.engine.barIntervalMs;
      cooldownsDirty = true;
    }
    for (const [sym, until] of Object.entries(cooldowns)) {
      if (until <= now) {
        delete cooldowns[sym];
        cooldownsDirty = true;
      }
    }
    if (cooldownsDirty) setSetting('cooldowns', cooldowns);

    const settings = getSettings();
    const engineCfg = getEngineConfig();
    const strategyConfigs = getStrategyConfigs();
    const thresholds = {
      buy: engineCfg.buyThreshold,
      sell: engineCfg.sellThreshold,
      minConfidence: engineCfg.minConfidence,
      autoTradeMinConfidence: engineCfg.autoTradeMinConfidence,
    };
    const account = paper.getAccountSummary(prices);
    const actions = [];
    const decisions = [];
    for (const t of scaled) actions.push({ type: 'SCALE_OUT', symbol: t.symbol, stage: t.stage, price: t.exitPrice, pnl: t.pnl, partial: true });

    // Correlated-exposure map across main tokens + new listings.
    const categoryOf = {};
    for (const token of p.getTokens()) categoryOf[token.symbol] = token.category;
    for (const listing of getListingCatalog()) categoryOf[listing.symbol] = listing.category;

    const openRows = paper.getOpenPositionRows();
    let openSymbols = new Set(openRows.map((r) => r.symbol));
    const openBySymbol = new Map(openRows.map((r) => [r.symbol, r]));
    const analystCandidates = [];
    const NO_ANALYST = {
      status: 'none',
      executable: false,
      effectiveConfidence: 0,
      verdict: null,
      note: null,
      ai: { provider: '', model: '', direction: '', confidence: null, reason: '', fallback: false },
    };

    for (const scan of scans) {
      const snapshot = snapshots.get(scan.symbol);
      if (!snapshot) continue;
      // Whale flow is UNKNOWN (the tracked-wallet ledger is simulated) - it is
      // never passed to the strategy engine or the DeepSeek brain.
      const flow = unknownFlow(scan.symbol);
      const hasPosition = openSymbols.has(scan.symbol);
      const openPosition = openBySymbol.get(scan.symbol) ?? null;
      const signal = evaluateSignal({ configs: strategyConfigs, snapshot, flow, regime, thresholds, hasPosition });

      let acted = false;
      let actionNote = null;
      // DeepSeek analyst gate: cache-read only (the LLM call happens off-tick in
      // warmAnalystCache below) and ENTRIES ONLY - exits/stops are never gated.
      // Pending = defer one tick; veto = no entry; confirm = min(engine, analyst).
      // NOTE: named aiGate so the feed-quality gate below can keep its own
      // `gate` binding without shadowing the analyst verdict.
      const aiGate =
        signal.decision === 'BUY' || signal.decision === 'SELL'
          ? analystGate({ symbol: scan.symbol, signal, regime, hasPosition, now })
          : { ...NO_ANALYST, effectiveConfidence: signal.confidence };
      const analyst = aiGate.ai;

      if (signal.decision === 'BUY' && !hasPosition) {
        // New-listing-only entry policy (engine.newListingsOnly, default true):
        // a symbol may only be entered when it is a new listing AND its age is
        // inside the ~4h entry band (3h55m-4h05m). The general auto engine's
        // universe tokens (SOL/BTC/.../TNSR) are never listings, so with this
        // policy the desk is the single entry path and every aged-token entry
        // is blocked here - exits, stops and monitoring keep running.
        const newListingGate = engineCfg.newListingsOnly
          ? listingAgeState(scan.symbol, { now, deskCfg: getDeskConfig() })
          : null;
        if (newListingGate && !newListingGate.isListing) {
          actionNote = `New-listing-only mode: ${scan.symbol} is not a new listing - entry blocked`;
        } else if (newListingGate && !newListingGate.inBand) {
          actionNote = `New-listing-only mode: ${scan.symbol} is ${Math.round(newListingGate.ageMinutes)}m old - outside the ${newListingGate.band.label} entry band`;
        } else if (!settings.autoTrade) {
          actionNote = 'Auto-trade disabled - signal recorded only';
        } else if (aiGate.status === 'pending') {
          // First tick of a new BUY candidate: the DeepSeek verdict is being
          // fetched off-tick. Defer one tick instead of entering blind.
          actionNote = aiGate.note;
        } else if (aiGate.status === 'veto') {
          actionNote = aiGate.note;
        } else if (aiGate.status === 'degraded' && !aiGate.executable) {
          // FAIL-CLOSED: DeepSeek is the sole trade-analysis brain and it is
          // degraded - no entry is opened on a heuristic/unverified verdict.
          actionNote = aiGate.note;
        } else if (aiGate.effectiveConfidence < thresholds.autoTradeMinConfidence) {
          actionNote = `Confidence ${aiGate.effectiveConfidence} below auto-trade minimum ${thresholds.autoTradeMinConfidence}${aiGate.status === 'confirm' ? ' (DeepSeek confirmed)' : ''}`;
        } else if (scan.status !== 'QUALIFIED') {
          actionNote = `Scanner status ${scan.status} - not qualified for execution`;
        } else {
          const day = paper.ensureDayState(account.equity);
          const week = paper.ensureWeekState(account.equity);
          // Feed-quality gate (4-tick price range). SHADOW by default:
          // risk.feedGateEnforce = 0 counts + logs the verdict and lets the
          // entry through untouched; enforce mode skips at >= skipPct and
          // shrinks the size at >= scalePct.
          // Judge ONLY a resolved live DEX price (scan.data.live, set from the
          // DEX ticker): a simulated / unresolved symbol has no real feed to
          // measure, so it is never gated, logged or counted.
          const feedVol = scan.data?.live === true
            ? p.getFeedVolatility?.(scan.symbol, riskConfig.feedVolatilityTicks) ?? null
            : null;
          const gate = feedGate(feedVol, riskConfig);
          // Count every JUDGED opportunity (pass included) so the shadow rate has a
          // denominator. Too few tick samples (rangePct = null) stays fail-open and
          // uncounted, so a fresh feed cannot skew the observation window.
          if (gate.rangePct != null) {
            noteFeedGateShadow({ symbol: scan.symbol, gate, vol: feedVol, source: 'engine', now });
          }
          const gateNote = gate.wouldSkip || gate.wouldScale
            ? ` | ${gate.text}${gate.enforce ? '' : ' [shadow - not enforced]'}`
            : '';
          if (gate.skip) {
            actionNote = `Entry skipped - ${gate.text}`;
          } else {
            const guard = canOpenPosition({
              openPositions: paper.getOpenPositionRows(),
              equity: account.equity,
              dayStartEquity: day.startEquity,
              config: riskConfig,
              symbol: scan.symbol,
              cooldowns,
              category: categoryOf[scan.symbol] ?? scan.category ?? null,
              categoryOf,
              tradesToday: paper.getTradesToday(now),
              weekStartEquity: week.startEquity,
              recentClosed: paper.getRecentClosedTrades(6),
              now,
            });
            if (!guard.allowed) {
              actionNote = `Risk check blocked entry: ${guard.reasons.join('; ')}${gateNote}`;
            } else {
              const topVote = signal.votes
                .filter((v) => v.direction === 1 && v.confidence > 0)
                .sort((a, b) => b.weight * b.confidence - a.weight * a.confidence)[0];
              const aiNote = aiGate.status === 'confirm' ? ` | DeepSeek ${analyst.confidence}%` : '';
              const res = paper.openPosition({
                symbol: scan.symbol,
                price: scan.price,
                atr14: snapshot.atr14,
                prices,
                riskConfig,
                strategy: topVote?.id ?? 'composite',
                confidence: aiGate.effectiveConfidence,
                source: 'auto',
                note: `${signal.decision} score ${signal.score} | ${signal.reasons[0] ?? ''}${aiNote}`.trim(),
                sizeScale: gate.scale,
              });
              if (res.ok) {
                acted = true;
                actionNote = `Opened paper LONG ${scan.symbol} @ $${res.position.entryPrice.toFixed(4)} (${topVote?.id ?? 'composite'})${gateNote}${aiNote}`;
                openSymbols.add(scan.symbol);
                actions.push({ type: 'OPEN', symbol: scan.symbol, price: res.position.entryPrice, strategy: topVote?.id ?? 'composite', confidence: aiGate.effectiveConfidence });
              } else {
                actionNote = `Entry skipped: ${res.reason}${gateNote}`;
              }
            }
          }
        }
      } else if (signal.decision === 'SELL' && hasPosition) {
        if (signal.confidence >= thresholds.minConfidence) {
          // Minimum hold (Part 3b - DISCRETIONARY signal exits only): a SELL
          // signal may not close a position younger than minHoldBars 5-minute
          // bars. The ATR stop, trailing stop and TP ladder are never delayed.
          const minHoldMs = Math.max(0, Number(riskConfig.minHoldBars) || 0) * config.engine.barIntervalMs;
          const openRow = paper.getOpenPositionRows().find((r) => r.symbol === scan.symbol);
          const heldMs = now - Number(openRow?.opened_at ?? now);
          if (minHoldMs > 0 && openRow && heldMs < minHoldMs) {
            actionNote = `Min hold not reached (${Math.max(0, Math.round(heldMs / 60_000))}m of ${Math.round(minHoldMs / 60_000)}m) - SELL signal exit deferred; stop/trailing/TP stay active`;
          } else {
            const results = paper.closeSymbol({ symbol: scan.symbol, price: scan.price, reason: 'signal_exit', source: 'strategy' });
            const ok = results.filter((r) => r.ok);
            if (ok.length) {
              acted = true;
              actionNote = `Closed paper position on SELL signal (score ${signal.score})`;
              openSymbols.delete(scan.symbol);
              for (const r of ok) actions.push({ type: 'CLOSE', symbol: scan.symbol, price: r.trade.exitPrice, reason: 'signal_exit', pnl: r.trade.pnl });
            }
          }
        } else {
          actionNote = `SELL signal confidence ${signal.confidence} below exit minimum ${thresholds.minConfidence}`;
        }
      } else if (signal.decision === 'SELL' && !hasPosition) {
        actionNote = 'Shorting disabled - long-only paper engine';
      }

      const tsNow = Date.now();
      const signalInsert = execute(
        `INSERT INTO signals (ts, symbol, decision, direction, confidence, score, price, regime, votes, reasons, acted, action_note,
                              ai_provider, ai_model, ai_direction, ai_confidence, ai_reason, ai_fallback)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [tsNow, scan.symbol, signal.decision, signal.direction, signal.confidence, signal.score, scan.price, regime.code,
          JSON.stringify(signal.votes), JSON.stringify(signal.reasons), acted ? 1 : 0, actionNote,
          analyst.provider || '', analyst.model || '', analyst.direction || '',
          analyst.confidence === null || analyst.confidence === undefined ? null : analyst.confidence,
          analyst.reason ? String(analyst.reason).slice(0, 400) : '', analyst.fallback ? 1 : 0]
      );
      // Audit link: record which signal consumed the cached verdict (entries only;
      // a SELL/exit verdict is recorded on the row but never gates the exit).
      if (aiGate.verdict && signal.decision === 'BUY' && (aiGate.status === 'confirm' || aiGate.status === 'veto')) {
        markAnalystApplied(aiGate.verdict.id, Number(signalInsert?.lastInsertRowid) || null);
      }
      decisions.push({ symbol: scan.symbol, decision: signal.decision, confidence: aiGate.effectiveConfidence ?? signal.confidence, score: signal.score, acted, note: actionNote });
      if (signal.decision === 'BUY' || signal.decision === 'SELL') {
        eventBus.publish('signal', {
          symbol: scan.symbol, decision: signal.decision, confidence: signal.confidence, score: signal.score,
          price: scan.price, acted, note: actionNote, regime: regime.code,
          ai: { provider: analyst.provider, model: analyst.model, direction: analyst.direction, confidence: analyst.confidence, status: aiGate.status },
        });
        // DeepSeek verdicts are fetched off-tick (async, bounded, cached).
        analystCandidates.push({ symbol: scan.symbol, scan, snapshot, flow, signal, regime, thresholds, hasPosition, position: openPosition });
      }
    }

    execute('DELETE FROM signals WHERE id NOT IN (SELECT id FROM signals ORDER BY id DESC LIMIT ?)', [KEEP_SIGNALS]);
    for (const trade of closed) {
      actions.push({ type: 'CLOSE', symbol: trade.symbol, price: trade.exitPrice, reason: trade.reason, pnl: trade.pnl });
    }

    const equityPoint = paper.recordEquity(prices);
    if (settings.ai?.autoInsights !== false) {
      const freshAccount = paper.getAccountSummary(prices);
      // Insight pass is now async + provider-aware: local heuristic (sync write,
      // unchanged behaviour) or DeepSeek with deterministic fallback. Fire and
      // forget so the tick loop never waits on a network call.
      runInsightPass({ regime, scans, summary, account: freshAccount, flows: [], riskConfig }).catch((error) => {
        logEvent({ level: 'warn', category: 'ai', message: `Insight pass failed: ${error.message}` });
      });
    }
    eventBus.publish('tick', {
      tick: state.tickCount + 1,
      ts: now,
      regime: { code: regime.code, label: regime.label, confidence: regime.confidence },
      equity: equityPoint.equity,
      actions: actions.length,
      decisions: decisions.filter((d) => d.decision !== 'NO_TRADE').map((d) => ({
        symbol: d.symbol, decision: d.decision, confidence: d.confidence, acted: d.acted,
      })),
    });

    // New-listing desk pass: fire-and-forget (async, guarded internally by
    // `state.busy`). Runs the ~4h entry band (3h55m-4h05m) + honeypot +
    // smart-money + social + DeepSeek pipeline and executes PAPER entries only
    // - the single entry path while engine.newListingsOnly is on.
    deskTick({ provider: p, now }).catch((error) => {
      logEvent({ level: 'error', category: 'desk', message: `Desk tick failed: ${error.message}` });
    });

    // DeepSeek analyst cache warm (fire-and-forget): reviews at most
    // maxSymbolsPerTick BUY/SELL candidates off-tick, cached for ttlMinutes so
    // the next tick can apply a confirm-or-veto verdict. No-op unless the
    // runtime AI provider is deepseek with a working key.
    if (analystCandidates.length) {
      warmAnalystCache(analystCandidates, { regime }).catch((error) => {
        logEvent({ level: 'warn', category: 'ai', message: `Analyst cache warm failed: ${error.message}` });
      });
    }

    state.tickCount += 1;
    state.lastTickAt = now;
    state.lastTickMs = Date.now() - t0;
    state.lastError = null;
    return { tick: state.tickCount, actions, decisions };
  } catch (error) {
    state.lastError = error.message;
    state.lastErrorAt = Date.now();
    if (Date.now() - lastTickErrorLogAt > 10_000) {
      lastTickErrorLogAt = Date.now();
      logEvent({ level: 'error', category: 'engine', message: `Tick failed: ${error.message}`, meta: { stack: error.stack?.split('\n').slice(0, 3) } });
    }
    return null;
  } finally {
    state.busy = false;
  }
}


