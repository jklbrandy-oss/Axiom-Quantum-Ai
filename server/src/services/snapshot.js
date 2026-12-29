// One-shot snapshot of the latest indicator values for a bar series.
import {
  smaSeries,
  emaSeries,
  rsiSeries,
  macdSeries,
  bollingerSeries,
  atrSeries,
  stochastic,
} from './indicators.js';

export function computeSnapshot(bars) {
  if (!Array.isArray(bars) || bars.length < 30) return null;
  const closes = bars.map((b) => b.close);
  const n = bars.length;
  const sma20 = smaSeries(closes, 20)[n - 1];
  const sma50 = smaSeries(closes, 50)[n - 1];
  const sma200 = smaSeries(closes, 200)[n - 1];
  const ema12 = emaSeries(closes, 12)[n - 1];
  const ema26 = emaSeries(closes, 26)[n - 1];
  const rsi14 = rsiSeries(closes, 14)[n - 1];
  const macd = macdSeries(closes, 12, 26, 9);
  const bb = bollingerSeries(closes, 20, 2);
  const atr14 = atrSeries(bars, 14)[n - 1];
  const stoch = stochastic(bars, 14, 3);
  const price = closes[n - 1];
  const bbUpper = bb.upper[n - 1];
  const bbLower = bb.lower[n - 1];

  let avgVolume = 0;
  const volWindow = bars.slice(-21, -1);
  for (const b of volWindow) avgVolume += b.volume;
  avgVolume /= Math.max(1, volWindow.length);

  const lookback = 40;
  let priorHigh = null;
  let priorLow = null;
  if (n > lookback + 1) {
    priorHigh = -Infinity;
    priorLow = Infinity;
    for (let i = n - 1 - lookback; i < n - 1; i += 1) {
      if (bars[i].high > priorHigh) priorHigh = bars[i].high;
      if (bars[i].low < priorLow) priorLow = bars[i].low;
    }
  }

  let trend = 'NEUTRAL';
  if (sma50 !== null && sma200 !== null) {
    if (price > sma50 && sma50 > sma200) trend = 'BULLISH';
    else if (price < sma50 && sma50 < sma200) trend = 'BEARISH';
  } else if (ema12 !== null && ema26 !== null && sma50 !== null) {
    if (price > sma50 && ema12 > ema26) trend = 'BULLISH';
    else if (price < sma50 && ema12 < ema26) trend = 'BEARISH';
  }

  return {
    price,
    ts: bars[n - 1].ts,
    sma20,
    sma50,
    sma200,
    ema12,
    ema26,
    rsi14,
    macd: macd.macd[n - 1],
    macdSignal: macd.signal[n - 1],
    macdHistogram: macd.histogram[n - 1],
    bbUpper,
    bbMiddle: bb.middle[n - 1],
    bbLower,
    bbPercentB: bbUpper !== null && bbUpper !== bbLower ? (price - bbLower) / (bbUpper - bbLower) : null,
    atr14,
    atrPct: atr14 !== null && price > 0 ? atr14 / price : null,
    stochK: stoch.k[n - 1],
    stochD: stoch.d[n - 1],
    volumeRatio: avgVolume > 0 ? bars[n - 1].volume / avgVolume : 1,
    roc12: n > 12 ? (price / closes[n - 13] - 1) * 100 : null,
    roc48: n > 48 ? (price / closes[n - 49] - 1) * 100 : null,
    priorHigh,
    priorLow,
    trend,
  };
}
