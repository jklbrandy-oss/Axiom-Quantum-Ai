// Backtest routes: run the strategy stack over simulated history.
import { Router } from 'express';
import { runBacktest, getBacktests, getBacktest } from '../services/backtester.js';
import { logEvent } from '../core/activity.js';
import { wrap, num, int, httpError } from './helpers.js';

const router = Router();

router.post(
  '/backtest',
  wrap((req, res) => {
    const body = req.body || {};
    const options = {
      symbol: body.symbol || 'SOL',
      bars: num(body.bars, 480),
      startingCapital: num(body.startingCapital, 10000),
      buyThreshold: num(body.buyThreshold, undefined),
      sellThreshold: num(body.sellThreshold, undefined),
      minConfidence: num(body.minConfidence, undefined),
      autoTradeMinConfidence: num(body.autoTradeMinConfidence, undefined),
      strategies: Array.isArray(body.strategies) ? body.strategies : undefined,
      includeWhaleProxy: body.includeWhaleProxy !== false,
      persist: body.persist !== false,
    };
    const result = runBacktest(options);
    logEvent({
      level: 'info',
      category: 'backtest',
      message: `Backtest ${result.symbol} ${result.bars} bars: ${result.totalReturnPct}% return, ${result.totalTrades} trades, PF ${result.profitFactor}`,
      meta: {
        id: result.id,
        symbol: result.symbol,
        totalReturnPct: result.totalReturnPct,
        totalTrades: result.totalTrades,
        profitFactor: result.profitFactor,
      },
    });
    res.json({ backtest: result });
  })
);

router.get(
  '/backtests',
  wrap((req, res) => {
    res.json({ backtests: getBacktests(int(req.query.limit, 20, 1, 100)) });
  })
);

router.get(
  '/backtests/:id',
  wrap((req, res) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) throw httpError(400, 'Invalid backtest id', 'INVALID_ID');
    const backtest = getBacktest(id);
    if (!backtest) throw httpError(404, 'Backtest not found', 'NOT_FOUND');
    res.json({ backtest });
  })
);

export default router;
