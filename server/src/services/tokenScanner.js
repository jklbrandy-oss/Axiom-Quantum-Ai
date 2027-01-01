// Token discovery / scanning service. Computes quant scores per token from
// market data, technicals and whale flow, then persists the latest scan.
import { execute, query, transaction } from '../db/index.js';
import { getScannerConfig } from './settings.js';

const clamp = (v, min = 0, max = 100) => Math.max(min, Math.min(max, v));
export const RISK_ORDER = ['LOW', 'MEDIUM', 'HIGH', 'EXTREME'];

export function liquidityScore(liquidity) {
  const scaled = (Math.log10(Math.max(1, liquidity)) - 6) / 2.7;
  return clamp(20 + scaled * 85);
}

export function momentumScore(change1h, change24h) {
  return clamp(50 + change24h * 1.6 + change1h * 2.5);
}

export function volatilityScore(atrPct) {
  if (atrPct === null || atrPct === undefined) return 50;
  return clamp(100 - Math.max(0, (atrPct - 0.02) / 0.08) * 100);
}

// Quant score weights after removing the simulated whale-flow term. The three
// remaining factors are renormalised to sum to 1 (0.25/0.75, 0.30/0.75,
// 0.20/0.75) so the score keeps its 0-100 scale without a fake neutral whale
// component. The whale score is no longer produced (UNKNOWN flow).
export const QUANT_WEIGHTS = { liquidity: 0.3333, momentum: 0.4, volatility: 0.2667 };

// Kept for API compatibility: there is no verified whale-flow feed, so there is
// no whale score (null - never a fabricated neutral 50).
export function whaleScore() {
  return null;
}

export function riskLevelFor(atrPct, liquidity) {
  if (atrPct === null || atrPct === undefined) return 'MEDIUM';
  let level = 'LOW';
  if (atrPct > 0.07) level = 'EXTREME';
  else if (atrPct > 0.045) level = 'HIGH';
  else if (atrPct > 0.028) level = 'MEDIUM';
  if (liquidity < 3_000_000 && level !== 'EXTREME') level = 'HIGH';
  return level;
}

export function buildScan({ ticker, snapshot, config = getScannerConfig() }) {
  const atrPct = snapshot?.atrPct ?? null;
  const liqScore = liquidityScore(ticker.liquidity);
  const momScore = momentumScore(ticker.change1h, ticker.change24h);
  const volScore = volatilityScore(atrPct);
  // No whale-flow term: the tracked-wallet ledger is simulated, so flow is
  // reported as UNKNOWN and excluded from the quant score (weights renormalised).
  const quantScore = clamp(
    liqScore * QUANT_WEIGHTS.liquidity + momScore * QUANT_WEIGHTS.momentum + volScore * QUANT_WEIGHTS.volatility
  );
  const riskLevel = riskLevelFor(atrPct, ticker.liquidity);
  const riskOk = RISK_ORDER.indexOf(riskLevel) <= RISK_ORDER.indexOf(config.maxRiskLevel);
  const passes =
    quantScore >= config.minQuantScore &&
    ticker.liquidity >= config.minLiquidityUsd &&
    ticker.volume24h >= config.minVolume24hUsd &&
    riskOk;
  const status = passes ? 'QUALIFIED' : quantScore >= config.minQuantScore - 12 ? 'WATCH' : 'AVOID';
  return {
    symbol: ticker.symbol,
    name: ticker.name,
    category: ticker.category,
    chain: ticker.chain,
    ts: ticker.ts,
    price: ticker.price,
    change1h: ticker.change1h,
    change24h: ticker.change24h,
    volume24h: ticker.volume24h,
    liquidity: ticker.liquidity,
    marketCap: ticker.marketCap,
    volatility: atrPct ?? 0,
    rsi: snapshot?.rsi14 ?? null,
    trend: snapshot?.trend ?? 'NEUTRAL',
    liquidityScore: liqScore,
    momentumScore: momScore,
    volatilityScore: volScore,
    whaleScore: null,
    quantScore,
    riskLevel,
    status,
    dataSource: ticker.dataSource ?? 'simulated',
    data: {
      dataSource: ticker.dataSource ?? 'simulated',
      live: Boolean(ticker.live),
      pairAddress: ticker.pairAddress ?? null,
      dexId: ticker.dexId ?? null,
      atr14: snapshot?.atr14 ?? null,
      atrPct,
      volumeRatio: snapshot?.volumeRatio ?? null,
      roc12: snapshot?.roc12 ?? null,
      roc48: snapshot?.roc48 ?? null,
      bbPercentB: snapshot?.bbPercentB ?? null,
      // Whale flow is UNKNOWN: the tracked-wallet ledger is simulated, so no
      // flow number enters the scanner (or any downstream decision).
      flowAvailable: false,
      flowSource: 'UNKNOWN',
      netFlowUsd: null,
      flowBias: 'UNKNOWN',
      quantWeights: QUANT_WEIGHTS,
      sma50: snapshot?.sma50 ?? null,
      sma200: snapshot?.sma200 ?? null,
      ema12: snapshot?.ema12 ?? null,
      ema26: snapshot?.ema26 ?? null,
    },
  };
}

// token_scans.whale_score is declared NOT NULL DEFAULT 0 (schema v1) and there
// is no verified whale-flow feed, so whaleScore() returns null (UNKNOWN). The
// column therefore stores 0 as an explicit "no data" placeholder: binding the
// null directly raised "NOT NULL constraint failed: token_scans.whale_score" on
// every tick (DEFAULT only applies when the column is omitted), which aborted
// runTick() before anything was persisted and left the scanner empty.
export const WHALE_SCORE_PLACEHOLDER = 0;

export function saveScans(scans) {
  const now = Date.now();
  transaction(() => {
    for (const s of scans) {
      execute(
        `INSERT INTO token_scans (symbol, ts, price, change_1h, change_24h, volume_24h, liquidity, market_cap, volatility, rsi, trend,
           liquidity_score, momentum_score, volatility_score, whale_score, quant_score, risk_level, status, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(symbol) DO UPDATE SET ts = excluded.ts, price = excluded.price, change_1h = excluded.change_1h,
           change_24h = excluded.change_24h, volume_24h = excluded.volume_24h, liquidity = excluded.liquidity,
           market_cap = excluded.market_cap, volatility = excluded.volatility, rsi = excluded.rsi, trend = excluded.trend,
           liquidity_score = excluded.liquidity_score, momentum_score = excluded.momentum_score,
           volatility_score = excluded.volatility_score, whale_score = excluded.whale_score,
           quant_score = excluded.quant_score, risk_level = excluded.risk_level, status = excluded.status, data = excluded.data`,
        [
          s.symbol, s.ts ?? now, s.price, s.change1h, s.change24h, s.volume24h, s.liquidity, s.marketCap, s.volatility, s.rsi,
          s.trend, s.liquidityScore, s.momentumScore, s.volatilityScore,
          s.whaleScore ?? WHALE_SCORE_PLACEHOLDER, s.quantScore, s.riskLevel, s.status,
          JSON.stringify(s.data ?? {}),
        ]
      );
    }
  });
}

export function getScans() {
  return query('SELECT * FROM token_scans ORDER BY quant_score DESC').map(mapScan);
}

export function getScan(symbol) {
  const rows = query('SELECT * FROM token_scans WHERE symbol = ?', [symbol]);
  return rows.length ? mapScan(rows[0]) : null;
}

export function mapScan(row) {
  let data = {};
  try {
    data = JSON.parse(row.data);
  } catch {
    data = {};
  }
  return {
    symbol: row.symbol,
    ts: row.ts,
    price: row.price,
    change1h: row.change_1h,
    change24h: row.change_24h,
    volume24h: row.volume_24h,
    liquidity: row.liquidity,
    marketCap: row.market_cap,
    volatility: row.volatility,
    rsi: row.rsi,
    trend: row.trend,
    liquidityScore: row.liquidity_score,
    momentumScore: row.momentum_score,
    volatilityScore: row.volatility_score,
    // UNKNOWN on read: the column only ever holds the 0 placeholder (no verified
    // whale-flow feed), so the API never reports a fabricated whale number.
    whaleScore: row.whale_score > 0 ? row.whale_score : null,
    quantScore: row.quant_score,
    riskLevel: row.risk_level,
    status: row.status,
    dataSource: data.dataSource ?? 'simulated',
    data,
  };
}
