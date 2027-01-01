// Whale wallet tracker. Tracks a labelled set of wallets and maintains a
// per-symbol exponential net-flow model. In this build the wallet activity is
// simulated; the analytics surface (flows, activity, wallet stats) is ready
// for an on-chain adapter (Solana RPC / Birdeye) later.
import { execute, query, queryOne, transaction } from '../db/index.js';
import { TOKENS, WHALE_SEEDS } from '../data/universe.js';

const FLOW_DECAY = 0.92;
const KEEP_TX = 400;
const flows = new Map(); // symbol -> { netUsd, buyUsd, sellUsd, txCount, lastTs }

export function ensureWallets() {
  const count = queryOne('SELECT COUNT(*) AS c FROM whale_wallets').c;
  if (count > 0) return query('SELECT * FROM whale_wallets ORDER BY balance_usd DESC');
  const now = Date.now();
  transaction(() => {
    for (const seed of WHALE_SEEDS) {
      execute(
        'INSERT INTO whale_wallets (address, label, tier, balance_usd, pnl_30d_pct, win_rate, tags, last_active_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [seed.address, seed.label, seed.tier, seed.balanceUsd, seed.pnl30dPct, seed.winRate, seed.tags, now]
      );
    }
  });
  return query('SELECT * FROM whale_wallets ORDER BY balance_usd DESC');
}

function ensureFlow(symbol) {
  if (!flows.has(symbol)) flows.set(symbol, { netUsd: 0, buyUsd: 0, sellUsd: 0, txCount: 0, lastTs: 0 });
  return flows.get(symbol);
}

function decayFlows() {
  for (const [, flow] of flows) {
    flow.netUsd *= FLOW_DECAY;
    flow.buyUsd *= FLOW_DECAY;
    flow.sellUsd *= FLOW_DECAY;
    flow.txCount *= FLOW_DECAY;
  }
}

// Advance one engine tick: decay flows and generate simulated whale activity.
export function whaleTick({ prices = {}, regime = 'CHOP', random = Math.random } = {}) {
  const wallets = ensureWallets();
  decayFlows();
  const count = Math.floor(0.4 + random() * 2.4); // 0..~2.8 transactions per tick
  const buyBias = regime === 'RISK_OFF' ? 0.4 : regime === 'RISK_ON_TREND' ? 0.62 : 0.53;
  const inserted = [];
  for (let i = 0; i < count; i += 1) {
    const wallet = wallets[Math.floor(random() * wallets.length)];
    const token = TOKENS[Math.floor(random() * TOKENS.length)];
    const side = random() < buyBias ? 'BUY' : 'SELL';
    const amountUsd = Math.round(25_000 * Math.exp(random() * 4.2));
    const price = prices[token.symbol] ?? token.basePrice;
    const amountToken = amountUsd / price;
    const ts = Date.now();
    const ref = `SIM-${token.symbol}-${ts.toString(36)}-${Math.floor(random() * 1e6).toString(36)}`;
    execute(
      'INSERT INTO whale_transactions (ts, wallet_id, symbol, side, amount_usd, amount_token, tx_ref) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [ts, wallet.id, token.symbol, side, amountUsd, amountToken, ref]
    );
    execute('UPDATE whale_wallets SET last_active_at = ? WHERE id = ?', [ts, wallet.id]);
    const flow = ensureFlow(token.symbol);
    flow.netUsd += side === 'BUY' ? amountUsd : -amountUsd;
    if (side === 'BUY') flow.buyUsd += amountUsd;
    else flow.sellUsd += amountUsd;
    flow.txCount += 1;
    flow.lastTs = ts;
    inserted.push({ wallet: wallet.label, symbol: token.symbol, side, amountUsd });
  }
  execute('DELETE FROM whale_transactions WHERE id NOT IN (SELECT id FROM whale_transactions ORDER BY id DESC LIMIT ?)', [KEEP_TX]);
  return inserted;
}

// SIMULATED flow model - display only (Whales page, overview). Never a decision
// input while no verified on-chain wallet feed exists.
export function getSimulatedFlow(symbol) {
  const flow = flows.get(symbol);
  if (!flow) {
    return { symbol, netUsd: 0, buyUsd: 0, sellUsd: 0, txCount: 0, bias: 'NEUTRAL', lastTs: 0, simulated: true, dataSource: 'simulated', usedInDecisions: false };
  }
  const netUsd = Math.round(flow.netUsd);
  let bias = 'NEUTRAL';
  if (netUsd >= 250_000) bias = 'ACCUMULATION';
  else if (netUsd <= -250_000) bias = 'DISTRIBUTION';
  return {
    symbol,
    netUsd,
    buyUsd: Math.round(flow.buyUsd),
    sellUsd: Math.round(flow.sellUsd),
    txCount: Math.round(flow.txCount),
    bias,
    lastTs: flow.lastTs,
    simulated: true,
    dataSource: 'simulated',
    usedInDecisions: false,
  };
}

// Decision-grade flow: the simulated ledger above is NOT a verified feed, so
// every decision path reads this honest UNKNOWN placeholder instead.
export function getFlow(symbol) {
  return {
    symbol,
    available: false,
    dataSource: 'UNKNOWN',
    bias: 'UNKNOWN',
    netUsd: null,
    buyUsd: null,
    sellUsd: null,
    txCount: null,
    lastTs: null,
    simulated: false,
    usedInDecisions: true,
    summary: 'Whale flow is UNKNOWN: the tracked-wallet ledger is simulated and no verified on-chain flow feed is connected',
  };
}

export function getAllFlows() {
  return TOKENS.map((t) => getSimulatedFlow(t.symbol)).sort((a, b) => Math.abs(b.netUsd) - Math.abs(a.netUsd));
}

export function getWallets() {
  return ensureWallets().map((w) => ({
    id: w.id,
    address: w.address,
    label: w.label,
    tier: w.tier,
    balanceUsd: w.balance_usd,
    pnl30dPct: w.pnl_30d_pct,
    winRate: w.win_rate,
    tags: safeParse(w.tags, []),
    lastActiveAt: w.last_active_at,
  }));
}

// Wallets tagged 'smart-money' are the cohort the new-listing desk follows.
export function getSmartMoneyWallets() {
  return getWallets().filter((w) => Array.isArray(w.tags) && w.tags.includes('smart-money'));
}

export function getWhaleActivity(limit = 50) {
  const rows = query(
    `SELECT t.id, t.ts, t.symbol, t.side, t.amount_usd, t.amount_token, t.tx_ref, w.label, w.address, w.tier
     FROM whale_transactions t JOIN whale_wallets w ON w.id = t.wallet_id
     ORDER BY t.id DESC LIMIT ?`,
    [limit]
  );
  return rows.map((r) => ({
    id: r.id,
    ts: r.ts,
    symbol: r.symbol,
    side: r.side,
    amountUsd: r.amount_usd,
    amountToken: r.amount_token,
    txRef: r.tx_ref,
    wallet: r.label,
    walletAddress: r.address,
    walletTier: r.tier,
  }));
}

export function getWhaleSummary() {
  const wallets = getWallets();
  const flows = getAllFlows();
  const totalTrackedUsd = wallets.reduce((sum, w) => sum + w.balanceUsd, 0);
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  const recent = query('SELECT side, amount_usd FROM whale_transactions WHERE ts >= ?', [dayAgo]);
  let buyUsd = 0;
  let sellUsd = 0;
  for (const r of recent) {
    if (r.side === 'BUY') buyUsd += r.amount_usd;
    else sellUsd += r.amount_usd;
  }
  return {
    walletsTracked: wallets.length,
    totalTrackedUsd,
    buyVolumeUsd: buyUsd,
    sellVolumeUsd: sellUsd,
    netFlowUsd: buyUsd - sellUsd,
    txCount: recent.length,
    accumulation: flows.filter((f) => f.bias === 'ACCUMULATION').slice(0, 5),
    distribution: flows.filter((f) => f.bias === 'DISTRIBUTION').slice(0, 5),
    dataSource: 'simulated',
    simulated: true,
    usedInDecisions: false,
    note: 'Simulated whale activity for display only - never used in any trade decision (decision-grade flow is UNKNOWN)',
  };
}

function safeParse(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}
