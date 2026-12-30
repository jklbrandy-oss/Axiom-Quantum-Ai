// Read helpers for the persisted signal log.
import { query } from '../db/index.js';

export function mapSignal(row) {
  return {
    id: row.id,
    ts: row.ts,
    symbol: row.symbol,
    decision: row.decision,
    direction: row.direction,
    confidence: row.confidence,
    score: row.score,
    price: row.price,
    regime: row.regime,
    votes: safeParse(row.votes, []),
    reasons: safeParse(row.reasons, []),
    acted: Boolean(row.acted),
    actionNote: row.action_note,
    // DeepSeek analyst layer (empty/null on HOLD rows, and on rows written
    // before migration v3). provider is 'heuristic' when the local analyst won.
    aiProvider: row.ai_provider || '',
    aiModel: row.ai_model || '',
    aiDirection: row.ai_direction || '',
    aiConfidence: row.ai_confidence === null || row.ai_confidence === undefined ? null : row.ai_confidence,
    aiReason: row.ai_reason || '',
    aiFallback: Boolean(row.ai_fallback),
  };
}

export function getSignals({ limit = 50, symbol = null, decision = null, acted = null } = {}) {
  const where = [];
  const params = [];
  if (symbol) {
    where.push('symbol = ?');
    params.push(String(symbol).toUpperCase());
  }
  if (decision) {
    where.push('decision = ?');
    params.push(String(decision).toUpperCase());
  }
  if (acted !== null && acted !== undefined) {
    where.push('acted = ?');
    params.push(acted ? 1 : 0);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const sql = `SELECT * FROM signals ${clause} ORDER BY id DESC LIMIT ?`;
  params.push(Math.max(1, Math.min(500, Number(limit) || 50)));
  return query(sql, params).map(mapSignal);
}

// Latest signal row per symbol (used by scanner/signal boards).
export function getLatestBySymbol() {
  return query('SELECT * FROM signals WHERE id IN (SELECT MAX(id) FROM signals GROUP BY symbol) ORDER BY confidence DESC').map(mapSignal);
}

export function getSignalStats(hours = 24) {
  const since = Date.now() - hours * 60 * 60 * 1000;
  const rows = query('SELECT decision, acted, confidence FROM signals WHERE ts >= ?', [since]);
  const counts = { BUY: 0, SELL: 0, HOLD: 0, NO_TRADE: 0 };
  let acted = 0;
  let confidenceSum = 0;
  for (const row of rows) {
    if (counts[row.decision] === undefined) counts[row.decision] = 0;
    counts[row.decision] += 1;
    if (row.acted) acted += 1;
    confidenceSum += row.confidence;
  }
  return {
    windowHours: hours,
    total: rows.length,
    counts,
    acted,
    avgConfidence: rows.length ? confidenceSum / rows.length : 0,
  };
}

function safeParse(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}
