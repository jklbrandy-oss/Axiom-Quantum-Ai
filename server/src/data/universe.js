// Simulated market universe for the foundation build.
// A real provider adapter (Birdeye / Jupiter / DEX Screener / Solana RPC) can
// replace this later behind the same market provider interface.

export const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashString(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function pseudoAddress(seedText, length = 44) {
  const rand = mulberry32(hashString(seedText));
  let out = 'SIM';
  while (out.length < length) out += BASE58[Math.floor(rand() * BASE58.length)];
  return out;
}

// volatility = per-bar (5m simulated) return stdev, drift = per-bar drift,
// cycle/cycleAmp = slow wave that creates trends and reversals.
const RAW_TOKENS = [
  ['SOL', 'Solana', 'solana', 'Layer 1', 184.25, 0.022, 0.00035, 90, 0.0022, 480e6, 86e9, 12e6],
  ['BTC', 'Bitcoin', 'bitcoin', 'Store of Value', 68450, 0.013, 0.00018, 110, 0.0014, 2.9e9, 1.35e12, 48e6],
  ['ETH', 'Ethereum', 'ethereum', 'Layer 1', 3520, 0.016, 0.00022, 95, 0.0018, 1.4e9, 420e9, 26e6],
  ['JUP', 'Jupiter', 'solana', 'DeFi Aggregator', 1.18, 0.034, 0.0004, 70, 0.004, 62e6, 1.6e9, 5.2e6],
  ['RAY', 'Raydium', 'solana', 'DeFi', 2.34, 0.036, 0.0003, 78, 0.0045, 38e6, 620e6, 3.1e6],
  ['JTO', 'Jito', 'solana', 'Liquid Staking', 2.86, 0.033, 0.00028, 84, 0.0038, 34e6, 780e6, 2.4e6],
  ['PYTH', 'Pyth Network', 'solana', 'Oracle', 0.42, 0.04, -0.00012, 66, 0.005, 18e6, 1.1e9, 1.9e6],
  ['TNSR', 'Tensor', 'solana', 'NFT Infrastructure', 0.68, 0.045, -0.0002, 60, 0.006, 9.5e6, 210e6, 1.1e6],
  ['ORCA', 'Orca', 'solana', 'DeFi', 3.12, 0.035, 0.00025, 76, 0.004, 14e6, 340e6, 1.3e6],
  ['DRIFT', 'Drift Protocol', 'solana', 'Perp DEX', 1.42, 0.048, 0.0002, 64, 0.0065, 11e6, 290e6, 1.6e6],
  ['WIF', 'dogwifhat', 'solana', 'Meme', 2.21, 0.062, -0.00035, 52, 0.009, 26e6, 2.2e9, 4.8e6],
  ['BONK', 'Bonk', 'solana', 'Meme', 0.0000245, 0.07, 0.00045, 48, 0.011, 22e6, 2.6e9, 5.5e6],
  ['POPCAT', 'Popcat', 'solana', 'Meme', 0.94, 0.078, 0.0003, 45, 0.012, 8.2e6, 920e6, 2.9e6],
  ['MEW', 'cat in a dogs world', 'solana', 'Meme', 0.0062, 0.082, -0.0003, 44, 0.013, 4.1e6, 560e6, 1.7e6],
];

export const TOKENS = RAW_TOKENS.map(([symbol, name, chain, category, basePrice, volatility, drift, cycle, cycleAmp, liquidity, marketCap, baseVolume]) => ({
  symbol, name, chain, category, basePrice, volatility, drift, cycle, cycleAmp, liquidity, marketCap, baseVolume,
  mint: pseudoAddress(`mint:${symbol}`),
  simulated: true,
}));

export const WHALE_SEEDS = [
  { label: 'Aurelia Capital', tier: 'fund', balanceUsd: 184e6, pnl30dPct: 24.6, winRate: 0.68, tags: ['smart-money', 'fund'] },
  { label: 'Solana Whale 01', tier: 'mega-whale', balanceUsd: 142e6, pnl30dPct: 11.2, winRate: 0.58, tags: ['whale', 'holder'] },
  { label: 'Market Maker Delta', tier: 'fund', balanceUsd: 96.5e6, pnl30dPct: 6.4, winRate: 0.61, tags: ['market-maker', 'liquidity'] },
  { label: 'Early Accumulator', tier: 'smart-money', balanceUsd: 38.2e6, pnl30dPct: 47.8, winRate: 0.72, tags: ['smart-money', 'early-buyer'] },
  { label: 'Quant Fund Sigma', tier: 'fund', balanceUsd: 71.4e6, pnl30dPct: 18.9, winRate: 0.64, tags: ['fund', 'momentum'] },
  { label: 'Validator Treasury', tier: 'whale', balanceUsd: 54.8e6, pnl30dPct: 4.1, winRate: 0.55, tags: ['validator', 'staking'] },
  { label: 'Meme Rotation Desk', tier: 'whale', balanceUsd: 12.6e6, pnl30dPct: 62.3, winRate: 0.49, tags: ['trader', 'momentum'] },
  { label: 'Steady Hands Fund', tier: 'fund', balanceUsd: 87.9e6, pnl30dPct: 9.7, winRate: 0.66, tags: ['fund', 'long-term'] },
  { label: 'Delta Neutral Desk', tier: 'whale', balanceUsd: 29.3e6, pnl30dPct: 7.8, winRate: 0.63, tags: ['arbitrage', 'hedge-fund'] },
  { label: 'Retail Whale 07', tier: 'whale', balanceUsd: 8.4e6, pnl30dPct: -6.2, winRate: 0.44, tags: ['whale', 'retail'] },
  // Smart-money cohort tracked by the new-listing desk for accumulation signals.
  { label: 'Helios Alpha', tier: 'smart-money', balanceUsd: 44.6e6, pnl30dPct: 38.2, winRate: 0.7, tags: ['smart-money', 'early-buyer'] },
  { label: 'Kestrel Capital', tier: 'fund', balanceUsd: 63.1e6, pnl30dPct: 27.4, winRate: 0.67, tags: ['smart-money', 'fund'] },
  { label: 'Orbit Momentum', tier: 'smart-money', balanceUsd: 21.8e6, pnl30dPct: 55.9, winRate: 0.71, tags: ['smart-money', 'momentum'] },
  { label: 'Nova Early Fund', tier: 'smart-money', balanceUsd: 17.5e6, pnl30dPct: 68.4, winRate: 0.74, tags: ['smart-money', 'early-buyer'] },
].map((seed, index) => ({
  ...seed,
  address: pseudoAddress(`whale:${index}:${seed.label}`),
  tags: JSON.stringify(seed.tags),
}));
