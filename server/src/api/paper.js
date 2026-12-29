// Paper trading routes. All orders here are simulated - there is no path to a
// live exchange in this codebase (see config.trading.paperOnly).
import { Router } from 'express';
import * as paper from '../services/paperTrading.js';
import { getProvider } from '../services/tradingEngine.js';
import { getRiskConfig, getSetting } from '../services/settings.js';
import { computeSnapshot } from '../services/snapshot.js';
import { canOpenPosition } from '../services/riskManager.js';
import { wrap, requireSymbol, num, int, httpError } from './helpers.js';

const router = Router();

router.get(
  '/paper',
  wrap((req, res) => {
    const provider = getProvider();
    const prices = provider.getPrices();
    res.json({
      account: paper.getAccountSummary(prices),
      positions: paper.getOpenPositions(prices),
      orders: paper.getOrders(80),
      closedTrades: paper.getClosedTrades(80),
      equityCurve: paper.getEquityCurve(240),
      cooldowns: getSetting('cooldowns', {}),
      riskConfig: getRiskConfig(),
      ts: Date.now(),
    });
  })
);

// Closed-trade history for the Trade History table (newest first, paginated).
// Read-only view over paper_positions - no live venue is involved.
// Query: limit=50&offset=0&result=all|wins|losses&range=24h|7d|30d|all&symbol=&strategy=
router.get(
  '/trades',
  wrap((req, res) => {
    const range = String(req.query.range || 'all').toLowerCase();
    if (range !== 'all' && !paper.historyRangeMs(range)) {
      throw httpError(400, 'range must be one of: 24h, 7d, 30d, all', 'INVALID_RANGE');
    }
    const result = String(req.query.result || 'all').toLowerCase();
    if (result !== 'all' && result !== 'wins' && result !== 'losses') {
      throw httpError(400, 'result must be one of: all, wins, losses', 'INVALID_RESULT');
    }
    const limit = int(req.query.limit, 50, 1, 500);
    const offset = int(req.query.offset, 0, 0, 100000);
    const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase().slice(0, 32) : null;
    const strategy = req.query.strategy ? String(req.query.strategy).slice(0, 64) : null;
    const page = paper.listClosedTrades({ limit, offset, result, range, symbol, strategy });
    res.json({
      ...page,
      filters: { result, range, symbol, strategy },
      stats: paper.closedTradeStats({ range, symbol, strategy }),
      ts: Date.now(),
    });
  })
);

// Manual market order: BUY opens a risk-sized paper long, SELL exits the symbol.
router.post(
  '/paper/order',
  wrap((req, res) => {
    const provider = getProvider();
    const prices = provider.getPrices();
    const side = String(req.body?.side || '').toUpperCase();
    if (side !== 'BUY' && side !== 'SELL') throw httpError(400, 'side must be BUY or SELL', 'INVALID_SIDE');
    const { symbol } = requireSymbol(provider, req.body?.symbol);
    const price = prices[symbol];

    if (side === 'BUY') {
      if (paper.hasOpenPosition(symbol)) throw httpError(409, `A position is already open for ${symbol}`, 'POSITION_EXISTS');
      const riskConfig = getRiskConfig();
      const account = paper.getAccountSummary(prices);
      const day = paper.ensureDayState(account.equity);
      const guard = canOpenPosition({
        openPositions: paper.getOpenPositionRows(),
        equity: account.equity,
        dayStartEquity: day.startEquity,
        config: riskConfig,
        symbol,
        cooldowns: getSetting('cooldowns', {}),
      });
      if (!guard.allowed) throw httpError(409, `Blocked by risk manager: ${guard.reasons.join('; ')}`, 'RISK_BLOCKED');
      const snapshot = computeSnapshot(provider.getCandles(symbol, 300));
      const result = paper.openPosition({
        symbol,
        price,
        atr14: snapshot?.atr14 ?? null,
        prices,
        riskConfig,
        strategy: 'manual',
        confidence: 100,
        source: 'manual',
        note: req.body?.note ? String(req.body.note).slice(0, 140) : 'Manual paper order from dashboard',
      });
      if (!result.ok) throw httpError(400, result.reason, 'ORDER_REJECTED');
      return res.json({ ok: true, side, position: result.position, account: paper.getAccountSummary(prices) });
    }

    if (!paper.hasOpenPosition(symbol)) throw httpError(404, `No open position for ${symbol}`, 'NO_POSITION');
    const results = paper.closeSymbol({ symbol, price, reason: 'manual', source: 'manual' });
    const trades = results.filter((r) => r.ok).map((r) => r.trade);
    if (!trades.length) throw httpError(400, 'Close failed', 'CLOSE_FAILED');
    return res.json({ ok: true, side, trades, account: paper.getAccountSummary(prices) });
  })
);

router.post(
  '/paper/close',
  wrap((req, res) => {
    const provider = getProvider();
    const prices = provider.getPrices();
    const positionId = num(req.body?.positionId, 0);
    const position = paper.getOpenPositions(prices).find((p) => p.id === positionId);
    if (!position) throw httpError(404, 'Open position not found', 'POSITION_NOT_FOUND');
    const result = paper.closePosition({ positionId, price: position.marketPrice, reason: 'manual', source: 'manual' });
    if (!result.ok) throw httpError(400, result.reason, 'CLOSE_FAILED');
    res.json({ ok: true, trade: result.trade, account: paper.getAccountSummary(prices) });
  })
);

router.post(
  '/paper/close-all',
  wrap((req, res) => {
    const provider = getProvider();
    const prices = provider.getPrices();
    const rows = paper.getOpenPositionRows();
    const trades = [];
    for (const row of rows) {
      const result = paper.closePosition({ positionId: row.id, price: prices[row.symbol] ?? row.entry_price, reason: 'manual_close_all', source: 'manual' });
      if (result.ok) trades.push(result.trade);
    }
    res.json({ ok: true, closed: trades.length, trades, account: paper.getAccountSummary(prices) });
  })
);

router.post(
  '/paper/reset',
  wrap((req, res) => {
    const balance = num(req.body?.balance, undefined);
    const account = paper.resetAccount({ balance });
    res.json({ ok: true, account });
  })
);

export default router;
