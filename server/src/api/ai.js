// AI analyst routes: provider status, verdict audit log and on-demand review.
// Read/observe only - nothing here can place, size or modify a trade, and the
// platform stays paper-only.
import { Router } from 'express';
import { getProvider, getEngineRegime } from '../services/tradingEngine.js';
import { getScans } from '../services/tokenScanner.js';
import { computeSnapshot } from '../services/snapshot.js';
import { evaluateSignal } from '../services/strategyEngine.js';
import { getStrategyConfigs } from '../services/registry.js';
import { getEngineConfig, getAiSettings } from '../services/settings.js';
import { getFlow } from '../services/whaleTracker.js';
import { getOpenPositionRows } from '../services/paperTrading.js';
import { describeIntelligence } from '../services/aiIntelligence.js';
import { getAnalystStatus, listAiDecisions, reviewSignalNow } from '../services/aiAnalyst.js';
import { listAiProviders } from '../services/aiProviders.js';
import { brainStatus } from '../services/tradeBrain.js';
import { logEvent } from '../core/activity.js';
import { wrap, requireSymbol, int, httpError } from './helpers.js';

const router = Router();

router.get(
  '/ai/status',
  wrap((req, res) => {
    res.json({
      intelligence: describeIntelligence(),
      analyst: getAnalystStatus(),
      tradeAnalysis: brainStatus(),
      providers: listAiProviders(),
      selected: getAiSettings(),
      paperOnly: true,
      ts: Date.now(),
    });
  })
);

router.get(
  '/ai/decisions',
  wrap((req, res) => {
    const limit = int(req.query.limit, 50, 1, 200);
    const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase() : null;
    res.json({ decisions: listAiDecisions(limit, symbol), ts: Date.now() });
  })
);

// On-demand DeepSeek review of one symbol with the CURRENT engine signal.
// Triggers exactly one LLM call (subject to the per-minute budget) and saves
// the verdict to ai_decisions. It never opens, closes or resizes a position.
router.post(
  '/ai/analyze',
  wrap(async (req, res) => {
    const provider = getProvider();
    const { symbol } = requireSymbol(provider, req.body?.symbol ?? req.query.symbol);
    const candles = provider.getCandles(symbol, 300);
    const snapshot = computeSnapshot(candles);
    if (!snapshot) throw httpError(422, `No candle history for ${symbol} yet`, 'NO_HISTORY');
    const scan = getScans().find((s) => s.symbol === symbol) ?? null;
    const flow = getFlow(symbol);
    const regime = getEngineRegime();
    const engineCfg = getEngineConfig();
    const thresholds = {
      buy: engineCfg.buyThreshold,
      sell: engineCfg.sellThreshold,
      minConfidence: engineCfg.minConfidence,
      autoTradeMinConfidence: engineCfg.autoTradeMinConfidence,
    };
    const position = getOpenPositionRows().find((r) => r.symbol === symbol) ?? null;
    const hasPosition = Boolean(position);
    const signal = evaluateSignal({ configs: getStrategyConfigs(), snapshot, flow, regime, thresholds, hasPosition });

    const result = await reviewSignalNow({ symbol, scan, snapshot, flow, signal, regime, thresholds, hasPosition, position });
    logEvent({
      level: result.ok ? 'info' : 'warn',
      category: 'ai',
      message: result.ok
        ? `DeepSeek reviewed ${symbol}: ${result.verdict.decision} @ ${result.verdict.confidence}%`
        : `DeepSeek review of ${symbol} skipped: ${result.code}`,
      meta: { symbol, ok: result.ok, code: result.code ?? null },
    });
    res.json({
      ...result,
      symbol,
      engine: { decision: signal.decision, confidence: signal.confidence, score: signal.score, reasons: signal.reasons.slice(0, 3) },
      paperOnly: true,
      ts: Date.now(),
    });
  })
);

export default router;
