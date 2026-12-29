// Market data routes (served by the active market provider).
import { Router } from 'express';
import { getProvider } from '../services/tradingEngine.js';
import { computeSnapshot } from '../services/snapshot.js';
import { getFlow } from '../services/whaleTracker.js';
import { wrap, requireSymbol, int } from './helpers.js';

const router = Router();

router.get(
  '/market',
  wrap((req, res) => {
    const provider = getProvider();
    res.json({
      summary: provider.getMarketSummary(),
      tickers: provider.getTickers(),
      dataSource: provider.dataSource ?? 'simulated',
      marketData: typeof provider.getStatus === 'function' ? provider.getStatus() : null,
      ts: Date.now(),
    });
  })
);

router.get(
  '/market/:symbol',
  wrap((req, res) => {
    const provider = getProvider();
    const { symbol } = requireSymbol(provider, req.params.symbol);
    const ticker = provider.getTicker(symbol);
    const snapshot = computeSnapshot(provider.getCandles(symbol, 300));
    res.json({ ticker, snapshot, flow: getFlow(symbol) });
  })
);

router.get(
  '/market/:symbol/candles',
  wrap((req, res) => {
    const provider = getProvider();
    const { symbol } = requireSymbol(provider, req.params.symbol);
    const limit = int(req.query.limit, 200, 30, 720);
    const candles = provider.getCandles(symbol, limit).map((b) => ({
      ts: b.ts,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      volume: b.volume,
    }));
    res.json({ symbol, intervalMs: 5 * 60 * 1000, candles, snapshot: computeSnapshot(provider.getCandles(symbol, 300)) });
  })
);

export default router;
