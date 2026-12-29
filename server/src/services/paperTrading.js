// Paper trading engine. This is the ONLY execution venue in this build:
// orders are simulated against the market data provider with fees and
// slippage. No exchange keys, no private keys, no live orders.
import { execute, query, queryOne, transaction } from '../db/index.js';
import { config } from '../config/index.js';
import { computePositionSize, computeStops } from './riskManager.js';
import { getSetting, setSetting, getRiskConfig } from './settings.js';
import { logEvent } from '../core/activity.js';
import { eventBus } from '../core/eventBus.js';

const KEEP_EQUITY_POINTS = 1500;

function parseMeta(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value) ?? {};
  } catch {
    return {};
  }
}

export function ensureAccount() {
  let acct = queryOne('SELECT * FROM paper_account WHERE id = 1');
  if (!acct) {
    const now = Date.now();
    execute(
      'INSERT INTO paper_account (id, starting_balance, cash, realized_pnl, created_at, updated_at) VALUES (1, ?, ?, 0, ?, ?)',
      [config.paper.startingBalance, config.paper.startingBalance, now, now]
    );
    acct = queryOne('SELECT * FROM paper_account WHERE id = 1');
  }
  return acct;
}

export function getOpenPositionRows() {
  return query("SELECT * FROM paper_positions WHERE status = 'OPEN' ORDER BY opened_at ASC");
}

export function getOpenPositions(prices = {}) {
  return getOpenPositionRows().map((row) => {
    const marketPrice = prices[row.symbol] ?? row.entry_price;
    const marketValue = row.qty * marketPrice;
    const costBasis = row.qty * row.entry_price + row.entry_fee;
    const unrealizedPnl = marketValue - costBasis;
    return {
      ...mapPosition(row),
      marketPrice,
      marketValue,
      unrealizedPnl,
      unrealizedPnlPct: costBasis > 0 ? (unrealizedPnl / costBasis) * 100 : 0,
      stopLossPct: row.stop_loss ? ((row.stop_loss - row.entry_price) / row.entry_price) * 100 : null,
      takeProfitPct: row.take_profit ? ((row.take_profit - row.entry_price) / row.entry_price) * 100 : null,
    };
  });
}

export function hasOpenPosition(symbol) {
  return Boolean(queryOne("SELECT id FROM paper_positions WHERE status = 'OPEN' AND symbol = ?", [symbol]));
}

function computeEquity(prices, acct) {
  let positionsValue = 0;
  for (const row of getOpenPositionRows()) {
    positionsValue += row.qty * (prices[row.symbol] ?? row.entry_price);
  }
  return { cash: acct.cash, positionsValue, equity: acct.cash + positionsValue };
}

// Open a paper LONG position sized by the risk manager.
// Optional `plan`: { stopLossPct, ladder: [{ pct, qtyPct }], trailPct, desk, meta }
// When a plan is supplied the exit ladder is stored on the position and managed
// by markToMarket (partial scale-outs + trailing stop).
export function openPosition({ symbol, price, atr14 = null, prices = {}, riskConfig, strategy = 'manual', confidence = 0, source = 'auto', note = null, plan = null, sizeScale = 1 }) {
  const acct = ensureAccount();
  const { equity } = computeEquity(prices, acct);
  const size = computePositionSize({ equity, cash: acct.cash, price, atr14, config: riskConfig, sizeScale });
  if (size.qty <= 0 || !Number.isFinite(size.qty)) {
    return { ok: false, reason: `Position size below minimum (${size.binding})` };
  }
  const fillPrice = price * (1 + config.paper.slippageBps / 10000);
  let qty = size.qty;
  let notional = qty * fillPrice;
  let fee = (notional * config.paper.feeBps) / 10000;
  if (notional + fee > acct.cash) {
    qty = (acct.cash / (fillPrice * (1 + config.paper.feeBps / 10000))) * 0.999;
    notional = qty * fillPrice;
    fee = (notional * config.paper.feeBps) / 10000;
  }
  if (qty * fillPrice < riskConfig.minNotionalUsd) {
    return { ok: false, reason: 'Position below minimum notional after cash adjustment' };
  }
  const stops = computeStops({ side: 'LONG', entryPrice: fillPrice, atr14, config: riskConfig });
  const ladder = Array.isArray(plan?.ladder) ? plan.ladder : [];
  let stopLoss = stops.stopLoss;
  let takeProfit = stops.takeProfit;
  if (plan && Number(plan.stopLossPct) > 0) stopLoss = fillPrice * (1 - Number(plan.stopLossPct) / 100);
  if (ladder.length) takeProfit = fillPrice * (1 + Number(ladder[ladder.length - 1].pct) / 100);
  const meta = JSON.stringify({
    ...(plan?.meta && typeof plan.meta === 'object' ? plan.meta : {}),
    ladder,
    trailPct: Number(plan?.trailPct ?? 0),
    desk: plan?.desk ?? null,
  });
  const now = Date.now();
  let positionId;
  transaction(() => {
    const res = execute(
      `INSERT INTO paper_positions (symbol, side, qty, entry_price, stop_loss, take_profit, peak_price, strategy, confidence,
        status, opened_at, entry_fee, source, tp_stage, initial_qty, realized_pnl, trail_active, meta)
       VALUES (?, 'LONG', ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, 0, ?, 0, 0, ?)`,
      [symbol, qty, fillPrice, stopLoss, takeProfit, fillPrice, strategy, confidence, now, fee, source, qty, meta]
    );
    positionId = Number(res.lastInsertRowid);
    execute(
      `INSERT INTO paper_orders (ts, symbol, side, order_type, qty, price, notional, fee, slippage, position_id, status, source, note)
       VALUES (?, ?, 'BUY', 'MARKET', ?, ?, ?, ?, ?, ?, 'FILLED', ?, ?)`,
      [now, symbol, qty, fillPrice, notional, fee, config.paper.slippageBps / 10000, positionId, source, note]
    );
    execute('UPDATE paper_account SET cash = cash - ?, updated_at = ? WHERE id = 1', [notional + fee, now]);
  });
  const position = getOpenPositions({ [symbol]: price }).find((p) => p.id === positionId);
  logEvent({
    level: 'info',
    category: 'trade',
    message: `PAPER BUY ${symbol} ${qty.toFixed(4)} @ $${fillPrice.toFixed(4)} (${strategy})`,
    meta: { symbol, qty, fillPrice, notional, stopLoss: stops.stopLoss, takeProfit: stops.takeProfit, strategy },
  });
  eventBus.publish('trade', { action: 'OPEN', symbol, positionId, price: fillPrice });
  return { ok: true, position, strategy, stops };
}

// Close an open paper position at the given market price.
export function closePosition({ positionId, price, reason = 'manual', source = 'auto', note = null }) {
  const row = queryOne("SELECT * FROM paper_positions WHERE id = ? AND status = 'OPEN'", [positionId]);
  if (!row) return { ok: false, reason: 'Open position not found' };
  const fillPrice = price * (1 - config.paper.slippageBps / 10000);
  const proceeds = row.qty * fillPrice;
  const exitFee = (proceeds * config.paper.feeBps) / 10000;
  const net = proceeds - exitFee;
  const costBasis = row.qty * row.entry_price + row.entry_fee;
  const pnl = net - costBasis;
  const pnlPct = costBasis > 0 ? (pnl / costBasis) * 100 : 0;
  const now = Date.now();
  transaction(() => {
    execute(
      `UPDATE paper_positions SET status = 'CLOSED', closed_at = ?, exit_price = ?, exit_reason = ?, pnl = ?, pnl_pct = ?, exit_fee = ? WHERE id = ?`,
      [now, fillPrice, reason, pnl, pnlPct, exitFee, positionId]
    );
    execute(
      `INSERT INTO paper_orders (ts, symbol, side, order_type, qty, price, notional, fee, slippage, position_id, status, source, note)
       VALUES (?, ?, 'SELL', 'MARKET', ?, ?, ?, ?, ?, ?, 'FILLED', ?, ?)`,
      [now, row.symbol, row.qty, fillPrice, proceeds, exitFee, config.paper.slippageBps / 10000, positionId, source, note]
    );
    execute('UPDATE paper_account SET cash = cash + ?, realized_pnl = realized_pnl + ?, updated_at = ? WHERE id = 1', [
      net,
      pnl,
      now,
    ]);
  });
  const trade = {
    id: positionId,
    symbol: row.symbol,
    qty: row.qty,
    entryPrice: row.entry_price,
    exitPrice: fillPrice,
    pnl,
    pnlPct,
    reason,
    strategy: row.strategy,
    // Round-trip context: `pnl` above is this chunk only; realizedPnl is what
    // earlier partial exits of the same position already banked.
    realizedPnl: Number(row.realized_pnl ?? 0),
    netPnl: pnl + Number(row.realized_pnl ?? 0),
    tpStage: row.tp_stage ?? 0,
  };
  logEvent({
    level: pnl >= 0 ? 'info' : 'warn',
    category: 'trade',
    message: `PAPER SELL ${row.symbol} ${row.qty.toFixed(4)} @ $${fillPrice.toFixed(2)} | ${reason} | PnL ${pnl >= 0 ? '+' : '-'}$${Math.abs(pnl).toFixed(2)} (${pnlPct.toFixed(2)}%)`,
    meta: trade,
  });
  eventBus.publish('trade', { action: 'CLOSE', symbol: row.symbol, positionId, price: fillPrice, pnl });
  return { ok: true, trade };
}

// Discretionary exits only: a signal_exit / ai_exit may not close a position
// that is younger than risk.minHoldBars 5-minute bars. Protective exits
// (stop_loss, trailing_stop, take_profit, tp_N ladder stage) never pass here
// with these reasons and are never delayed.
const MIN_HOLD_GUARDED_REASONS = new Set(['signal_exit', 'ai_exit']);

export function closeSymbol({ symbol, price, reason = 'signal_exit', source = 'auto' }) {
  const rows = query("SELECT id, opened_at FROM paper_positions WHERE status = 'OPEN' AND symbol = ?", [symbol]);
  const results = [];
  const minHoldMs = MIN_HOLD_GUARDED_REASONS.has(reason)
    ? Math.max(0, Number(getRiskConfig().minHoldBars) || 0) * config.engine.barIntervalMs
    : 0;
  const now = Date.now();
  for (const row of rows) {
    if (minHoldMs > 0) {
      const heldMs = now - Number(row.opened_at ?? now);
      if (heldMs < minHoldMs) {
        results.push({
          ok: false,
          reason: `min hold not reached (${Math.max(0, Math.round(heldMs / 60_000))}m of ${Math.round(minHoldMs / 60_000)}m) - ${reason} deferred`,
        });
        continue;
      }
    }
    results.push(closePosition({ positionId: row.id, price, reason, source }));
  }
  return results;
}

// Partial scale-out: close `qtyPct`% of the ORIGINAL position size at `price`.
// Used by the take-profit ladder. Moves the stop to breakeven and switches on
// the trailing stop for the remaining size.
export function scaleOutPosition({ positionId, price, qtyPct = 100, stage = 1, reason = 'take_profit', source = 'risk' }) {
  const row = queryOne("SELECT * FROM paper_positions WHERE id = ? AND status = 'OPEN'", [positionId]);
  if (!row) return { ok: false, reason: 'Open position not found' };
  const initial = row.initial_qty && row.initial_qty > 0 ? row.initial_qty : row.qty;
  const qtyToClose = initial * (Math.min(100, Math.max(0, Number(qtyPct))) / 100);
  if (qtyToClose >= row.qty * 0.999) {
    const res = closePosition({ positionId, price, reason, source, note: `${reason} (stage ${stage}, final)` });
    if (!res.ok) return res;
    return { ok: true, closed: true, trade: res.trade };
  }
  if (qtyToClose <= 0) return { ok: false, reason: 'Nothing to scale out' };
  const fillPrice = price * (1 - config.paper.slippageBps / 10000);
  const proceeds = qtyToClose * fillPrice;
  const exitFee = (proceeds * config.paper.feeBps) / 10000;
  const net = proceeds - exitFee;
  const share = qtyToClose / initial;
  const entryFeePart = (row.entry_fee ?? 0) * share;
  const costBasis = qtyToClose * row.entry_price + entryFeePart;
  const pnl = net - costBasis;
  const pnlPct = costBasis > 0 ? (pnl / costBasis) * 100 : 0;
  const now = Date.now();
  const newStop = Math.max(row.stop_loss ?? 0, row.entry_price);
  transaction(() => {
    execute(
      `UPDATE paper_positions SET qty = ?, entry_fee = ?, tp_stage = ?, realized_pnl = ?, trail_active = 1, stop_loss = ? WHERE id = ?`,
      [row.qty - qtyToClose, Math.max(0, (row.entry_fee ?? 0) - entryFeePart), stage, (row.realized_pnl ?? 0) + pnl, newStop, positionId]
    );
    execute(
      `INSERT INTO paper_orders (ts, symbol, side, order_type, qty, price, notional, fee, slippage, position_id, status, source, note)
       VALUES (?, ?, 'SELL', 'MARKET', ?, ?, ?, ?, ?, ?, 'FILLED', ?, ?)`,
      [now, row.symbol, qtyToClose, fillPrice, proceeds, exitFee, config.paper.slippageBps / 10000, positionId, source, `${reason} - ${qtyPct}% of initial size (stage ${stage})`]
    );
    execute('UPDATE paper_account SET cash = cash + ?, realized_pnl = realized_pnl + ?, updated_at = ? WHERE id = 1', [net, pnl, now]);
  });
  const trade = { id: positionId, symbol: row.symbol, qty: qtyToClose, entryPrice: row.entry_price, exitPrice: fillPrice, pnl, pnlPct, reason, stage, partial: true, strategy: row.strategy };
  logEvent({
    level: 'info',
    category: 'trade',
    message: `PAPER TP${stage} SCALE-OUT ${row.symbol} ${qtyToClose.toFixed(4)} @ $${fillPrice.toFixed(4)} | ${reason} | PnL ${pnl >= 0 ? '+' : '-'}$${Math.abs(pnl).toFixed(2)} (${pnlPct.toFixed(2)}%)`,
    meta: trade,
  });
  eventBus.publish('trade', { action: 'SCALE_OUT', symbol: row.symbol, positionId, price: fillPrice, pnl, stage });
  return { ok: true, closed: false, trade };
}

// Mark open positions to market and enforce stop-loss / take-profit ladder /
// trailing stop. Returns closed trades, partial scale-outs and open positions.
export function markToMarket({ prices = {}, riskConfig = null }) {
  const closed = [];
  const scaled = [];
  for (const row of getOpenPositionRows()) {
    const price = prices[row.symbol];
    if (!price) continue;
    const meta = parseMeta(row.meta);
    const ladder = Array.isArray(meta.ladder) ? meta.ladder : [];
    const peak = Math.max(row.peak_price ?? row.entry_price, price);
    const trailPct = Number(meta.trailPct ?? 0) > 0 ? Number(meta.trailPct) : riskConfig?.trailingStopPct ?? 0;
    const trailActive = ladder.length ? Boolean(row.trail_active) : trailPct > 0;
    let stopLoss = row.stop_loss;
    if (trailActive && trailPct > 0) {
      const trail = peak * (1 - trailPct / 100);
      if (trail > stopLoss) stopLoss = trail;
    }
    if (stopLoss !== row.stop_loss || peak > (row.peak_price ?? 0)) {
      execute('UPDATE paper_positions SET stop_loss = ?, peak_price = ? WHERE id = ?', [stopLoss, peak, row.id]);
    }
    if (stopLoss && price <= stopLoss) {
      const reason = ladder.length && (row.tp_stage ?? 0) > 0 ? 'trailing_stop' : 'stop_loss';
      const res = closePosition({ positionId: row.id, price: stopLoss, reason, source: 'risk' });
      if (res.ok) closed.push(res.trade);
      continue;
    }
    if (ladder.length) {
      // Walk the take-profit ladder: 1.5% -> 40%, 3.0% -> 35%, 4.5% -> final 25%.
      let stage = row.tp_stage ?? 0;
      while (stage < ladder.length) {
        const target = ladder[stage];
        const targetPrice = row.entry_price * (1 + Number(target.pct) / 100);
        if (price < targetPrice) break;
        const res = scaleOutPosition({ positionId: row.id, price: targetPrice, qtyPct: Number(target.qtyPct ?? 100), stage: stage + 1, reason: `tp_${stage + 1}`, source: 'risk' });
        if (!res.ok) break;
        scaled.push(res.trade);
        if (res.closed) {
          closed.push(res.trade);
          break;
        }
        stage += 1;
      }
      continue;
    }
    if (row.take_profit && price >= row.take_profit) {
      const res = closePosition({ positionId: row.id, price: row.take_profit, reason: 'take_profit', source: 'risk' });
      if (res.ok) closed.push(res.trade);
    }
  }
  return { closed, scaled, open: getOpenPositions(prices) };
}

// Track the UTC day's starting equity so the daily loss limit is meaningful.
export function ensureDayState(equity) {
  const today = new Date().toISOString().slice(0, 10);
  const state = getSetting('day', { key: '', startEquity: 0 });
  if (state.key !== today || !state.startEquity) {
    const next = { key: today, startEquity: equity };
    setSetting('day', next);
    return next;
  }
  return state;
}

// ISO week key (YYYY-Www) for the weekly kill switch state.
export function isoWeekKey(ts = Date.now()) {
  const d = new Date(ts);
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0
  const monday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day);
  const year = new Date(monday).getUTCFullYear();
  const week = Math.ceil(((monday - Date.UTC(year, 0, 1)) / 86_400_000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

// Track the week's starting equity for the weekly kill switch (-8% default).
export function ensureWeekState(equity) {
  const key = isoWeekKey();
  const state = getSetting('week', { key: '', startEquity: 0 });
  if (state.key !== key || !state.startEquity) {
    const next = { key, startEquity: equity };
    setSetting('week', next);
    return next;
  }
  return state;
}

// Round trips with activity since UTC midnight, for the daily trade cap. A
// position that exited in several partial fills (TP ladder) or was scaled out
// counts once, not once per fill: the cap measures trades taken, not orders.
export function getTradesToday(now = Date.now()) {
  const d = new Date(now);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return Number(queryOne('SELECT COUNT(DISTINCT position_id) AS c FROM paper_orders WHERE ts >= ?', [midnight])?.c ?? 0);
}

// Shared SELECT for closed ROUND TRIPS. On a closed row `pnl` is the final
// chunk only and `realized_pnl` is what earlier partial exits (TP ladder)
// banked; `cost_basis` is the entry notional + fee of the position's BUY
// fill(s). Read-only: used by the 3-loss guard and the trade-history API.
const ROUND_TRIP_SELECT = `SELECT p.id, p.symbol, p.side, p.strategy, p.source, p.qty, p.initial_qty,
       p.entry_price, p.exit_price, p.exit_reason, p.pnl, p.pnl_pct, p.realized_pnl, p.tp_stage,
       p.opened_at, p.closed_at,
       (SELECT COALESCE(SUM(o.notional + o.fee), 0) FROM paper_orders o
         WHERE o.position_id = p.id AND o.side = 'BUY') AS cost_basis
  FROM paper_positions p`;

// Round-trip NET: final chunk + banked partials, judged once per position so a
// scaled-out position is scored on its full result, not on its last chunk.
function roundTripNet(row) {
  const realizedPnl = Number(row.realized_pnl ?? 0);
  const netPnl = Number(row.pnl ?? 0) + realizedPnl;
  const cost = Number(row.cost_basis ?? 0);
  return { realizedPnl, netPnl, pnlPct: cost > 0 ? (netPnl / cost) * 100 : row.pnl_pct };
}

// Most recent closed ROUND TRIPS (newest first) for the 3-loss cooldown guard.
// `pnl` is the round-trip NET (final chunk + realized_pnl banked by earlier
// partial exits) and `pnlPct` its share of the entry cost, so a scaled-out
// position is judged once, on its full result, not on its last chunk.
export function getRecentClosedTrades(limit = 10) {
  return query(`${ROUND_TRIP_SELECT} WHERE p.status = 'CLOSED' ORDER BY p.closed_at DESC, p.id DESC LIMIT ?`, [limit]).map((r) => {
    const { netPnl, pnlPct } = roundTripNet(r);
    return {
      id: r.id,
      symbol: r.symbol,
      closed_at: r.closed_at,
      pnl: netPnl,
      netPnl,
      pnlPct,
      exitReason: r.exit_reason,
      // Additive display fields for the GET /api/risk lossStreak detail.
      strategy: r.strategy,
      isWin: netPnl > 0,
    };
  });
}
// History window presets for GET /api/trades (range=24h|7d|30d|all).
const HISTORY_RANGE_MS = { '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 };

export function historyRangeMs(range) {
  return HISTORY_RANGE_MS[String(range || 'all').toLowerCase()] ?? null;
}

// Paginated closed-trade history (newest first) for the Trade History table.
// result = all | wins | losses (round-trip NET decides win/loss, same rule as
// the 3-loss guard), range = 24h | 7d | 30d | all, optional symbol/strategy.
// Paper-only read path - no writes here. `total` reuses the same WHERE clause.
export function listClosedTrades({ limit = 50, offset = 0, result = 'all', range = 'all', symbol = null, strategy = null, now = Date.now() } = {}) {
  const where = ["p.status = 'CLOSED'"];
  const params = [];
  const rangeMs = historyRangeMs(range);
  if (rangeMs) {
    where.push('p.closed_at >= ?');
    params.push(now - rangeMs);
  }
  if (symbol) {
    where.push('p.symbol = ?');
    params.push(String(symbol).toUpperCase());
  }
  if (strategy) {
    where.push('p.strategy = ?');
    params.push(String(strategy));
  }
  if (result === 'wins') where.push('(COALESCE(p.pnl, 0) + COALESCE(p.realized_pnl, 0)) > 0');
  else if (result === 'losses') where.push('(COALESCE(p.pnl, 0) + COALESCE(p.realized_pnl, 0)) <= 0');
  const clause = `WHERE ${where.join(' AND ')}`;
  const safeLimit = Math.max(1, Math.min(500, Math.round(Number(limit) || 50)));
  const safeOffset = Math.max(0, Math.round(Number(offset) || 0));
  const rows = query(`${ROUND_TRIP_SELECT} ${clause} ORDER BY p.closed_at DESC, p.id DESC LIMIT ? OFFSET ?`, [...params, safeLimit, safeOffset]);
  const total = Number(queryOne(`SELECT COUNT(*) AS c FROM paper_positions p ${clause}`, params)?.c ?? 0);
  const trades = rows.map((r) => {
    const { realizedPnl, netPnl, pnlPct } = roundTripNet(r);
    return {
      id: r.id,
      symbol: r.symbol,
      side: r.side,
      strategy: r.strategy,
      source: r.source,
      qty: r.qty,
      initialQty: r.initial_qty ?? r.qty,
      entryPrice: r.entry_price,
      exitPrice: r.exit_price,
      openedAt: r.opened_at,
      closedAt: r.closed_at,
      holdMinutes: r.opened_at && r.closed_at ? Math.max(1, Math.round((r.closed_at - r.opened_at) / 60_000)) : null,
      pnlUsd: netPnl, // round-trip NET (pnl + realized_pnl)
      pnlPct, // NET / cost basis
      rowPnlUsd: Number(r.pnl ?? 0), // row-level, parity with the /api/paper account summary
      realizedPnlUsd: realizedPnl,
      exitReason: r.exit_reason,
      isWin: netPnl > 0,
      tpStage: r.tp_stage ?? 0,
    };
  });
  return { trades, count: trades.length, total, offset: safeOffset, limit: safeLimit };
}

// Aggregate result for the filtered set (the result= filter is intentionally
// ignored so the summary stays meaningful while viewing wins or losses).
export function closedTradeStats({ range = 'all', symbol = null, strategy = null, now = Date.now() } = {}) {
  const where = ["p.status = 'CLOSED'"];
  const params = [];
  const rangeMs = historyRangeMs(range);
  if (rangeMs) {
    where.push('p.closed_at >= ?');
    params.push(now - rangeMs);
  }
  if (symbol) {
    where.push('p.symbol = ?');
    params.push(String(symbol).toUpperCase());
  }
  if (strategy) {
    where.push('p.strategy = ?');
    params.push(String(strategy));
  }
  const net = '(COALESCE(p.pnl, 0) + COALESCE(p.realized_pnl, 0))';
  const row = queryOne(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN ${net} > 0 THEN 1 ELSE 0 END) AS wins,
            SUM(CASE WHEN ${net} <= 0 THEN 1 ELSE 0 END) AS losses,
            SUM(CASE WHEN ${net} > 0 THEN ${net} ELSE 0 END) AS grossWin,
            SUM(CASE WHEN ${net} <= 0 THEN -${net} ELSE 0 END) AS grossLoss,
            SUM(${net}) AS netPnl
       FROM paper_positions p WHERE ${where.join(' AND ')}`,
    params
  );
  const wins = Number(row?.wins ?? 0);
  const losses = Number(row?.losses ?? 0);
  const total = Number(row?.total ?? 0);
  return {
    total,
    wins,
    losses,
    winRate: total > 0 ? (wins / total) * 100 : 0,
    netPnlUsd: Number(row?.netPnl ?? 0),
    grossWinUsd: Number(row?.grossWin ?? 0),
    grossLossUsd: Number(row?.grossLoss ?? 0),
  };
}

export function recordEquity(prices, ts = Date.now()) {
  const acct = ensureAccount();
  const { cash, positionsValue, equity } = computeEquity(prices, acct);
  const prevPeak = queryOne('SELECT MAX(equity) AS peak FROM equity_history');
  const peak = Math.max(equity, prevPeak?.peak ?? equity, acct.starting_balance);
  const drawdownPct = peak > 0 ? (equity / peak - 1) * 100 : 0;
  const openCount = queryOne("SELECT COUNT(*) AS c FROM paper_positions WHERE status = 'OPEN'").c;
  execute(
    'INSERT INTO equity_history (ts, equity, cash, positions_value, open_positions, drawdown_pct) VALUES (?, ?, ?, ?, ?, ?)',
    [ts, equity, cash, positionsValue, openCount, drawdownPct]
  );
  execute('DELETE FROM equity_history WHERE id NOT IN (SELECT id FROM equity_history ORDER BY id DESC LIMIT ?)', [KEEP_EQUITY_POINTS]);
  return { ts, equity, cash, positionsValue, openPositions: openCount, drawdownPct };
}

export function getEquityCurve(limit = 240) {
  return query('SELECT ts, equity, drawdown_pct FROM equity_history ORDER BY id DESC LIMIT ?', [limit])
    .reverse()
    .map((r) => ({ ts: r.ts, equity: r.equity, drawdownPct: r.drawdown_pct }));
}

export function getOrders(limit = 100) {
  return query('SELECT * FROM paper_orders ORDER BY id DESC LIMIT ?', [limit]).map(mapOrder);
}

export function getClosedTrades(limit = 100) {
  return query("SELECT * FROM paper_positions WHERE status = 'CLOSED' ORDER BY closed_at DESC LIMIT ?", [limit]).map(mapPosition);
}

export function resetAccount({ balance } = {}) {
  const starting = Number(balance) > 0 ? Number(balance) : config.paper.startingBalance;
  const now = Date.now();
  transaction(() => {
    execute('DELETE FROM paper_positions');
    execute('DELETE FROM paper_orders');
    execute('DELETE FROM equity_history');
    execute('UPDATE paper_account SET starting_balance = ?, cash = ?, realized_pnl = 0, updated_at = ? WHERE id = 1', [starting, starting, now]);
    setSetting('day', { key: new Date().toISOString().slice(0, 10), startEquity: starting });
    setSetting('week', { key: isoWeekKey(now), startEquity: starting });
    setSetting('cooldowns', {});
  });
  logEvent({ level: 'warn', category: 'trade', message: `Paper account reset to $${starting.toLocaleString('en-US')}` });
  return getAccountSummary({});
}

export function getAccountSummary(prices = {}) {
  const acct = ensureAccount();
  const open = getOpenPositions(prices);
  const positionsValue = open.reduce((sum, p) => sum + p.marketValue, 0);
  const openPnl = open.reduce((sum, p) => sum + p.unrealizedPnl, 0);
  const equity = acct.cash + positionsValue;
  const closed = query("SELECT pnl, pnl_pct FROM paper_positions WHERE status = 'CLOSED'");
  let wins = 0;
  let losses = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let sumPct = 0;
  let best = 0;
  let worst = 0;
  for (const c of closed) {
    const pct = c.pnl_pct ?? 0;
    sumPct += pct;
    if (pct > best) best = pct;
    if (pct < worst) worst = pct;
    if ((c.pnl ?? 0) > 0) {
      wins += 1;
      grossWin += c.pnl;
    } else {
      losses += 1;
      grossLoss += Math.abs(c.pnl ?? 0);
    }
  }
  const peakRow = queryOne('SELECT MAX(equity) AS peak FROM equity_history');
  const ddRow = queryOne('SELECT MIN(drawdown_pct) AS dd FROM equity_history');
  const peak = Math.max(equity, peakRow?.peak ?? equity, acct.starting_balance);
  const liveDd = peak > 0 ? (equity / peak - 1) * 100 : 0;
  const maxDrawdownPct = Math.min(ddRow?.dd ?? 0, liveDd);
  const day = ensureDayState(equity);
  return {
    startingBalance: acct.starting_balance,
    cash: acct.cash,
    positionsValue,
    equity,
    openPnl,
    realizedPnl: acct.realized_pnl,
    totalReturnPct: acct.starting_balance > 0 ? (equity / acct.starting_balance - 1) * 100 : 0,
    totalTrades: closed.length,
    openPositions: open.length,
    winRate: closed.length ? (wins / closed.length) * 100 : 0,
    wins,
    losses,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99 : 0,
    avgTradePct: closed.length ? sumPct / closed.length : 0,
    bestTradePct: best,
    worstTradePct: worst,
    maxDrawdownPct,
    dayStartEquity: day.startEquity,
    dayPnlPct: day.startEquity > 0 ? (equity / day.startEquity - 1) * 100 : 0,
  };
}

export function mapPosition(row) {
  const meta = parseMeta(row.meta);
  const ladder = Array.isArray(meta.ladder) ? meta.ladder : [];
  const entry = row.entry_price;
  return {
    id: row.id,
    symbol: row.symbol,
    side: row.side,
    qty: row.qty,
    initialQty: row.initial_qty ?? row.qty,
    entryPrice: row.entry_price,
    stopLoss: row.stop_loss,
    takeProfit: row.take_profit,
    peakPrice: row.peak_price,
    strategy: row.strategy,
    confidence: row.confidence,
    status: row.status,
    openedAt: row.opened_at,
    closedAt: row.closed_at,
    exitPrice: row.exit_price,
    exitReason: row.exit_reason,
    pnl: row.pnl,
    pnlPct: row.pnl_pct,
    realizedPnl: row.realized_pnl ?? 0,
    entryFee: row.entry_fee,
    exitFee: row.exit_fee,
    source: row.source,
    tpStage: row.tp_stage ?? 0,
    trailActive: Boolean(row.trail_active),
    trailPct: Number(meta.trailPct ?? 0),
    desk: meta.desk ?? null,
    ladder: ladder.map((l, i) => ({
      stage: i + 1,
      pct: Number(l.pct),
      qtyPct: Number(l.qtyPct ?? 0),
      price: entry * (1 + Number(l.pct) / 100),
      hit: (row.tp_stage ?? 0) >= i + 1,
    })),
  };
}

export function mapOrder(row) {
  return {
    id: row.id,
    ts: row.ts,
    symbol: row.symbol,
    side: row.side,
    orderType: row.order_type,
    qty: row.qty,
    price: row.price,
    notional: row.notional,
    fee: row.fee,
    slippage: row.slippage,
    positionId: row.position_id,
    status: row.status,
    source: row.source,
    note: row.note,
  };
}


