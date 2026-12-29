// Feed-quality gate: measures how violently the market-data feed moved over the
// last few ticks and decides whether a new entry should be skipped or shrunk.
//
// Metric: (max - min) / min over the last `ticks + 1` per-tick price samples
// (a 4-tick window is ~16s at the 4s engine tick). Range, not net move: a round
// trip that ends flat still stops a position out.
//
// MODES - risk.feedGateEnforce:
//   0 (default, SHADOW): nothing is blocked or resized. Every would-be entry with
//     a measurable window (pass verdicts included, so skip/scale rates have a
//     denominator) is counted, the per-symbol verdicts are persisted under settings key
//     `feedGateShadow` and one event line is written per symbol per verdict
//     change, so the 24h observation window can be reviewed before enforcing.
//   1 (ENFORCE): entries are skipped at >= feedVolatilitySkipPct and shrunk by
//     feedVolatilityScaleFactor at >= feedVolatilityScalePct.
//
// Fail-open: too few samples (fresh symbol, provider restart) => no gate.
// Live-only: call sites pass a metric only for symbols with a resolved live DEX
// price (ticker.live / scan.data.live), so simulated or unresolved symbols are
// never gated, logged or counted in the shadow window.
import { logEvent } from '../core/activity.js';
import { getRiskConfig, getSetting, setSetting } from './settings.js';

const SHADOW_KEY = 'feedGateShadow';
const SHADOW_PERSIST_MS = 30_000; // settings-table write throttle for the counters

// Pure metric over a price sample list (oldest -> newest).
export function feedVolatility(samples, ticks = 4) {
  const n = Math.max(1, Math.floor(Number(ticks) || 4));
  const list = Array.isArray(samples) ? samples.filter((p) => Number.isFinite(p) && p > 0) : [];
  if (list.length < n + 1) return null;
  const window = list.slice(-(n + 1));
  const hi = Math.max(...window);
  const lo = Math.min(...window);
  if (!(lo > 0)) return null;
  return {
    ticks: n,
    samples: window.length,
    rangePct: ((hi - lo) / lo) * 100, // <- gate metric
    movePct: (window[window.length - 1] / window[0] - 1) * 100, // net move, informational
    high: hi,
    low: lo,
  };
}

// Pure verdict for one entry opportunity. `wouldSkip` / `wouldScale` /
// `plannedScale` say what ENFORCE mode would do; `skip` / `scale` are the
// EFFECTIVE values (no-op while feedGateEnforce = 0).
export function feedGate(vol, config = {}) {
  const enforce = Number(config.feedGateEnforce ?? 0) >= 1;
  const skipPct = Number(config.feedVolatilitySkipPct ?? 0);
  const scalePct = Number(config.feedVolatilityScalePct ?? 0);
  const factorRaw = Number(config.feedVolatilityScaleFactor ?? 0);
  const factor = factorRaw > 0 && factorRaw < 1 ? factorRaw : 0.5;
  const rangePct = Number.isFinite(vol?.rangePct) ? vol.rangePct : null;
  const ticks = vol?.ticks ?? null;
  const base = { enforce, ticks, rangePct, wouldSkip: false, wouldScale: false, plannedScale: 1, skip: false, scale: 1, text: null };
  if (rangePct == null) return base; // fail-open
  if (skipPct > 0 && rangePct >= skipPct) {
    return {
      ...base,
      wouldSkip: true,
      plannedScale: 0,
      skip: enforce,
      scale: enforce ? 0 : 1,
      text: `Feed gate: ${ticks ?? 4}-tick range ${rangePct.toFixed(1)}% >= ${skipPct}% (skip threshold)`,
    };
  }
  if (scalePct > 0 && rangePct >= scalePct) {
    return {
      ...base,
      wouldScale: true,
      plannedScale: factor,
      skip: false,
      scale: enforce ? factor : 1,
      text: `Feed gate: ${ticks ?? 4}-tick range ${rangePct.toFixed(1)}% >= ${scalePct}% (size x${factor})`,
    };
  }
  return base;
}

// --------------------------------------------------------------- shadow state
const shadow = {
  loaded: false,
  since: 0,
  opportunities: 0, // judged would-be entries (pass verdicts included)
  wouldBlock: 0, // of those, range >= skipPct
  wouldScale: 0, // of those, range >= scalePct
  bySymbol: {}, // symbol -> { verdict, rangePct, movePct, count, at, source }
  lastEmit: new Map(), // symbol -> last logged verdict (transition-only events)
  persistAt: 0,
};

function loadShadow() {
  if (shadow.loaded) return;
  shadow.loaded = true;
  const stored = getSetting(SHADOW_KEY, null);
  if (stored && typeof stored === 'object') {
    shadow.since = Number(stored.since) || 0;
    shadow.opportunities = Number(stored.opportunities) || 0;
    shadow.wouldBlock = Number(stored.wouldBlock) || 0;
    shadow.wouldScale = Number(stored.wouldScale) || 0;
    shadow.bySymbol = stored.bySymbol && typeof stored.bySymbol === 'object' ? stored.bySymbol : {};
  }
  if (!shadow.since) shadow.since = Date.now();
}

// Record one entry opportunity. Cheap by design: in-memory counters every call,
// one event row only on a symbol's verdict change, one settings write per
// SHADOW_PERSIST_MS at most (the counters survive a restart through the store).
export function noteFeedGateShadow({ symbol, gate, vol = null, source = 'engine', now = Date.now() }) {
  loadShadow();
  shadow.opportunities += 1;
  const verdict = gate.wouldSkip ? 'would_skip' : gate.wouldScale ? 'would_scale' : 'pass';
  if (verdict === 'would_skip') shadow.wouldBlock += 1;
  else if (verdict === 'would_scale') shadow.wouldScale += 1;
  const prev = shadow.bySymbol[symbol] ?? null;
  shadow.bySymbol[symbol] = {
    verdict,
    rangePct: gate.rangePct != null ? Math.round(gate.rangePct * 100) / 100 : null,
    movePct: vol?.movePct != null ? Math.round(vol.movePct * 100) / 100 : null,
    count: (prev?.verdict === verdict ? Number(prev.count) || 0 : 0) + 1,
    at: now,
    source,
  };
  const last = shadow.lastEmit.get(symbol);
  if (verdict !== 'pass' && last !== verdict) {
    shadow.lastEmit.set(symbol, verdict);
    logEvent({
      level: 'info',
      category: 'risk',
      message: `Feed gate (shadow): ${symbol} ${verdict === 'would_skip' ? 'WOULD BE SKIPPED' : 'WOULD BE SIZED DOWN'} - ${gate.text} (${source})`,
      meta: { shadow: true, symbol, verdict, source, rangePct: shadow.bySymbol[symbol].rangePct, movePct: shadow.bySymbol[symbol].movePct, ticks: gate.ticks, enforce: gate.enforce },
    });
  } else if (verdict === 'pass' && last && last !== 'pass') {
    shadow.lastEmit.set(symbol, 'pass');
  }
  if (now - shadow.persistAt >= SHADOW_PERSIST_MS) {
    shadow.persistAt = now;
    setSetting(SHADOW_KEY, {
      since: shadow.since,
      updatedAt: now,
      opportunities: shadow.opportunities,
      wouldBlock: shadow.wouldBlock,
      wouldScale: shadow.wouldScale,
      bySymbol: shadow.bySymbol,
    });
  }
  return verdict;
}

// Read-only summary for /api/risk (also the 24h-review artifact).
export function getFeedGateShadow() {
  loadShadow();
  const cfg = getRiskConfig();
  return {
    mode: Number(cfg.feedGateEnforce ?? 0) >= 1 ? 'enforce' : 'shadow',
    since: shadow.since,
    thresholds: {
      ticks: cfg.feedVolatilityTicks,
      skipPct: cfg.feedVolatilitySkipPct,
      scalePct: cfg.feedVolatilityScalePct,
      scaleFactor: cfg.feedVolatilityScaleFactor,
    },
    opportunities: shadow.opportunities,
    wouldBlock: shadow.wouldBlock,
    wouldScale: shadow.wouldScale,
    bySymbol: shadow.bySymbol,
  };
}
