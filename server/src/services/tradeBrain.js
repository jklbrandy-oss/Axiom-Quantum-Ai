// DeepSeek trade-analysis brain - the SINGLE AI decision layer for AXIOM.
//
// Every trade decision (new-listing desk review + token-scanner verdict) goes
// through this module. It owns:
//   - the strict verdict contract (validateVerdict): action in
//     BUY/SELL/HOLD/NO_TRADE, confidence 0-100, non-empty reason, and a
//     paper-only guard that rejects payloads asking for live trading / orders /
//     leverage / keys,
//   - the degradation contract: every verdict carries `degraded` +
//     `degradeReason` (MISSING_KEY, DEEPSEEK_UNAUTHORIZED, DEEPSEEK_PAYMENT_REQUIRED,
//     DEEPSEEK_RATE_LIMITED, DEEPSEEK_TIMEOUT, DEEPSEEK_NETWORK, DEEPSEEK_PARSE,
//     DEEPSEEK_HTTP, TRANSPORT_DEGRADED, ANALYST_DISABLED, DISABLED),
//   - the execution policy: FAIL-CLOSED. While the brain is degraded (or the
//     verdict came from the local heuristic) nothing may execute: entries are
//     skipped with an explicit "DeepSeek-unverified" record, stops/trailing/TP
//     keep protecting open paper positions. AXIOM_AI_FALLBACK_ON_DEGRADED=true
//     is the only (logged) escape hatch that lets a heuristic verdict execute,
//   - honest UNKNOWN inputs: social / smart-money / whale-flow feeds are not
//     connected, so they are reported as UNKNOWN instead of simulated numbers,
//   - runtime status for /api/health, /api/overview and /api/ai/status.
//
// The stored settings row `ai.provider` is intentionally IGNORED for trade
// analysis: DeepSeek is always the brain, the heuristic is advisory-only.
import { config } from '../config/index.js';
import { createLogger } from '../core/logger.js';
import { deepSeekKeyConfigured, deepseekModel, isDegraded, transportStatus } from './aiProviders.js';
import { onChainRiskStatus } from './onChainRisk.js';

const log = createLogger('ai:brain');

export const TRADE_ACTIONS = ['BUY', 'SELL', 'HOLD', 'NO_TRADE'];
export const UNKNOWN = 'UNKNOWN';

// Paper-only guard: a payload that tries to talk the platform into live
// trading / orders / leverage is rejected outright.
export const FORBIDDEN_KEYS = new Set([
  'live',
  'livetrading',
  'executelive',
  'allowlivetrading',
  'leverage',
  'margin',
  'order',
  'orders',
  'swap',
  'withdraw',
  'privatekey',
  'apikey',
  'apikeyid',
]);

const DIRECTIONS = { LONG: 1, SHORT: -1, FLAT: 0 };

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const round1 = (v) => Math.round(v * 10) / 10;

/** True only when the explicit escape hatch is enabled (default: fail-closed). */
export function fallbackOnDegraded() {
  return config.ai.tradeBrain?.fallbackOnDegraded === true;
}

/**
 * Honest whale-flow placeholder for a symbol: no verified on-chain flow feed is
 * connected, so the value is UNKNOWN (never a simulated number).
 */
export function unknownFlow(symbol = null) {
  return {
    symbol,
    available: false,
    dataSource: UNKNOWN,
    bias: UNKNOWN,
    netUsd: null,
    buyUsd: null,
    sellUsd: null,
    txCount: null,
    lastTs: null,
    simulated: false,
    usedInDecisions: true,
    summary: 'Whale flow is UNKNOWN: no verified on-chain flow feed is connected - excluded from every decision',
  };
}

/**
 * Strict verdict validation (the single validator for desk + scanner).
 * Throws on any violation so callers can classify it as DEEPSEEK_PARSE.
 */
export function validateVerdict(raw, { requireDirection = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('verdict is not a JSON object');
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(String(key).toLowerCase())) {
      throw new Error(`forbidden field "${key}" (Axiom is paper-only, long-only)`);
    }
  }
  const action = String(raw.action ?? raw.decision ?? '').trim().toUpperCase();
  if (!TRADE_ACTIONS.includes(action)) throw new Error(`invalid action "${raw.action ?? raw.decision}"`);
  const confidence = Number(raw.confidence);
  if (!Number.isFinite(confidence)) throw new Error(`invalid confidence "${raw.confidence}"`);
  const reason = String(raw.reason ?? raw.rationale ?? '').trim();
  if (!reason) throw new Error('empty reason');
  const checks = Array.isArray(raw.checks)
    ? raw.checks
        .map((item) => String(item ?? '').trim().slice(0, 140))
        .filter(Boolean)
        .slice(0, 8)
    : [];
  const keyRisks = Array.isArray(raw.keyRisks)
    ? raw.keyRisks
        .map((item) => String(item ?? '').trim().slice(0, 140))
        .filter(Boolean)
        .slice(0, 4)
    : [];
  const out = {
    action,
    confidence: round1(clamp(confidence, 0, 100)),
    reason: reason.slice(0, 420),
    checks,
    keyRisks,
  };
  if (requireDirection) {
    const directionLabel = String(raw.direction ?? '').trim().toUpperCase();
    if (!(directionLabel in DIRECTIONS)) throw new Error(`invalid direction "${raw.direction}"`);
    if (action === 'BUY' && directionLabel !== 'LONG') throw new Error('action BUY requires direction LONG');
    if (action === 'SELL' && directionLabel !== 'SHORT') throw new Error('action SELL requires direction SHORT');
    out.direction = DIRECTIONS[directionLabel];
    out.directionLabel = directionLabel;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Degradation state
// ---------------------------------------------------------------------------

/** Reason code for the current degradation, or null when DeepSeek is healthy. */
export function degradeReasonNow() {
  if (!deepSeekKeyConfigured()) return 'MISSING_KEY';
  const transport = transportStatus();
  if (transport.degraded || isDegraded()) {
    return transport.degradedReason || transport.lastErrorCode || 'TRANSPORT_DEGRADED';
  }
  return null;
}

export function isBrainDegraded() {
  return Boolean(degradeReasonNow());
}

// Surface bookkeeping (desk = new-listing desk, scanner = strategy engine).
const state = {
  calls: 0,
  successes: 0,
  failures: 0,
  lastError: null,
  lastErrorCode: null,
  lastFailureAt: null,
  lastSuccessAt: null,
  bySurface: {
    desk: { calls: 0, successes: 0, failures: 0, degraded: 0, advisory: 0, lastVerdictAt: null, lastDegradeReason: null },
    scanner: { calls: 0, successes: 0, failures: 0, degraded: 0, advisory: 0, lastVerdictAt: null, lastDegradeReason: null },
  },
  degradeLog: new Map(), // throttle key -> ts (explicit degraded log lines)
};

function blankSurface() {
  return { calls: 0, successes: 0, failures: 0, degraded: 0, advisory: 0, lastVerdictAt: null, lastDegradeReason: null };
}

function surfaceState(surface) {
  if (!state.bySurface[surface]) state.bySurface[surface] = blankSurface();
  return state.bySurface[surface];
}

/** Record one brain call (live or degraded) for the status block. */
export function noteBrainCall(surface, { ok, reason = null, advisory = false } = {}) {
  const s = surfaceState(surface);
  state.calls += 1;
  s.calls += 1;
  if (ok) {
    state.successes += 1;
    s.successes += 1;
    state.lastSuccessAt = Date.now();
    s.lastVerdictAt = Date.now();
    state.lastError = null;
    state.lastErrorCode = null;
    return;
  }
  state.failures += 1;
  s.failures += 1;
  state.lastFailureAt = Date.now();
  state.lastErrorCode = reason || 'DEEPSEEK_ERROR';
  state.lastError = reason || 'DEEPSEEK_ERROR';
  if (advisory) s.advisory += 1;
  s.degraded += 1;
  s.lastDegradeReason = reason || 'DEEPSEEK_ERROR';
}

/**
 * Explicit, throttled degraded log line. One line per surface/symbol/reason per
 * minute so a dead key cannot flood the event stream.
 */
export function logDegraded({ surface = 'brain', symbol = null, reason = 'UNKNOWN', action = null, note = null } = {}) {
  const key = `${surface}|${symbol ?? '-'}|${reason}`;
  const now = Date.now();
  const last = state.degradeLog.get(key) ?? 0;
  if (now - last < 60_000) return false;
  state.degradeLog.set(key, now);
  if (state.degradeLog.size > 400) state.degradeLog.clear();
  log.warn(
    `degraded (${surface}${symbol ? ` ${symbol}` : ''}): ${reason} - fail-closed, no execution${action ? ` (advisory ${action})` : ''}${note ? ` [${note}]` : ''}`
  );
  surfaceState(surface).lastDegradeReason = reason;
  return true;
}

/**
 * Execution policy: may this verdict open/close a paper position?
 * FAIL-CLOSED: only a live, non-degraded DeepSeek verdict may execute. The
 * AXIOM_AI_FALLBACK_ON_DEGRADED escape hatch allows an advisory (heuristic)
 * verdict to execute, and every such execution is logged.
 */
export function executionAllowed(verdict) {
  if (!verdict || typeof verdict !== 'object') return false;
  if (verdict.degraded !== true && verdict.provider === 'deepseek') return true;
  if (!fallbackOnDegraded()) return false;
  if (!verdict.action || verdict.action === 'NO_TRADE') return false;
  logDegraded({
    surface: verdict.surface || 'brain',
    symbol: verdict.symbol ?? null,
    reason: verdict.degradeReason || 'DEGRADED_FALLBACK',
    action: verdict.action,
    note: 'escape hatch AXIOM_AI_FALLBACK_ON_DEGRADED=true',
  });
  return true;
}

/** Status block for /api/health, /api/overview and /api/ai/status. */
export function brainStatus({ budget = null } = {}) {
  const transport = transportStatus();
  const keyConfigured = deepSeekKeyConfigured();
  const degradeReason = degradeReasonNow();
  const degraded = Boolean(degradeReason);
  return {
    brain: 'deepseek',
    provider: degraded ? 'degraded' : 'deepseek',
    model: deepseekModel(),
    keyConfigured,
    degraded,
    degradeReason,
    policy: fallbackOnDegraded() ? 'escape-hatch (AXIOM_AI_FALLBACK_ON_DEGRADED=true)' : 'fail-closed',
    fallbackOnDegraded: fallbackOnDegraded(),
    executionPolicy: 'Only a live DeepSeek verdict may open or close a paper position; heuristic verdicts are advisory-only.',
    ignoresSetting: 'ai.provider (trade analysis always uses DeepSeek)',
    calls: state.calls,
    successes: state.successes,
    failures: state.failures,
    lastError: state.lastError,
    lastErrorCode: state.lastErrorCode,
    lastFailureAt: state.lastFailureAt,
    lastSuccessAt: state.lastSuccessAt,
    bySurface: {
      desk: { ...state.bySurface.desk },
      scanner: { ...state.bySurface.scanner },
    },
    transport: { degraded: transport.degraded, degradedUntil: transport.degradedUntil, degradedReason: transport.degradedReason },
    // On-chain risk engine for migrated Solana coins (desk gate + review input).
    // FAIL and UNKNOWN both block a desk entry; thresholds/weights are reported
    // here so the dashboard can show exactly what the gate enforces.
    onChain: onChainRiskStatus(),
    budget,
  };
}

/** Test/diagnostic hook: reset the brain counters. */
export function resetBrainState() {
  state.calls = 0;
  state.successes = 0;
  state.failures = 0;
  state.lastError = null;
  state.lastErrorCode = null;
  state.lastFailureAt = null;
  state.lastSuccessAt = null;
  for (const surface of Object.keys(state.bySurface)) state.bySurface[surface] = blankSurface();
  state.degradeLog.clear();
}
