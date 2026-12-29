// Risk configuration and exposure routes.
import { Router } from 'express';
import { getProvider } from '../services/tradingEngine.js';
import { getRiskConfig, getSetting, updateSettings } from '../services/settings.js';
import * as paper from '../services/paperTrading.js';
import { riskSnapshot, canOpenPosition, lossStreakState } from '../services/riskManager.js';
import { getFeedGateShadow } from '../services/feedQuality.js';
import { logEvent } from '../core/activity.js';
import { wrap } from './helpers.js';

const router = Router();

function buildRiskView() {
  const provider = getProvider();
  const prices = provider.getPrices();
  const account = paper.getAccountSummary(prices);
  const config = getRiskConfig();
  const openRows = paper.getOpenPositionRows();
  const openPositions = paper.getOpenPositions(prices);
  const day = paper.ensureDayState(account.equity);
  const cooldowns = getSetting('cooldowns', {});
  const week = paper.ensureWeekState(account.equity);
  const now = Date.now();
  const recentClosed = paper.getRecentClosedTrades(6);
  // Round trips closed since UTC midnight - the exact number the daily cap
  // (risk.maxTradesPerDay) is measured against, also exposed for the UI meter.
  const tradesToday = paper.getTradesToday(now);
  const guard = canOpenPosition({
    openPositions: openRows,
    equity: account.equity,
    dayStartEquity: day.startEquity,
    config,
    symbol: '__probe__',
    cooldowns,
    tradesToday,
    weekStartEquity: week.startEquity,
    recentClosed,
    now,
  });
  // Same slice the guard above judged: the exact trades behind a loss-streak block.
  const streak = lossStreakState({ recentClosed, config, now });
  const dayLossPct = day.startEquity > 0 ? ((account.equity - day.startEquity) / day.startEquity) * 100 : 0;
  return {
    config,
    snapshot: {
      ...riskSnapshot({ openPositions: openRows, equity: account.equity, config }),
      equity: account.equity,
      cash: account.cash,
      openPnl: account.openPnl,
      unrealizedPnlPct: account.positionsValue > 0 ? (account.openPnl / account.positionsValue) * 100 : 0,
      maxDrawdownPct: account.maxDrawdownPct,
    },
    day: {
      key: day.key,
      startEquity: day.startEquity,
      pnlPct: dayLossPct,
      lossLimitPct: -Math.abs(config.maxDailyLossPct),
      remainingPct: -(dayLossPct + Math.abs(config.maxDailyLossPct)),
    },
    exposure: openPositions.map((p) => ({
      id: p.id,
      symbol: p.symbol,
      marketValue: p.marketValue,
      unrealizedPnl: p.unrealizedPnl,
      stopLoss: p.stopLoss,
      takeProfit: p.takeProfit,
      weightPct: account.equity > 0 ? (p.marketValue / account.equity) * 100 : 0,
    })),
    cooldowns,
    tradesToday, // closed round trips since UTC midnight (usage vs config.maxTradesPerDay)
    feedGateShadow: getFeedGateShadow(), // 24h feed-gate observation window (shadow mode)
    // Loss-streak cooldown detail (display only; the guard itself lives in riskManager).
    lossStreak: {
      active: streak.active,
      count: streak.count,
      windowMinutes: streak.windowMinutes,
      expiresAt: streak.expiresAt,
      remainingMs: streak.remainingMs,
      remainingMinutes: streak.remainingMinutes,
      trades: streak.trades.map((t) => ({
        id: t.id,
        symbol: t.symbol,
        strategy: t.strategy ?? null,
        closedAt: t.closed_at,
        pnlUsd: t.pnl,
        pnlPct: t.pnlPct,
        exitReason: t.exitReason,
        isWin: Boolean(t.isWin),
      })),
    },
    entryBlockedReasons: guard.reasons.filter((r) => !r.includes('__probe__')),
    ts: Date.now(),
  };
}

router.get(
  '/risk',
  wrap((req, res) => {
    res.json(buildRiskView());
  })
);

router.patch(
  '/risk',
  wrap((req, res) => {
    updateSettings({ risk: req.body || {} });
    logEvent({ level: 'info', category: 'config', message: 'Risk parameters updated', meta: req.body || {} });
    res.json(buildRiskView());
  })
);

export default router;
