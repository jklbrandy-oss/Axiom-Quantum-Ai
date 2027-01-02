// New-Listing Desk: the ~4h entry-band pipeline (Option A).
// Every listing in the catalog flows through, in order:
//   1. ~4h entry band       - entries ONLY when the coin is ~4h old:
//                             [windowHours*60 - tol, windowHours*60 + tol]
//                             = 3h55m..4h05m (configurable). Younger listings
//                             are TOO_YOUNG, older ones EXPIRED - never traded.
//   2. Honeypot filters     - 8 hard-skip rules (+ young-listing guard)
//   3. Risk-pill rule       - any rug/mint/freeze/LP pill above maxRiskPill = SKIP
//   3b. On-chain risk       - migrated coins only (a resolved live DEX pair):
//                             6 blocking JSON-RPC checks (mint authority, freeze
//                             authority, Token-2022 transfer fee, top-holder
//                             concentration, liquidity depth, buy+sell impact) plus
//                             a composite riskScore <= 40; creator wallet is
//                             advisory. FAIL = ONCHAIN_SKIP, UNKNOWN =
//                             ONCHAIN_UNKNOWN_SKIP (fail-closed). Simulated
//                             listings are NOT_APPLICABLE and never skipped.
//   4. Smart-money tracker  - UNKNOWN: no verified wallet feed is connected, so
//                             the simulator is display-only (usedInDecisions:false)
//                             and there is NO smart-money skip or bonus any more
//   5. Social monitor       - UNKNOWN: no verified social feed is connected, so
//                             mentions/velocity/sentiment are null and the bonus
//                             is always 0% (nothing is simulated for decisions)
//   6. DeepSeek approval    - BUY / SELL / HOLD / NO_TRADE for gate survivors.
//                             DeepSeek is the SOLE analysis brain and the gate
//                             is FAIL-CLOSED: while it is degraded the heuristic
//                             verdict is advisory-only and no entry is opened.
// Survivors are executed PAPER-ONLY with the 1.5% / 3.0% / 4.5% take-profit
// ladder (40/35/25%) and a 1.0% trailing stop armed after TP1.
import { config } from '../config/index.js';
import { logEvent } from '../core/activity.js';
import { eventBus } from '../core/eventBus.js';
import { getListingCatalog, getListing, spawnListing, restoreSpawn } from '../data/newListings.js';
import { evaluateHoneypot, describeHoneypotRules } from './honeypot.js';
import { evaluateSocial, getSocialBoard, scanSocialAlerts } from './socialMonitor.js';
import {
  seedSmartMoneyHistory,
  isSmartMoneySeeded,
  smartMoneyTick,
  getSmartMoneySignal,
  getSmartMoneyBoard,
  getSmartMoneyCohortSummary,
} from './smartMoney.js';
import { reviewListingTrade, listApprovals, getApprovalStats, getDeepSeekStatus, markApprovalActed } from './deepSeek.js';
import { executionAllowed } from './tradeBrain.js';
import {
  getDeskConfig,
  getHoneypotConfig,
  getSocialConfig,
  getSmartMoneyConfig,
  getDeepSeekConfig,
  getRiskConfig,
  getSetting,
  setSetting,
} from './settings.js';
import { canOpenPosition, tpLadder } from './riskManager.js';
import { cachedOnChainRisk, primeOnChainRisk, onChainRules, resetOnChainRiskForTests } from './onChainRisk.js';
import { restoreManualListings, primeManualListing, removeManualListingByMint, retryPendingManualListings, pendingManualCount } from './manualListings.js';
import * as paper from './paperTrading.js';
import { feedGate, noteFeedGateShadow } from './feedQuality.js';

const KEEP_DECISIONS = 80;
// Catalog budget is SPLIT so pasted/migrated coins can never be crowded out by
// simulated launches (and vice versa): the simulated side keeps its old ceiling,
// the manual side gets a reserved allowance sized to MAX_TRACKED_MANUAL (100).
const MAX_SIMULATED_CATALOG = 34;
const MAX_MANUAL_CATALOG = 100;
const MAX_CATALOG = MAX_SIMULATED_CATALOG + MAX_MANUAL_CATALOG;
const LISTINGS_KEY = 'deskListings'; // persisted { symbol: { listedAt, index? } } - ages survive restarts

// The catalog budgets, exported for the API/UI/smoke (read-only view).
export function catalogLimits() {
  return {
    maxSimulated: MAX_SIMULATED_CATALOG,
    maxManual: MAX_MANUAL_CATALOG, // reserved for pasted / migrated coins
    maxCatalog: MAX_CATALOG,
  };
}

const state = {
  bootstrapped: false,
  bootstrappedAt: null,
  tickCount: 0,
  lastTickAt: null,
  lastSpawnAt: 0,
  spawnCount: 0,
  restoredListings: 0, // listings whose listedAt was restored from the settings store after a restart
  restoredManual: 0, // pasted migrated coins restored from settings key `manualListings`
  busy: false,
  entryCount: 0,
  exitCount: 0,
  aiCache: new Map(), // symbol -> { ts, signature, review } - throttles the LLM call
  aiCacheHits: 0, // ticks that reused a cached DeepSeek verdict (no LLM call)
  aiCacheMisses: 0, // ticks that actually called the DeepSeek approval layer
  pending: new Map(), // symbol -> { symbol, approval, createdAt, expiresAt, reason, held, heldAt }
  lastStatus: new Map(), // symbol -> last pipeline status (for change-only decisions)
  aiExitHoldAt: new Map(), // symbol -> { positionId, ts } - throttles the min-hold HOLD notice
  lastEntryAt: new Map(), // symbol -> ts of last desk entry
  decisions: [], // newest-first pipeline ledger
  skipCounts: { window: 0, honeypot: 0, riskPill: 0, smartMoney: 0, nonLive: 0, onChain: 0, ai: 0 },
  lastError: null,
};

function pushDecision(entry) {
  state.decisions.unshift({ ts: Date.now(), ...entry });
  if (state.decisions.length > KEEP_DECISIONS) state.decisions.length = KEEP_DECISIONS;
}

// ---------------------------------------------------------------------------
// ~4h entry band (Option A): a coin may be entered ONLY while its listing age
// sits inside [centre - tolerance, centre + tolerance] = 3h55m..4h05m by
// default. Everything before is TOO_YOUNG (waiting), everything after is
// EXPIRED. Both bounds come from the desk config, so the band is configurable
// with windowHours (centre) + entryAgeToleranceMinutes (half-width).
// ---------------------------------------------------------------------------
const ageClock = (minutes) => {
  const total = Math.max(0, Math.round(minutes));
  return `${Math.floor(total / 60)}h${String(total % 60).padStart(2, '0')}m`;
};

export function entryBand(deskCfg = {}) {
  const cfg = deskCfg || {};
  const centerMinutes = Math.max(1, Number(cfg.windowHours) || 4) * 60;
  const rawTol = Number(cfg.entryAgeToleranceMinutes);
  const toleranceMinutes = Number.isFinite(rawTol) && rawTol >= 0 ? rawTol : 5;
  const minMinutes = Math.max(0, centerMinutes - toleranceMinutes);
  const maxMinutes = centerMinutes + toleranceMinutes;
  const rawRetain = Number(cfg.retainPastBandMinutes);
  const retainMinutes = Number.isFinite(rawRetain) && rawRetain >= 0 ? rawRetain : 30;
  return {
    centerMinutes,
    toleranceMinutes,
    minMinutes,
    maxMinutes,
    retainMinutes,
    label: `${ageClock(minMinutes)}-${ageClock(maxMinutes)}`,
  };
}

// Position of one listing age relative to the band (pure).
export function ageBandState(ageMinutes, deskCfg = {}) {
  const band = entryBand(deskCfg);
  const age = Math.max(0, Number(ageMinutes) || 0);
  return {
    band,
    ageMinutes: age,
    tooYoung: age < band.minMinutes,
    inBand: age >= band.minMinutes && age <= band.maxMinutes,
    pastBand: age > band.maxMinutes,
  };
}

// Symbol-level band check for the general auto engine (newListingsOnly gate):
// is the symbol a new listing, and is it inside the ~4h entry band right now?
export function listingAgeState(symbol, { now = Date.now(), deskCfg = null } = {}) {
  const cfg = deskCfg ?? getDeskConfig();
  const listing = getListing(symbol);
  if (!listing) {
    return { isListing: false, symbol, listedAt: null, ageMinutes: null, tooYoung: false, inBand: false, pastBand: false, band: entryBand(cfg) };
  }
  return { isListing: true, symbol, listedAt: listing.listedAt, ...ageBandState((now - listing.listedAt) / 60_000, cfg) };
}

// Persist every catalog listing's listedAt (and the spawn index for spawned
// ones) so listing ages - and therefore the entry band - survive a restart
// instead of resetting to the seed ages on every boot.
function persistListings() {
  const catalog = getListingCatalog();
  const out = {};
  for (const listing of catalog) {
    out[listing.symbol] = listing.spawned
      ? { listedAt: listing.listedAt, index: Number.isInteger(listing.spawnIndex) ? listing.spawnIndex : null }
      : { listedAt: listing.listedAt };
  }
  setSetting(LISTINGS_KEY, out);
}

// Re-apply stored ages on boot: seeded listings get their real listedAt back,
// spawned listings are replayed from their deterministic spawn index.
function restoreStoredListings(now) {
  const stored = getSetting(LISTINGS_KEY, null);
  if (!stored || typeof stored !== 'object') return 0;
  const catalog = getListingCatalog(now);
  let restored = 0;
  for (const [symbol, entry] of Object.entries(stored)) {
    const storedAt = Number(entry?.listedAt);
    if (!Number.isFinite(storedAt) || storedAt <= 0) continue;
    const existing = catalog.find((l) => l.symbol === symbol);
    if (existing) {
      existing.listedAt = storedAt;
      restored += 1;
      continue;
    }
    if (entry?.index === null || entry?.index === undefined) continue;
    const revived = restoreSpawn({ index: entry.index, listedAt: storedAt, now });
    if (revived) restored += 1;
  }
  return restored;
}

// Highest of the four simulated risk pills (rug / mint / freeze / LP).
export function riskPillSummary(listing) {
  const pills = listing?.riskPills ?? {};
  let worstKey = 'none';
  let max = 0;
  for (const [key, value] of Object.entries(pills)) {
    const num = Number(value) || 0;
    if (num > max) {
      max = num;
      worstKey = key;
    }
  }
  return { max, worstKey, pills };
}

// A pasted (migrated, real-mint) listing has no launch scanner behind it. Its two
// hard authority rules are still REAL: they come from the Solana RPC mint-account
// read (ticker.onChain), so they are filled in before the honeypot runs. Anything
// the chain cannot answer stays null -> UNKNOWN in the report, and the fail-closed
// on-chain risk gate decides (FAIL -> ONCHAIN_SKIP, UNKNOWN -> ONCHAIN_UNKNOWN_SKIP).
// Simulated listings are returned untouched (byte-for-byte unchanged behaviour).
function listingForHoneypot(listing, ticker) {
  if (listing?.launchMetadata !== 'unverified') return listing;
  const chain = ticker?.onChain ?? null;
  if (!chain) return listing;
  return {
    ...listing,
    launch: {
      ...(listing.launch ?? {}),
      mintAuthorityRenounced: chain.mintAuthorityRenounced === true,
      freezeAuthorityRenounced: chain.freezeAuthorityRenounced === true,
    },
  };
}

// Register seeded listings with the market provider and seed smart-money flow.
export function bootstrapDesk(provider) {
  if (!provider) return state;
  const bootNow = Date.now();
  // Restore persisted listing ages BEFORE registering: a restart must not reset
  // the ~4h clock (see persistListings / restoreStoredListings).
  if (!state.bootstrapped) {
    const restored = restoreStoredListings(bootNow);
    state.restoredListings = restored;
    // Pasted migrated coins come back from settings key `manualListings` (their
    // stored pair snapshot is re-pinned by primeManualListing below, the next DEX
    // poll refreshes it). Nothing is refetched on boot.
    state.restoredManual = restoreManualListings({ now: bootNow });
    // Persist on every boot: the first boot under a fresh catalog records the
    // seed ages, so a restart before the first spawn cannot reset the ~4h clock.
    persistListings();
  }
  const catalog = getListingCatalog();
  for (const listing of catalog) {
    provider.registerListing(listing);
    // RPC read of the mint + pin the stored pair, so a pasted coin is live and
    // gate-ready as soon as the server is up.
    if (listing.manual) primeManualListing({ listing, provider });
  }
  const prices = provider.getPrices();
  if (!isSmartMoneySeeded()) seedSmartMoneyHistory({ listings: catalog, prices, now: bootNow });
  if (!state.bootstrapped) {
    state.bootstrapped = true;
    state.bootstrappedAt = Date.now();
    state.lastSpawnAt = Date.now();
    const band = entryBand(getDeskConfig());
    logEvent({
      level: 'info',
      category: 'desk',
      message: `New-listing desk bootstrapped: ${catalog.length} listings registered (${state.restoredListings} ages restored${state.restoredManual ? `, ${state.restoredManual} pasted migrated coins` : ''}) - ${band.label} entry band, honeypot + risk-pill + smart-money + social + DeepSeek layers active (paper only)`,
      meta: { listings: catalog.length, restored: state.restoredListings, pastedMigrated: state.restoredManual, entryBand: band.label, paperOnly: true, dataSource: provider.dataSource ?? 'simulated' },
    });
  }
  return state;
}

// Keep the ~4h entry band fed with fresh simulated launches. A listing is
// tracked (and counted against maxTrackedListings) until its band has closed
// AND the retain window has passed, so it is never pruned while it is inside -
// or just about to enter - the entry band.
function maybeSpawnListing({ provider, deskCfg, now }) {
  const everyMs = Math.max(1, Number(deskCfg.spawnEveryMinutes) || 45) * 60_000;
  if (now - state.lastSpawnAt < everyMs) return null;
  const catalog = getListingCatalog();
  const band = entryBand(deskCfg);
  const trackMs = (band.maxMinutes + band.retainMinutes) * 60_000;
  // Pasted migrated coins are operator-declared and must not throttle the
  // simulated launch cadence (nor be pruned while anything simulated can go).
  const activeSimulated = catalog.filter((l) => !l.manual && now - l.listedAt <= trackMs).length;
  if (activeSimulated >= deskCfg.maxTrackedListings) {
    state.lastSpawnAt = now;
    return null;
  }
  // Prune expired listings inside EACH budget separately: simulated launches can
  // only evict expired simulated listings, pasted coins only expired pasted ones.
  // That is what reserves the manual allowance (MAX_MANUAL_CATALOG) - a busy
  // simulated cadence can no longer push a pasted/migrated coin out.
  let pruned = false;
  const drop = (victim) => {
    if (victim.manual) {
      // the stored entry goes too (otherwise it would return on the next boot)
      removeManualListingByMint({ mint: victim.mint, provider });
    } else {
      const idx = catalog.indexOf(victim);
      if (idx >= 0) catalog.splice(idx, 1);
      const providerSeries = provider?.listingSeries;
      if (providerSeries && typeof providerSeries.delete === 'function') providerSeries.delete(victim.symbol);
    }
    pruned = true;
    state.aiCache.delete(victim.symbol);
    state.pending.delete(victim.symbol);
    state.lastStatus.delete(victim.symbol);
  };
  const simulated = catalog.filter((l) => !l.manual);
  const manual = catalog.filter((l) => l.manual);
  if (simulated.length >= MAX_SIMULATED_CATALOG) {
    const expiredSimulated = simulated.filter((l) => now - l.listedAt > trackMs).sort((a, b) => a.listedAt - b.listedAt);
    let count = simulated.length;
    for (const victim of expiredSimulated) {
      if (count < MAX_SIMULATED_CATALOG) break;
      drop(victim);
      count -= 1;
    }
  }
  if (manual.length >= MAX_MANUAL_CATALOG) {
    const expiredManual = manual.filter((l) => now - l.listedAt > trackMs).sort((a, b) => a.listedAt - b.listedAt);
    let count = manual.length;
    for (const victim of expiredManual) {
      if (count < MAX_MANUAL_CATALOG) break;
      drop(victim);
      count -= 1;
    }
  }
  if (pruned) persistListings();
  const listing = spawnListing(now);
  state.lastSpawnAt = now;
  if (!listing) return null;
  provider.registerListing(listing);
  state.spawnCount += 1;
  persistListings(); // new listing age is now part of the persisted catalog
  logEvent({
    level: 'info',
    category: 'desk',
    message: `Fresh listing detected: ${listing.symbol} (${listing.name}) - ${listing.category}, liquidity $${Math.round(listing.liquidity / 1000)}k - enters the ${band.label} entry band in ${band.minMinutes}m`,
    meta: { symbol: listing.symbol, category: listing.category, entryBand: band.label, paperOnly: true, simulated: true },
  });
  eventBus.publish('listing', { symbol: listing.symbol, name: listing.name, category: listing.category, listedAt: listing.listedAt, price: listing.basePrice });
  return listing;
}
// Bundle the configuration blocks the desk reads on every tick.
export function readDeskConfigs() {
  return {
    desk: getDeskConfig(),
    honeypot: getHoneypotConfig(),
    social: getSocialConfig(),
    smartMoney: getSmartMoneyConfig(),
    deepSeek: getDeepSeekConfig(),
    risk: getRiskConfig(),
  };
}

// Deterministic gates for one listing, in priority order:
// open position -> ~4h entry band -> honeypot -> risk pill -> live feed.
// There is no smart-money gate: the smart-money/social signals are UNKNOWN
// (no verified feed connected), so only DeepSeek's verdict can allow an entry.
// An open position stays IN_POSITION after the band closes so DeepSeek keeps
// reviewing it for an ai_exit; only ENTRIES are restricted to the band.
export function evaluateListing({ listing, provider, configs, now = Date.now(), prices = null }) {
  const ageMinutes = Math.max(0, (now - listing.listedAt) / 60_000);
  const ageState = ageBandState(ageMinutes, configs.desk);
  const band = ageState.band;
  const inWindow = ageState.inBand; // inside the ~4h entry band (3h55m-4h05m default)
  // The ticker is read first: a pasted real-mint listing takes its mint/freeze
  // authority from the Solana RPC readout (ticker.onChain) before the honeypot runs.
  const ticker = provider.getListingTicker(listing.symbol);
  const honeypot = evaluateHoneypot({ listing: listingForHoneypot(listing, ticker), filters: configs.honeypot, now });
  const social = evaluateSocial({ listing, config: configs.social, now });
  const smartMoney = getSmartMoneySignal(listing.symbol);
  const pill = riskPillSummary(listing);
  const riskPillSkip = pill.max > Number(configs.desk.maxRiskPill);
  const price = ticker?.price ?? prices?.[listing.symbol] ?? listing.basePrice;
  const changeSinceListingPct = ticker?.changeSinceListingPct ?? 0;
  const change1hPct = ticker?.change1h ?? 0;
  // "Present in the live market feed" == the symbol exists in the DEX adapter's
  // live map (dexScreenerProvider.live == /api/health marketData.liveSymbols):
  // ticker.live is true ONLY when a real Solana pair was resolved for it.
  const live = ticker?.live === true;
  // On-chain risk (migrated coins only). A simulated / unresolved listing has no
  // real mint -> NOT_APPLICABLE -> not blocking, so the ladder below is unchanged
  // for it. A real mint whose read has not landed yet is UNKNOWN -> blocking.
  const onChain = cachedOnChainRisk(ticker, { symbol: listing.symbol, now });
  // Judge ONLY a resolved live DEX price (ticker.live from the DEX adapter):
  // a simulated / unresolved listing has no real feed to measure, so its
  // 4-tick range is not sampled and the gate stays fail-open (uncounted).
  const feedVolatility = live
    ? provider.getFeedVolatility?.(listing.symbol, configs.risk?.feedVolatilityTicks) ?? null
    : null;
  const position = paper.getOpenPositions({ [listing.symbol]: price }).find((p) => p.symbol === listing.symbol) ?? null;

  let status = 'CANDIDATE';
  let reason = null;
  if (position) {
    status = 'IN_POSITION';
  } else if (ageState.tooYoung) {
    status = 'TOO_YOUNG';
    reason = `Waiting for the ${band.label} entry band (listing is ${Math.round(ageMinutes)}m old, band opens at ${band.minMinutes}m)`;
  } else if (ageState.pastBand) {
    status = 'EXPIRED';
    reason = `Entry band closed (${Math.round(ageMinutes)}m old, band ${band.minMinutes}-${band.maxMinutes}m)`;
  } else if (configs.desk.requireLiveFeed && !live) {
    // Core rule: inside the entry band but NOT in the live market feed. The
    // price is a generated walk, so a fill here is a coin flip on modelled
    // noise. Tracked for visibility only - never reviewed, never traded.
    status = 'NON_LIVE_SKIP';
    reason = `No live market feed for ${listing.symbol} (${ticker?.dataSource ?? 'simulated'}) - not in liveSymbols; entries require a resolved live DEX pair (desk.requireLiveFeed)`;
  } else if (!honeypot.passed) {
    status = 'HONEYPOT_SKIP';
    reason = honeypot.summary;
  } else if (riskPillSkip) {
    status = 'RISK_PILL_SKIP';
    reason = `Risk pill '${pill.worstKey}' at ${pill.max}% exceeds the ${configs.desk.maxRiskPill}% ceiling`;
  } else if (onChain.state === 'FAIL') {
    // On-chain risk (migrated coins) - blocking, fail-closed.
    status = 'ONCHAIN_SKIP';
    reason = `On-chain risk FAIL (score ${onChain.riskScore ?? 'n/a'}/${onChain.riskScoreCeiling}): ${onChain.reason}`;
  } else if (onChain.state === 'UNKNOWN') {
    // A real mint whose on-chain state could not be read: UNKNOWN blocks too.
    status = 'ONCHAIN_UNKNOWN_SKIP';
    reason = `On-chain risk UNKNOWN (fail-closed): ${onChain.reason}`;
  }
  // NOTE: there is no smart-money gate any more. The smart-money ledger is a
  // labelled simulator and no verified wallet feed is connected, so the signal
  // is UNKNOWN - DeepSeek (the sole trade-analysis brain) makes the call.
  return {
    symbol: listing.symbol,
    listing,
    ageMinutes: Math.round(ageMinutes * 10) / 10,
    inWindow,
    entryWindow: band,
    ageState,
    honeypot,
    social,
    smartMoney,
    pill,
    riskPillSkip,
    onChain, // on-chain risk verdict for migrated coins (NOT_APPLICABLE = simulated)
    onChainBlocking: Boolean(onChain?.blocking),
    onChainVerdict: onChain.state,
    ticker,
    price,
    changeSinceListingPct,
    change1hPct,
    live, // in the live market feed (liveSymbols) - required for entries
    nonLiveFeed: !live,
    feedVolatility, // 4-tick price range of this listing's feed (feed-quality gate)
    position,
    status,
    reason,
    needsReview: status === 'CANDIDATE' || status === 'IN_POSITION',
  };
}

// Structural reviewer inputs only. Price drift (momentum vs listing, unrealized
// PnL, TP stage) moves on every 4s tick and must NOT bust the cache - otherwise
// the LLM is re-called on every tick (thousands of identical audit rows a day).
// Only a real gate / position transition invalidates the cached verdict; all
// other re-reviews are throttled by the `aiRefreshMinutes` TTL (default 5m).
function aiInputSignature(ev) {
  // Only real, decision-relevant state busts the cache. Social momentum and
  // smart-money flow are UNKNOWN (no verified feeds), so they are not part of
  // the signature.
  return [
    ev.honeypot.passed ? 'hp' : `hp_fail:${ev.honeypot.failedRules.length}`,
    ev.position ? 'in_pos' : 'flat',
    `oc:${ev.onChain?.state ?? 'NOT_APPLICABLE'}`,
  ].join('|');
}

// Hard floor between two LLM calls for the same token, even when a simulated
// signal (smart-money verdict / social bonus) oscillates around its threshold.
const AI_MIN_REREVIEW_MS = 60_000;

// DeepSeek approval layer (heuristic locally, live when DEEPSEEK_API_KEY is set).
// Verdict is cached per token: one LLM call per symbol every `aiRefreshMinutes`
// (default 5m) in steady state, never more than one per minute even when the
// structural signature flips. Honeypot, smart-money and social checks still run
// on every tick - they are local + cheap; only the LLM call is throttled.
async function reviewCandidate({ ev, configs, now }) {
  const ttlMs = Math.max(1, Number(configs.desk.aiRefreshMinutes) || 5) * 60_000;
  const cached = state.aiCache.get(ev.symbol);
  const signature = aiInputSignature(ev);
  const age = cached ? now - cached.ts : Infinity;
  const withinTtl = Boolean(cached) && age < ttlMs;
  const withinFloor = Boolean(cached) && age < Math.min(ttlMs, AI_MIN_REREVIEW_MS);
  if (cached && (withinFloor || (withinTtl && cached.signature === signature))) {
    state.aiCacheHits += 1;
    return { review: cached.review, fresh: false };
  }
  state.aiCacheMisses += 1;
  const review = await reviewListingTrade({
    symbol: ev.symbol,
    listing: ev.listing,
    honeypot: ev.honeypot,
    social: ev.social,
    smartMoney: ev.smartMoney,
    market: { price: ev.price, changeSinceListingPct: ev.changeSinceListingPct, change1hPct: ev.change1hPct },
    position: ev.position,
    ticker: ev.ticker, // on-chain context for the review (migrated coins)
    onChain: ev.onChain,
    config: configs.deepSeek,
  });
  state.aiCache.set(ev.symbol, { ts: now, signature, review });
  return { review, fresh: true };
}
function reentryBlocked(symbol, deskCfg, now) {
  const last = state.lastEntryAt.get(symbol) ?? 0;
  const cdMs = Math.max(0, Number(deskCfg.reentryCooldownMinutes) || 0) * 60_000;
  return cdMs > 0 && last > 0 && now - last < cdMs;
}

// Entry confirmation window (Option E, N-tick range variant). A pending BUY may
// only fill once the plan is at least N engine ticks old AND the feed range
// over that same N-tick window is <= entryShockMaxPct. Range, not net move: a
// launch spike that round-trips flat still stops a position out. The metric is
// the same feedVolatility() window the quality gate uses (N+1 samples), fed by
// recordTickPrices() for EVERY symbol in getPrices() - listing series included,
// so no new sampler is needed and no risk limit is touched. Fail-open: too few
// samples (fresh symbol / cold history) counts as calm, exactly like
// feedQuality.js. Both 0 = gate disabled.
export function entryConfirmGate({ symbol, provider, plan, cfg = {}, now = Date.now() }) {
  const needTicks = Math.max(0, Math.floor(Number(cfg.entryConfirmTicks) || 0));
  const shockMax = Math.max(0, Number(cfg.entryShockMaxPct) || 0);
  if (needTicks <= 0 && shockMax <= 0) return { blocked: false };
  const window = Math.max(1, needTicks); // ticks measured by BOTH checks
  const tickMs = Math.max(250, Number(config.engine.tickIntervalMs) || 4000);
  const elapsedTicks = (now - Number(plan?.createdAt ?? now)) / tickMs;
  const vol = provider?.getFeedVolatility?.(symbol, window) ?? null;
  const rangePct = Number.isFinite(vol?.rangePct) ? vol.rangePct : null;
  const detail = `${window}-tick range ${rangePct != null ? `${rangePct.toFixed(1)}%` : 'n/a'} (limit ${shockMax}%), plan age ${Math.max(0, elapsedTicks).toFixed(1)}/${window} ticks`;
  if (elapsedTicks < window) {
    return { blocked: true, reason: `Entry held: confirming entry window (${window} tick${window === 1 ? '' : 's'} after approval)`, detail };
  }
  if (shockMax > 0 && rangePct != null && rangePct > shockMax) {
    return { blocked: true, reason: `Entry held: launch-window spike above ${shockMax}% - waiting for a calm tape`, detail };
  }
  return { blocked: false, rangePct, ticks: window };
}

// Conviction sizing (Option D, opt-in, bounded). The DeepSeek confidence only
// ever SHRINKS a desk entry: confidence/100 clamped to [confidenceSizingFloor,
// 1]. A missing/zero confidence (heuristic fallback) fails OPEN at 1 so an
// unavailable LLM can never resize or block an entry. It rides the existing
// `sizeScale` argument of paper.openPosition -> computePositionSize, so every
// risk cap and the minNotionalUsd floor still apply unchanged.
export function convictionScale(confidence, cfg = {}) {
  if (!cfg?.confidenceSizing) return 1;
  const conf = Number(confidence);
  if (!Number.isFinite(conf) || conf <= 0) return 1;
  const rawFloor = Number(cfg.confidenceSizingFloor);
  const floor = Number.isFinite(rawFloor) ? Math.min(1, Math.max(0.25, rawFloor)) : 0.5;
  return Math.min(1, Math.max(floor, conf / 100));
}

// Paper entry for an approved candidate. Applies the full risk-manager guard
// (correlated cap, daily trade cap, weekly kill switch, loss-streak cooldown,
// per-symbol post-exit cooldown written by the engine) and attaches the
// 1.5% / 3.0% / 4.5% take-profit ladder plan.
function tryEnter({ ev, review, configs, now, prices }) {
  const cfg = configs.desk;
  const riskConfig = configs.risk;
  const price = ev.price;
  if (!price || price <= 0) return { ok: false, reason: 'No market price available' };
  // Core rule, defense in depth (desk.requireLiveFeed): a plan approved on a
  // resolved pair must not fill after that pair leaves the live market feed
  // (delisting / feed outage). hold:false -> the plan is cancelled, not retried.
  if (cfg.requireLiveFeed && ev.ticker?.live !== true) {
    return { ok: false, hold: false, reason: `No live market feed for ${ev.symbol} (${ev.ticker?.dataSource ?? 'simulated'}) - entry cancelled (desk.requireLiveFeed)` };
  }
  // Hard re-check of the ~4h entry band at execution time: an approval queued
  // inside the band must not fill after the band has closed (hold:false cancels
  // the plan instead of retrying every tick).
  const ageState = ageBandState((now - ev.listing.listedAt) / 60_000, cfg);
  if (!ageState.inBand) {
    return { ok: false, hold: false, reason: `Outside the ${ageState.band.label} entry band (${Math.round(ageState.ageMinutes)}m old)` };
  }
  // Defense in depth for the on-chain gate (same idea as the live-feed re-check
  // above): a plan approved before the on-chain read failed/changed must not
  // fill. hold:false -> the plan is cancelled, not retried.
  if (ev.onChain?.blocking) {
    return { ok: false, hold: false, reason: `On-chain risk ${ev.onChain.state} for ${ev.symbol}: ${ev.onChain.reason}` };
  }
  if (reentryBlocked(ev.symbol, cfg, now)) return { ok: false, hold: true, reason: `Re-entry cooldown active for ${ev.symbol}` };
  // Feed-quality gate (4-tick range of the listing's live series). SHADOW by
  // default (risk.feedGateEnforce = 0): counted + logged, the entry proceeds
  // unchanged; enforce mode holds the plan above skipPct and shrinks the size
  // above scalePct.
  const gate = feedGate(ev.feedVolatility, riskConfig);
  // Count every JUDGED opportunity (pass included) so the shadow rate has a
  // denominator; a window too short to judge stays fail-open and uncounted.
  if (gate.rangePct != null) {
    noteFeedGateShadow({ symbol: ev.symbol, gate, vol: ev.feedVolatility, source: 'desk', now });
  }
  if (gate.skip) return { ok: false, hold: true, reason: gate.text };
  const account = paper.getAccountSummary(prices);
  const day = paper.ensureDayState(account.equity);
  const week = paper.ensureWeekState(account.equity);
  const guard = canOpenPosition({
    openPositions: paper.getOpenPositionRows(),
    equity: account.equity,
    dayStartEquity: day.startEquity,
    config: riskConfig,
    symbol: ev.symbol,
    cooldowns: getSetting('cooldowns', {}),
    category: ev.listing.category,
    tradesToday: paper.getTradesToday(now),
    weekStartEquity: week.startEquity,
    recentClosed: paper.getRecentClosedTrades(6),
    now,
  });
  if (!guard.allowed) return { ok: false, hold: true, reason: guard.reasons.join('; ') };
  const ladder = tpLadder(riskConfig);
  const convScale = convictionScale(review?.confidence, cfg);
  const res = paper.openPosition({
    symbol: ev.symbol,
    price,
    prices,
    riskConfig,
    strategy: 'new_listing_desk',
    confidence: Number(review?.confidence ?? 0),
    source: 'desk',
    sizeScale: gate.scale * convScale, // feed-quality scale x conviction scale (both <= 1)
    note: `DeepSeek approval #${review?.id ?? 'n/a'} (${review?.provider ?? 'heuristic'}) | ${String(review?.rationale ?? '').slice(0, 140)}`,
    plan: {
      stopLossPct: riskConfig.deskStopLossPct,
      ladder,
      trailPct: riskConfig.tpTrailPct,
      desk: 'new_listing',
      meta: {
        approvalId: review?.id ?? null,
        confidenceScale: convScale,
        category: ev.listing.category,
        // Social momentum and smart-money flow are UNKNOWN (no verified feeds);
        // the entry was authorised by a live, non-degraded DeepSeek verdict.
        brainProvider: review?.provider ?? null,
        brainDegraded: Boolean(review?.degraded),
        socialBonusPct: 0,
        smartMoneyVerdict: 'UNKNOWN',
        smartMoneyNetUsd: null,
        honeypotPassed: ev.honeypot.passed,
      },
    },
  });
  if (!res.ok) return { ok: false, hold: true, reason: res.reason };
  if (review?.id) markApprovalActed(review.id, res.position?.id ?? null);
  state.lastEntryAt.set(ev.symbol, now);
  state.entryCount += 1;
  return { ok: true, position: res.position, ladder: ladder.map((l) => l.pct) };
}
// One desk pass: spawn fresh listings, refresh smart money + socials, run the
// gates, ask the DeepSeek layer about survivors, then execute pending paper
// entries. Fire-and-forget safe: guarded by `state.busy`.
export async function deskTick({ provider, now = Date.now() } = {}) {
  if (!provider || state.busy) return null;
  state.busy = true;
  try {
    if (!state.bootstrapped) bootstrapDesk(provider);
    const configs = readDeskConfigs();
    const prices = provider.getPrices();
    const catalog = getListingCatalog();
    const band = entryBand(configs.desk);
    const trackMs = (band.maxMinutes + band.retainMinutes) * 60_000; // band end + retain tail
    const bandEndMs = band.maxMinutes * 60_000;

    maybeSpawnListing({ provider, deskCfg: configs.desk, now });

    // Retry the mints a paste could not resolve yet (a coin indexed by DexScreener
    // a minute after its migration). Fire-and-forget: the retry guards its own
    // concurrency, backs off exponentially and drops entries after the TTL, so a
    // slow DexScreener answer can never stall the desk tick.
    void retryPendingManualListings({ provider, now }).catch(() => {});

    // On-chain risk (migrated coins): warm the verdict cache BEFORE the gate
    // ladder reads it. Band-filtered (plus open positions) so the desk spends no
    // RPC calls on expired coins, and non-blocking: a failed read only yields an
    // UNKNOWN verdict, which the ladder treats as blocking (fail-closed).
    const openSymbols = new Set(paper.getOpenPositions(prices).map((p) => p.symbol));
    const onChainTargets = catalog
      .filter((l) => {
        const ageMs = now - l.listedAt;
        const inBand = ageMs >= band.minMinutes * 60_000 && ageMs <= band.maxMinutes * 60_000;
        return inBand || openSymbols.has(l.symbol);
      })
      .map((l) => ({ symbol: l.symbol, ticker: provider.getListingTicker?.(l.symbol) ?? null }));
    await primeOnChainRisk({ tickers: onChainTargets, reader: provider.rpc ?? null, now }).catch(() => {});

    // Smart money + social keep watching every listing until its band closes
    // (they are inputs to the DeepSeek approval inside the band).
    const activeListings = catalog.filter((l) => now - l.listedAt <= trackMs);
    smartMoneyTick({ listings: activeListings, prices, now });
    scanSocialAlerts({ listings: activeListings, config: configs.social, now, logEvent, eventBus });

    // Drop pending plans that expired, left the ~4h entry band or already have a
    // position. Expiry is recorded in the ledger so a risk-held entry never
    // disappears silently.
    for (const [symbol, plan] of [...state.pending.entries()]) {
      const listing = getListing(symbol);
      if (!listing || paper.hasOpenPosition(symbol)) {
        state.pending.delete(symbol);
        continue;
      }
      if (now > plan.expiresAt || now - listing.listedAt > bandEndMs) {
        state.pending.delete(symbol);
        const ageMinutes = Math.round((now - listing.listedAt) / 60_000);
        const bandClosed = now - listing.listedAt > bandEndMs;
        pushDecision({
          symbol,
          status: 'EXPIRED',
          action: 'CANCELLED',
          confidence: plan.approval?.confidence ?? null,
          detail: bandClosed
            ? `Pending entry cancelled: ${band.label} entry band closed (listing is ${ageMinutes}m old) - ${plan.reason ?? 'awaiting execution'}`
            : `Pending entry expired (${Math.max(1, Number(configs.desk.pendingTtlMinutes) || 20)}m TTL) before it could execute - ${plan.reason ?? 'awaiting execution'}`,
          approvalId: plan.approval?.id ?? null,
        });
      }
    }

    const evaluations = [];
    let entriesThisTick = 0;
    for (const listing of catalog) {
      const ev = evaluateListing({ listing, provider, configs, now, prices });
      evaluations.push(ev);
      const prev = state.lastStatus.get(ev.symbol);
      if (prev !== ev.status) {
        state.lastStatus.set(ev.symbol, ev.status);
        if (!ev.needsReview) {
          if (ev.status === 'EXPIRED') state.skipCounts.window += 1;
          else if (ev.status === 'NON_LIVE_SKIP') state.skipCounts.nonLive += 1;
          else if (ev.status === 'HONEYPOT_SKIP') state.skipCounts.honeypot += 1;
          else if (ev.status === 'RISK_PILL_SKIP') state.skipCounts.riskPill += 1;
          else if (ev.status === 'ONCHAIN_SKIP' || ev.status === 'ONCHAIN_UNKNOWN_SKIP') state.skipCounts.onChain += 1;
          pushDecision({ symbol: ev.symbol, status: ev.status, action: 'SKIP', detail: ev.reason });
        } else if (ev.status === 'CANDIDATE' && prev) {
          pushDecision({ symbol: ev.symbol, status: ev.status, action: 'CANDIDATE', detail: `Inside the ${band.label} entry band + honeypot + risk-pill gates passed - awaiting DeepSeek review` });
        }
      }
      if (!configs.desk.enabled || !ev.needsReview) continue;
      const { review, fresh } = await reviewCandidate({ ev, configs, now });
      ev.review = review;
      if (fresh) {
        pushDecision({
          symbol: ev.symbol,
          status: ev.status,
          action: review.action,
          confidence: review.confidence,
          detail: review.rationale,
          approvalId: review.id,
          provider: review.provider,
          degraded: Boolean(review.degraded),
          degradeReason: review.degradeReason ?? null,
        });
      }
      // FAIL-CLOSED: a degraded verdict (missing key, 401/402/429, timeout,
      // invalid JSON - the heuristic reviewer is advisory-only) can never open
      // or close a paper position. The skip is recorded explicitly.
      if (review.degraded && !review.executable) {
        if (fresh) {
          pushDecision({
            symbol: ev.symbol,
            status: 'DEGRADED_SKIP',
            action: 'SKIP',
            confidence: review.confidence,
            detail: `DeepSeek-unverified (${review.degradeReason ?? 'DEGRADED'}): entry skipped - fail-closed, heuristic verdict is advisory-only`,
            approvalId: review.id,
            provider: review.provider,
            degraded: true,
            degradeReason: review.degradeReason ?? null,
          });
        }
        if (ev.position && review.action === 'SELL') {
          // A degraded AI exit is advisory only: the 1.5% stop, the trailing
          // stop and the TP ladder keep managing the position.
          const lastNotice = state.aiExitHoldAt.get(ev.symbol);
          const reasonKey = review.degradeReason ?? 'DEGRADED';
          if (!lastNotice || lastNotice.positionId !== ev.position.id || lastNotice.reason !== reasonKey || now - lastNotice.ts >= AI_MIN_REREVIEW_MS) {
            state.aiExitHoldAt.set(ev.symbol, { positionId: ev.position.id, ts: now, reason: reasonKey });
            pushDecision({
              symbol: ev.symbol,
              status: ev.status,
              action: 'HOLD',
              confidence: review.confidence,
              detail: `AI SELL is advisory only (DeepSeek degraded: ${reasonKey}) - stop/trailing/TP stay active`,
              approvalId: review.id,
              degraded: true,
              degradeReason: reasonKey,
            });
          }
        }
        continue;
      }
      if (ev.position && review.action === 'SELL') {
        // Minimum hold (Part 3b - discretionary AI exits ONLY): an AI SELL may
        // not close a position younger than minHoldBars 5-minute bars. The
        // 1.5% stop, the trailing stop and the TP ladder are never delayed.
        const minHoldMs = Math.max(0, Number(configs.risk.minHoldBars) || 0) * config.engine.barIntervalMs;
        const heldMs = now - Number(ev.position.openedAt ?? now);
        if (minHoldMs > 0 && heldMs < minHoldMs) {
          const lastNotice = state.aiExitHoldAt.get(ev.symbol);
          if (!lastNotice || lastNotice.positionId !== ev.position.id || now - lastNotice.ts >= AI_MIN_REREVIEW_MS) {
            state.aiExitHoldAt.set(ev.symbol, { positionId: ev.position.id, ts: now });
            pushDecision({
              symbol: ev.symbol,
              status: ev.status,
              action: 'HOLD',
              confidence: review.confidence,
              detail: `Min hold not reached (${Math.max(0, Math.round(heldMs / 60_000))}m of ${Math.round(minHoldMs / 60_000)}m) - AI SELL deferred; stop/trailing/TP stay active`,
              approvalId: review.id,
            });
          }
          continue;
        }
        const ok = paper.closeSymbol({ symbol: ev.symbol, price: ev.price, reason: 'ai_exit', source: 'desk' }).filter((r) => r.ok);
        if (ok.length) {
          state.exitCount += 1;
          if (review.id) markApprovalActed(review.id, ev.position.id);
          state.aiCache.delete(ev.symbol);
          pushDecision({ symbol: ev.symbol, status: 'EXITED', action: 'SELL', confidence: review.confidence, detail: `Closed paper position on DeepSeek SELL (PnL ${ok[0].trade.pnlPct.toFixed(2)}%)`, approvalId: review.id });
        }
        continue;
      }
      if (!ev.position && review.action === 'BUY' && !state.pending.has(ev.symbol)) {
        state.pending.set(ev.symbol, {
          symbol: ev.symbol,
          approval: {
            id: review.id,
            ts: review.ts,
            confidence: review.confidence,
            provider: review.provider,
            action: review.action,
            rationale: review.rationale,
            degraded: Boolean(review.degraded),
            degradeReason: review.degradeReason ?? null,
          },
          createdAt: now,
          expiresAt: now + Math.max(1, Number(configs.desk.pendingTtlMinutes) || 20) * 60_000,
          reason: 'Awaiting execution',
        });
      }
    }

    // Execute pending BUY approvals (PAPER ONLY).
    const autoTradeOn = Boolean(getSetting('autoTrade', true)) && Boolean(configs.desk.paperAutoTrade);
    const maxEntries = Math.max(1, Number(configs.desk.maxNewEntriesPerTick) || 1);
    for (const [symbol, plan] of [...state.pending.entries()]) {
      if (entriesThisTick >= maxEntries) break;
      const ev = evaluations.find((e) => e.symbol === symbol);
      if (!ev || ev.position || paper.hasOpenPosition(symbol)) {
        state.pending.delete(symbol);
        continue;
      }
      if (!ev.inWindow || !ev.honeypot.passed || ev.riskPillSkip || ev.onChain?.blocking) {
        state.pending.delete(symbol);
        pushDecision({ symbol, status: ev.status, action: 'CANCELLED', detail: `Pending entry cancelled: ${ev.reason ?? 'gate no longer passes'}` });
        continue;
      }
      // FAIL-CLOSED guard: a plan whose approval was produced while the brain
      // was degraded can never fill.
      if (
        !executionAllowed({
          action: plan.approval?.action,
          provider: plan.approval?.provider,
          degraded: Boolean(plan.approval?.degraded),
          degradeReason: plan.approval?.degradeReason ?? null,
          symbol,
          surface: 'desk',
        })
      ) {
        const nextReason = `DeepSeek-unverified (${plan.approval?.degradeReason ?? 'DEGRADED'}) - entry held (fail-closed)`;
        if (!plan.held || plan.reason !== nextReason) {
          plan.held = true;
          plan.heldAt = now;
          plan.reason = nextReason;
          pushDecision({ symbol, status: 'HELD', action: 'HOLD', confidence: plan.approval.confidence, detail: `Paper entry held: ${nextReason}`, approvalId: plan.approval.id, degraded: true, degradeReason: plan.approval?.degradeReason ?? null });
        } else {
          plan.reason = nextReason;
        }
        continue;
      }
      if (!configs.desk.enabled) break;
      if (!autoTradeOn) {
        const nextReason = 'Auto-trade disabled - approval recorded, entry not executed';
        if (!plan.held || plan.reason !== nextReason) {
          plan.held = true;
          plan.heldAt = now;
          plan.reason = nextReason;
          pushDecision({ symbol, status: 'HELD', action: 'HOLD', confidence: plan.approval.confidence, detail: `Paper entry held: ${nextReason}`, approvalId: plan.approval.id });
        } else {
          plan.reason = nextReason;
        }
        continue;
      }
      // Entry confirmation window (Option E): the plan must be at least N ticks
      // old and the N-tick feed range must be <= entryShockMaxPct. The reason is
      // a CONSTANT string per cause so the ledger gets exactly one HELD row
      // (never one per tick); the live numbers ride on plan.confirmDetail.
      const confirm = entryConfirmGate({ symbol, provider, plan, cfg: configs.desk, now });
      if (confirm.blocked) {
        plan.confirmDetail = confirm.detail ?? null;
        const nextReason = confirm.reason;
        if (!plan.held || plan.reason !== nextReason) {
          plan.held = true;
          plan.heldAt = now;
          plan.reason = nextReason;
          pushDecision({ symbol, status: 'HELD', action: 'HOLD', confidence: plan.approval.confidence, detail: `Paper entry held: ${nextReason}${confirm.detail ? ` (${confirm.detail})` : ''}`, approvalId: plan.approval.id });
        } else {
          plan.reason = nextReason;
        }
        continue;
      }
      plan.confirmDetail = null;
      const res = tryEnter({ ev, review: plan.approval, configs, now, prices });
      if (res.ok) {
        state.pending.delete(symbol);
        entriesThisTick += 1;
        pushDecision({ symbol, status: 'ENTERED', action: 'BUY', confidence: plan.approval.confidence, detail: `Paper entry @ $${res.position.entryPrice.toFixed(4)} | SL ${configs.risk.deskStopLossPct}% | ladder ${res.ladder.join('/')}%`, approvalId: plan.approval.id });
      } else if (!res.hold) {
        state.pending.delete(symbol);
        pushDecision({ symbol, status: ev.status, action: 'CANCELLED', confidence: plan.approval.confidence, detail: `Pending entry cancelled: ${res.reason ?? 'gate no longer passes'}`, approvalId: plan.approval.id });
      } else {
        // Held by a risk guard (daily trade cap, re-entry cooldown, weekly kill
        // switch, correlated/open-position caps...). The risk profile is NOT
        // bypassed: the plan stays queued and retries every tick until the guard
        // clears or the TTL expires, and the dashboard shows it as HELD with the
        // exact guard reason instead of a misleading "pending approval".
        const nextReason = res.reason ?? 'Entry held by risk guard';
        if (!plan.held || plan.reason !== nextReason) {
          plan.held = true;
          plan.heldAt = now;
          plan.reason = nextReason;
          pushDecision({ symbol, status: 'HELD', action: 'HOLD', confidence: plan.approval.confidence, detail: `Paper entry held by risk guard: ${nextReason}`, approvalId: plan.approval.id });
        } else {
          plan.reason = nextReason;
        }
      }
    }

    state.tickCount += 1;
    state.lastTickAt = now;
    state.lastError = null;
    return { tick: state.tickCount, evaluations, entries: entriesThisTick, pending: state.pending.size };
  } catch (error) {
    state.lastError = { message: String(error?.message || error), at: Date.now() };
    return null;
  } finally {
    state.busy = false;
  }
}
const r1 = (v) => Math.round(Number(v || 0) * 10) / 10;

// Cached desk snapshot for the API + dashboard. Pure read: never trades.
export function getDeskState({ provider = null, now = Date.now() } = {}) {
  const configs = readDeskConfigs();
  const catalog = getListingCatalog();
  const prices = provider?.getPrices ? provider.getPrices() : {};
  const band = entryBand(configs.desk);
  const openPositions = paper.getOpenPositions(prices);

  const rows = catalog.map((listing) => {
    const ageMinutes = Math.max(0, (now - listing.listedAt) / 60_000);
    const ageState = ageBandState(ageMinutes, configs.desk);
    const inWindow = ageState.inBand;
    // Ticker first: a pasted real-mint listing takes its mint/freeze authority from
    // the Solana RPC readout (ticker.onChain) before the honeypot runs - mirror of
    // evaluateListing above.
    const ticker = provider?.getListingTicker ? provider.getListingTicker(listing.symbol) : null;
    const honeypot = evaluateHoneypot({ listing: listingForHoneypot(listing, ticker), filters: configs.honeypot, now });
    const social = evaluateSocial({ listing, config: configs.social, now });
    const smartMoney = getSmartMoneySignal(listing.symbol);
    const pill = riskPillSummary(listing);
    const pillKnown = listing.riskPills != null; // false for pasted migrated coins
    const riskPillSkip = pill.max > Number(configs.desk.maxRiskPill);
    const price = ticker?.price ?? prices[listing.symbol] ?? listing.basePrice;
    const live = ticker?.live === true; // in the live market feed (liveSymbols)
    const onChain = cachedOnChainRisk(ticker, { symbol: listing.symbol, now });
    // Same live-only rule as the gate above: no metric for simulated listings.
    const feedVol = live
      ? provider?.getFeedVolatility?.(listing.symbol, configs.risk?.feedVolatilityTicks) ?? null
      : null;
    const position = openPositions.find((p) => p.symbol === listing.symbol) ?? null;

    let status = 'CANDIDATE';
    let reason = null;
    if (position) {
      status = 'IN_POSITION';
    } else if (ageState.tooYoung) {
      status = 'TOO_YOUNG';
      reason = `Waiting for the ${band.label} entry band (listing is ${Math.round(ageMinutes)}m old, band opens at ${band.minMinutes}m)`;
    } else if (ageState.pastBand) {
      status = 'EXPIRED';
      reason = `Entry band closed (${Math.round(ageMinutes)}m old, band ${band.minMinutes}-${band.maxMinutes}m)`;
    } else if (configs.desk.requireLiveFeed && !live) {
      // Mirror of evaluateListing (keep the two ladders in sync).
      status = 'NON_LIVE_SKIP';
      reason = `No live market feed for ${listing.symbol} (${ticker?.dataSource ?? 'simulated'}) - not in liveSymbols; entries require a resolved live DEX pair (desk.requireLiveFeed)`;
    } else if (!honeypot.passed) {
      status = 'HONEYPOT_SKIP';
      reason = honeypot.summary;
    } else if (riskPillSkip) {
      status = 'RISK_PILL_SKIP';
      reason = `Risk pill '${pill.worstKey}' at ${pill.max}% exceeds the ${configs.desk.maxRiskPill}% ceiling`;
    } else if (onChain.state === 'FAIL') {
      // Mirror of evaluateListing (keep the two ladders in sync).
      status = 'ONCHAIN_SKIP';
      reason = `On-chain risk FAIL (score ${onChain.riskScore ?? 'n/a'}/${onChain.riskScoreCeiling}): ${onChain.reason}`;
    } else if (onChain.state === 'UNKNOWN') {
      status = 'ONCHAIN_UNKNOWN_SKIP';
      reason = `On-chain risk UNKNOWN (fail-closed): ${onChain.reason}`;
    }
    // No smart-money gate: the ledger is a labelled simulator and no verified
    // wallet feed is connected, so the signal is UNKNOWN and excluded.

    const cached = state.aiCache.get(listing.symbol)?.review ?? null;
    const pending = state.pending.get(listing.symbol) ?? null;
    const ai = cached
      ? {
          action: cached.action,
          confidence: cached.confidence,
          rationale: cached.rationale,
          checks: cached.checks,
          provider: cached.provider,
          model: cached.model,
          fallback: Boolean(cached.fallback),
          degraded: Boolean(cached.degraded),
          degradeReason: cached.degradeReason ?? null,
          executable: Boolean(cached.executable),
          approvalId: cached.id,
          ts: cached.ts,
        }
      : status === 'CANDIDATE' || status === 'IN_POSITION'
        ? null
        : { action: 'NO_TRADE', confidence: 0, rationale: reason, checks: [], provider: 'gate', model: 'none', fallback: false, degraded: false, degradeReason: null, executable: false, approvalId: null, ts: null };

    return {
      symbol: listing.symbol,
      name: listing.name,
      category: listing.category,
      mint: listing.mint,
      listedAt: listing.listedAt,
      ageMinutes: r1(ageMinutes),
      inWindow, // inside the ~4h entry band (3h55m-4h05m default)
      waiting: ageState.tooYoung, // too young: band not open yet
      expired: ageState.pastBand, // band closed: never tradeable again
      entryBandOpensAt: new Date(listing.listedAt + band.minMinutes * 60_000).toISOString(),
      entryBandClosesAt: new Date(listing.listedAt + band.maxMinutes * 60_000).toISOString(),
      spawned: Boolean(listing.spawned),
      price,
      listingPrice: ticker?.listingPrice ?? listing.basePrice,
      changeSinceListingPct: r1(ticker?.changeSinceListingPct ?? 0),
      change1hPct: r1(ticker?.change1h ?? 0),
      feedVol4TickPct: feedVol ? r1(feedVol.rangePct) : null, // feed-quality gate metric
      liquidity: ticker?.liquidity ?? listing.liquidity,
      marketCap: ticker?.marketCap ?? listing.marketCap,
      volume24h: ticker?.volume24h ?? listing.baseVolume ?? null,
      dataSource: ticker?.dataSource ?? 'simulated',
      live,
      nonLiveFeed: !live,
      pairAddress: ticker?.pairAddress ?? null,
      dexId: ticker?.dexId ?? null,
      // Pasted migrated coins carry NO simulated pills (riskPills: null): report the
      // pill as UNKNOWN instead of a 0% "none" that would read like a clean score.
      riskPills: pillKnown ? pill.pills : null,
      riskPill: pillKnown ? pill.max : null,
      riskPillKey: pillKnown ? pill.worstKey : 'UNKNOWN',
      riskPillKnown: pillKnown,
      manual: Boolean(listing.manual),
      smartMoneyBias: listing.smartMoneyBias || 'neutral',
      status,
      reason,
      honeypot: {
        passed: honeypot.passed,
        hardSkip: honeypot.hardSkip,
        blockers: honeypot.blockers,
        failedRules: honeypot.failedRules,
        checks: honeypot.checks,
        passedCount: honeypot.passedCount,
        ruleCount: honeypot.ruleCount,
        // Pasted migrated coins have no launch scanner: unmeasurable rules are
        // UNKNOWN (partial), and `passedCount` only counts verified passes.
        partial: Boolean(honeypot.partial),
        verifiedCount: honeypot.verifiedCount ?? null,
        unverified: honeypot.unverified ?? [],
        youngListing: honeypot.youngListing,
        summary: honeypot.summary,
      },
      social: {
        score: social.score,
        qualifies: social.qualifies,
        bonusPct: social.bonusPct,
        mentions1h: social.mentions1h,
        velocityPct: social.velocityPct,
        sentiment: social.sentiment,
        verified: social.verified,
        followers: social.followers,
        members: social.members ?? 0,
        engagementRate: social.engagementRate,
        lastPostMinutes: social.lastPostMinutes,
        handles: social.handles,
        alerts: social.alerts,
        summary: social.summary,
      },
      smartMoney: {
        available: smartMoney.available,
        dataSource: smartMoney.dataSource,
        usedInDecisions: smartMoney.usedInDecisions,
        verdict: smartMoney.verdict,
        skip: smartMoney.skip,
        bonusPct: smartMoney.bonusPct,
        netUsd: smartMoney.netUsd,
        buyUsd: smartMoney.buyUsd,
        sellUsd: smartMoney.sellUsd,
        walletsAccumulating: smartMoney.walletsAccumulating,
        walletsDistributing: smartMoney.walletsDistributing,
        summary: smartMoney.summary,
      },
      // On-chain risk for migrated coins. NOT_APPLICABLE = simulated listing (no
      // real mint, ladder unchanged); FAIL / UNKNOWN are blocking.
      onChain: {
        state: onChain.state,
        blocking: Boolean(onChain.blocking),
        reason: onChain.reason,
        notApplicable: Boolean(onChain.notApplicable),
        mint: onChain.mint,
        venue: onChain.venue,
        pumpMint: onChain.pumpMint,
        riskScore: onChain.riskScore,
        riskScoreCeiling: onChain.riskScoreCeiling,
        thresholds: onChain.thresholds,
        feeBps: onChain.feeBps ?? null,
        liquidity: onChain.liquidity ?? null,
        concentration: onChain.concentration ?? null,
        impact: onChain.impact ?? null,
        creator: onChain.creator ?? null,
        checks: (onChain.checks ?? []).map((c) => ({
          id: c.id,
          label: c.label,
          kind: c.kind,
          status: c.status,
          detail: c.detail,
          blocking: Boolean(c.blocking),
          weight: c.weight ?? 0,
          approx: Boolean(c.approx),
        })),
        approx: onChain.approx ?? null,
        source: onChain.source ?? 'solana-rpc',
        readAt: onChain.readAt ?? null,
        error: onChain.error ?? null,
      },
      ai,
      pending: pending
        ? {
            approvalId: pending.approval?.id ?? null,
            createdAt: pending.createdAt,
            expiresAt: pending.expiresAt,
            reason: pending.reason,
            held: Boolean(pending.held),
            heldAt: pending.heldAt ?? null,
            confirmDetail: pending.confirmDetail ?? null,
          }
        : null,
      position: position
        ? {
            id: position.id,
            qty: position.qty,
            initialQty: position.initialQty,
            entryPrice: position.entryPrice,
            stopLoss: position.stopLoss,
            tpStage: position.tpStage,
            trailActive: position.trailActive,
            trailPct: position.trailPct,
            realizedPnl: position.realizedPnl,
            unrealizedPnlPct: r1(position.unrealizedPnlPct),
            ladder: position.ladder,
          }
        : null,
    };
  });

  const order = { IN_POSITION: 0, CANDIDATE: 1, HONEYPOT_SKIP: 2, NON_LIVE_SKIP: 2, RISK_PILL_SKIP: 3, ONCHAIN_SKIP: 3, ONCHAIN_UNKNOWN_SKIP: 4, SMART_MONEY_SKIP: 4, EXPIRED: 6, TOO_YOUNG: 7 };
  rows.sort((a, b) => (order[a.status] ?? 5) - (order[b.status] ?? 5) || b.listedAt - a.listedAt);
  const count = (status) => rows.filter((r) => r.status === status).length;
  const deskPositions = openPositions.filter((p) => p.source === 'desk' || p.desk === 'new_listing');
  const approvalStats = getApprovalStats();

  return {
    ts: now,
    tick: state.tickCount,
    lastTickAt: state.lastTickAt,
    bootstrapped: state.bootstrapped,
    lastError: state.lastError,
    dataSource: provider?.dataSource ?? 'simulated',
    marketData: typeof provider?.getStatus === 'function' ? provider.getStatus() : null,
    safety: { paperOnly: true, liveTradingSupported: false, tradingMode: 'paper' },
    catalog: catalogLimits(), // { maxSimulated: 34, maxManual: 100, maxCatalog: 134 }
    window: {
      hours: band.centerMinutes / 60, // band centre (kept for API/UI compatibility)
      entry: {
        centerMinutes: band.centerMinutes,
        toleranceMinutes: band.toleranceMinutes,
        minMinutes: band.minMinutes,
        maxMinutes: band.maxMinutes,
        label: band.label,
        rule: `Entries only while the listing is ${band.minMinutes}-${band.maxMinutes}m old (${band.label})`,
      },
      active: rows.filter((r) => r.inWindow).length, // inside the entry band right now
      waiting: rows.filter((r) => r.waiting).length, // too young: band not open yet
      expired: rows.filter((r) => r.expired).length, // band closed
    },
    rules: {
      honeypot: describeHoneypotRules(configs.honeypot),
      riskPill: { maxRiskPill: Number(configs.desk.maxRiskPill), rule: `Any rug/mint/freeze/LP risk pill above ${configs.desk.maxRiskPill}% = SKIP` },
      onChain: onChainRules(),
      window: {
        hours: band.centerMinutes / 60,
        minMinutes: band.minMinutes,
        maxMinutes: band.maxMinutes,
        toleranceMinutes: band.toleranceMinutes,
        label: band.label,
        rule: `Entries only while the listing is ~${band.centerMinutes}m old (${band.label}); younger = TOO_YOUNG, older = EXPIRED`,
      },
      smartMoney: {
        skipOnNetSelling: configs.smartMoney.skipOnNetSelling,
        accumulatingBonusPct: configs.smartMoney.confidenceBonusPct,
        minNetUsd: configs.smartMoney.minNetUsd,
        active: false,
        rule: 'UNKNOWN: no verified wallet feed - the simulated ledger is display-only and never skips or boosts a trade',
      },
      social: {
        minFollowers: configs.social.minFollowers,
        minEngagementRate: configs.social.minEngagementRate,
        confidenceBonusPct: configs.social.confidenceBonusPct,
        active: false,
        rule: 'UNKNOWN: no verified social feed - mentions/velocity/sentiment are not simulated and carry no weight; the bonus is always 0%',
      },
      nonLiveFeed: {
        requireLiveFeed: Boolean(configs.desk.requireLiveFeed),
        rule: configs.desk.requireLiveFeed
          ? 'Entries require the symbol to be in the live market feed (liveSymbols); live=false = NON_LIVE_SKIP (simulated price walk, never traded)'
          : 'Live-feed requirement disabled - simulated listings may be traded (desk.requireLiveFeed = false)',
      },
      entryConfirm: {
        ticks: Math.max(0, Number(configs.desk.entryConfirmTicks) || 0),
        shockMaxPct: Math.max(0, Number(configs.desk.entryShockMaxPct) || 0),
        rule: 'A pending BUY fills only when the plan is >= entryConfirmTicks old AND the feed range over that N-tick window is <= entryShockMaxPct (0 = gate off)',
      },
      convictionSizing: {
        enabled: Boolean(configs.desk.confidenceSizing),
        floor: Number(configs.desk.confidenceSizingFloor),
        rule: 'DeepSeek confidence may only shrink a desk entry: scale = clamp(confidence/100, floor, 1)',
      },
      risk: {
        deskStopLossPct: configs.risk.deskStopLossPct,
        ladder: tpLadder(configs.risk),
        trailPct: configs.risk.tpTrailPct,
        riskPerTradePct: configs.risk.riskPerTradePct,
        maxPositionPct: configs.risk.maxPositionPct,
        maxOpenPositions: configs.risk.maxOpenPositions,
        maxCorrelatedPositions: configs.risk.maxCorrelatedPositions,
        maxTradesPerDay: configs.risk.maxTradesPerDay,
        weeklyLossLimitPct: configs.risk.weeklyLossLimitPct,
        lossStreakCount: configs.risk.lossStreakCount,
        lossStreakCooldownMinutes: configs.risk.lossStreakCooldownMinutes,
        cooldownBars: configs.risk.cooldownBars,
        minHoldBars: configs.risk.minHoldBars,
      },
    },
    config: {
      desk: configs.desk,
      honeypot: configs.honeypot,
      social: configs.social,
      smartMoney: configs.smartMoney,
      deepSeek: configs.deepSeek,
    },
    listings: rows,
    positions: deskPositions,
    pending: [...state.pending.values()].map((p) => ({
      symbol: p.symbol,
      approvalId: p.approval?.id ?? null,
      confidence: p.approval?.confidence ?? null,
      provider: p.approval?.provider ?? null,
      rationale: p.approval?.rationale ?? null,
      createdAt: p.createdAt,
      expiresAt: p.expiresAt,
      reason: p.reason,
      held: Boolean(p.held),
      heldAt: p.heldAt ?? null,
      confirmDetail: p.confirmDetail ?? null,
    })),
    decisions: state.decisions.slice(0, 40),
    smartMoney: {
      board: getSmartMoneyBoard({ listings: catalog, config: configs.smartMoney }),
      cohort: getSmartMoneyCohortSummary(),
    },
    social: { board: getSocialBoard({ listings: catalog, config: configs.social, now }) },
    approvals: {
      recent: listApprovals(25),
      stats: approvalStats,
      ai: getDeepSeekStatus(),
    },
    stats: {
      tracked: rows.length,
      inWindow: rows.filter((r) => r.inWindow).length,
      waiting: count('TOO_YOUNG'),
      expired: count('EXPIRED'),
      candidates: count('CANDIDATE'),
      honeypotSkips: count('HONEYPOT_SKIP'),
      nonLiveSkips: count('NON_LIVE_SKIP'),
      liveListings: rows.filter((r) => r.live).length, // resolved in the live market feed
      riskPillSkips: count('RISK_PILL_SKIP'),
      onChainSkips: count('ONCHAIN_SKIP'),
      onChainUnknownSkips: count('ONCHAIN_UNKNOWN_SKIP'),
      onChainApplicable: rows.filter((r) => r.onChain && !r.onChain.notApplicable).length,
      smartMoneySkips: count('SMART_MONEY_SKIP'),
      inPosition: count('IN_POSITION'),
      pending: state.pending.size,
      pendingHeld: [...state.pending.values()].filter((p) => p.held).length,
      entries: state.entryCount,
      exits: state.exitCount,
      spawns: state.spawnCount,
      restoredListings: state.restoredListings,
      manualTracked: rows.filter((r) => r.manual).length,
      manualPending: pendingManualCount(), // pasted mints still waiting for a DexScreener pair
      aiReviews: approvalStats.total,
      aiCache: {
        hits: state.aiCacheHits,
        misses: state.aiCacheMisses,
        size: state.aiCache.size,
        ttlMinutes: Math.max(1, Number(configs.desk.aiRefreshMinutes) || 5),
      },
      skipCounts: { ...state.skipCounts },
    },
  };
}

// On-demand DeepSeek review for one listing (used by the dashboard button and
// the smoke test). Records the approval audit row but never executes a trade -
// execution stays with deskTick + the paper-only auto-trade path.
export async function reviewListingNow(symbol, { provider = null, now = Date.now() } = {}) {
  if (!provider) return null;
  if (!state.bootstrapped) bootstrapDesk(provider);
  const sym = String(symbol || '').toUpperCase();
  const listing = getListing(sym);
  if (!listing) return null;
  const configs = readDeskConfigs();
  const prices = provider.getPrices();
  // Refresh the on-chain verdict for this listing first so a manual review sees a
  // real read instead of an UNKNOWN "not read yet" verdict.
  await primeOnChainRisk({ tickers: [{ symbol: sym, ticker: provider.getListingTicker?.(sym) ?? null }], reader: provider.rpc ?? null, now }).catch(() => {});
  const ev = evaluateListing({ listing, provider, configs, now, prices });
  state.aiCacheMisses += 1; // manual override always hits the reviewer
  const review = await reviewListingTrade({
    symbol: ev.symbol,
    listing,
    honeypot: ev.honeypot,
    social: ev.social,
    smartMoney: ev.smartMoney,
    market: { price: ev.price, changeSinceListingPct: ev.changeSinceListingPct, change1hPct: ev.change1hPct },
    position: ev.position,
    ticker: ev.ticker, // on-chain context for the review (migrated coins)
    onChain: ev.onChain,
    config: configs.deepSeek,
  });
  state.aiCache.set(ev.symbol, { ts: now, signature: aiInputSignature(ev), review });
  pushDecision({ symbol: ev.symbol, status: ev.status, action: review.action, confidence: review.confidence, detail: `Manual review: ${review.rationale}`, approvalId: review.id, provider: review.provider });
  return {
    symbol: ev.symbol,
    status: ev.status,
    reason: ev.reason,
    inWindow: ev.inWindow,
    entryWindow: ev.entryWindow,
    ageMinutes: ev.ageMinutes,
    price: ev.price,
    honeypot: {
      passed: ev.honeypot.passed,
      blockers: ev.honeypot.blockers,
      passedCount: ev.honeypot.passedCount,
      ruleCount: ev.honeypot.ruleCount,
      partial: Boolean(ev.honeypot.partial),
      verifiedCount: ev.honeypot.verifiedCount ?? null,
      unverified: ev.honeypot.unverified ?? [],
      summary: ev.honeypot.summary,
    },
    riskPill: {
      max: ev.pill.max,
      key: ev.pill.worstKey,
      skip: ev.riskPillSkip,
      known: ev.listing?.riskPills != null, // false for pasted migrated coins (no pill model)
    },
    onChain: {
      state: ev.onChain.state,
      blocking: Boolean(ev.onChain.blocking),
      reason: ev.onChain.reason,
      riskScore: ev.onChain.riskScore,
      riskScoreCeiling: ev.onChain.riskScoreCeiling,
      mint: ev.onChain.mint,
      venue: ev.onChain.venue,
      pumpMint: ev.onChain.pumpMint,
      checks: ev.onChain.checks,
      approx: ev.onChain.approx,
      source: ev.onChain.source,
    },
    social: { score: ev.social.score, qualifies: ev.social.qualifies, bonusPct: ev.social.bonusPct, summary: ev.social.summary },
    smartMoney: { verdict: ev.smartMoney.verdict, skip: ev.smartMoney.skip, bonusPct: ev.smartMoney.bonusPct, netUsd: ev.smartMoney.netUsd, summary: ev.smartMoney.summary },
    review,
  };
}

// Look up a single desk listing row (+ its approval history) for the detail API.
export function getDeskListing(symbol, { provider = null, now = Date.now() } = {}) {
  const sym = String(symbol || '').toUpperCase();
  const desk = getDeskState({ provider, now });
  const row = desk.listings.find((r) => r.symbol === sym) ?? null;
  if (!row) return null;
  return { ...row, approvals: listApprovals(15, sym), rules: desk.rules, safety: desk.safety };
}

export function resetDeskForTests() {
  state.bootstrapped = false;
  state.bootstrappedAt = null;
  state.tickCount = 0;
  state.lastTickAt = null;
  state.lastSpawnAt = 0;
  state.spawnCount = 0;
  state.busy = false;
  state.entryCount = 0;
  state.exitCount = 0;
  state.aiCache.clear();
  state.aiCacheHits = 0;
  state.aiCacheMisses = 0;
  state.pending.clear();
  state.lastStatus.clear();
  state.aiExitHoldAt.clear();
  state.lastEntryAt.clear();
  state.restoredListings = 0;
  state.decisions.length = 0;
  state.skipCounts = { window: 0, honeypot: 0, riskPill: 0, smartMoney: 0, nonLive: 0, onChain: 0, ai: 0 };
  state.lastError = null;
  resetOnChainRiskForTests(); // drop the on-chain verdict cache with the desk state
}

export function getDeskRuntime() {
  return {
    bootstrapped: state.bootstrapped,
    tick: state.tickCount,
    lastTickAt: state.lastTickAt,
    pending: state.pending.size,
    entries: state.entryCount,
    exits: state.exitCount,
    spawns: state.spawnCount,
    lastError: state.lastError,
  };
}
