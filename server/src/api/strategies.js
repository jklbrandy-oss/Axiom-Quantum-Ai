// Strategy configuration routes.
import { Router } from 'express';
import { getStrategyConfigs, updateStrategy } from '../services/registry.js';
import { logEvent } from '../core/activity.js';
import { wrap } from './helpers.js';

const router = Router();

router.get(
  '/strategies',
  wrap((req, res) => {
    res.json({ strategies: getStrategyConfigs() });
  })
);

router.patch(
  '/strategies/:id',
  wrap((req, res) => {
    const updated = updateStrategy(req.params.id, req.body || {});
    logEvent({
      level: 'info',
      category: 'config',
      message: `Strategy ${updated.id} updated (enabled=${updated.enabled}, weight=${updated.weight})`,
      meta: { id: updated.id, weight: updated.weight, enabled: updated.enabled, params: updated.params },
    });
    res.json({ strategy: updated, strategies: getStrategyConfigs() });
  })
);

export default router;
