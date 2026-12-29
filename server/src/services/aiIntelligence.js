// AI market intelligence. Ships with a local heuristic analyst (no network).
// The module boundary is intentionally small so an external LLM provider can
// be plugged in later (provider + API key from env, never from the database).
import { execute, query, queryOne } from '../db/index.js';
import { config } from '../config/index.js';
import { eventBus } from '../core/eventBus.js';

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

export function describeIntelligence() {
  return {
    provider: config.ai.provider,
    model: config.ai.model,
    mode: config.ai.provider === 'heuristic' ? 'heuristic-local' : 'external-configured',
    externalConfigured: config.ai.apiKeyConfigured,
    note: 'Heuristic analyst runs locally. External LLM providers can be attached through the provider registry.',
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


