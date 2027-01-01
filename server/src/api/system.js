// System routes: health, engine control, event log.
import { Router } from 'express';
import { config } from '../config/index.js';
import { getEngineStatus, startEngine, stopEngine, runTick } from '../services/tradingEngine.js';
import { recentEvents } from '../core/activity.js';
import { describeIntelligence } from '../services/aiIntelligence.js';
import { getAnalystStatus } from '../services/aiAnalyst.js';
import { brainStatus } from '../services/tradeBrain.js';
import { wrap, int } from './helpers.js';

const router = Router();
const startedAt = Date.now();

router.get(
  '/health',
  wrap((req, res) => {
    res.json({
      status: 'ok',
      app: config.appName,
      version: config.version,
      env: config.env,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      paperOnly: config.trading.paperOnly,
      liveTradingSupported: config.trading.liveTradingSupported,
      // true when web/dist/index.html was present at boot (frontend built).
      dashboard: { built: config.dashboard.built },
      // Where the SQLite file really lives (relative to the project). A Render
      // deploy whose persistent disk is missing reports fallback: true and is
      // running on ephemeral storage - visible here instead of silent.
      storage: { dataDir: config.storage.dataDir, fallback: config.storage.fallback },
      engine: getEngineStatus(),
      // Effective AI intelligence provider (deepseek | heuristic) + why, so a
      // deploy can be verified without opening the dashboard.
      intelligence: describeIntelligence(),
      analyst: getAnalystStatus(),
      // DeepSeek trade-analysis brain status (single AI decision layer):
      // brain/provider/model/degraded/degradeReason/calls/successes/failures/
      // lastError/lastErrorCode/lastSuccessAt/bySurface{desk,scanner}/budget.
      tradeAnalysis: brainStatus(),
      ts: Date.now(),
    });
  })
);

router.get(
  '/engine',
  wrap((req, res) => {
    res.json({ engine: getEngineStatus(), paperOnly: true, liveTradingSupported: false });
  })
);

router.post(
  '/engine/start',
  wrap((req, res) => {
    res.json({ engine: startEngine() });
  })
);

router.post(
  '/engine/stop',
  wrap((req, res) => {
    res.json({ engine: stopEngine() });
  })
);

// Manual single-step tick (useful for smoke tests and the "Step" control).
router.post(
  '/engine/tick',
  wrap((req, res) => {
    const result = runTick();
    res.json({ ok: Boolean(result), engine: getEngineStatus(), result });
  })
);

router.get(
  '/events',
  wrap((req, res) => {
    const limit = int(req.query.limit, 50, 1, 300);
    res.json({ events: recentEvents(limit) });
  })
);

export default router;
