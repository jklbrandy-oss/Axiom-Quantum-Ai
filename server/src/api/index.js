// API router: mounts every /api route module.
import { Router } from 'express';
import systemRoutes from './system.js';
import overviewRoutes from './overview.js';
import marketRoutes from './market.js';
import scannerRoutes from './scanner.js';
import signalRoutes from './signals.js';
import paperRoutes from './paper.js';
import strategyRoutes from './strategies.js';
import riskRoutes from './risk.js';
import whaleRoutes from './whales.js';
import backtestRoutes from './backtest.js';
import settingsRoutes from './settings.js';
import streamRoutes from './stream.js';
import agentRoutes from './agent.js';
import newListingRoutes from './newListings.js';
import aiRoutes from './ai.js';

const api = Router();

api.use(systemRoutes);
api.use(overviewRoutes);
api.use(marketRoutes);
api.use(scannerRoutes);
api.use(signalRoutes);
api.use(paperRoutes);
api.use(strategyRoutes);
api.use(riskRoutes);
api.use(whaleRoutes);
api.use(backtestRoutes);
api.use(settingsRoutes);
api.use(streamRoutes);
api.use(agentRoutes);
api.use(newListingRoutes);
api.use(aiRoutes);

api.use((req, res) => {
  res.status(404).json({
    error: { code: 'API_NOT_FOUND', message: `No API route for ${req.method} ${req.originalUrl}` },
  });
});

export default api;
