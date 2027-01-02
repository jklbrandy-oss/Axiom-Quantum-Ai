// New-listing desk API: ~4h entry-band pipeline (3h55m-4h05m), smart-money
// tracker, social monitor, the on-chain risk gate for migrated coins and the
// DeepSeek approval feed. Paper-only throughout.
import { Router } from 'express';
import { getProvider } from '../services/tradingEngine.js';
import { getDeskState, getDeskListing, reviewListingNow, readDeskConfigs, riskPillSummary, entryBand } from '../services/newListingDesk.js';
import { onChainRules } from '../services/onChainRisk.js';
import { getListingCatalog } from '../data/newListings.js';
import { getSmartMoneyBoard, getSmartMoneyCohortSummary } from '../services/smartMoney.js';
import { getSocialBoard, scanSocialAlerts } from '../services/socialMonitor.js';
import { listApprovals, getApprovalStats, getDeepSeekStatus } from '../services/deepSeek.js';
import { getHoneypotConfig } from '../services/settings.js';
import { addManualListings, manualListingState, removeManualListingByMint } from '../services/manualListings.js';
import { logEvent } from '../core/activity.js';
import { eventBus } from '../core/eventBus.js';
import { wrap, int, httpError } from './helpers.js';

const router = Router();

router.get(
  '/new-listings',
  wrap((req, res) => {
    res.json(getDeskState({ provider: getProvider() }));
  })
);

// ---------------------------------------------------------------------------
// Migrated coins pasted from Axiom.trade's "Migrated" column
// ---------------------------------------------------------------------------
// Axiom.trade exposes no usable migration API from this host (api.axiom.trade:
// HTTP 425 on every path, with or without our token; axiom.trade/pulse: 403 for
// non-browser clients), so the mint list is POSTed here - by the operator, or by
// the optional operator-side tools/axiom-bridge - and AXIOM resolves each mint
// with DexScreener (mint -> pair) + Solana RPC. Nothing is simulated and there is
// NO approval step: the on-chain risk gate (FAIL / UNKNOWN = skip) and the
// DeepSeek review decide, exactly like every other listing. Mints that do not
// resolve yet are queued (`pending`) and retried by the desk tick.
// Registered BEFORE /new-listings/:symbol so "manual" is not read as a ticker.
router.get(
  '/new-listings/manual',
  wrap((req, res) => {
    res.json(manualListingState());
  })
);

router.post(
  '/new-listings/manual',
  wrap(async (req, res) => {
    const raw = req.body?.text ?? req.body?.mints ?? '';
    const text = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.join('\n') : '';
    if (!text.trim()) throw httpError(400, 'Paste at least one Solana mint address as { "text": "..." }', 'EMPTY_MINT_LIST');
    if (text.length > 20_000) throw httpError(400, 'Mint list too large (max 20,000 characters)', 'MINT_LIST_TOO_LARGE');
    const out = await addManualListings({ text, provider: getProvider() });
    res.json({ ...out, ts: Date.now(), paperOnly: true });
  })
);

router.delete(
  '/new-listings/manual/:mint',
  wrap((req, res) => {
    const out = removeManualListingByMint({ mint: String(req.params.mint || ''), provider: getProvider() });
    if (!out) throw httpError(404, `Unknown pasted mint "${req.params.mint}"`, 'UNKNOWN_MANUAL_MINT');
    res.json({ ...out, ts: Date.now() });
  })
);

router.get(
  '/new-listings/:symbol',
  wrap((req, res) => {
    const detail = getDeskListing(req.params.symbol, { provider: getProvider() });
    if (!detail) throw httpError(404, `Unknown new-listing symbol "${req.params.symbol}"`, 'UNKNOWN_LISTING');
    res.json(detail);
  })
);

router.post(
  '/new-listings/:symbol/review',
  wrap(async (req, res) => {
    const result = await reviewListingNow(req.params.symbol, { provider: getProvider() });
    if (!result) throw httpError(404, `Unknown new-listing symbol "${req.params.symbol}"`, 'UNKNOWN_LISTING');
    res.json(result);
  })
);

router.get(
  '/smart-money',
  wrap((req, res) => {
    const configs = readDeskConfigs();
    const listings = getListingCatalog();
    res.json({
      board: getSmartMoneyBoard({ listings, config: configs.smartMoney }),
      cohort: getSmartMoneyCohortSummary(),
      config: configs.smartMoney,
      rules: {
        skipOnNetSelling: configs.smartMoney.skipOnNetSelling,
        accumulatingBonusPct: configs.smartMoney.confidenceBonusPct,
        minNetUsd: configs.smartMoney.minNetUsd,
        minWalletsAccumulating: configs.smartMoney.minWalletsAccumulating,
        minSellPressureUsd: configs.smartMoney.minSellPressureUsd,
        active: false,
        rule: 'UNKNOWN: no verified wallet feed - the simulated ledger is display-only and never skips or boosts a trade',
      },
      dataSource: 'simulated',
      simulated: true,
      usedInDecisions: false,
      ts: Date.now(),
    });
  })
);

router.get(
  '/social',
  wrap((req, res) => {
    const configs = readDeskConfigs();
    const listings = getListingCatalog();
    const now = Date.now();
    res.json({
      board: getSocialBoard({ listings, config: configs.social, now }),
      config: configs.social,
      rules: {
        minFollowers: configs.social.minFollowers,
        minEngagementRate: configs.social.minEngagementRate,
        maxPostAgeMinutes: configs.social.maxPostAgeMinutes,
        minMentions1h: configs.social.minMentions1h,
        confidenceBonusPct: configs.social.confidenceBonusPct,
        active: false,
        rule: 'UNKNOWN: no verified social feed - mentions/velocity/sentiment are not simulated and carry no weight (bonus always 0%)',
      },
      dataSource: 'UNKNOWN',
      ts: now,
    });
  })
);

router.post(
  '/social/scan',
  wrap((req, res) => {
    const configs = readDeskConfigs();
    const listings = getListingCatalog();
    const alerts = scanSocialAlerts({ listings, config: configs.social, now: Date.now(), logEvent, eventBus });
    res.json({ alerts, scanned: listings.length, ts: Date.now() });
  })
);

router.get(
  '/approvals',
  wrap((req, res) => {
    const limit = int(req.query.limit, 25, 1, 100);
    const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase() : null;
    res.json({
      approvals: listApprovals(limit, symbol),
      stats: getApprovalStats(),
      ai: getDeepSeekStatus(),
      filters: { limit, symbol },
      safety: { paperOnly: true, liveTradingSupported: false },
    });
  })
);

router.get(
  '/desk/rules',
  wrap((req, res) => {
    const configs = readDeskConfigs();
    const catalog = getListingCatalog();
    res.json({
      honeypot: getHoneypotConfig(),
      riskPills: catalog.map((l) => {
        const pill = riskPillSummary(l);
        return { symbol: l.symbol, max: pill.max, worstKey: pill.worstKey, pills: pill.pills, skip: pill.max > Number(configs.desk.maxRiskPill) };
      }),
      windowHours: configs.desk.windowHours, // entry-band centre in hours (kept for compatibility)
      entryWindow: entryBand(configs.desk), // { centerMinutes, toleranceMinutes, minMinutes, maxMinutes, label }
      // On-chain risk engine for migrated coins (thresholds, weights, check list).
      onChain: onChainRules(),
      maxRiskPill: configs.desk.maxRiskPill,
      paperOnly: true,
      ts: Date.now(),
    });
  })
);

export default router;
