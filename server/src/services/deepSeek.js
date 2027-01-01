// DeepSeek AI approval layer for the new-listing desk.
//
// Every candidate trade is reviewed by DeepSeek (the sole trade-analysis brain,
// services/tradeBrain.js) and must come back as BUY / SELL / HOLD / NO_TRADE in
// strict JSON. When DeepSeek is unavailable (missing key, 401/402/429, timeout,
// invalid JSON) the module records an EXPLICIT degraded verdict: the local
// heuristic reviewer still produces an advisory opinion, but the verdict is
// marked degenerated (degraded: true + degradeReason) and FAIL-CLOSED
// (executable: false) so it can never open or close a paper position.
//
// Inputs that are not really available (social momentum, smart-money wallet
// flow) are passed as honest UNKNOWN placeholders - never simulated numbers.
//
// The API key is read from the environment only and is never persisted,
// logged or returned by the API.
import { execute, query, queryOne } from '../db/index.js';
import { config } from '../config/index.js';
import { deepseekChatJson, parseStructuredJson, deepSeekKey, deepseekModel, normalizeAiProvider, transportStatus, aiProviderStatus } from './aiProviders.js';
import { onChainContext } from './onChainRisk.js';
import {
  brainStatus,
  degradeReasonNow,
  executionAllowed,
  logDegraded,
  noteBrainCall,
  validateVerdict,
} from './tradeBrain.js';

export const DEEPSEEK_ACTIONS = ['BUY', 'SELL', 'HOLD', 'NO_TRADE'];

export const DEFAULT_DEEPSEEK_CONFIG = {
  enabled: true,
  model: 'deepseek-chat',
  endpoint: 'https://api.deepseek.com/chat/completions',
  timeoutMs: 6000,
  buyThreshold: 60,
  holdThreshold: 48,
  requireApproval: true,
};

const clamp = (v, min = 0, max = 100) => Math.max(min, Math.min(max, v));
const round1 = (v) => Math.round(v * 10) / 10;

function apiKey() {
  return deepSeekKey();
}

// Runtime general-AI provider (stored settings row `ai.provider`), read
// directly so this module never imports services/settings.js (settings.js
// imports DEFAULT_DEEPSEEK_CONFIG from here - importing back would be a TDZ
// cycle). Mirrors the same precedence as getAiSettings(): stored row wins, the
// env seed AXIOM_AI_PROVIDER is only the fallback.
function selectedGeneralProvider() {
  try {
    const row = queryOne('SELECT value FROM settings WHERE key = ?', ['ai']);
    const stored = row ? JSON.parse(row.value) : null;
    return normalizeAiProvider(stored?.provider, config.ai.provider);
  } catch {
    return normalizeAiProvider(config.ai.provider);
  }
}

export function getDeepSeekStatus() {
  const key = apiKey();
  const generalRequested = selectedGeneralProvider();
  const general = aiProviderStatus({ requested: generalRequested });
  const degradeReason = degradeReasonNow();
  const degraded = Boolean(degradeReason);
  return {
    provider: 'deepseek',
    configured: Boolean(key),
    model: deepseekModel(),
    mode: degraded ? 'degraded' : 'live',
    degraded,
    degradeReason,
    endpoint: config.ai.deepseek.endpoint,
    generalAiProvider: generalRequested,
    generalAi: {
      requested: general.requestedProvider,
      active: general.provider,
      fallback: general.fallback,
      fallbackReason: general.fallbackReason,
    },
    tradeAnalysis: brainStatus(),
    transport: transportStatus(),
    note: degraded
      ? `DeepSeek degraded (${degradeReason}) - FAIL-CLOSED: no paper entry is opened; the local heuristic reviewer is advisory-only and logged.`
      : 'DeepSeek API key detected in the environment - DeepSeek is the sole trade-analysis brain (structured JSON, validated).',
  };
}

// Build the compact, secret-free context sent to the reviewer (and stored on
// the approval row for auditability).
export function buildReviewContext({ symbol, listing, honeypot, social, smartMoney, market = {}, position = null, ticker = null, onChain = null }) {
  return {
    symbol,
    name: listing?.name ?? symbol,
    category: listing?.category ?? 'unknown',
    liquidity: listing?.liquidity ?? null,
    marketCap: listing?.marketCap ?? null,
    ageMinutes: honeypot?.ageMinutes ?? null,
    price: market.price ?? listing?.basePrice ?? null,
    changeSinceListingPct: round1(market.changeSinceListingPct ?? 0),
    change1hPct: round1(market.change1hPct ?? 0),
    honeypot: {
      passed: Boolean(honeypot?.passed),
      passedCount: honeypot?.passedCount ?? 0,
      ruleCount: honeypot?.ruleCount ?? 0,
      youngListing: Boolean(honeypot?.youngListing),
      blockers: honeypot?.blockers ?? [],
    },
    social: {
      // No verified social feed is connected: mentions / velocity / sentiment are
      // UNKNOWN and excluded from the decision (never simulated numbers).
      available: false,
      source: 'UNKNOWN',
      qualifies: false,
      score: null,
      bonusPct: 0,
      mentions1h: null,
      velocityPct: null,
      sentiment: null,
      note: 'Social momentum is UNKNOWN (no verified social feed) - excluded from the decision',
    },
    smartMoney: {
      // No verified smart-money wallet feed is connected: flow is UNKNOWN.
      available: false,
      source: 'UNKNOWN',
      verdict: 'UNKNOWN',
      skip: false,
      netUsd: null,
      walletsAccumulating: null,
      walletsDistributing: null,
      bonusPct: 0,
      note: 'Smart-money flow is UNKNOWN (no verified wallet feed) - excluded from the decision',
    },
    // On-chain risk engine (services/onChainRisk.js): the migrated-coin reads.
    // NOT_APPLICABLE = simulated listing (no real mint); FAIL / UNKNOWN are
    // blocking and the desk never reaches the brain for those anyway.
    onChain: onChain ?? onChainContext(ticker, { symbol }),
    position: position
      ? { id: position.id, qty: position.qty, entryPrice: position.entry_price ?? position.entryPrice, stopLoss: position.stop_loss ?? position.stopLoss, pnlPct: position.pnlPct ?? null }
      : null,
  };
}
function finalize({ action, confidence, rationale, checks, provider, model, fallback = false, latencyMs = 0, degraded = false, degradeReason = null }) {
  return {
    action,
    confidence: round1(clamp(confidence)),
    rationale,
    checks,
    provider,
    model,
    fallback,
    latencyMs,
    degraded: Boolean(degraded),
    degradeReason: degradeReason ?? null,
    executable: degraded ? executionAllowed({ action, provider, degraded, degradeReason }) : provider === 'deepseek',
  };
}

// Deterministic local reviewer. ADVISORY ONLY: it runs when DeepSeek is
// degraded and can never execute a trade (tradeBrain.executionAllowed is
// fail-closed). It deliberately uses ONLY real inputs (honeypot result, price
// momentum, liquidity, position PnL); social / smart-money inputs are UNKNOWN
// and carry no weight.
export function heuristicReview({ ctx, config: partial = {} }) {
  const cfg = { ...DEFAULT_DEEPSEEK_CONFIG, ...partial };
  const checks = [];
  const add = (rule, passed, detail) => checks.push({ rule, passed, detail });
  const h = ctx.honeypot;

  add(
    'honeypot_filter',
    h.passed,
    h.passed ? `All ${h.ruleCount} honeypot checks passed${h.youngListing ? ' + young-listing guard' : ''}` : `Hard skip: ${h.blockers.join('; ')}`
  );
  add('smart_money_feed', false, 'Smart-money flow is UNKNOWN (no verified wallet feed) - excluded from the decision');
  add('social_feed', false, 'Social momentum is UNKNOWN (no verified social feed) - excluded from the decision');

  // Hard skip: honeypot rules are absolute.
  if (!h.passed) {
    return finalize({
      action: 'NO_TRADE',
      confidence: 94,
      rationale: `Honeypot filter hard-skipped ${ctx.symbol}: ${h.blockers.join('; ')}. No entry is permitted regardless of momentum or social scores.`,
      checks,
      provider: 'heuristic',
      model: 'axiom-deepseek-heuristic',
    });
  }

  // Open position: the ladder manages exits, the reviewer only flags danger.
  if (ctx.position) {
    const pnlPct = Number(ctx.position.pnlPct ?? 0);
    if (pnlPct <= -2.5) {
      return finalize({
        action: 'SELL',
        confidence: 74,
        rationale: `Exit ${ctx.symbol}: position is ${pnlPct.toFixed(2)}% against entry and below the emergency review line.`,
        checks,
        provider: 'heuristic',
        model: 'axiom-deepseek-heuristic',
      });
    }
    return finalize({
      action: 'HOLD',
      confidence: 62,
      rationale: `${ctx.symbol} position is ${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%. The 1.5/3.0/4.5% take-profit ladder and trailing stop manage the exit.`,
      checks,
      provider: 'heuristic',
      model: 'axiom-deepseek-heuristic',
    });
  }

  // Conviction build: momentum + liquidity only. Social and smart-money inputs
  // are UNKNOWN (no verified feed), so they are not part of the score.
  let base = 54;
  const momentum = clamp(ctx.changeSinceListingPct, -20, 20);
  const momentumAdj = clamp(momentum * 1.3, -16, 16);
  const liquidityAdj = clamp((Math.log10(Math.max(1, ctx.liquidity || 1)) - 5.2) * 7, 0, 9);
  base += momentumAdj + liquidityAdj;
  if (h.youngListing) base -= 4;
  const confidence = clamp(base);
  add('momentum', momentum >= 0, `Price ${momentum >= 0 ? '+' : ''}${round1(ctx.changeSinceListingPct)}% vs listing (adj ${momentumAdj >= 0 ? '+' : ''}${round1(momentumAdj)})`);
  add('liquidity', liquidityAdj > 0, `Liquidity $${Math.round((ctx.liquidity || 0) / 1000)}K (adj +${round1(liquidityAdj)})`);
  add('confidence_rules', false, `Base ${round1(base)} (momentum + liquidity only; social/smart-money UNKNOWN, no multipliers)`);

  let action = 'NO_TRADE';
  if (confidence >= cfg.buyThreshold) action = 'BUY';
  else if (confidence >= cfg.holdThreshold) action = 'HOLD';
  const rationale =
    action === 'BUY'
      ? `ADVISORY BUY ${ctx.symbol} at ${round1(confidence)} confidence: clean honeypot record, positive momentum and liquidity. Social and smart-money inputs are UNKNOWN.`
      : action === 'HOLD'
        ? `ADVISORY HOLD ${ctx.symbol}: confidence ${round1(confidence)} sits between the HOLD (${cfg.holdThreshold}) and BUY (${cfg.buyThreshold}) lines. Watchlist only.`
        : `ADVISORY NO_TRADE ${ctx.symbol}: confidence ${round1(confidence)} below the ${cfg.holdThreshold} floor.`;
  return finalize({ action, confidence, rationale, checks, provider: 'heuristic', model: 'axiom-deepseek-heuristic' });
}
const SYSTEM_PROMPT =
  'You are the risk approval model for AXIOM QUANTUM AI, a paper-only crypto launch desk. ' +
  'You are the sole trade-analysis brain. Review the JSON context and respond with strict JSON only: ' +
  '{"action":"BUY"|"SELL"|"HOLD"|"NO_TRADE","confidence":0-100,"rationale":"one or two sentences","checks":["short rule checks"]}. ' +
  'Hard rules: if honeypot.passed is false the action must be NO_TRADE. ' +
  'If onChain.state is FAIL or UNKNOWN the action must be NO_TRADE (on-chain risk is blocking and fail-closed). ' +
  'Any field flagged approx:true in onChain (venue, pumpMint, concentration, impact) is a heuristic or depth model, NOT a chain read - never treat it as verified. ' +
  'onChain.state NOT_APPLICABLE means the listing is simulated and has no on-chain mint - it is not a chain read either. ' +
  'Any input marked available:false (social, smartMoney) is UNKNOWN - do not invent numbers for it and do not assume it is positive. ' +
  'Never approve live trading - the desk is paper-only.';

// Delegates to the single shared validator (services/tradeBrain.js).
function validateReview(parsed) {
  const verdict = validateVerdict(parsed);
  return { action: verdict.action, confidence: verdict.confidence, rationale: verdict.reason, checks: verdict.checks };
}

async function liveReview({ ctx, cfg }) {
  // Shared transport (services/aiProviders.js): JSON mode, timeout, bounded
  // retries for 429/5xx/network, hard-fail cooldown for 401/402. Any failure
  // throws and reviewListingTrade() records an explicit DEGRADED verdict.
  const response = await deepseekChatJson({
    system: SYSTEM_PROMPT,
    user: JSON.stringify(ctx),
    model: cfg.model,
    timeoutMs: cfg.timeoutMs,
    maxTokens: 320,
    label: 'desk-review',
  });
  const { value } = parseStructuredJson(response.content, validateReview);
  return finalize({
    action: value.action,
    confidence: value.confidence,
    rationale: value.rationale,
    checks: value.checks,
    provider: 'deepseek',
    model: response.model,
    fallback: false,
    latencyMs: response.latencyMs,
    degraded: false,
    degradeReason: null,
  });
}

// Advisory (heuristic) verdict for a degraded brain: EXPLICIT degradeReason,
// fail-closed (executable: false unless AXIOM_AI_FALLBACK_ON_DEGRADED=true).
function degradedReview({ ctx, cfg, reason, detail = null }) {
  const advisory = heuristicReview({ ctx, config: cfg });
  const suffix = detail ? ` [${detail}]` : '';
  return {
    ...advisory,
    fallback: true,
    degraded: true,
    degradeReason: reason,
    executable: executionAllowed({ action: advisory.action, provider: advisory.provider, degraded: true, degradeReason: reason }),
    rationale: `${advisory.rationale} [ADVISORY ONLY - DeepSeek degraded (${reason})${suffix}; fail-closed, no execution]`,
  };
}

// Main entry: returns an approval decision, persisted for the audit trail.
export async function reviewListingTrade({ symbol, listing, honeypot, social, smartMoney, market = {}, position = null, ticker = null, onChain = null, config: partial = {} }) {
  const cfg = { ...DEFAULT_DEEPSEEK_CONFIG, ...partial };
  const ctx = buildReviewContext({ symbol, listing, honeypot, social, smartMoney, market, position, ticker, onChain });
  let review;
  if (!cfg.enabled) {
    review = {
      action: 'HOLD',
      confidence: 0,
      rationale: 'DeepSeek approval layer disabled in settings - FAIL-CLOSED: no paper entry is opened.',
      checks: [],
      provider: 'disabled',
      model: 'none',
      fallback: true,
      latencyMs: 0,
      degraded: true,
      degradeReason: 'DISABLED',
      executable: false,
    };
    noteBrainCall('desk', { ok: false, reason: 'DISABLED', advisory: true });
    logDegraded({ surface: 'desk', symbol, reason: 'DISABLED' });
  } else {
    const degradeReason = degradeReasonNow();
    if (degradeReason) {
      // Skip the transport call entirely while the circuit breaker is open.
      review = degradedReview({ ctx, cfg, reason: degradeReason, detail: 'no live call attempted' });
      noteBrainCall('desk', { ok: false, reason: degradeReason, advisory: true });
      logDegraded({ surface: 'desk', symbol, reason: degradeReason, action: review.action });
    } else {
      try {
        review = await liveReview({ ctx, cfg });
        noteBrainCall('desk', { ok: true });
      } catch (error) {
        const code = error?.code || 'DEEPSEEK_ERROR';
        review = degradedReview({ ctx, cfg, reason: code, detail: String(error.message || error).slice(0, 120) });
        noteBrainCall('desk', { ok: false, reason: code, advisory: true });
        logDegraded({ surface: 'desk', symbol, reason: code, action: review.action });
      }
    }
  }
  const approval = saveApproval({ symbol, ...review, context: ctx });
  return { ...review, id: approval.id, ts: approval.ts, symbol, surface: 'desk' };
}
function safeParse(value, fallback) {
  try {
    const parsed = JSON.parse(value);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export function saveApproval({ symbol, action, confidence, provider, model, rationale, checks = [], context = null, latencyMs = 0, fallback = false, degraded = false, degradeReason = null }) {
  const ts = Date.now();
  const result = execute(
    'INSERT INTO deepseek_approvals (ts, symbol, action, confidence, provider, model, rationale, checks, context, latency_ms, fallback, degraded, degrade_reason, acted, position_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)',
    [ts, symbol, action, confidence, provider, model, rationale, checks, context, latencyMs, fallback ? 1 : 0, degraded ? 1 : 0, degradeReason ?? '']
  );
  return { id: Number(result.lastInsertRowid), ts };
}

export function markApprovalActed(id, positionId = null) {
  if (!id) return;
  execute('UPDATE deepseek_approvals SET acted = 1, position_id = ? WHERE id = ?', [positionId, id]);
}

export function mapApproval(row) {
  if (!row) return null;
  return {
    id: row.id,
    ts: row.ts,
    symbol: row.symbol,
    action: row.action,
    confidence: row.confidence,
    provider: row.provider,
    model: row.model,
    rationale: row.rationale,
    checks: safeParse(row.checks, []),
    context: safeParse(row.context, null),
    latencyMs: row.latency_ms,
    fallback: Boolean(row.fallback),
    degraded: Boolean(row.degraded),
    degradeReason: row.degrade_reason || null,
    executable: Boolean(!row.degraded && row.provider === 'deepseek'),
    acted: Boolean(row.acted),
    positionId: row.position_id,
  };
}

export function listApprovals(limit = 25, symbol = null) {
  const rows = symbol
    ? query('SELECT * FROM deepseek_approvals WHERE symbol = ? ORDER BY id DESC LIMIT ?', [String(symbol).toUpperCase(), limit])
    : query('SELECT * FROM deepseek_approvals ORDER BY id DESC LIMIT ?', [limit]);
  return rows.map(mapApproval);
}

export function getApprovalStats() {
  const total = queryOne('SELECT COUNT(*) AS c FROM deepseek_approvals')?.c ?? 0;
  const acted = queryOne('SELECT COUNT(*) AS c FROM deepseek_approvals WHERE acted = 1')?.c ?? 0;
  const rows = query('SELECT action, COUNT(*) AS c FROM deepseek_approvals GROUP BY action');
  const byAction = { BUY: 0, SELL: 0, HOLD: 0, NO_TRADE: 0 };
  for (const row of rows) byAction[row.action] = Number(row.c);
  const avg = queryOne('SELECT AVG(confidence) AS c FROM deepseek_approvals WHERE action IN (\'BUY\', \'SELL\')')?.c;
  return { total: Number(total), acted: Number(acted), byAction, avgDecisionConfidence: avg == null ? 0 : round1(Number(avg)) };
}
