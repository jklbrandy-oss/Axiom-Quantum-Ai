// AI agent gateway (foundation stub). Exposes a manifest of safe actions so an
// external LLM/agent runtime can inspect context and trigger whitelisted,
// audited operations. Nothing here can enable live trading.
import { Router } from 'express';
import { config } from '../config/index.js';
import { execute, query } from '../db/index.js';
import { logEvent } from '../core/activity.js';
import { getProvider, getEngineStatus, getEngineRegime, runTick } from '../services/tradingEngine.js';
import { getScans } from '../services/tokenScanner.js';
import { getLatestBySymbol, getSignalStats } from '../services/signalStore.js';
import { getAccountSummary } from '../services/paperTrading.js';
import { getInsights, describeIntelligence } from '../services/aiIntelligence.js';
import { getWhaleSummary } from '../services/whaleTracker.js';
import { runBacktest } from '../services/backtester.js';
import { getRiskConfig } from '../services/settings.js';
import { wrap, num, httpError } from './helpers.js';

const router = Router();

const ACTIONS = {
  'engine.tick': {
    description: 'Advance the simulated market by one tick and run scan -> signals -> paper execution.',
    params: {},
    handler: () => {
      const result = runTick();
      if (!result) throw httpError(409, 'A tick is already in progress', 'TICK_BUSY');
      return {
        tick: getEngineStatus().tickCount,
        actions: (result.actions ?? []).length,
        signals: (result.decisions ?? []).length,
      };
    },
  },
  'backtest.run': {
    description: 'Run the strategy stack over simulated history for one symbol.',
    params: { symbol: 'string (default SOL)', bars: 'number 120-2000 (default 480)' },
    handler: (params) => {
      const result = runBacktest({
        symbol: String(params?.symbol || 'SOL').toUpperCase(),
        bars: num(params?.bars, 480),
        persist: true,
      });
      return {
        id: result.id,
        symbol: result.symbol,
        totalReturnPct: result.totalReturnPct,
        maxDrawdownPct: result.maxDrawdownPct,
        winRate: result.winRate,
        profitFactor: result.profitFactor,
        totalTrades: result.totalTrades,
      };
    },
  },
};

router.get(
  '/agent/manifest',
  wrap((req, res) => {
    res.json({
      name: 'AXIOM QUANTUM AI Agent Gateway',
      version: config.version,
      description: 'Audited action gateway for autonomous agents operating the paper-trading platform.',
      paperOnly: true,
      liveTradingSupported: false,
      policy: {
        tradingMode: 'paper',
        liveOrders: false,
        requireAudit: true,
        note: 'Every action is written to agent_audit with actor, params and result. No action can withdraw funds, touch API keys or place live orders.',
      },
      actions: Object.entries(ACTIONS).map(([id, def]) => ({ id, description: def.description, params: def.params })),
      endpoints: [
        { method: 'GET', path: '/api/agent/manifest', description: 'This manifest.' },
        { method: 'GET', path: '/api/agent/context', description: 'Compact machine-readable snapshot of market, regime, signals, account and insights.' },
        { method: 'POST', path: '/api/agent/act', description: 'Run a whitelisted action. Body: { action, params, actor }.' },
        { method: 'GET', path: '/api/overview', description: 'Full dashboard payload.' },
        { method: 'GET', path: '/api/trades', description: 'Closed paper trade history (round trips, newest first). Query: limit=50&offset=0&result=all|wins|losses&range=24h|7d|30d|all&symbol=&strategy=.' },
        { method: 'GET', path: '/api/ai/status', description: 'Effective AI intelligence provider (deepseek | heuristic), analyst counters and budget.' },
        { method: 'GET', path: '/api/ai/decisions', description: 'DeepSeek analyst verdict audit log. Query: limit=50&symbol=.' },
        { method: 'POST', path: '/api/ai/analyze', description: 'On-demand DeepSeek review of one symbol with the current engine signal. Read-only: never opens, closes or sizes a position.' },
      ],
      events: { stream: '/api/stream', types: ['tick', 'trade', 'signal', 'insight', 'event'] },
    });
  })
);

router.get(
  '/agent/context',
  wrap((req, res) => {
    const provider = getProvider();
    const prices = provider.getPrices();
    res.json({
      ts: Date.now(),
      paperOnly: true,
      engine: getEngineStatus(),
      intelligence: describeIntelligence(),
      regime: getEngineRegime(),
      market: provider.getMarketSummary(),
      tickers: provider.getTickers().map((t) => ({ symbol: t.symbol, price: t.price, change24hPct: t.change24h })),
      scans: getScans().slice(0, 14).map((s) => ({
        symbol: s.symbol,
        status: s.status,
        quantScore: s.quantScore,
        riskLevel: s.riskLevel,
        trend: s.trend,
        rsi: s.rsi,
      })),
      signals: { latest: getLatestBySymbol(), stats: getSignalStats(24) },
      account: getAccountSummary(prices),
      risk: getRiskConfig(),
      insights: getInsights(5),
      whales: getWhaleSummary(),
    });
  })
);

router.post(
  '/agent/act',
  wrap((req, res) => {
    const actionId = String(req.body?.action || '');
    const def = ACTIONS[actionId];
    if (!def) throw httpError(400, `Unknown action "${actionId}". Allowed: ${Object.keys(ACTIONS).join(', ')}`, 'UNKNOWN_ACTION');
    const actor = String(req.body?.actor || 'agent').slice(0, 64);
    const params = req.body?.params && typeof req.body.params === 'object' ? req.body.params : {};
    let result;
    try {
      result = def.handler(params);
    } catch (error) {
      execute('INSERT INTO agent_audit (ts, action, actor, params, result) VALUES (?, ?, ?, ?, ?)', [
        Date.now(),
        actionId,
        actor,
        JSON.stringify(params),
        JSON.stringify({ error: error.message }),
      ]);
      throw error;
    }
    execute('INSERT INTO agent_audit (ts, action, actor, params, result) VALUES (?, ?, ?, ?, ?)', [
      Date.now(),
      actionId,
      actor,
      JSON.stringify(params),
      JSON.stringify(result),
    ]);
    logEvent({ level: 'info', category: 'agent', message: `Agent action ${actionId} by ${actor}`, meta: { action: actionId, actor } });
    res.json({ ok: true, action: actionId, actor, result });
  })
);

router.get(
  '/agent/audit',
  wrap((req, res) => {
    const rows = query('SELECT * FROM agent_audit ORDER BY id DESC LIMIT 50').map((r) => ({
      ...r,
      params: safeParse(r.params),
      result: safeParse(r.result),
    }));
    res.json({ audit: rows });
  })
);

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

export default router;
