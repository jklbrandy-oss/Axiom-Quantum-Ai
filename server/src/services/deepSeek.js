// DeepSeek AI approval layer for the new-listing desk.
//
// Every candidate trade is reviewed by DeepSeek and must come back as
// BUY / SELL / HOLD / NO_TRADE. When no DeepSeek API key is configured (or
// the request fails) the module degrades to a deterministic local heuristic
// reviewer that applies the exact same rule book, so the desk never stalls.
//
// The API key is read from the environment only and is never persisted,
// logged or returned by the API.
import { execute, query, queryOne } from '../db/index.js';
import { config } from '../config/index.js';
import { deepseekChatJson, parseStructuredJson, deepSeekKey, deepseekModel, normalizeAiProvider, transportStatus, aiProviderStatus } from './aiProviders.js';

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
  return {
    provider: 'deepseek',
    configured: Boolean(key),
    model: deepseekModel(),
    mode: key ? 'live' : 'heuristic',
    endpoint: config.ai.deepseek.endpoint,
    generalAiProvider: generalRequested,
    generalAi: {
      requested: general.requestedProvider,
      active: general.provider,
      fallback: general.fallback,
      fallbackReason: general.fallbackReason,
    },
    transport: transportStatus(),
    note: key
      ? 'DeepSeek API key detected in the environment - live approval enabled with heuristic fallback on error.'
      : 'No DeepSeek API key configured - deterministic local heuristic reviewer is used (BUY / SELL / HOLD / NO_TRADE).',
  };
}

// Build the compact, secret-free context sent to the reviewer (and stored on
// the approval row for auditability).
export function buildReviewContext({ symbol, listing, honeypot, social, smartMoney, market = {}, position = null }) {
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
      qualifies: Boolean(social?.qualifies),
      score: social?.score ?? 0,
      bonusPct: social?.bonusPct ?? 0,
      mentions1h: social?.mentions1h ?? 0,
      velocityPct: social?.velocityPct ?? 0,
      sentiment: social?.sentiment ?? 50,
    },
    smartMoney: {
      verdict: smartMoney?.verdict ?? 'NEUTRAL',
      skip: Boolean(smartMoney?.skip),
      netUsd: smartMoney?.netUsd ?? 0,
      walletsAccumulating: smartMoney?.walletsAccumulating ?? 0,
      walletsDistributing: smartMoney?.walletsDistributing ?? 0,
      bonusPct: smartMoney?.bonusPct ?? 0,
    },
    position: position
      ? { id: position.id, qty: position.qty, entryPrice: position.entry_price ?? position.entryPrice, stopLoss: position.stop_loss ?? position.stopLoss, pnlPct: position.pnlPct ?? null }
      : null,
  };
}
function finalize({ action, confidence, rationale, checks, provider, model, fallback = false, latencyMs = 0 }) {
  return { action, confidence: round1(clamp(confidence)), rationale, checks, provider, model, fallback, latencyMs };
}

// Deterministic local reviewer: same rule book as the DeepSeek prompt.
export function heuristicReview({ ctx, config: partial = {} }) {
  const cfg = { ...DEFAULT_DEEPSEEK_CONFIG, ...partial };
  const checks = [];
  const add = (rule, passed, detail) => checks.push({ rule, passed, detail });
  const h = ctx.honeypot;
  const sm = ctx.smartMoney;

  add(
    'honeypot_filter',
    h.passed,
    h.passed ? `All ${h.ruleCount} honeypot checks passed${h.youngListing ? ' + young-listing guard' : ''}` : `Hard skip: ${h.blockers.join('; ')}`
  );
  add('smart_money_flow', !sm.skip, sm.skip ? `Cohort net selling ($${sm.netUsd}) - SKIP` : `Verdict ${sm.verdict} (net $${sm.netUsd}, ${sm.walletsAccumulating} buying / ${sm.walletsDistributing} selling)`);
  add('social_monitor', ctx.social.qualifies, ctx.social.qualifies ? `Social bonus +${ctx.social.bonusPct}% (${ctx.social.mentions1h} mentions/h, ${ctx.social.sentiment} sentiment)` : `No social bonus (score ${ctx.social.score})`);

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
    if (sm.skip || pnlPct <= -2.5) {
      return finalize({
        action: 'SELL',
        confidence: sm.skip ? 84 : 74,
        rationale: `Exit ${ctx.symbol}: ${sm.skip ? 'smart-money cohort is distributing' : `position is ${pnlPct.toFixed(2)}% against entry and below the emergency review line`}.`,
        checks,
        provider: 'heuristic',
        model: 'axiom-deepseek-heuristic',
      });
    }
    return finalize({
      action: 'HOLD',
      confidence: 62,
      rationale: `${ctx.symbol} position is ${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%. No smart-money distribution detected - the 1.5/3.0/4.5% take-profit ladder and trailing stop manage the exit.`,
      checks,
      provider: 'heuristic',
      model: 'axiom-deepseek-heuristic',
    });
  }

  // Flat: smart-money net sellers are an unconditional skip.
  if (sm.skip) {
    return finalize({
      action: 'NO_TRADE',
      confidence: 86,
      rationale: `Smart money is net selling ${ctx.symbol} (net $${sm.netUsd}, ${sm.walletsDistributing} wallets distributing). Desk rule: SKIP net-sold launches.`,
      checks,
      provider: 'heuristic',
      model: 'axiom-deepseek-heuristic',
    });
  }

  // Conviction build: momentum + liquidity base, then the +10% / +15% rules.
  let base = 54;
  const momentum = clamp(ctx.changeSinceListingPct, -20, 20);
  const momentumAdj = clamp(momentum * 1.3, -16, 16);
  const liquidityAdj = clamp((Math.log10(Math.max(1, ctx.liquidity || 1)) - 5.2) * 7, 0, 9);
  base += momentumAdj + liquidityAdj;
  if (h.youngListing) base -= 4;
  const socialMult = 1 + (ctx.social.qualifies ? ctx.social.bonusPct : 0) / 100;
  const smartMult = 1 + (sm.verdict === 'ACCUMULATING' ? sm.bonusPct : 0) / 100;
  const confidence = clamp(base * socialMult * smartMult);
  add('momentum', momentum >= 0, `Price ${momentum >= 0 ? '+' : ''}${round1(ctx.changeSinceListingPct)}% vs listing (adj ${momentumAdj >= 0 ? '+' : ''}${round1(momentumAdj)})`);
  add('liquidity', liquidityAdj > 0, `Liquidity $${Math.round((ctx.liquidity || 0) / 1000)}K (adj +${round1(liquidityAdj)})`);
  add('confidence_rules', socialMult > 1 || smartMult > 1, `Base ${round1(base)} x social ${socialMult.toFixed(2)} x smart-money ${smartMult.toFixed(2)} = ${round1(confidence)}`);

  let action = 'NO_TRADE';
  if (confidence >= cfg.buyThreshold) action = 'BUY';
  else if (confidence >= cfg.holdThreshold) action = 'HOLD';
  const rationale =
    action === 'BUY'
      ? `BUY ${ctx.symbol} approved at ${round1(confidence)} confidence: clean honeypot record, ${sm.verdict.toLowerCase()} smart-money flow and ${ctx.social.qualifies ? 'verified social momentum' : 'no social bonus'}.`
      : action === 'HOLD'
        ? `HOLD ${ctx.symbol}: confidence ${round1(confidence)} sits between the HOLD (${cfg.holdThreshold}) and BUY (${cfg.buyThreshold}) lines. Watchlist only.`
        : `NO_TRADE ${ctx.symbol}: confidence ${round1(confidence)} below the ${cfg.holdThreshold} floor.`;
  return finalize({ action, confidence, rationale, checks, provider: 'heuristic', model: 'axiom-deepseek-heuristic' });
}
const SYSTEM_PROMPT =
  'You are the risk approval model for AXIOM QUANTUM AI, a paper-only crypto launch desk. ' +
  'Review the JSON context and respond with strict JSON only: ' +
  '{"action":"BUY"|"SELL"|"HOLD"|"NO_TRADE","confidence":0-100,"rationale":"one or two sentences","checks":["short rule checks"]}. ' +
  'Hard rules: if honeypot.passed is false the action must be NO_TRADE. If smartMoney.skip is true and position is null the action must be NO_TRADE. ' +
  'Never approve live trading - the desk is paper-only.';

function validateReview(parsed) {
  const action = String(parsed.action || '').toUpperCase();
  if (!DEEPSEEK_ACTIONS.includes(action)) throw new Error('DeepSeek returned an invalid action');
  const confidence = Number(parsed.confidence);
  if (!Number.isFinite(confidence)) throw new Error('DeepSeek returned an invalid confidence');
  return {
    action,
    confidence,
    rationale: String(parsed.rationale || '').slice(0, 420),
    checks: Array.isArray(parsed.checks) ? parsed.checks.slice(0, 8).map((c) => String(c).slice(0, 140)) : [],
  };
}

async function liveReview({ ctx, cfg }) {
  // Shared transport (services/aiProviders.js): JSON mode, timeout, bounded
  // retries for 429/5xx/network, hard-fail cooldown for 401/402. Any failure
  // throws and reviewListingTrade() degrades to heuristicReview().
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
  });
}

// Main entry: returns an approval decision, persisted for the audit trail.
export async function reviewListingTrade({ symbol, listing, honeypot, social, smartMoney, market = {}, position = null, config: partial = {} }) {
  const cfg = { ...DEFAULT_DEEPSEEK_CONFIG, ...partial };
  const ctx = buildReviewContext({ symbol, listing, honeypot, social, smartMoney, market, position });
  let review;
  if (!cfg.enabled) {
    review = { action: 'HOLD', confidence: 50, rationale: 'DeepSeek approval layer disabled in settings - desk holds and takes no new entries.', checks: [], provider: 'disabled', model: 'none', fallback: false, latencyMs: 0 };
  } else if (apiKey()) {
    try {
      review = await liveReview({ ctx, cfg });
    } catch (error) {
      const fallback = heuristicReview({ ctx, config: cfg });
      review = { ...fallback, fallback: true, rationale: `${fallback.rationale} [DeepSeek live call failed: ${String(error.message || error).slice(0, 120)} - heuristic fallback applied]` };
    }
  } else {
    review = heuristicReview({ ctx, config: cfg });
  }
  const approval = saveApproval({ symbol, ...review, context: ctx });
  return { ...review, id: approval.id, ts: approval.ts, symbol };
}
function safeParse(value, fallback) {
  try {
    const parsed = JSON.parse(value);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export function saveApproval({ symbol, action, confidence, provider, model, rationale, checks = [], context = null, latencyMs = 0, fallback = false }) {
  const ts = Date.now();
  const result = execute(
    'INSERT INTO deepseek_approvals (ts, symbol, action, confidence, provider, model, rationale, checks, context, latency_ms, fallback, acted, position_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)',
    [ts, symbol, action, confidence, provider, model, rationale, checks, context, latencyMs, fallback ? 1 : 0]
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
