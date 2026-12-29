// Scanner routes: ranked token scans from the quant scoring model.
import { Router } from 'express';
import { getScans } from '../services/tokenScanner.js';
import { getScannerConfig } from '../services/settings.js';
import { wrap } from './helpers.js';

const router = Router();

router.get(
  '/scanner',
  wrap((req, res) => {
    const scans = getScans();
    const counts = { qualified: 0, watch: 0, avoid: 0 };
    for (const s of scans) {
      if (s.status === 'QUALIFIED') counts.qualified += 1;
      else if (s.status === 'WATCH') counts.watch += 1;
      else counts.avoid += 1;
    }
    res.json({ scans, counts, config: getScannerConfig(), ts: Date.now() });
  })
);

router.get(
  '/scanner/config',
  wrap((req, res) => {
    res.json({ config: getScannerConfig(), riskLevels: ['LOW', 'MEDIUM', 'HIGH', 'EXTREME'] });
  })
);

export default router;
