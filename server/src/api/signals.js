// Signal log routes + on-demand signal evaluation.
import { Router } from 'express';
import { getSignals, getLatestBySymbol, getSignalStats } from '../services/signalStore.js';
import { getProvider, getEngineRegime } from '../services/tradingEngine.js';
import { computeSnapshot } from '../services/snapshot.js';
import { evaluateSignal } from '../services/strategyEngine.js';
import { getStrategyConfigs } from '../services/registry.js';
import { getEngineConfig } from '../services/settings.js';
import { getFlow } from '../services/whaleTracker.js';
import { hasOpenPosition } from '../services/paperTrading.js';
import { wrap, requireSymbol, int } from './helpers.js';

const router = Router();

router.get(
  '/signals',
  wrap((req, res) => {
    const limit = int(req.query.limit, 60, 1, 300);
    const signals = getSignals({
      limit,
      symbol: req.query.symbol || null,
      decision: req.query.decision || null,
      acted: req.query.acted === undefined ? null : req.query.acted === 'true' || req.query.acted === '1',
    });
    res.json({ signals, stats: getSignalStats(24), ts: Date.now() });
  })
);

router.get(
  '/signals/latest',
  wrap((req, res) => {
    res.json({ signals: getLatestBySymbol(), ts: Date.now() });
  })
);

router.get(
  '/signals/stats',
  wrap((req, res) => {
    res.json({ stats: getSignalStats(int(req.query.hours, 24, 1, 168)) });
  })
);

// Evaluate a symbol through the strategy engine without placing any order.
router.post(
  '/signals/evaluate',
  wrap((req, res) => {
    const provider = getProvider();
    const { symbol } = requireSymbol(provider, req.body?.symbol ?? 'SOL');
    const bars = provider.getCandles(symbol, 300);
    const snapshot = computeSnapshot(bars);
    const flow = getFlow(symbol);
    const engineCfg = getEngineConfig();
    const thresholds = {
      buy: engineCfg.buyThreshold,
      sell: engineCfg.sellThreshold,
      minConfidence: engineCfg.minConfidence,
      autoTradeMinConfidence: engineCfg.autoTradeMinConfidence,
    };
    const signal = evaluateSignal({
      configs: getStrategyConfigs(),
      snapshot,
      flow,
      regime: getEngineRegime(),
      thresholds,
      hasPosition: hasOpenPosition(symbol),
    });
    res.json({
      symbol,
      price: snapshot?.price ?? provider.getTicker(symbol)?.price ?? null,
      flow,
      snapshot: snapshot
        ? {
            rsi14: snapshot.rsi14,
            atr14: snapshot.atr14,
            atrPct: snapshot.atrPct,
            trend: snapshot.trend,
            volumeRatio: snapshot.volumeRatio,
            macdHistogram: snapshot.macdHistogram,
            bbPercentB: snapshot.bbPercentB,
          }
        : null,
      signal,
    });
  })
);

export default router;
