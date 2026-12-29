// Risk manager: position sizing, stop-loss / take-profit computation and
// portfolio level guard rails. All values are configurable per strategy run
// through the settings store.

export const DEFAULT_RISK_CONFIG = {
  riskPerTradePct: 0.5, // % of equity risked between entry and stop
  maxPositionPct: 4, // max % of equity in a single position
  maxOpenPositions: 3,
  maxDailyLossPct: 4, // halt new entries after this daily equity drawdown
  stopAtrMultiple: 2.0,
  minStopPct: 0.9, // floor on stop distance as % of price
  rewardRiskRatio: 2.2, // take-profit distance = RR * stop distance
  trailingStopPct: 0, // 0 = disabled (main engine)
  minNotionalUsd: 300,
  maxSlippagePct: 0.5, // reject entries when ATR% implies worse slippage risk
  cooldownBars: 6, // 5-minute chart bars to wait after a round-trip exit before re-entering a symbol (6 bars = 30m)
  minHoldBars: 4, // 5-minute chart bars a position must be held before a DISCRETIONARY exit (signal_exit / ai_exit); stops & TP are never delayed
  // Portfolio guard rails
  maxCorrelatedPositions: 2, // max simultaneous positions in one category
  maxTradesPerDay: 80, // round trips per UTC day (counts distinct positions, never fills)
  weeklyLossLimitPct: 8, // weekly kill switch - halt entries after -8% week
  lossStreakCount: 3, // consecutive losses that trigger a cooldown
  lossStreakCooldownMinutes: 60, // 3-loss cooldown window in minutes
  // New-listing desk exit ladder: 1.5% SL, TP 1.5 / 3.0 / 4.5% at 40/35/25% + trail
  deskStopLossPct: 1.5,
  tp1Pct: 1.5,
  tp1QtyPct: 40,
  tp2Pct: 3.0,
  tp2QtyPct: 35,
  tp3Pct: 4.5,
  tp3QtyPct: 25,
  tpTrailPct: 1.0,
  // Feed-quality gate on a 4-tick price range. SHADOW by default: the verdict
  // is counted/logged only; set feedGateEnforce = 1 to skip/shrink entries.
  feedVolatilityTicks: 4, // lookback window in ticks (~16s at the 4s tick)
  feedVolatilitySkipPct: 15, // range >= this: skip the entry (enforce mode)
  feedVolatilityScalePct: 10, // range >= this: shrink the entry (enforce mode)
  feedVolatilityScaleFactor: 0.5, // size multiplier for the shrunk entry
  feedGateEnforce: 0, // 0 = shadow (log only), 1 = enforce
};

// Take-profit ladder derived from the flat risk config (numeric keys only so
// mergeRiskConfig can carry them through the settings store).
export function tpLadder(config = DEFAULT_RISK_CONFIG) {
  const c = mergeRiskConfig(config);
  return [
    { stage: 1, pct: c.tp1Pct, qtyPct: c.tp1QtyPct },
    { stage: 2, pct: c.tp2Pct, qtyPct: c.tp2QtyPct },
    { stage: 3, pct: c.tp3Pct, qtyPct: c.tp3QtyPct },
  ].sort((a, b) => a.pct - b.pct);
}

export function mergeRiskConfig(partial = {}) {
  const out = { ...DEFAULT_RISK_CONFIG };
  for (const key of Object.keys(DEFAULT_RISK_CONFIG)) {
    const value = Number(partial[key]);
    if (Number.isFinite(value) && value >= 0) out[key] = value;
  }
  return out;
}

// Compute stop-loss and take-profit levels from ATR.
export function computeStops({ side = 'LONG', entryPrice, atr14, config }) {
  const cfg = config;
  const atrStop = Number.isFinite(atr14) && atr14 > 0 ? atr14 * cfg.stopAtrMultiple : 0;
  const minStop = entryPrice * (cfg.minStopPct / 100);
  const stopDistance = Math.max(atrStop, minStop);
  const rewardDistance = stopDistance * cfg.rewardRiskRatio;
  if (side === 'LONG') {
    return {
      stopLoss: entryPrice - stopDistance,
      takeProfit: entryPrice + rewardDistance,
      stopDistance,
      rewardDistance,
    };
  }
  return {
    stopLoss: entryPrice + stopDistance,
    takeProfit: entryPrice - rewardDistance,
    stopDistance,
    rewardDistance,
  };
}

// Position size based on fixed fractional risk, capped by exposure and cash.
export function computePositionSize({ equity, cash, price, atr14, config, sizeScale = 1 }) {
  if (!price || price <= 0 || equity <= 0 || cash <= 0) {
    return { qty: 0, notional: 0, riskAmount: 0, stopDistance: 0, binding: 'none' };
  }
  const { stopDistance } = computeStops({ entryPrice: price, atr14, config });
  const riskAmount = equity * (config.riskPerTradePct / 100);
  let qty = riskAmount / stopDistance;
  let binding = 'risk';

  const maxByExposure = (equity * (config.maxPositionPct / 100)) / price;
  if (qty > maxByExposure) {
    qty = maxByExposure;
    binding = 'max_exposure';
  }
  const maxByCash = (cash * 0.98) / price;
  if (qty > maxByCash) {
    qty = maxByCash;
    binding = 'cash';
  }
  // Feed-quality scaling (1 = unchanged). Applied before the notional floor so
  // a shrunk entry can still be rejected when it drops under minNotionalUsd.
  const scale = Math.min(1, Math.max(0, Number(sizeScale) || 0)) || 1;
  if (scale < 1) {
    qty *= scale;
    binding = 'feed_volatility';
  }
  const notional = qty * price;
  if (notional < config.minNotionalUsd) {
    return { qty: 0, notional: 0, riskAmount, stopDistance, binding: 'below_min_notional' };
  }
  return { qty, notional, riskAmount, stopDistance, binding };
}

// Loss-streak cooldown state shared by canOpenPosition (blocks entries) and
// GET /api/risk (lists the exact trades behind the block). Active when the last
// `lossStreakCount` closed round trips are all losses (pnl <= 0) and the most
// recent one closed inside the cooldown window.
export function lossStreakState({ recentClosed = [], config = DEFAULT_RISK_CONFIG, now = Date.now() } = {}) {
  const cfg = config || DEFAULT_RISK_CONFIG;
  const count = Number(cfg.lossStreakCount ?? DEFAULT_RISK_CONFIG.lossStreakCount);
  const windowMinutes = Number(cfg.lossStreakCooldownMinutes ?? DEFAULT_RISK_CONFIG.lossStreakCooldownMinutes);
  const empty = { active: false, count, windowMinutes, expiresAt: null, remainingMs: 0, remainingMinutes: 0, trades: [] };
  if (!(count > 0) || recentClosed.length < count) return empty;
  const trades = recentClosed.slice(0, count);
  const allLosses = trades.every((t) => (t.pnl ?? 0) <= 0);
  const lastAt = trades[0]?.closed_at ?? trades[0]?.closedAt ?? 0;
  const windowMs = windowMinutes * 60_000;
  if (!allLosses || !lastAt) return empty;
  const remainingMs = Math.max(0, windowMs - (now - lastAt));
  return {
    active: remainingMs > 0,
    count,
    windowMinutes,
    expiresAt: lastAt + windowMs,
    remainingMs,
    remainingMinutes: Math.ceil(remainingMs / 60_000),
    trades,
  };
}

// Aggregate portfolio checks before opening a new position.
// Optional inputs:
//   category / categoryOf  - correlated-exposure grouping (e.g. listing category)
//   tradesToday            - executed entries since UTC midnight
//   weekStartEquity        - equity at the start of the trading week (kill switch)
//   recentClosed           - closed trades newest-first ({ closed_at, pnl })
export function canOpenPosition({
  openPositions,
  equity,
  dayStartEquity,
  config,
  symbol,
  cooldowns = {},
  category = null,
  categoryOf = null,
  tradesToday = 0,
  weekStartEquity = 0,
  recentClosed = [],
  now = Date.now(),
}) {
  const reasons = [];
  if (openPositions.some((p) => p.symbol === symbol)) reasons.push('Position already open for this symbol');
  if (openPositions.length >= config.maxOpenPositions) reasons.push(`Max open positions reached (${config.maxOpenPositions})`);
  if (dayStartEquity > 0 && config.maxDailyLossPct > 0) {
    const dayLossPct = ((equity - dayStartEquity) / dayStartEquity) * 100;
    if (dayLossPct <= -config.maxDailyLossPct) reasons.push(`Daily loss limit reached (${dayLossPct.toFixed(2)}%)`);
  }
  if (cooldowns[symbol] && cooldowns[symbol] > now) reasons.push('Cooldown active after recent stop-out');

  // Correlated exposure: cap positions sharing one category.
  if (category && config.maxCorrelatedPositions > 0) {
    const sameCategory = openPositions.filter((p) => (categoryOf ? categoryOf[p.symbol] : p.category) === category);
    if (sameCategory.length >= config.maxCorrelatedPositions) {
      reasons.push(`Max correlated positions reached for ${category} (${config.maxCorrelatedPositions})`);
    }
  }
  if (config.maxTradesPerDay > 0 && tradesToday >= config.maxTradesPerDay) {
    reasons.push(`Daily trade cap reached (${config.maxTradesPerDay} trades)`);
  }
  if (weekStartEquity > 0 && config.weeklyLossLimitPct > 0) {
    const weekPct = ((equity - weekStartEquity) / weekStartEquity) * 100;
    if (weekPct <= -config.weeklyLossLimitPct) reasons.push(`Weekly kill switch active (${weekPct.toFixed(2)}%)`);
  }
  const streak = lossStreakState({ recentClosed, config, now });
  if (streak.active) {
    reasons.push(`Loss-streak cooldown active (${streak.count} losses - ${streak.remainingMinutes}m remaining)`);
  }
  return { allowed: reasons.length === 0, reasons };
}

export function riskSnapshot({ openPositions, equity, config }) {
  const exposure = openPositions.reduce((sum, p) => sum + p.qty * p.entry_price, 0);
  return {
    openPositions: openPositions.length,
    maxOpenPositions: config.maxOpenPositions,
    exposureUsd: exposure,
    exposurePct: equity > 0 ? (exposure / equity) * 100 : 0,
    maxExposurePct: config.maxPositionPct * config.maxOpenPositions,
    riskPerTradePct: config.riskPerTradePct,
    maxPositionPct: config.maxPositionPct,
    maxCorrelatedPositions: config.maxCorrelatedPositions,
    maxTradesPerDay: config.maxTradesPerDay,
    weeklyLossLimitPct: config.weeklyLossLimitPct,
    deskStopLossPct: config.deskStopLossPct,
  };
}
