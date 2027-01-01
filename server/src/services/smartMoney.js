// Smart-money accumulation tracker for new listings.
//
// HONEST / NO SIMULATION IN DECISIONS: the wallet ledger below is a labelled
// SIMULATOR used only for the dashboard "Smart Money Tracker" panel (it is
// flagged simulated:true / usedInDecisions:false everywhere it surfaces).
// Decision-grade smart-money flow requires a verified on-chain feed (Solana
// RPC / Birdeye) which is NOT connected, so getSmartMoneySignal() returns an
// honest UNKNOWN signal with skip:false and bonusPct:0 - it can neither block
// nor boost a trade, and it never contributes a confidence multiplier.
import { execute } from '../db/index.js';
import { hashString, mulberry32 } from '../data/universe.js';
import { getSmartMoneyWallets } from './whaleTracker.js';
import { UNKNOWN } from './tradeBrain.js';

export const SMART_MONEY_UNAVAILABLE_NOTE =
  'Smart-money flow is UNKNOWN: no verified wallet feed is connected - simulated ledger output is display-only and carries no weight in any decision';

export const DEFAULT_SMART_MONEY_CONFIG = {
  enabled: true,
  confidenceBonusPct: 15, // legacy "+15% rule" - INERT: the signal is UNKNOWN while no verified wallet feed exists
  minNetUsd: 25_000,
  minWalletsAccumulating: 2,
  skipOnNetSelling: true,
  minSellPressureUsd: 25_000,
};

const FLOW_DECAY = 0.94;
const round = (v) => Math.round(v);

const ledger = new Map(); // symbol -> { netUsd, buyUsd, sellUsd, txCount, wallets: Map, firstTs, lastTs }
let seeded = false;

function ensureLedger(symbol) {
  if (!ledger.has(symbol)) {
    ledger.set(symbol, { netUsd: 0, buyUsd: 0, sellUsd: 0, txCount: 0, wallets: new Map(), firstTs: 0, lastTs: 0 });
  }
  return ledger.get(symbol);
}

function decayLedger() {
  for (const [, entry] of ledger) {
    entry.netUsd *= FLOW_DECAY;
    entry.buyUsd *= FLOW_DECAY;
    entry.sellUsd *= FLOW_DECAY;
    entry.txCount *= FLOW_DECAY;
    for (const [, w] of entry.wallets) {
      w.buyUsd *= FLOW_DECAY;
      w.sellUsd *= FLOW_DECAY;
    }
  }
}

function applyTx({ wallet, symbol, side, amountUsd, amountToken, ts, ref, persist = true }) {
  if (persist) {
    execute(
      'INSERT INTO whale_transactions (ts, wallet_id, symbol, side, amount_usd, amount_token, tx_ref) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [ts, wallet.id, symbol, side, amountUsd, amountToken, ref]
    );
    execute('UPDATE whale_wallets SET last_active_at = ? WHERE id = ?', [ts, wallet.id]);
  }
  const entry = ensureLedger(symbol);
  const signed = side === 'BUY' ? amountUsd : -amountUsd;
  entry.netUsd += signed;
  if (side === 'BUY') entry.buyUsd += amountUsd;
  else entry.sellUsd += amountUsd;
  entry.txCount += 1;
  if (!entry.firstTs || ts < entry.firstTs) entry.firstTs = ts;
  if (ts > entry.lastTs) entry.lastTs = ts;
  const walletEntry = entry.wallets.get(wallet.id) ?? { label: wallet.label, buyUsd: 0, sellUsd: 0, txCount: 0, lastTs: 0 };
  if (side === 'BUY') walletEntry.buyUsd += amountUsd;
  else walletEntry.sellUsd += amountUsd;
  walletEntry.txCount += 1;
  walletEntry.lastTs = ts;
  entry.wallets.set(wallet.id, walletEntry);
  return entry;
}

function biasBuyProbability(bias) {
  if (bias === 'accumulating') return 0.84;
  if (bias === 'distributing') return 0.18;
  return 0.5;
}

// Seed a deterministic history window so the tracker is populated immediately
// after a fresh start (and the SKIP rule has data to act on).
export function seedSmartMoneyHistory({ listings = [], prices = {}, now = Date.now() } = {}) {
  const cohort = getSmartMoneyWallets();
  if (!cohort.length) return 0;
  let inserted = 0;
  for (const listing of listings) {
    const rand = mulberry32(hashString(`smart-money-seed:${listing.symbol}`));
    const bias = listing.smartMoneyBias || 'neutral';
    const plan = bias === 'accumulating' ? ['BUY', 'BUY', 'BUY', 'SELL', 'BUY'] : bias === 'distributing' ? ['SELL', 'SELL', 'SELL', 'BUY', 'SELL'] : ['BUY', 'SELL', 'BUY', 'SELL'];
    const price = prices[listing.symbol] ?? listing.basePrice;
    for (let i = 0; i < plan.length; i += 1) {
      const wallet = cohort[Math.floor(rand() * cohort.length)];
      const side = plan[i];
      const amountUsd = Math.round(18_000 * Math.exp(rand() * 2.6));
      const ts = now - Math.round((plan.length - i) * (9 + rand() * 9) * 60_000);
      const ref = `SIM-SM-${listing.symbol}-${ts.toString(36)}-${i}`;
      applyTx({ wallet, symbol: listing.symbol, side, amountUsd, amountToken: amountUsd / price, ts, ref });
      inserted += 1;
    }
  }
  seeded = true;
  return inserted;
}

export function isSmartMoneySeeded() {
  return seeded;
}

// Advance one engine tick of simulated smart-money activity.
export function smartMoneyTick({ listings = [], prices = {}, now = Date.now(), random = Math.random } = {}) {
  const cohort = getSmartMoneyWallets();
  if (!cohort.length) return [];
  decayLedger();
  const inserted = [];
  for (const listing of listings) {
    if (random() > 0.16) continue;
    const bias = listing.smartMoneyBias || 'neutral';
    const wallet = cohort[Math.floor(random() * cohort.length)];
    const side = random() < biasBuyProbability(bias) ? 'BUY' : 'SELL';
    const amountUsd = Math.round(20_000 * Math.exp(random() * 3.1));
    const price = prices[listing.symbol] ?? listing.basePrice;
    const ref = `SIM-SM-${listing.symbol}-${now.toString(36)}-${Math.floor(random() * 1e6).toString(36)}`;
    applyTx({ wallet, symbol: listing.symbol, side, amountUsd, amountToken: amountUsd / price, ts: now, ref });
    inserted.push({ wallet: wallet.label, symbol: listing.symbol, side, amountUsd });
  }
  return inserted;
}
// Decision-grade smart-money signal. There is no verified wallet feed, so the
// answer is an honest UNKNOWN: it never skips and never adds a bonus.
export function getSmartMoneySignal(symbol) {
  return {
    symbol,
    available: false,
    dataSource: UNKNOWN,
    verdict: UNKNOWN,
    skip: false,
    bonusPct: 0,
    multiplier: 1,
    netUsd: null,
    buyUsd: null,
    sellUsd: null,
    txCount: null,
    walletsAccumulating: null,
    walletsDistributing: null,
    wallets: [],
    lastTs: null,
    simulated: false,
    usedInDecisions: true,
    summary: SMART_MONEY_UNAVAILABLE_NOTE,
  };
}

// SIMULATED ledger output - display only (dashboard panel). Never a decision
// input: every consumer must present it as simulated.
export function getSimulatedSmartMoneySignal(symbol, config = {}) {
  const cfg = { ...DEFAULT_SMART_MONEY_CONFIG, ...config };
  const entry = ledger.get(symbol);
  if (!entry || entry.txCount < 0.05) {
    return {
      symbol,
      verdict: 'NEUTRAL',
      skip: false,
      bonusPct: 0,
      multiplier: 1,
      netUsd: 0,
      buyUsd: 0,
      sellUsd: 0,
      txCount: 0,
      walletsAccumulating: 0,
      walletsDistributing: 0,
      wallets: [],
      lastTs: 0,
      summary: 'No smart-money activity tracked yet',
    };
  }
  const netUsd = round(entry.netUsd);
  const buyUsd = round(entry.buyUsd);
  const sellUsd = round(entry.sellUsd);
  const txCount = round(entry.txCount);
  const wallets = [...entry.wallets.entries()]
    .map(([id, w]) => {
      const net = round(w.buyUsd - w.sellUsd);
      return {
        id,
        label: w.label,
        netUsd: net,
        buyUsd: round(w.buyUsd),
        sellUsd: round(w.sellUsd),
        txCount: round(w.txCount),
        lastTs: w.lastTs,
        stance: net > 0 ? 'accumulating' : net < 0 ? 'distributing' : 'flat',
      };
    })
    .sort((a, b) => b.netUsd - a.netUsd);
  const walletsAccumulating = wallets.filter((w) => w.netUsd > 0).length;
  const walletsDistributing = wallets.filter((w) => w.netUsd < 0).length;

  const accumulating = Boolean(
    cfg.enabled && netUsd >= cfg.minNetUsd && walletsAccumulating >= cfg.minWalletsAccumulating && buyUsd > sellUsd
  );
  const distributing = Boolean(netUsd <= -cfg.minSellPressureUsd && sellUsd > buyUsd && walletsDistributing >= 1);
  const skip = Boolean(cfg.enabled && cfg.skipOnNetSelling && distributing);
  const verdict = accumulating ? 'ACCUMULATING' : distributing ? 'DISTRIBUTING' : 'NEUTRAL';
  const bonusPct = accumulating ? cfg.confidenceBonusPct : 0;

  let summary;
  if (accumulating) {
    summary = `Smart money accumulating: ${walletsAccumulating} wallets net +$${netUsd.toLocaleString('en-US')} - +${bonusPct}% confidence`;
  } else if (distributing) {
    summary = `Smart money net selling: ${walletsDistributing} wallets distributing $${Math.abs(netUsd).toLocaleString('en-US')} - SKIP${cfg.skipOnNetSelling ? '' : ' (rule disabled)'}`;
  } else {
    summary = `Smart-money flow neutral (net ${netUsd >= 0 ? '+' : '-'}$${Math.abs(netUsd).toLocaleString('en-US')}, ${walletsAccumulating} buying / ${walletsDistributing} selling)`;
  }

  return {
    symbol,
    verdict,
    skip,
    bonusPct,
    multiplier: 1 + bonusPct / 100,
    netUsd,
    buyUsd,
    sellUsd,
    txCount,
    walletsAccumulating,
    walletsDistributing,
    wallets,
    lastTs: entry.lastTs,
    summary,
  };
}

// Board rows for the Smart Money Tracker panel: SIMULATED display only. The
// decision-grade verdict is always UNKNOWN (see getSmartMoneySignal); the
// modelled numbers ride under `simulated*` fields and are never used in a
// trade decision.
export function getSmartMoneyBoard({ listings = [], config = {} } = {}) {
  return listings
    .map((listing) => {
      const sim = getSimulatedSmartMoneySignal(listing.symbol, config);
      return {
        symbol: listing.symbol,
        name: listing.name,
        category: listing.category,
        bias: listing.smartMoneyBias || 'neutral',
        available: false,
        dataSource: 'simulated',
        simulated: true,
        usedInDecisions: false,
        verdict: UNKNOWN,
        simulatedVerdict: sim.verdict,
        skip: false,
        bonusPct: 0,
        netUsd: sim.netUsd,
        buyUsd: sim.buyUsd,
        sellUsd: sim.sellUsd,
        txCount: sim.txCount,
        walletsAccumulating: sim.walletsAccumulating,
        walletsDistributing: sim.walletsDistributing,
        wallets: sim.wallets,
        lastTs: sim.lastTs,
        summary: `SIMULATED DISPLAY ONLY (not used in any decision) - modelled ${String(sim.verdict).toLowerCase()} flow; real smart-money flow is UNKNOWN`,
      };
    })
    .sort((a, b) => b.netUsd - a.netUsd);
}

export function getSmartMoneyCohortSummary() {
  const wallets = getSmartMoneyWallets();
  let trackedInListings = 0;
  for (const [, entry] of ledger) trackedInListings += Math.abs(entry.netUsd);
  return {
    cohortSize: wallets.length,
    wallets: wallets.map((w) => ({ label: w.label, tier: w.tier, balanceUsd: w.balanceUsd, pnl30dPct: w.pnl30dPct, winRate: w.winRate, tags: w.tags })),
    listingsTracked: ledger.size,
    grossTrackedUsd: round(trackedInListings),
    dataSource: 'simulated',
    simulated: true,
    usedInDecisions: false,
    note: SMART_MONEY_UNAVAILABLE_NOTE,
  };
}

export function resetSmartMoneyForTests() {
  ledger.clear();
  seeded = false;
}
