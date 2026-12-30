// Settings and provider registry routes.
import { Router } from 'express';
import { config } from '../config/index.js';
import { getSettings, updateSettings } from '../services/settings.js';
import { getProviders } from '../services/registry.js';
import { describeIntelligence } from '../services/aiIntelligence.js';
import { getAnalystStatus } from '../services/aiAnalyst.js';
import { listAiProviders } from '../services/aiProviders.js';
import { logEvent } from '../core/activity.js';
import { wrap } from './helpers.js';

const router = Router();

const safety = () => ({
  paperOnly: config.trading.paperOnly,
  liveTradingSupported: config.trading.liveTradingSupported,
  allowLiveTrading: config.trading.allowLiveTrading,
  note: 'AXIOM QUANTUM AI is a paper-trading platform in this build. Live execution is not implemented and cannot be enabled by settings or environment variables.',
});

router.get(
  '/settings',
  wrap((req, res) => {
    res.json({
      settings: getSettings(),
      intelligence: describeIntelligence(),
      aiProviders: listAiProviders(),
      analyst: getAnalystStatus(),
      safety: safety(),
    });
  })
);

router.patch(
  '/settings',
  wrap((req, res) => {
    const patch = req.body || {};
    const result = updateSettings(patch);
    logEvent({
      level: 'info',
      category: 'config',
      message: `Settings updated: ${result.updated.join(', ') || 'no changes'}`,
      meta: { updated: result.updated },
    });
    res.json({ ...result, intelligence: describeIntelligence(), analyst: getAnalystStatus(), safety: safety() });
  })
);

router.get(
  '/providers',
  wrap((req, res) => {
    res.json({
      providers: getProviders(),
      aiProviders: listAiProviders(),
      intelligence: describeIntelligence(),
      credentialsPolicy: 'API credentials are read from environment variables by adapters and are never stored in the database or returned by the API.',
    });
  })
);

export default router;
