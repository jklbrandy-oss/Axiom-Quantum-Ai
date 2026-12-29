// Backtester: replays the deterministic simulated bar history through the same
// strategy engine, risk manager and cost model used by the live paper engine.
// Long-only, one position at a time, stop/target evaluated on bar extremes.
import { execute, query, queryOne } from '../db/index.js';
import { computeSnapshot } from './snapshot.js';
import { evaluateSignal, DEFAULT_THRESHOLDS } from './strategyEngine.js';
import { getStrategyConfigs } from './registry.js';
import { getRiskConfig, getEngineConfig } from './settings.js';
import { computeStops, computePositionSize } from './riskManager.js';
import { generateSeries } from './marketProvider.js';
import { TOKENS } from '../data/universe.js';
import { config } from '../config/index.js';

const round = (v, d = 4) => (Number.isFinite(v) ? Number(v.toFixed(d)) : 0);
const WARMUP_BARS = 60;

// Whale flow has no historical record, so the backtest proxies it from
// momentum-weighted quote volume. Live trading uses the real tracker model.
function proxyFlow(snapshot, bar) {
  const roc = snapshot.roc12 ?? 0;
  const strength = Math.max(-1, Math.min(1, roc / 3));
  const net = bar.close * bar.volume * 0.15 * strength;
  return {
    netUsd: net,
    buyUsd: net > 0 ? net : 0,
    sellUsd: net < 0 ? -net : 0,
    bias: net >= 250_000 ? 'ACCUMULATION' : net <= -250_000 ? 'DISTRIBUTION' : 'NEUTRAL',
    proxied: true,
  };
}

export function runBacktest(options = {}) {
  const symbol = String(options.symbol || 'SOL').toUpperCase();
  const token = TOKENS.find((t) => t.symbol === symbol);
  if (!token) {
    const error = new Error(`Unknown symbol "${symbol}"`);
    error.status = 404;
    throw error;
  }
  const barCount = Math.max(150, Math.min(900, Number(options.bars) || 480));
  const startingCapital = Math.max(1000, Number(options.startingCapital) || 10_000);
  const riskConfig = { ...getRiskConfig(), ...(options.riskConfig || {}) };
  const engineCfg = getEngineConfig();
  const thresholds = {
    ...DEFAULT_THRESHOLDS,
    buy: Number(options.buyThreshold ?? engineCfg.buyThreshold),
    sell: Number(options.sellThreshold ?? engineCfg.sellThreshold),
    minConfidence: Number(options.minConfidence ?? engineCfg.minConfidence),
    autoTradeMinConfidence: Number(options.autoTradeMinConfidence ?? engineCfg.autoTradeMinConfidence),
  };
  const strategyConfigs = Array.isArray(options.strategies) && options.strategies.length
    ? getStrategyConfigs().map((c) => ({ ...c, enabled: options.strategies.includes(c.id) }))
    : getStrategyConfigs();
  const includeWhale = options.includeWhaleProxy !== false;
  const endTs = Math.floor(Date.now() / config.engine.barIntervalMs) * config.engine.barIntervalMs;
  const bars = generateSeries(token, barCount, endTs, config.engine.barIntervalMs, 0);
  const feeRate = config.paper.feeBps / 10000;
  const slipRate = config.paper.slippageBps / 10000;

  let cash = startingCapital;
  let position = null;
  let cooldownUntil = -1;
  const trades = [];
  const curve = [];
  let peakEquity = startingCapital;
  let maxDrawdownPct = 0;
  let barsInPosition = 0;
  const buyHoldStart = bars[Math.min(WARMUP_BARS, bars.length - 1)].close;

  const closeAt = (price, i, reason) => {
    const fill = price * (1 - slipRate);
    const proceeds = position.qty * fill;
    const exitFee = proceeds * feeRate;
    const net = proceeds - exitFee;
    const cost = position.qty * position.entryPrice + position.entryFee;
    const pnl = net - cost;
    const pnlPct = cost > 0 ? (pnl / cost) * 100 : 0;
    cash += net;
    trades.push({
      entryTs: position.entryTs,
      exitTs: bars[i].ts,
      entryPrice: round(position.entryPrice),
      exitPrice: round(fill),
      qty: round(position.qty, 6),
      pnl: round(pnl, 2),
      pnlPct: round(pnlPct, 2),
      barsHeld: i - position.entryIndex,
      reason,
      confidence: position.confidence,
      strategy: position.strategy,
    });
    if (reason === 'stop_loss') cooldownUntil = i + riskConfig.cooldownBars;
    position = null;
  };

  for (let i = WARMUP_BARS; i < bars.length; i += 1) {
    const bar = bars[i];
    if (position) {
      barsInPosition += 1;
      let stop = position.stopLoss;
      if (riskConfig.trailingStopPct > 0) {
        position.peakPrice = Math.max(position.peakPrice, bar.high);
        const trail = position.peakPrice * (1 - riskConfig.trailingStopPct / 100);
        if (trail > stop) stop = trail;
      }
      if (stop && bar.low <= stop) {
        closeAt(stop, i, 'stop_loss');
      } else if (bar.high >= position.takeProfit) {
        closeAt(position.takeProfit, i, 'take_profit');
      } else {
        const snapshot = computeSnapshot(bars.slice(0, i + 1));
        const flow = includeWhale ? proxyFlow(snapshot, bar) : null;
        const signal = evaluateSignal({ configs: strategyConfigs, snapshot, flow, regime: null, thresholds, hasPosition: true });
        if (signal.decision === 'SELL' && signal.confidence >= thresholds.minConfidence) {
          closeAt(bar.close, i, 'signal_exit');
        }
      }
    } else if (i >= cooldownUntil) {
      const snapshot = computeSnapshot(bars.slice(0, i + 1));
      const flow = includeWhale ? proxyFlow(snapshot, bar) : null;
      const signal = evaluateSignal({ configs: strategyConfigs, snapshot, flow, regime: null, thresholds, hasPosition: false });
      if (signal.decision === 'BUY' && signal.confidence >= thresholds.autoTradeMinConfidence) {
        const price = bar.close * (1 + slipRate);
        const size = computePositionSize({ equity: cash, cash, price, atr14: snapshot.atr14, config: riskConfig });
        if (size.qty > 0 && Number.isFinite(size.qty)) {
          const notional = size.qty * price;
          const entryFee = notional * feeRate;
          if (notional + entryFee <= cash) {
            cash -= notional + entryFee;
            const stops = computeStops({ side: 'LONG', entryPrice: price, atr14: snapshot.atr14, config: riskConfig });
            position = {
              qty: size.qty,
              entryPrice: price,
              entryFee,
              stopLoss: stops.stopLoss,
              takeProfit: stops.takeProfit,
              peakPrice: price,
              entryTs: bar.ts,
              entryIndex: i,
              confidence: signal.confidence,
              strategy: signal.votes.filter((v) => v.direction === 1).map((v) => v.id).join('+') || 'composite',
            };
          }
        }
      }
    }
    const markPrice = position ? bar.close : null;
    const equity = cash + (position ? position.qty * markPrice : 0);
    if (equity > peakEquity) peakEquity = equity;
    const dd = peakEquity > 0 ? (equity / peakEquity - 1) * 100 : 0;
    if (dd < maxDrawdownPct) maxDrawdownPct = dd;
    curve.push({ ts: bar.ts, equity: round(equity, 2), drawdownPct: round(dd, 2) });
  }
  if (position) closeAt(bars[bars.length - 1].close, bars.length - 1, 'end_of_test');

  const finalEquity = round(cash, 2);
  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
  const totalPnl = trades.reduce((s, t) => s + t.pnl, 0);
  const pcts = trades.map((t) => t.pnlPct);
  const lastBar = bars[bars.length - 1];
  const testedBars = barCount - WARMUP_BARS;
  const exitBreakdown = {};
  for (const t of trades) exitBreakdown[t.reason] = (exitBreakdown[t.reason] || 0) + 1;

  const results = {
    symbol,
    name: token.name,
    bars: barCount,
    testedBars,
    period: { from: bars[WARMUP_BARS].ts, to: lastBar.ts, barIntervalMs: config.engine.barIntervalMs },
    startingCapital,
    finalEquity,
    totalReturnPct: round((finalEquity / startingCapital - 1) * 100, 2),
    buyHoldReturnPct: round((lastBar.close / buyHoldStart - 1) * 100, 2),
    totalTrades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRate: trades.length ? round((wins.length / trades.length) * 100, 2) : 0,
    profitFactor: round(grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99 : 0, 2),
    expectancyUsd: trades.length ? round(totalPnl / trades.length, 2) : 0,
    avgTradePct: pcts.length ? round(pcts.reduce((a, b) => a + b, 0) / pcts.length, 2) : 0,
    bestTradePct: pcts.length ? round(Math.max(...pcts), 2) : 0,
    worstTradePct: pcts.length ? round(Math.min(...pcts), 2) : 0,
    maxDrawdownPct: round(maxDrawdownPct, 2),
    exposurePct: round((barsInPosition / testedBars) * 100, 2),
    exitBreakdown,
    equityCurve: downsample(curve, 200),
    trades: trades.slice(-100),
    dataSource: 'simulated',
  };

  const runConfig = {
    symbol,
    bars: barCount,
    startingCapital,
    thresholds,
    risk: riskConfig,
    strategies: strategyConfigs.filter((c) => c.enabled).map((c) => c.id),
    includeWhaleProxy: includeWhale,
    fees: { feeBps: config.paper.feeBps, slippageBps: config.paper.slippageBps },
    assumptions: [
      'Simulated deterministic 5m bars from the built-in market provider.',
      'Long-only, one position at a time, market entries at bar close plus slippage.',
      'Stop-loss is checked before take-profit within a bar (conservative).',
      'Whale flow is proxied from momentum-weighted quote volume.',
      'Fees and slippage mirror the paper engine.',
    ],
  };

  const id = options.persist === false ? null : saveBacktest(symbol, runConfig, results);
  return { id, ...results, config: runConfig, ts: Date.now() };
}

export function saveBacktest(symbol, runConfig, results) {
  const ts = Date.now();
  const res = execute('INSERT INTO backtests (ts, symbol, status, config, results) VALUES (?, ?, ?, ?, ?)', [
    ts,
    symbol,
    'COMPLETED',
    JSON.stringify(runConfig),
    JSON.stringify(results),
  ]);
  return Number(res.lastInsertRowid);
}

export function getBacktests(limit = 20) {
  return query('SELECT * FROM backtests ORDER BY id DESC LIMIT ?', [limit]).map((row) => {
    const results = safeParse(row.results);
    return {
      id: row.id,
      ts: row.ts,
      symbol: row.symbol,
      status: row.status,
      summary: {
        totalReturnPct: results.totalReturnPct ?? 0,
        buyHoldReturnPct: results.buyHoldReturnPct ?? 0,
        winRate: results.winRate ?? 0,
        profitFactor: results.profitFactor ?? 0,
        maxDrawdownPct: results.maxDrawdownPct ?? 0,
        totalTrades: results.totalTrades ?? 0,
      },
      config: safeParse(row.config),
    };
  });
}

export function getBacktest(id) {
  const row = queryOne('SELECT * FROM backtests WHERE id = ?', [id]);
  if (!row) return null;
  return {
    id: row.id,
    ts: row.ts,
    symbol: row.symbol,
    status: row.status,
    config: safeParse(row.config),
    ...safeParse(row.results),
  };
}

function downsample(points, maxPoints) {
  if (points.length <= maxPoints) return points;
  const step = Math.ceil(points.length / maxPoints);
  const out = [];
  for (let i = 0; i < points.length; i += step) out.push(points[i]);
  const last = points[points.length - 1];
  if (out[out.length - 1] !== last) out.push(last);
  return out;
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}
