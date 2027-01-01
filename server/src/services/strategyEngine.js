// Strategy engine: runs all enabled strategies for a token and aggregates
// their weighted votes into a final BUY / SELL / HOLD / NO_TRADE decision.
// Strategies whose input feed is UNKNOWN (UNAVAILABLE_STRATEGY_IDS, currently
// whale_flow) are skipped completely: they add no weight and cast no vote.
import { STRATEGY_MAP, isStrategyUnavailable } from './strategies.js';

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const round = (v, d = 4) => Number(v.toFixed(d));

export const DEFAULT_THRESHOLDS = {
  buy: 0.35,
  sell: -0.35,
  minConfidence: 35,
  autoTradeMinConfidence: 45,
};

export function evaluateSignal({ configs, snapshot, flow = null, regime = null, thresholds = DEFAULT_THRESHOLDS, hasPosition = false }) {
  const votes = [];
  let weighted = 0;
  let totalWeight = 0;

  for (const config of configs) {
    if (!config.enabled) continue;
    if (isStrategyUnavailable(config.id)) continue; // UNKNOWN input feed: no vote, no weight
    const def = STRATEGY_MAP.get(config.id);
    if (!def) continue;
    const weight = Number(config.weight) > 0 ? Number(config.weight) : 1;
    totalWeight += weight;
    let raw;
    try {
      raw = def.evaluate({ snapshot, flow, params: { ...def.params, ...(config.params || {}) }, regime });
    } catch {
      raw = { direction: 0, confidence: 0, reason: 'Evaluation error' };
    }
    const direction = raw.direction > 0 ? 1 : raw.direction < 0 ? -1 : 0;
    const confidence = clamp01(Number(raw.confidence) || 0);
    weighted += weight * direction * confidence;
    votes.push({
      id: config.id,
      name: def.name,
      direction,
      confidence: Math.round(confidence * 100),
      weight,
      reason: raw.reason || '',
    });
  }

  let score = totalWeight > 0 ? weighted / totalWeight : 0;
  const riskNotes = [];

  if (score > 0 && snapshot.atrPct !== null && snapshot.atrPct > 0.09) {
    score *= 0.4;
    riskNotes.push('Volatility filter: ATR% is extremely high, long conviction reduced');
  }
  if (regime?.code === 'RISK_OFF' && score > 0) {
    score *= 0.7;
    riskNotes.push('Regime filter: RISK_OFF environment, long conviction reduced');
  }
  if (regime?.code === 'HIGH_VOLATILITY') {
    score *= 0.85;
    riskNotes.push('Regime filter: HIGH_VOLATILITY, overall conviction reduced');
  }
  score = Math.max(-1, Math.min(1, score));

  const confidence = Math.round(Math.abs(score) * 100);
  const direction = score > 0.001 ? 1 : score < -0.001 ? -1 : 0;

  let decision;
  if (score >= thresholds.buy) decision = 'BUY';
  else if (score <= thresholds.sell) decision = 'SELL';
  else decision = hasPosition ? 'HOLD' : 'NO_TRADE';

  const agreeing = votes
    .filter((v) => v.direction === direction && v.confidence >= 20)
    .sort((a, b) => b.weight * b.confidence - a.weight * a.confidence);
  const opposing = votes.filter((v) => v.direction === -direction && v.direction !== 0);

  const reasons = [...agreeing.map((v) => v.reason), ...riskNotes].filter(Boolean).slice(0, 6);
  if (!reasons.length) {
    reasons.push(
      verdictFallback(decision, votes, snapshot)
    );
  }

  return {
    decision,
    direction,
    confidence,
    score: round(score),
    votes,
    reasons,
    agreeing: agreeing.length,
    opposing: opposing.length,
    threshold: thresholds,
    hasPosition,
  };
}

function verdictFallback(decision, votes, snapshot) {
  if (decision === 'HOLD') return 'Position open but no exit trigger - maintaining exposure';
  const active = votes.filter((v) => v.direction !== 0).length;
  if (active === 0) return `No strategy shows edge - RSI ${fmt(snapshot.rsi14)}, trend ${String(snapshot.trend).toLowerCase()}`;
  return 'Signal strength below execution threshold - standing aside';
}

function fmt(value) {
  return value === null || value === undefined ? 'n/a' : Number(value).toFixed(1);
}
