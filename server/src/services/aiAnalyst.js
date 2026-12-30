// DeepSeek analyst layer for scanner / strategy decisions (PAPER-ONLY).
//
// How it composes with the deterministic engine (strategyEngine.evaluateSignal):
//   - The weighted strategy votes still produce the signal and the thresholds
//     (buy/sell/minConfidence/autoTradeMinConfidence) are untouched.
//   - DeepSeek is CONFIRM-OR-VETO for entries only. A fresh verdict can:
//       * confirm the engine BUY: effective confidence = min(engine, analyst)
//       * veto the engine BUY (HOLD / NO_TRADE / SELL): no paper entry
//     It can never create an entry the engine did not propose, never lower a
//     threshold and never block an exit (stops/trailing/TP/SELL always run).
//   - The verdict is fetched asynchronously between ticks (warmAnalystCache),
//     never inside runTick: the first tick of a new BUY candidate records
//     "verdict pending - entry deferred to next tick", the next tick (4s later)
//     applies the cached verdict. Every failure (missing key, 401, 402, 429,
//     timeout, invalid JSON) simply skips the gate so the deterministic engine
//     decides exactly as before.
//
// Cost control: one verdict per symbol per ttlMinutes (default 5), a hard
// minRereviewMs floor (60s) between attempts per symbol, at most
// maxCallsPerMinute (12) transport calls overall and maxSymbolsPerTick (3) per
// tick, plus the shared circuit breaker in services/aiProviders.js.
import { execute, query } from '../db/index.js';
import { config } from '../config/index.js';
import { createLogger } from '../core/logger.js';
import { getAiSettings, getEngineConfig } from './settings.js';
import {
  aiProviderStatus,
  deepseekChatJson,
  deepseekModel,
  heuristicModel,
  normalizeAiProvider,
  parseStructuredJson,
  transportStatus,
} from './aiProviders.js';

const log = createLogger('ai:analyst');

export const ANALYST_DECISIONS = ['BUY', 'SELL', 'HOLD', 'NO_TRADE'];
const DIRECTIONS = { LONG: 1, SHORT: -1, FLAT: 0 };
const DIRECTIONS_BY_VALUE = { 1: 'LONG', [-1]: 'SHORT', 0: 'FLAT' };
// Paper-only guard: a payload that tries to talk the platform into live
// trading / orders / leverage is rejected outright.
const FORBIDDEN_KEYS = new Set([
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

const SYSTEM_PROMPT = [
  'You are the DeepSeek analyst embedded in AXIOM QUANTUM AI, a PAPER-ONLY, long-only spot crypto trading simulator on Solana.',
  'You receive one JSON context describing a scanner candidate plus the deterministic engine signal (weighted strategy votes) that AXIOM already computed.',
  '',
  'Your verdict is CONFIRM-OR-VETO on the engine signal:',
  '- decision "BUY" confirms the engine long entry; "HOLD" or "NO_TRADE" vetoes it.',
  '- decision "SELL" confirms an exit; "HOLD" vetoes it.',
  '- You can never create an entry the engine did not propose and you can never raise confidence above the engine confidence (the platform uses min(engine, analyst)).',
  '- Absolute platform rules: paper-only simulation, no live trading, no leverage, no shorting, no order placement, no threshold changes. Never output such fields.',
  '',
  'Reply with STRICT JSON only (no markdown, no commentary), exactly this shape:',
  '{"direction":"LONG"|"SHORT"|"FLAT","decision":"BUY"|"SELL"|"HOLD"|"NO_TRADE","confidence":<0-100>,"reason":"<one or two sentences>","keyRisks":["<short risk>",...]}',
  '',
  'Rules:',
  '1. direction LONG requires decision BUY; direction SHORT requires decision SELL.',
  '2. confidence is your own probability (0-100) that a paper long entered now is profitable on a multi-hour horizon. Be conservative: below 50 means you are not convinced.',
  '3. Base the verdict ONLY on the numbers in the context. If the context is thin, noisy or contradictory, prefer HOLD or NO_TRADE.',
  '4. Keep "reason" under 300 characters and "keyRisks" to at most 4 short items.',
].join('\n');

const state = {
  cache: new Map(), // symbol -> verdict entry (fresh for ttlMinutes + signature)
  inflight: new Map(), // symbol -> Promise (dedupe concurrent reviews)
  lastAttempt: new Map(), // symbol -> ts of the last transport attempt
  callTimes: [], // ts of transport calls inside the last minute
  lastPrune: 0,
  lastVerdictAt: 0,
  lastError: null,
  lastErrorCode: null,
  counters: { verdicts: 0, errors: 0, cacheHits: 0, budgetSkips: 0, confirmations: 0, vetoes: 0, pending: 0 },
};

const round = (v, digits = 4) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

function safeAiSettings() {
  try {
    return getAiSettings();
  } catch {
    return { provider: normalizeAiProvider(config.ai.provider), autoInsights: true };
  }
}

function engineThresholds() {
  const cfg = getEngineConfig();
  return { buy: cfg.buyThreshold, sell: cfg.sellThreshold, minConfidence: cfg.minConfidence, autoTradeMinConfidence: cfg.autoTradeMinConfidence };
}

function directionLabel(direction) {
  return DIRECTIONS_BY_VALUE[direction] ?? 'FLAT';
}

/**
 * Structural signature of the engine context. Price drift does not bust the
 * cache; a change of decision, score band, regime or position state does.
 */
export function analystSignature({ decision, score, regime, hasPosition } = {}) {
  const band = Math.round((Number(score) || 0) * 10) / 10;
  return `${decision || 'HOLD'}|${band.toFixed(1)}|${regime || 'NA'}|${hasPosition ? 'pos' : 'flat'}`;
}

function ttlMs() {
  return config.ai.analyst.ttlMinutes * 60_000;
}

function pruneCallTimes(now = Date.now()) {
  const floor = now - 60_000;
  while (state.callTimes.length && state.callTimes[0] <= floor) state.callTimes.shift();
  return state.callTimes.length;
}

function budgetAvailable(now = Date.now()) {
  return pruneCallTimes(now) < config.ai.analyst.maxCallsPerMinute;
}

/** Strict schema validation for the analyst verdict. Throws on any violation. */
export function validateAnalystVerdict(raw) {
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(key.toLowerCase())) {
      throw new Error(`forbidden field "${key}" (Axiom is paper-only, long-only)`);
    }
  }
  const decision = String(raw.decision ?? '').trim().toUpperCase();
  if (!ANALYST_DECISIONS.includes(decision)) throw new Error(`invalid decision "${raw.decision}"`);
  const directionLabelIn = String(raw.direction ?? '').trim().toUpperCase();
  if (!(directionLabelIn in DIRECTIONS)) throw new Error(`invalid direction "${raw.direction}"`);
  if (decision === 'BUY' && directionLabelIn !== 'LONG') throw new Error('decision BUY requires direction LONG');
  if (decision === 'SELL' && directionLabelIn !== 'SHORT') throw new Error('decision SELL requires direction SHORT');
  const confidence = Number(raw.confidence);
  if (!Number.isFinite(confidence)) throw new Error(`invalid confidence "${raw.confidence}"`);
  const reason = String(raw.reason ?? '').trim();
  if (!reason) throw new Error('empty reason');
  const keyRisks = Array.isArray(raw.keyRisks)
    ? raw.keyRisks
        .map((item) => String(item ?? '').trim().slice(0, 140))
        .filter(Boolean)
        .slice(0, 4)
    : [];
  return {
    decision,
    direction: DIRECTIONS[directionLabelIn],
    directionLabel: directionLabelIn,
    confidence: round(clamp(confidence, 0, 100), 1),
    reason: reason.slice(0, 420),
    keyRisks,
  };
}

/**
 * Compact, secret-free context for the analyst prompt. Only numbers that the
 * scanner / snapshot / flow / strategy engine already computed are included.
 */
export function buildAnalystContext({ symbol, signal, snapshot, scan, flow, regime, thresholds, position = null, hasPosition = false } = {}) {
  const s = snapshot || {};
  const q = scan || {};
  const f = flow || {};
  const th = thresholds || engineThresholds();
  const price = Number(s.price ?? q.price);
  const entry = Number(position?.entry_price ?? position?.entryPrice);
  const pnlPct = position && Number.isFinite(entry) && entry > 0 && Number.isFinite(price) ? round((price / entry - 1) * 100, 2) : null;
  return {
    symbol,
    paperOnly: true,
    longOnly: true,
    price: round(price),
    market: {
      change1hPct: round(q.change1h ?? 0, 2),
      change24hPct: round(q.change24h ?? 0, 2),
      liquidityUsd: round(q.liquidity, 0),
      volume24hUsd: round(q.volume24h, 0),
      marketCapUsd: round(q.marketCap, 0),
      dataSource: q.dataSource ?? 'simulated',
    },
    scanner: {
      status: q.status ?? 'UNKNOWN',
      quantScore: round(q.quantScore, 1),
      riskLevel: q.riskLevel ?? 'UNKNOWN',
      liquidityScore: round(q.liquidityScore, 1),
      momentumScore: round(q.momentumScore, 1),
      volatilityScore: round(q.volatilityScore, 1),
      whaleScore: round(q.whaleScore, 1),
    },
    technicals: {
      rsi14: round(s.rsi14, 1),
      trend: s.trend ?? 'NEUTRAL',
      atrPct: round(s.atrPct !== null && s.atrPct !== undefined ? s.atrPct * 100 : null, 2),
      volumeRatio: round(s.volumeRatio, 2),
      bbPercentB: round(s.bbPercentB, 2),
      roc12Pct: round(s.roc12, 2),
      roc48Pct: round(s.roc48, 2),
      macdHistogram: round(s.macdHistogram, 4),
      stochK: round(s.stochK, 1),
    },
    whaleFlow: {
      bias: f.bias ?? 'NEUTRAL',
      netUsd: round(f.netUsd ?? 0, 0),
      txCount: f.txCount ?? 0,
    },
    regime: regime
      ? { code: regime.code, label: regime.label, confidence: round(regime.confidence, 2) }
      : { code: 'NA', label: 'unknown', confidence: null },
    engineSignal: {
      decision: signal?.decision ?? 'HOLD',
      direction: directionLabel(signal?.direction),
      score: round(signal?.score, 4),
      confidence: round(signal?.confidence, 1),
      topReasons: Array.isArray(signal?.reasons) ? signal.reasons.slice(0, 3) : [],
      votes: Array.isArray(signal?.votes)
        ? signal.votes
            .slice(0, 8)
            .map((v) => ({ id: v.id, direction: directionLabel(v.direction), confidence: round(v.confidence, 1), weight: round(v.weight, 2) }))
        : [],
    },
    thresholds: {
      buy: th.buy,
      sell: th.sell,
      minConfidence: th.minConfidence,
      autoTradeMinConfidence: th.autoTradeMinConfidence,
    },
    position:
      hasPosition && position
        ? { open: true, entryPrice: round(entry, 6), stopLoss: round(position.stop_loss ?? position.stopLoss, 6), pnlPct }
        : { open: false },
  };
}

// ---------------------------------------------------------------------------
// Persistence (audit trail: every verdict attempt, valid or not)
// ---------------------------------------------------------------------------

export function saveAiDecision({
  symbol,
  provider = 'heuristic',
  model = '',
  engine = {},
  direction = '',
  decision = '',
  confidence = 0,
  reason = '',
  keyRisks = [],
  valid = false,
  fallback = false,
  applied = false,
  error = '',
  latencyMs = 0,
  signalId = null,
} = {}) {
  const result = execute(
    `INSERT INTO ai_decisions
       (ts, signal_id, symbol, provider, model, engine_decision, engine_confidence, engine_score,
        direction, decision, confidence, reason, key_risks, valid, fallback, applied, error, latency_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      Date.now(),
      signalId,
      String(symbol || ''),
      provider,
      model,
      String(engine.decision || 'HOLD'),
      Number(engine.confidence) || 0,
      Number(engine.score) || 0,
      direction,
      decision,
      Number(confidence) || 0,
      reason,
      JSON.stringify(keyRisks),
      valid ? 1 : 0,
      fallback ? 1 : 0,
      applied ? 1 : 0,
      error,
      Math.max(0, Math.round(Number(latencyMs) || 0)),
    ]
  );
  return Number(result.lastInsertRowid);
}

export function markAnalystApplied(id, signalId = null) {
  if (!id) return;
  if (signalId) execute('UPDATE ai_decisions SET applied = 1, signal_id = ? WHERE id = ?', [signalId, id]);
  else execute('UPDATE ai_decisions SET applied = 1 WHERE id = ?', [id]);
}

function pruneDecisions(now = Date.now()) {
  if (now - state.lastPrune < 60_000) return;
  state.lastPrune = now;
  execute('DELETE FROM ai_decisions WHERE id NOT IN (SELECT id FROM ai_decisions ORDER BY id DESC LIMIT 1000)');
}

function parseRisks(text) {
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function mapAiDecision(row) {
  if (!row) return null;
  return {
    id: row.id,
    ts: row.ts,
    signalId: row.signal_id,
    symbol: row.symbol,
    provider: row.provider,
    model: row.model,
    engineDecision: row.engine_decision,
    engineConfidence: row.engine_confidence,
    engineScore: row.engine_score,
    direction: row.direction,
    decision: row.decision,
    confidence: row.confidence,
    reason: row.reason,
    keyRisks: parseRisks(row.key_risks),
    valid: Boolean(row.valid),
    fallback: Boolean(row.fallback),
    applied: Boolean(row.applied),
    error: row.error,
    latencyMs: row.latency_ms,
  };
}

export function listAiDecisions(limit = 50, symbol = null) {
  const max = Math.max(1, Math.min(200, Number(limit) || 50));
  const rows = symbol
    ? query('SELECT * FROM ai_decisions WHERE symbol = ? ORDER BY id DESC LIMIT ?', [String(symbol).toUpperCase(), max])
    : query('SELECT * FROM ai_decisions ORDER BY id DESC LIMIT ?', [max]);
  return rows.map(mapAiDecision);
}

/** Latest cached verdict for a symbol (null when nothing is cached/fresh). */
export function getCachedVerdict(symbol, now = Date.now()) {
  const entry = state.cache.get(symbol);
  if (!entry || now - entry.ts >= ttlMs()) return null;
  return entry;
}

// ---------------------------------------------------------------------------
// Transport call (always asynchronous, never called from inside runTick)
// ---------------------------------------------------------------------------

async function runReview(candidate) {
  const { symbol, signal, regime, hasPosition } = candidate || {};
  const now = Date.now();
  if (!budgetAvailable(now)) {
    state.counters.budgetSkips += 1;
    return null;
  }
  state.callTimes.push(now);
  state.lastAttempt.set(symbol, now);
  const ctx = buildAnalystContext(candidate);
  const engine = { decision: signal?.decision ?? 'HOLD', confidence: Number(signal?.confidence) || 0, score: Number(signal?.score) || 0 };

  try {
    const res = await deepseekChatJson({
      system: SYSTEM_PROMPT,
      user: JSON.stringify(ctx),
      maxTokens: 300,
      temperature: 0.1,
      label: 'analyst',
    });
    const { value } = parseStructuredJson(res.content, validateAnalystVerdict);
    const verdict = {
      id: saveAiDecision({
        symbol,
        provider: 'deepseek',
        model: res.model,
        engine,
        direction: value.directionLabel,
        decision: value.decision,
        confidence: value.confidence,
        reason: value.reason,
        keyRisks: value.keyRisks,
        valid: true,
        fallback: false,
        latencyMs: res.latencyMs,
      }),
      ts: Date.now(),
      signature: analystSignature({ decision: engine.decision, score: engine.score, regime: regime?.code, hasPosition: Boolean(hasPosition) }),
      provider: 'deepseek',
      model: res.model,
      direction: value.direction,
      directionLabel: value.directionLabel,
      decision: value.decision,
      confidence: value.confidence,
      reason: value.reason,
      keyRisks: value.keyRisks,
      fallback: false,
      latencyMs: res.latencyMs,
      counted: false,
    };
    state.cache.set(symbol, verdict);
    state.lastVerdictAt = verdict.ts;
    state.lastError = null;
    state.lastErrorCode = null;
    state.counters.verdicts += 1;
    log.debug(`analyst: ${symbol} ${value.decision} @ ${value.confidence}% (${res.latencyMs}ms)`);
    return verdict;
  } catch (error) {
    const code = error?.code || 'DEEPSEEK_ERROR';
    state.counters.errors += 1;
    state.lastError = String(error?.message || error).slice(0, 240);
    state.lastErrorCode = code;
    saveAiDecision({
      symbol,
      provider: 'deepseek',
      model: deepseekModel(),
      engine,
      valid: false,
      fallback: true,
      error: `${code}: ${state.lastError}`.slice(0, 300),
      latencyMs: Date.now() - now,
    });
    log.warn(`analyst: ${symbol} verdict failed (${code}) - deterministic engine path continues`);
    return null; // never cached: the gate is simply skipped
  }
}

/**
 * Confirm-or-veto gate for an engine signal. Returns the effective confidence
 * the engine should use, plus the metadata recorded on the signal row.
 *   status: 'heuristic'  -> local analyst selected (no external call)
 *           'fallback'   -> DeepSeek selected but unavailable (key/401/402/429)
 *           'pending'    -> no fresh verdict yet (entry deferred one tick)
 *           'confirm'    -> verdict agrees; confidence = min(engine, analyst)
 *           'veto'       -> verdict disagrees; effective confidence 0
 */
export function analystGate({ symbol, signal, regime, hasPosition = false, now = Date.now() } = {}) {
  const settings = safeAiSettings();
  const engineConfidence = Number(signal?.confidence) || 0;
  const heuristicAi = {
    provider: 'heuristic',
    model: heuristicModel(),
    direction: directionLabel(signal?.direction),
    confidence: engineConfidence,
    reason: '',
    fallback: false,
  };

  if (config.ai.analyst.enabled === false || settings.provider !== 'deepseek') {
    return { status: 'heuristic', effectiveConfidence: engineConfidence, verdict: null, note: null, ai: heuristicAi };
  }

  const providerStatus = aiProviderStatus({ requested: 'deepseek' });
  if (providerStatus.fallback) {
    return {
      status: 'fallback',
      effectiveConfidence: engineConfidence,
      verdict: null,
      note: `DeepSeek unavailable (${providerStatus.fallbackReason}) - local heuristic path decides`,
      ai: { ...heuristicAi, fallback: true, reason: providerStatus.fallbackReason || '' },
    };
  }

  const entry = state.cache.get(symbol);
  const signature = analystSignature({ decision: signal?.decision, score: signal?.score, regime: regime?.code, hasPosition });
  if (!entry || entry.signature !== signature || now - entry.ts >= ttlMs()) {
    if (signal?.decision === 'BUY') state.counters.pending += 1;
    return {
      status: 'pending',
      effectiveConfidence: engineConfidence,
      verdict: null,
      note: `DeepSeek analyst verdict pending for ${symbol} - entry deferred to next tick`,
      ai: { provider: 'deepseek', model: deepseekModel(), direction: '', confidence: null, reason: 'verdict pending', fallback: false },
    };
  }

  const ai = {
    provider: entry.provider,
    model: entry.model,
    direction: entry.directionLabel,
    confidence: entry.confidence,
    reason: entry.reason,
    fallback: entry.fallback,
  };

  if (entry.decision !== signal?.decision) {
    if (!entry.counted) {
      entry.counted = true;
      state.counters.vetoes += 1;
    }
    return {
      status: 'veto',
      effectiveConfidence: 0,
      verdict: entry,
      note: `DeepSeek analyst veto (${entry.decision} @ ${entry.confidence}%): ${entry.reason}`.slice(0, 320),
      ai,
    };
  }

  if (!entry.counted) {
    entry.counted = true;
    state.counters.confirmations += 1;
  }
  const effectiveConfidence = Math.min(engineConfidence, entry.confidence);
  return {
    status: 'confirm',
    effectiveConfidence,
    verdict: entry,
    note: `DeepSeek confirmed ${signal?.decision} (analyst ${entry.confidence}% vs engine ${engineConfidence}%)`,
    ai,
  };
}

/**
 * Async cache warmer called between ticks (fire-and-forget from runTick).
 * Picks at most maxSymbolsPerTick BUY/SELL candidates by |score| and asks
 * DeepSeek for a verdict when the cached one is missing, stale (TTL) or was
 * computed for a different structural signature.
 */
export async function warmAnalystCache(candidates = [], { regime = null } = {}) {
  const settings = safeAiSettings();
  if (config.ai.analyst.enabled === false || settings.provider !== 'deepseek') {
    return { provider: 'heuristic', eligible: 0, called: 0, cached: 0 };
  }
  const providerStatus = aiProviderStatus({ requested: 'deepseek' });
  if (providerStatus.fallback) {
    return { provider: 'heuristic', eligible: 0, called: 0, cached: 0, fallbackReason: providerStatus.fallbackReason };
  }

  const now = Date.now();
  const eligible = (Array.isArray(candidates) ? candidates : [])
    .filter((c) => c?.symbol && c?.signal && (c.signal.decision === 'BUY' || c.signal.decision === 'SELL'))
    .sort((a, b) => Math.abs(b.signal.score || 0) - Math.abs(a.signal.score || 0))
    .slice(0, config.ai.analyst.maxSymbolsPerTick);

  const jobs = [];
  let cached = 0;
  for (const candidate of eligible) {
    const { symbol, signal } = candidate;
    const regimeCode = candidate.regime?.code ?? regime?.code;
    const signature = analystSignature({ decision: signal.decision, score: signal.score, regime: regimeCode, hasPosition: candidate.hasPosition });
    const entry = state.cache.get(symbol);
    if (entry && entry.signature === signature && now - entry.ts < ttlMs()) {
      state.counters.cacheHits += 1;
      cached += 1;
      continue;
    }
    if (now - (state.lastAttempt.get(symbol) || 0) < config.ai.analyst.minRereviewMs) {
      cached += 1;
      continue;
    }
    if (state.inflight.has(symbol)) {
      cached += 1;
      continue;
    }
    if (!budgetAvailable(now)) {
      state.counters.budgetSkips += 1;
      continue;
    }
    const job = runReview({ ...candidate, regime: candidate.regime ?? regime })
      .catch(() => null)
      .finally(() => state.inflight.delete(symbol));
    state.inflight.set(symbol, job);
    jobs.push(job);
  }

  if (jobs.length) await Promise.allSettled(jobs);
  pruneDecisions(now);
  return { provider: 'deepseek', eligible: eligible.length, called: jobs.length, cached };
}

/** On-demand verdict for POST /api/ai/analyze. Ignores the cache, honours the budget. */
export async function reviewSignalNow(candidate = {}) {
  const settings = safeAiSettings();
  if (settings.provider !== 'deepseek') {
    return {
      ok: false,
      provider: 'heuristic',
      code: 'AI_PROVIDER_HEURISTIC',
      message: `Active AI provider is "${settings.provider}". Switch ai.provider to "deepseek" (PATCH /api/settings) for a live verdict.`,
    };
  }
  const providerStatus = aiProviderStatus({ requested: 'deepseek' });
  if (providerStatus.fallback) {
    return { ok: false, provider: 'heuristic', code: 'DEEPSEEK_UNAVAILABLE', message: providerStatus.fallbackReason || 'DeepSeek unavailable' };
  }
  if (!budgetAvailable()) {
    return {
      ok: false,
      provider: 'deepseek',
      code: 'ANALYST_BUDGET_EXHAUSTED',
      message: `Analyst budget exhausted (${config.ai.analyst.maxCallsPerMinute} calls/min) - retry shortly.`,
    };
  }
  const verdict = await runReview(candidate);
  if (!verdict) {
    return { ok: false, provider: 'deepseek', code: state.lastErrorCode || 'DEEPSEEK_ERROR', message: state.lastError || 'DeepSeek review failed' };
  }
  return { ok: true, provider: 'deepseek', verdict };
}

/** Runtime status for /api/health, /api/ai/status and the Settings screen. */
export function getAnalystStatus() {
  const settings = safeAiSettings();
  const providerStatus = aiProviderStatus({ requested: settings.provider });
  const now = Date.now();
  return {
    enabled: config.ai.analyst.enabled !== false,
    requestedProvider: settings.provider,
    provider: providerStatus.provider,
    model: providerStatus.model,
    mode: providerStatus.mode,
    fallback: providerStatus.fallback,
    fallbackReason: providerStatus.fallbackReason,
    keyConfigured: providerStatus.keyConfigured,
    role: 'confirm-or-veto on engine entries (never creates entries, never blocks exits)',
    cache: {
      symbols: state.cache.size,
      hits: state.counters.cacheHits,
      verdicts: state.counters.verdicts,
      errors: state.counters.errors,
      confirmations: state.counters.confirmations,
      vetoes: state.counters.vetoes,
      pending: state.counters.pending,
      budgetSkips: state.counters.budgetSkips,
      lastVerdictAt: state.lastVerdictAt || null,
      lastError: state.lastError,
      lastErrorCode: state.lastErrorCode,
    },
    budget: {
      ttlMinutes: config.ai.analyst.ttlMinutes,
      minRereviewMs: config.ai.analyst.minRereviewMs,
      maxCallsPerMinute: config.ai.analyst.maxCallsPerMinute,
      maxSymbolsPerTick: config.ai.analyst.maxSymbolsPerTick,
      callsLastMinute: pruneCallTimes(now),
    },
    transport: transportStatus(),
  };
}

/** Test/diagnostic hook: drop the verdict cache and counters. */
export function resetAnalystState() {
  state.cache.clear();
  state.lastAttempt.clear();
  state.inflight.clear();
  state.callTimes = [];
  state.lastError = null;
  state.lastErrorCode = null;
  state.lastVerdictAt = 0;
  state.counters = { verdicts: 0, errors: 0, cacheHits: 0, budgetSkips: 0, confirmations: 0, vetoes: 0, pending: 0 };
}
