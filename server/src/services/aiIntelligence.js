// AI market intelligence. The deterministic local analyst always exists; when
// the runtime AI provider is "deepseek" and a key is configured, the insight
// writer calls DeepSeek (services/aiProviders.js) and falls back to the local
// analyst on any error. Provider + API key come from env, never from the DB.
import { execute, query, queryOne } from '../db/index.js';
import { config } from '../config/index.js';
import { eventBus } from '../core/eventBus.js';
import { createLogger } from '../core/logger.js';
import { getAiSettings } from './settings.js';
import {
  aiProviderStatus,
  deepseekChatJson,
  normalizeAiProvider,
  parseStructuredJson,
  transportStatus,
} from './aiProviders.js';

const log = createLogger('ai:intelligence');

const KEEP_INSIGHTS = 80;

export const REGIMES = {
  RISK_ON_TREND: { code: 'RISK_ON_TREND', label: 'Risk-On Trend' },
  RISK_OFF: { code: 'RISK_OFF', label: 'Risk-Off' },
  HIGH_VOLATILITY: { code: 'HIGH_VOLATILITY', label: 'High Volatility' },
  CHOP: { code: 'CHOP', label: 'Chop / Range' },
};

export function computeRegime({ summary, scans }) {
  const avgAtrPct = scans.reduce((s, x) => s + (x.volatility || 0), 0) / Math.max(1, scans.length);
  const avgRsi = scans.reduce((s, x) => s + (x.rsi ?? 50), 0) / Math.max(1, scans.length);
  const btc = scans.find((s) => s.symbol === 'BTC');
  const btcChange24h = btc ? btc.change24h : summary.avgChange24h;
  const breadthPct = summary.breadthPct;
  const avgChange24h = summary.avgChange24h;

  let code = 'CHOP';
  let confidence = 0.55;
  if (avgAtrPct > 0.05) {
    code = 'HIGH_VOLATILITY';
    confidence = Math.min(0.92, 0.6 + (avgAtrPct - 0.05) * 6);
  } else if (btcChange24h > 1.0 && breadthPct >= 55 && avgChange24h > 0.3) {
    code = 'RISK_ON_TREND';
    confidence = Math.min(0.92, 0.6 + Math.abs(btcChange24h) / 12 + (breadthPct - 50) / 120);
  } else if (btcChange24h < -1.0 && breadthPct <= 45 && avgChange24h < -0.3) {
    code = 'RISK_OFF';
    confidence = Math.min(0.92, 0.6 + Math.abs(btcChange24h) / 12 + (50 - breadthPct) / 120);
  } else {
    confidence = 0.58;
  }

  const metrics = { avgAtrPct, avgRsi, btcChange24h, breadthPct, avgChange24h };
  return {
    code,
    label: REGIMES[code].label,
    confidence: round2(confidence),
    summary: buildRegimeSummary(code, metrics),
    metrics,
  };
}

function buildRegimeSummary(code, m) {
  const breadth = `${m.breadthPct.toFixed(0)}% of tracked tokens advancing`;
  if (code === 'HIGH_VOLATILITY') {
    return `Average ATR is ${(m.avgAtrPct * 100).toFixed(2)}% of price with ${breadth}. Size down, widen stops and prefer the highest-liquidity names; the engine applies a conviction haircut to all signals.`;
  }
  if (code === 'RISK_ON_TREND') {
    return `BTC is ${m.btcChange24h.toFixed(2)}% over 24h with ${breadth} (avg ${m.avgChange24h.toFixed(2)}%). Trend-following and breakout setups have the tailwind; anti-trend shorts are higher risk here.`;
  }
  if (code === 'RISK_OFF') {
    return `BTC is ${m.btcChange24h.toFixed(2)}% over 24h with only ${breadth}. The engine de-risks long signals; capital preservation and tight stops take priority.`;
  }
  return `Mixed tape: BTC ${m.btcChange24h >= 0 ? '+' : ''}${m.btcChange24h.toFixed(2)}% over 24h, ${breadth}, average RSI ${m.avgRsi.toFixed(1)}. Expect range behaviour; only high-conviction, multi-strategy agreement should trade.`;
}

// --- Insight generation (heuristic analyst) ------------------------------

export function generateInsights({ regime, scans, summary, account, flows, riskConfig }) {
  const insights = [];

  insights.push({
    kind: 'regime',
    title: `Market regime: ${regime.label}`,
    body: regime.summary,
    severity: regime.code === 'RISK_OFF' || regime.code === 'HIGH_VOLATILITY' ? 'warn' : 'info',
    confidence: regime.confidence,
    symbol: null,
    meta: regime.metrics,
  });

  const qualified = scans.filter((s) => s.status === 'QUALIFIED').sort((a, b) => b.quantScore - a.quantScore);
  if (qualified.length) {
    const top = qualified[0];
    insights.push({
      kind: 'opportunity',
      title: `Top scanner candidate: ${top.symbol} (quant score ${top.quantScore.toFixed(0)})`,
      body: `${top.name} leads ${qualified.length} qualified tokens. 24h ${fmtPct(top.change24h)}, 1h ${fmtPct(top.change1h)}, RSI ${top.rsi !== null ? top.rsi.toFixed(1) : 'n/a'}, trend ${String(top.trend).toLowerCase()}, whale bias ${top.data?.flowBias ?? 'NEUTRAL'} (${fmtUsd(top.data?.netFlowUsd ?? 0)}).`,
      severity: 'opportunity',
      confidence: Math.min(0.9, top.quantScore / 100),
      symbol: top.symbol,
      meta: { quantScore: top.quantScore, riskLevel: top.riskLevel },
    });
  } else {
    insights.push({
      kind: 'opportunity',
      title: 'No qualified scanner candidates right now',
      body: `0 of ${scans.length} tracked tokens clear the current scanner thresholds. Observation mode: NO TRADE is the correct posture until setup quality improves.`,
      severity: 'info',
      confidence: 0.6,
      symbol: null,
      meta: { scanned: scans.length },
    });
  }

  const topAccum = flows.find((f) => f.bias === 'ACCUMULATION');
  const topDist = flows.find((f) => f.bias === 'DISTRIBUTION');
  if (topAccum) {
    insights.push({
      kind: 'whale',
      title: `Whale accumulation detected in ${topAccum.symbol}`,
      body: `Tracked wallets show ${fmtUsd(topAccum.netUsd)} net inflow into ${topAccum.symbol} (${fmtUsd(topAccum.buyUsd)} bought vs ${fmtUsd(topAccum.sellUsd)} sold). This feeds the Whale Flow strategy vote.`,
      severity: 'opportunity',
      confidence: 0.62,
      symbol: topAccum.symbol,
      meta: topAccum,
    });
  } else if (topDist) {
    insights.push({
      kind: 'whale',
      title: `Whale distribution detected in ${topDist.symbol}`,
      body: `Tracked wallets show ${fmtUsd(Math.abs(topDist.netUsd))} net outflow from ${topDist.symbol}. Long setups on this name carry elevated smart-money headwind.`,
      severity: 'warn',
      confidence: 0.6,
      symbol: topDist.symbol,
      meta: topDist,
    });
  }

  const dayLossLimit = -Math.abs(riskConfig.maxDailyLossPct);
  if (account.dayPnlPct <= dayLossLimit * 0.6 || account.maxDrawdownPct <= dayLossLimit) {
    insights.push({
      kind: 'risk',
      title: 'Risk budget under pressure',
      body: `Day PnL is ${account.dayPnlPct.toFixed(2)}% and max drawdown is ${account.maxDrawdownPct.toFixed(2)}%. The daily loss limit is ${riskConfig.maxDailyLossPct}%; new entries are blocked once it is reached.`,
      severity: 'warn',
      confidence: 0.8,
      symbol: null,
      meta: { dayPnlPct: account.dayPnlPct, maxDrawdownPct: account.maxDrawdownPct },
    });
  }

  if (account.openPositions >= Math.ceil(riskConfig.maxOpenPositions * 0.8)) {
    insights.push({
      kind: 'risk',
      title: 'Portfolio near max open positions',
      body: `${account.openPositions} of ${riskConfig.maxOpenPositions} position slots are in use. New BUY signals will be skipped until exposure frees up.`,
      severity: 'info',
      confidence: 0.75,
      symbol: null,
      meta: { openPositions: account.openPositions },
    });
  }

  if (account.totalTrades >= 3) {
    insights.push({
      kind: 'performance',
      title: `Paper book: ${account.winRate.toFixed(0)}% win rate over ${account.totalTrades} closed trades`,
      body: `Equity $${account.equity.toLocaleString('en-US', { maximumFractionDigits: 0 })} (${fmtPct(account.totalReturnPct)} total), profit factor ${account.profitFactor.toFixed(2)}, avg trade ${fmtPct(account.avgTradePct)}.`,
      severity: 'info',
      confidence: 0.7,
      symbol: null,
      meta: { winRate: account.winRate, profitFactor: account.profitFactor },
    });
  }

  return insights;
}

// --- Persistence & read API ---------------------------------------------

export function persistInsights(insights) {
  const now = Date.now();
  const saved = [];
  for (const insight of insights) {
    const recent = queryOne(
      'SELECT id FROM ai_insights WHERE kind = ? AND title = ? AND ts > ? ORDER BY id DESC LIMIT 1',
      [insight.kind, insight.title, now - 60_000]
    );
    if (recent) continue;
    const res = execute(
      'INSERT INTO ai_insights (ts, kind, title, body, severity, confidence, symbol, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [now, insight.kind, insight.title, insight.body, insight.severity, insight.confidence, insight.symbol, JSON.stringify(insight.meta ?? {})]
    );
    const row = { id: Number(res.lastInsertRowid), ts: now, ...insight };
    saved.push(row);
    eventBus.publish('insight', row);
  }
  execute('DELETE FROM ai_insights WHERE id NOT IN (SELECT id FROM ai_insights ORDER BY id DESC LIMIT ?)', [KEEP_INSIGHTS]);
  return saved;
}

export function getInsights(limit = 20) {
  return query('SELECT * FROM ai_insights ORDER BY id DESC LIMIT ?', [limit]).map((r) => ({
    id: r.id,
    ts: r.ts,
    kind: r.kind,
    title: r.title,
    body: r.body,
    severity: r.severity,
    confidence: r.confidence,
    symbol: r.symbol,
    meta: safeParse(r.meta),
  }));
}

// --- Runtime provider description ---------------------------------------

function safeAiSettings() {
  try {
    return getAiSettings();
  } catch {
    return { provider: normalizeAiProvider(config.ai.provider), autoInsights: true };
  }
}

function intelligenceNote(status, aiSettings) {
  if (status.fallback) {
    return `DeepSeek is selected (ai.provider=deepseek) but unavailable: ${status.fallbackReason}. The local heuristic analyst is deciding.`;
  }
  if (status.provider === 'deepseek') {
    return 'DeepSeek analyst is active: confirm-or-veto on scanner/strategy entries, insight writer and new-listing desk reviewer. Paper-only.';
  }
  return aiSettings.provider === 'heuristic'
    ? 'Local heuristic analyst is active (no external calls). Set ai.provider=deepseek in Settings to attach the external LLM analyst.'
    : 'Local heuristic analyst is active.';
}

/**
 * Truthful description of what is actually running right now. The stored
 * settings row `ai.provider` wins over the AXIOM_AI_PROVIDER env seed, and a
 * missing key / tripped circuit breaker is reported as a heuristic fallback
 * instead of claiming an external model is live.
 */
export function describeIntelligence() {
  const aiSettings = safeAiSettings();
  const status = aiProviderStatus({ requested: aiSettings.provider });
  return {
    provider: status.provider,
    requestedProvider: status.requestedProvider,
    model: status.model,
    mode: status.mode,
    externalConfigured: status.externalConfigured,
    keyConfigured: status.keyConfigured,
    fallback: status.fallback,
    fallbackReason: status.fallbackReason,
    autoInsights: aiSettings.autoInsights !== false,
    paperOnly: true,
    note: intelligenceNote(status, aiSettings),
    transport: transportStatus(),
  };
}

// --- DeepSeek insight writer --------------------------------------------

const INSIGHT_KINDS = ['regime', 'opportunity', 'whale', 'risk', 'performance'];
const INSIGHT_SEVERITIES = ['info', 'warn', 'opportunity'];

const INSIGHT_PROMPT = [
  'You are the DeepSeek market-intelligence analyst for AXIOM QUANTUM AI, a PAPER-ONLY, long-only spot crypto trading simulator on Solana.',
  'You receive one JSON context with the market regime, the ranked scanner output, whale flow, the paper account and the risk limits.',
  'Write 2 to 4 short insights that a trader can act on.',
  '',
  'Reply with STRICT JSON only (no markdown, no commentary), exactly this shape:',
  '{"insights":[{"kind":"regime"|"opportunity"|"whale"|"risk"|"performance","title":"<short headline>","body":"<1-2 sentences>","severity":"info"|"warn"|"opportunity","confidence":<0-1>,"symbol":"<TICKER or null>"}]}',
  '',
  'Rules:',
  '1. Use ONLY the numbers in the context - never invent prices, scores or events.',
  '2. The platform is paper-only and long-only: never suggest live trading, leverage, shorting, orders or threshold changes.',
  '3. "confidence" is a number between 0 and 1.',
  '4. Keep titles under 90 characters and bodies under 280 characters.',
].join('\n');

function asNum(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Validator for the DeepSeek insight payload (throws on any violation). */
export function validateAiInsights(raw) {
  const list = Array.isArray(raw?.insights) ? raw.insights : null;
  if (!list || !list.length) throw new Error('insights[] missing or empty');
  if (list.length > 6) throw new Error('too many insights (max 6)');
  return list.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`insight #${index} is not an object`);
    const title = String(item.title ?? '').trim();
    const body = String(item.body ?? '').trim();
    if (!title) throw new Error(`insight #${index} has no title`);
    if (!body) throw new Error(`insight #${index} has no body`);
    const kindRaw = String(item.kind ?? '').trim().toLowerCase();
    const sevRaw = String(item.severity ?? '').trim().toLowerCase();
    const confidence = asNum(item.confidence);
    return {
      kind: INSIGHT_KINDS.includes(kindRaw) ? kindRaw : 'opportunity',
      title: title.slice(0, 120),
      body: body.slice(0, 420),
      severity: INSIGHT_SEVERITIES.includes(sevRaw) ? sevRaw : 'info',
      confidence: confidence === null ? 0.6 : Math.max(0, Math.min(1, confidence > 1 ? confidence / 100 : confidence)),
      symbol: item.symbol ? String(item.symbol).toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 16) : null,
      meta: { provider: 'deepseek' },
    };
  });
}

function buildInsightContext({ regime, scans, summary, account, flows, riskConfig }) {
  const ranked = (scans || [])
    .slice()
    .sort((a, b) => (b.quantScore || 0) - (a.quantScore || 0))
    .slice(0, 8)
    .map((s) => ({
      symbol: s.symbol,
      status: s.status,
      quantScore: asNum(s.quantScore),
      change1hPct: asNum(s.change1h),
      change24hPct: asNum(s.change24h),
      rsi: asNum(s.rsi),
      trend: s.trend ?? 'NEUTRAL',
      riskLevel: s.riskLevel ?? 'UNKNOWN',
    }));
  return {
    paperOnly: true,
    regime: {
      code: regime?.code ?? 'CHOP',
      label: regime?.label ?? 'Unknown',
      confidence: asNum(regime?.confidence),
      summary: regime?.summary ?? '',
    },
    market: summary ?? null,
    account: account
      ? {
          equity: asNum(account.equity),
          dayPnlPct: asNum(account.dayPnlPct),
          winRate: asNum(account.winRate),
          profitFactor: asNum(account.profitFactor),
          maxDrawdownPct: asNum(account.maxDrawdownPct),
          openPositions: account.openPositions ?? null,
        }
      : null,
    riskLimits: riskConfig
      ? {
          maxDailyLossPct: asNum(riskConfig.maxDailyLossPct),
          maxPositions: asNum(riskConfig.maxPositions),
          maxPositionPct: asNum(riskConfig.maxPositionPct),
        }
      : null,
    whaleFlows: (flows || []).slice(0, 6).map((f) => ({ symbol: f.symbol, bias: f.bias, netUsd: asNum(f.netUsd), txCount: f.txCount ?? 0 })),
    scans: ranked,
  };
}

/** Calls DeepSeek for insights. Throws AiCallError on any failure. */
export async function generateAiInsights(input) {
  const res = await deepseekChatJson({
    system: INSIGHT_PROMPT,
    user: JSON.stringify(buildInsightContext(input)),
    maxTokens: 520,
    temperature: 0.2,
    label: 'insights',
  });
  const { value } = parseStructuredJson(res.content, validateAiInsights);
  return {
    insights: value.map((i) => ({ ...i, meta: { ...i.meta, model: res.model } })),
    model: res.model,
    latencyMs: res.latencyMs,
  };
}

// Insight pass bookkeeping: one DeepSeek pass per refresh window unless the
// structural context signature changes.
const insightState = { lastPassAt: 0, lastSignature: '', inflight: false, provider: 'heuristic', model: '', lastError: null };

export function insightSignature({ regime, scans, account } = {}) {
  const codes = (scans || [])
    .filter((s) => s.status === 'QUALIFIED')
    .map((s) => s.symbol)
    .sort()
    .join(',');
  const equityBucket = Math.round((Number(account?.equity) || 0) / 100);
  return `${regime?.code ?? 'NA'}|${codes}|${equityBucket}|${account?.openPositions ?? 0}`;
}

/**
 * Insight pass called from runTick (fire-and-forget). With the heuristic
 * provider it writes the deterministic insights exactly as before; with
 * DeepSeek it writes the model's insights and falls back to the deterministic
 * ones on any failure, so the dashboard is never left without insights.
 */
export async function runInsightPass(input) {
  const aiSettings = safeAiSettings();
  const status = aiProviderStatus({ requested: aiSettings.provider });
  const signature = insightSignature(input);
  const now = Date.now();

  if (status.provider !== 'deepseek') {
    persistInsights(generateInsights(input));
    insightState.lastPassAt = now;
    insightState.lastSignature = signature;
    insightState.provider = 'heuristic';
    return { provider: 'heuristic' };
  }
  if (insightState.inflight) return { skipped: 'inflight' };
  const refreshMs = config.ai.analyst.insightRefreshMinutes * 60_000;
  if (insightState.lastPassAt && now - insightState.lastPassAt < refreshMs && insightState.lastSignature === signature) {
    return { skipped: 'unchanged' };
  }

  insightState.inflight = true;
  try {
    const res = await generateAiInsights(input);
    persistInsights(res.insights);
    insightState.lastPassAt = Date.now();
    insightState.lastSignature = signature;
    insightState.provider = 'deepseek';
    insightState.model = res.model;
    insightState.lastError = null;
    return { provider: 'deepseek', model: res.model, insights: res.insights.length };
  } catch (error) {
    const code = error?.code || 'DEEPSEEK_ERROR';
    insightState.lastError = `${code}: ${String(error?.message || error).slice(0, 160)}`;
    log.warn(`insights: DeepSeek failed (${code}) - deterministic insight writer used`);
    const fallback = generateInsights(input).map((i) => ({ ...i, meta: { ...i.meta, provider: 'heuristic', fallbackFrom: code } }));
    persistInsights(fallback);
    insightState.lastPassAt = Date.now();
    insightState.lastSignature = signature;
    insightState.provider = 'heuristic';
    return { provider: 'heuristic', fallback: true, code };
  } finally {
    insightState.inflight = false;
  }
}

export function getInsightWriterStatus() {
  return {
    provider: insightState.provider,
    model: insightState.model || null,
    lastPassAt: insightState.lastPassAt || null,
    lastError: insightState.lastError,
    refreshMinutes: config.ai.analyst.insightRefreshMinutes,
  };
}

function fmtPct(v) {
  if (v === null || v === undefined) return 'n/a';
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
}

function fmtUsd(v) {
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(0)}K`;
  return `${sign}$${abs.toFixed(0)}`;
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function round2(v) {
  return Number(v.toFixed(2));
}


