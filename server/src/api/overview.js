// Aggregated dashboard payload: one request gives the whole overview screen.
import { Router } from 'express';
import { config } from '../config/index.js';
import { getProvider, getEngineStatus, getEngineRegime } from '../services/tradingEngine.js';
import { getScans } from '../services/tokenScanner.js';
import { getLatestBySymbol, getSignalStats, getSignals } from '../services/signalStore.js';
import * as paper from '../services/paperTrading.js';
import { getRiskConfig, getSettings, getEngineConfig, getScannerConfig } from '../services/settings.js';
import { riskSnapshot } from '../services/riskManager.js';
import { getWhaleSummary, getAllFlows } from '../services/whaleTracker.js';
import { getInsights, computeRegime, describeIntelligence, getInsightWriterStatus } from '../services/aiIntelligence.js';
import { getAnalystStatus, listAiDecisions } from '../services/aiAnalyst.js';
import { brainStatus } from '../services/tradeBrain.js';
import { getStrategyConfigs } from '../services/registry.js';
import { recentEvents } from '../core/activity.js';
import { wrap } from './helpers.js';

const router = Router();

router.get(
  '/overview',
  wrap((req, res) => {
    const provider = getProvider();
    const prices = provider.getPrices();
    const market = provider.getMarketSummary();
    const scans = getScans();
    const regime = getEngineRegime() ?? computeRegime({ summary: market, scans });
    const account = paper.getAccountSummary(prices);
    const positions = paper.getOpenPositions(prices);
    const riskConfig = getRiskConfig();
    const engineCfg = getEngineConfig();
    const engineStatus = getEngineStatus();
    const settings = getSettings();
    const counts = { qualified: 0, watch: 0, avoid: 0 };
    for (const s of scans) {
      if (s.status === 'QUALIFIED') counts.qualified += 1;
      else if (s.status === 'WATCH') counts.watch += 1;
      else counts.avoid += 1;
    }
    res.json({
      ts: Date.now(),
      app: {
        name: config.appName,
        version: config.version,
        paperOnly: config.trading.paperOnly,
        liveTradingSupported: config.trading.liveTradingSupported,
        dataSource: engineStatus.dataSource,
        // Feeds actually contributing (e.g. ['solana-rpc','dexscreener']).
        dataSourceSources: engineStatus.dataSourceSources,
        marketData: engineStatus.marketData,
        tickIntervalMs: config.engine.tickIntervalMs,
      },
      engine: engineStatus,
      regime,
      market,
      tickers: provider.getTickers().map((t) => ({
        symbol: t.symbol,
        price: t.price,
        change24h: t.change24h,
        volume24h: t.volume24h,
      })),
      account,
      equityCurve: paper.getEquityCurve(240),
      positions,
      orders: paper.getOrders(10),
      closedTrades: paper.getClosedTrades(8),
      scanner: { counts, top: scans.slice(0, 8) },
      signals: { latest: getLatestBySymbol(), recent: getSignals({ limit: 12 }), stats: getSignalStats(24) },
      insights: getInsights(6),
      intelligence: describeIntelligence(),
      ai: {
        insightWriter: getInsightWriterStatus(),
        analyst: getAnalystStatus(),
        // DeepSeek trade-analysis brain: brain/provider/model/degraded/
        // degradeReason/calls/successes/failures/lastError/bySurface/budget.
        tradeAnalysis: brainStatus(),
        decisions: listAiDecisions(5),
      },
      // Whales / flows are a labelled SIMULATOR (display only, never used in a
      // trade decision - decision-grade flow is UNKNOWN).
      whales: getWhaleSummary(),
      flows: getAllFlows().slice(0, 6),
      risk: {
        config: riskConfig,
        snapshot: riskSnapshot({ openPositions: paper.getOpenPositionRows(), equity: account.equity, config: riskConfig }),
        day: { startEquity: account.dayStartEquity, pnlPct: account.dayPnlPct, maxDailyLossPct: riskConfig.maxDailyLossPct },
      },
      strategies: getStrategyConfigs().map((s) => ({ id: s.id, name: s.name, enabled: s.enabled, weight: s.weight })),
      settings: {
        autoTrade: settings.autoTrade,
        thresholds: {
          buy: engineCfg.buyThreshold,
          sell: engineCfg.sellThreshold,
          minConfidence: engineCfg.minConfidence,
          autoTradeMinConfidence: engineCfg.autoTradeMinConfidence,
        },
        scanner: getScannerConfig(),
      },
      events: recentEvents(12),
    });
  })
);

export default router;
