// Strategy library. Each strategy is independently configurable (enabled,
// weight, params) and returns a directional vote with a confidence in [0,1].
// Strategies never place orders themselves - the strategy engine aggregates
// votes and the paper trading engine decides execution.

const clamp = (v, min = 0, max = 1) => Math.max(min, Math.min(max, v));
const neutral = (reason) => ({ direction: 0, confidence: 0, reason });

export const STRATEGY_DEFINITIONS = [
  {
    id: 'trend_following',
    name: 'Trend Following',
    description: 'EMA 12/26 cross with SMA 50/200 market structure alignment.',
    enabled: true,
    weight: 1.2,
    params: { minSpreadPct: 0.04 },
    evaluate({ snapshot, params }) {
      const { ema12, ema26, sma50, sma200, price, trend } = snapshot;
      if (ema12 === null || ema26 === null || sma50 === null) return neutral('Insufficient trend history');
      const spreadPct = ((ema12 - ema26) / price) * 100;
      if (spreadPct > params.minSpreadPct) {
        let conf = 0.45 + Math.min(0.35, (spreadPct / 0.35) * 0.3);
        if (price > sma50) conf += 0.08;
        if (sma200 !== null && sma50 > sma200) conf += 0.08;
        if (trend === 'BULLISH') conf += 0.04;
        return { direction: 1, confidence: clamp(conf), reason: `EMA12 above EMA26 (+${spreadPct.toFixed(2)}%), ${trend.toLowerCase()} structure` };
      }
      if (spreadPct < -params.minSpreadPct) {
        let conf = 0.45 + Math.min(0.35, (Math.abs(spreadPct) / 0.35) * 0.3);
        if (price < sma50) conf += 0.08;
        if (sma200 !== null && sma50 < sma200) conf += 0.08;
        if (trend === 'BEARISH') conf += 0.04;
        return { direction: -1, confidence: clamp(conf), reason: `EMA12 below EMA26 (${spreadPct.toFixed(2)}%), ${trend.toLowerCase()} structure` };
      }
      return neutral('EMA spread too tight');
    },
  },
  {
    id: 'momentum_ignition',
    name: 'Momentum Ignition',
    description: 'RSI momentum zone combined with MACD histogram expansion and volume confirmation.',
    enabled: true,
    weight: 1.1,
    params: { rsiBuyMin: 56, rsiBuyMax: 78, rsiSellMin: 22, rsiSellMax: 44, minHistogramPct: 0.02, minVolumeRatio: 1.15 },
    evaluate({ snapshot, params }) {
      const { rsi14, macdHistogram, price, volumeRatio } = snapshot;
      if (rsi14 === null || macdHistogram === null) return neutral('Insufficient momentum history');
      const histPct = (macdHistogram / price) * 100;
      if (rsi14 >= params.rsiBuyMin && rsi14 <= params.rsiBuyMax && histPct > params.minHistogramPct) {
        const span = Math.max(1, params.rsiBuyMax - params.rsiBuyMin);
        let conf = 0.4 + ((rsi14 - params.rsiBuyMin) / span) * 0.25 + Math.min(0.15, histPct * 2);
        if (volumeRatio >= params.minVolumeRatio) conf += 0.12;
        return { direction: 1, confidence: clamp(conf), reason: `RSI ${rsi14.toFixed(1)} with expanding MACD histogram (${volumeRatio.toFixed(2)}x volume)` };
      }
      if (rsi14 >= params.rsiSellMin && rsi14 <= params.rsiSellMax && histPct < -params.minHistogramPct) {
        const span = Math.max(1, params.rsiSellMax - params.rsiSellMin);
        let conf = 0.4 + ((params.rsiSellMax - rsi14) / span) * 0.25 + Math.min(0.15, Math.abs(histPct) * 2);
        if (volumeRatio >= params.minVolumeRatio) conf += 0.12;
        return { direction: -1, confidence: clamp(conf), reason: `RSI ${rsi14.toFixed(1)} with negative MACD histogram (${volumeRatio.toFixed(2)}x volume)` };
      }
      return neutral('Momentum conditions not aligned');
    },
  },
  {
    id: 'mean_reversion',
    name: 'Mean Reversion',
    description: 'RSI exhaustion with Bollinger Band stretch, targeting a move back to the mean.',
    enabled: true,
    weight: 0.8,
    params: { rsiOversold: 32, rsiOverbought: 70, bandThreshold: 0.08 },
    evaluate({ snapshot, params }) {
      const { rsi14, bbPercentB } = snapshot;
      if (rsi14 === null || bbPercentB === null) return neutral('Insufficient band history');
      if (rsi14 <= params.rsiOversold && bbPercentB <= params.bandThreshold) {
        const conf = clamp(0.5 + (params.rsiOversold - rsi14) / 100 + (params.bandThreshold - bbPercentB));
        return { direction: 1, confidence: conf, reason: `RSI ${rsi14.toFixed(1)} oversold at lower Bollinger Band (%B ${bbPercentB.toFixed(2)})` };
      }
      if (rsi14 >= params.rsiOverbought && bbPercentB >= 1 - params.bandThreshold) {
        const conf = clamp(0.5 + (rsi14 - params.rsiOverbought) / 100 + (bbPercentB - (1 - params.bandThreshold)));
        return { direction: -1, confidence: conf, reason: `RSI ${rsi14.toFixed(1)} overbought at upper Bollinger Band (%B ${bbPercentB.toFixed(2)})` };
      }
      return neutral('No reversion setup');
    },
  },
  {
    id: 'breakout_hunter',
    name: 'Breakout Hunter',
    description: 'Donchian channel breakout above/below the prior 40-bar range with volume expansion.',
    enabled: true,
    weight: 1.0,
    params: { minBreakoutPct: 0.15, minVolumeRatio: 1.5 },
    evaluate({ snapshot, params }) {
      const { price, priorHigh, priorLow, volumeRatio } = snapshot;
      if (priorHigh === null || priorLow === null) return neutral('Insufficient range history');
      const upBreak = (price / priorHigh - 1) * 100;
      const downBreak = (1 - price / priorLow) * 100;
      if (upBreak > params.minBreakoutPct && volumeRatio >= params.minVolumeRatio) {
        const conf = clamp(0.45 + Math.min(0.3, upBreak / 3) + Math.min(0.2, (volumeRatio - 1) * 0.08));
        return { direction: 1, confidence: conf, reason: `Breakout +${upBreak.toFixed(2)}% above 40-bar high on ${volumeRatio.toFixed(2)}x volume` };
      }
      if (downBreak > params.minBreakoutPct && volumeRatio >= params.minVolumeRatio) {
        const conf = clamp(0.45 + Math.min(0.3, downBreak / 3) + Math.min(0.2, (volumeRatio - 1) * 0.08));
        return { direction: -1, confidence: conf, reason: `Breakdown -${downBreak.toFixed(2)}% below 40-bar low on ${volumeRatio.toFixed(2)}x volume` };
      }
      return neutral('Price inside range');
    },
  },
  {
    id: 'whale_flow',
    name: 'Whale Flow',
    description: 'Follows net accumulation/distribution from tracked whale wallets.',
    enabled: true,
    weight: 0.9,
    params: { minNetFlowUsd: 250000, strongNetFlowUsd: 1500000 },
    evaluate({ flow, params }) {
      if (!flow) return neutral('No whale flow data');
      const net = flow.netUsd || 0;
      if (net >= params.minNetFlowUsd) {
        const conf = clamp(0.4 + (net / Math.max(1, params.strongNetFlowUsd)) * 0.45);
        return { direction: 1, confidence: conf, reason: `Whale net inflow ${formatUsd(net)} across tracked wallets` };
      }
      if (net <= -params.minNetFlowUsd) {
        const conf = clamp(0.4 + (Math.abs(net) / Math.max(1, params.strongNetFlowUsd)) * 0.45);
        return { direction: -1, confidence: conf, reason: `Whale net outflow ${formatUsd(Math.abs(net))} across tracked wallets` };
      }
      return neutral('Whale flow balanced');
    },
  },
];

function formatUsd(value) {
  if (Math.abs(value) >= 1e6) return `$${(value / 1e6).toFixed(2)}M`;
  if (Math.abs(value) >= 1e3) return `$${(value / 1e3).toFixed(0)}K`;
  return `$${value.toFixed(0)}`;
}

export const STRATEGY_MAP = new Map(STRATEGY_DEFINITIONS.map((d) => [d.id, d]));
