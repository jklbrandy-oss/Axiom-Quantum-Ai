// Whale tracking routes: wallet roster, net flows and simulated activity.
// SIMULATED DISPLAY ONLY: the tracked-wallet ledger and its flows are modelled
// and never used in any trade decision (decision-grade flow is UNKNOWN).
import { Router } from 'express';
import { getWhaleSummary, getWallets, getAllFlows, getWhaleActivity } from '../services/whaleTracker.js';
import { wrap, int } from './helpers.js';

const router = Router();

router.get(
  '/whales',
  wrap((req, res) => {
    const limit = int(req.query.limit, 60, 1, 200);
    res.json({
      summary: getWhaleSummary(),
      wallets: getWallets(),
      flows: getAllFlows(),
      activity: getWhaleActivity(limit),
      dataSource: 'simulated',
      simulated: true,
      usedInDecisions: false,
      note: 'Simulated whale activity for display only - never used in any trade decision',
      ts: Date.now(),
    });
  })
);

router.get(
  '/whales/flows',
  wrap((req, res) => {
    res.json({ flows: getAllFlows(), ts: Date.now() });
  })
);

router.get(
  '/whales/activity',
  wrap((req, res) => {
    res.json({ activity: getWhaleActivity(int(req.query.limit, 50, 1, 200)), ts: Date.now() });
  })
);

export default router;
