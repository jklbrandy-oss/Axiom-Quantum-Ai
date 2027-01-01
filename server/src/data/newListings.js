// Simulated new-listing catalog for the honeypot-filtered launch desk.
// Each listing carries the on-chain safety metadata a real launch scanner would
// read from GoPlus / CryptoShield / Solana RPC (mint + freeze authority, tax,
// LP lock, sell simulation, blacklist functions, holder concentration, risk
// pills) plus social handles and a smart-money flow bias used by the simulator.
//
// The catalog is hydrated lazily: `listedAt = now - ageMinutes` at first use so
// token ages advance in real time while the server is running. A fresh listing
// is spawned periodically by the desk so the 3h55m-4h05m entry band (centre 4h)
// keeps being fed; the desk persists `listedAt` per symbol (settings key
// `deskListings`) and replays spawned listings via restoreSpawn() so ages
// survive a server restart.
import { BASE58, hashString, mulberry32 } from './universe.js';

function pseudoAddress(seedText, length = 44) {
  const rand = mulberry32(hashString(seedText));
  let out = 'SIM';
  while (out.length < length) out += BASE58[Math.floor(rand() * BASE58.length)];
  return out;
}

const TRAITS = { volatility: 0.095, drift: 0.0004, cycle: 36, cycleAmp: 0.012 };

// Launch metadata defaults: a clean token. Seeds override only what fails.
function cleanLaunch() {
  return {
    mintAuthorityRenounced: true,
    freezeAuthorityRenounced: true,
    sellTaxPct: 1.5,
    buyTaxPct: 1.5,
    ownerCanModifyTax: false,
    lpLocked: true,
    lpBurned: false,
    lpLockedPct: 100,
    lpOwner: 'locker', // 'locker' | 'burn' | 'deployer'
    sellSimulation: { passed: true, method: 'dust-test', slippagePct: 0.8, latencyMs: 420, note: 'Dust sell routed successfully' },
    blacklistEnabled: false,
    ownerCanBlacklist: false,
    pauseEnabled: false,
    topHolderPct: 18,
    top10HolderPct: 34,
  };
}

// riskPills: simulated rug / mint / freeze / LP risk scores (0-100%).
function cleanPills(overrides = {}) {
  return { rug: 6, mint: 2, freeze: 2, lp: 5, ...overrides };
}

// Socials: minutes-ago fields are converted to timestamps at evaluation time.
function socials({ x = null, telegram = null, website = null } = {}) {
  if (!x && !telegram && !website) return null;
  return { x, telegram, website };
}

const RAW_LISTINGS = [
  {
    symbol: 'NOVA',
    name: 'Nova Launch',
    category: 'AI Agents',
    ageMinutes: 8, // < 30m -> young-listing guard (LP locked + authorities renounced)
    basePrice: 0.0042,
    volatility: 0.105,
    drift: 0.0007,
    cycle: 32,
    cycleAmp: 0.013,
    liquidity: 640_000,
    marketCap: 8_400_000,
    baseVolume: 980_000,
    launch: { ...cleanLaunch(), sellTaxPct: 1.0, buyTaxPct: 1.0, lpLockedPct: 100, topHolderPct: 11.5, top10HolderPct: 26 },
    riskPills: cleanPills({ rug: 5, mint: 1, freeze: 1, lp: 4 }),
    socials: socials({
      x: { handle: '@novalaunch', verified: true, followers: 42_300, engagementRate: 4.8, lastPostMinutes: 12 },
      telegram: { handle: 't.me/novalaunch', verified: true, members: 18_400, lastMessageMinutes: 2 },
      website: { url: 'https://novalaunch.xyz', verified: true, lastCheckedMinutes: 4 },
    }),
    smartMoneyBias: 'accumulating',
  },
  {
    symbol: 'GLXY',
    name: 'Galaxy Grid',
    category: 'DePIN',
    ageMinutes: 24, // young listing, safe
    basePrice: 0.0215,
    volatility: 0.088,
    drift: 0.00045,
    cycle: 40,
    cycleAmp: 0.01,
    liquidity: 520_000,
    marketCap: 6_100_000,
    baseVolume: 740_000,
    launch: { ...cleanLaunch(), sellTaxPct: 2.0, buyTaxPct: 2.0, lpOwner: 'burn', lpBurned: true, lpLocked: false, lpLockedPct: 100, topHolderPct: 21.4, top10HolderPct: 39 },
    riskPills: cleanPills({ rug: 8, mint: 2, freeze: 3, lp: 6 }),
    socials: socials({
      x: { handle: '@galaxygrid_io', verified: true, followers: 15_400, engagementRate: 3.1, lastPostMinutes: 95 },
      telegram: { handle: 't.me/galaxygrid', verified: true, members: 6_200, lastMessageMinutes: 25 },
      website: { url: 'https://galaxygrid.io', verified: true, lastCheckedMinutes: 30 },
    }),
    smartMoneyBias: 'accumulating',
  },
  {
    symbol: 'ZAP',
    name: 'Zapstream',
    category: 'Meme',
    ageMinutes: 47,
    basePrice: 0.00084,
    volatility: 0.115,
    drift: 0.0002,
    cycle: 34,
    cycleAmp: 0.015,
    liquidity: 310_000,
    marketCap: 3_900_000,
    baseVolume: 460_000,
    launch: { ...cleanLaunch(), sellTaxPct: 3.0, buyTaxPct: 3.0, topHolderPct: 28.6, top10HolderPct: 44 },
    riskPills: cleanPills({ rug: 12, mint: 4, freeze: 4, lp: 9 }),
    socials: socials({
      x: { handle: '@zapstream_sol', verified: false, followers: 7_800, engagementRate: 1.9, lastPostMinutes: 300 },
      telegram: { handle: 't.me/zapstream', verified: false, members: 3_100, lastMessageMinutes: 180 },
    }),
    smartMoneyBias: 'neutral',
  },
  {
    symbol: 'PEPE2',
    name: 'Pepe Two',
    category: 'Meme',
    ageMinutes: 62,
    basePrice: 0.00031,
    volatility: 0.13,
    drift: 0.0003,
    cycle: 28,
    cycleAmp: 0.017,
    liquidity: 190_000,
    marketCap: 2_100_000,
    baseVolume: 340_000,
    launch: { ...cleanLaunch(), sellTaxPct: 18.0, buyTaxPct: 6.0, ownerCanModifyTax: true, topHolderPct: 32.2 },
    riskPills: cleanPills({ rug: 28, mint: 5, freeze: 5, lp: 22 }),
    socials: socials({
      x: { handle: '@pepetwo_sol', verified: false, followers: 4_400, engagementRate: 1.2, lastPostMinutes: 600 },
    }),
    smartMoneyBias: 'neutral',
  },
  {
    symbol: 'RUGME',
    name: 'Rug Me Not',
    category: 'Meme',
    ageMinutes: 15, // young listing with every red flag -> young guard + honeypot fail
    basePrice: 0.00012,
    volatility: 0.15,
    drift: -0.0006,
    cycle: 26,
    cycleAmp: 0.02,
    liquidity: 92_000,
    marketCap: 900_000,
    baseVolume: 210_000,
    launch: {
      ...cleanLaunch(),
      mintAuthorityRenounced: false,
      freezeAuthorityRenounced: false,
      sellTaxPct: 25.0,
      buyTaxPct: 10.0,
      ownerCanModifyTax: true,
      lpLocked: false,
      lpBurned: false,
      lpLockedPct: 0,
      lpOwner: 'deployer',
      sellSimulation: { passed: false, method: 'dust-test', slippagePct: 100, latencyMs: 0, note: 'Simulated sell reverted: transfer blocked' },
      blacklistEnabled: true,
      ownerCanBlacklist: true,
      topHolderPct: 68.4,
      top10HolderPct: 92,
    },
    riskPills: cleanPills({ rug: 42, mint: 35, freeze: 33, lp: 61 }),
    socials: socials({
      x: { handle: '@rugmenot', verified: false, followers: 1_900, engagementRate: 0.4, lastPostMinutes: 2_000 },
    }),
    smartMoneyBias: 'distributing',
  },
  {
    symbol: 'SNPR',
    name: 'Sniper Cat',
    category: 'Meme',
    ageMinutes: 110,
    basePrice: 0.0018,
    volatility: 0.12,
    drift: 0.00025,
    cycle: 38,
    cycleAmp: 0.014,
    liquidity: 240_000,
    marketCap: 2_800_000,
    baseVolume: 390_000,
    launch: { ...cleanLaunch(), sellTaxPct: 4.0, buyTaxPct: 4.0, topHolderPct: 54.2, top10HolderPct: 78 },
    riskPills: cleanPills({ rug: 18, mint: 3, freeze: 3, lp: 31 }),
    socials: socials({
      x: { handle: '@snipercat_sol', verified: true, followers: 22_500, engagementRate: 2.6, lastPostMinutes: 120 },
      telegram: { handle: 't.me/snipercat', verified: true, members: 9_400, lastMessageMinutes: 40 },
    }),
    smartMoneyBias: 'accumulating',
  },
  {
    symbol: 'MINTY',
    name: 'Minty Fresh',
    category: 'AI Agents',
    ageMinutes: 130,
    basePrice: 0.0096,
    volatility: 0.1,
    drift: 0.0003,
    cycle: 42,
    cycleAmp: 0.012,
    liquidity: 280_000,
    marketCap: 4_200_000,
    baseVolume: 310_000,
    launch: { ...cleanLaunch(), mintAuthorityRenounced: false, sellTaxPct: 2.0, buyTaxPct: 2.0, topHolderPct: 24.1 },
    riskPills: cleanPills({ rug: 9, mint: 26, freeze: 3, lp: 7 }),
    socials: socials({
      x: { handle: '@mintyfresh_sol', verified: true, followers: 31_000, engagementRate: 3.3, lastPostMinutes: 55 },
    }),
    smartMoneyBias: 'neutral',
  },
  {
    symbol: 'LOCKD',
    name: 'Locked Out',
    category: 'DeFi',
    ageMinutes: 20, // young listing whose LP is still held by the deployer
    basePrice: 0.0152,
    volatility: 0.09,
    drift: 0.0002,
    cycle: 44,
    cycleAmp: 0.011,
    liquidity: 210_000,
    marketCap: 3_100_000,
    baseVolume: 260_000,
    launch: { ...cleanLaunch(), sellTaxPct: 2.5, buyTaxPct: 2.5, lpLocked: false, lpBurned: false, lpLockedPct: 0, lpOwner: 'deployer', topHolderPct: 26.8 },
    riskPills: cleanPills({ rug: 14, mint: 2, freeze: 2, lp: 24 }),
    socials: socials({
      x: { handle: '@lockedout_defi', verified: true, followers: 12_900, engagementRate: 2.1, lastPostMinutes: 180 },
      website: { url: 'https://lockedout.fi', verified: true, lastCheckedMinutes: 60 },
    }),
    smartMoneyBias: 'neutral',
  },
  {
    symbol: 'OLDIE',
    name: 'Oldie Goldie',
    category: 'Gaming',
    ageMinutes: 305, // older than 4h -> rejected from auto-trade
    basePrice: 0.032,
    volatility: 0.075,
    drift: 0.0002,
    cycle: 52,
    cycleAmp: 0.009,
    liquidity: 880_000,
    marketCap: 11_500_000,
    baseVolume: 620_000,
    launch: { ...cleanLaunch(), sellTaxPct: 1.5, buyTaxPct: 1.5, topHolderPct: 19.4 },
    riskPills: cleanPills({ rug: 5, mint: 1, freeze: 1, lp: 4 }),
    socials: socials({
      x: { handle: '@oldiegoldie_gg', verified: true, followers: 61_000, engagementRate: 3.9, lastPostMinutes: 70 },
      telegram: { handle: 't.me/oldiegoldie', verified: true, members: 24_000, lastMessageMinutes: 15 },
      website: { url: 'https://oldiegoldie.gg', verified: true, lastCheckedMinutes: 12 },
    }),
    smartMoneyBias: 'accumulating',
  },
  {
    symbol: 'DINER',
    name: 'Diner Coin',
    category: 'DeFi',
    ageMinutes: 175, // honeypot-safe, but tracked smart money is net selling -> SKIP
    basePrice: 0.0074,
    volatility: 0.085,
    drift: -0.0001,
    cycle: 46,
    cycleAmp: 0.01,
    liquidity: 430_000,
    marketCap: 5_600_000,
    baseVolume: 520_000,
    launch: { ...cleanLaunch(), sellTaxPct: 2.0, buyTaxPct: 2.0, topHolderPct: 23.3 },
    riskPills: cleanPills({ rug: 7, mint: 2, freeze: 2, lp: 6 }),
    socials: socials({
      x: { handle: '@dinercoin', verified: true, followers: 88_000, engagementRate: 5.2, lastPostMinutes: 30 },
      telegram: { handle: 't.me/dinercoin', verified: true, members: 41_000, lastMessageMinutes: 8 },
      website: { url: 'https://dinercoin.io', verified: true, lastCheckedMinutes: 9 },
    }),
    smartMoneyBias: 'distributing',
  },
  {
    symbol: 'QUIET',
    name: 'Quiet Protocol',
    category: 'Infrastructure',
    ageMinutes: 215, // safe but small/unverified socials -> 0% social bonus
    basePrice: 0.045,
    volatility: 0.07,
    drift: 0.00025,
    cycle: 56,
    cycleAmp: 0.008,
    liquidity: 760_000,
    marketCap: 9_800_000,
    baseVolume: 540_000,
    launch: { ...cleanLaunch(), sellTaxPct: 1.0, buyTaxPct: 1.0, topHolderPct: 16.7 },
    riskPills: cleanPills({ rug: 4, mint: 1, freeze: 1, lp: 3 }),
    socials: socials({
      x: { handle: '@quietproto', verified: true, followers: 8_600, engagementRate: 1.4, lastPostMinutes: 240 },
      website: { url: 'https://quietprotocol.dev', verified: false, lastCheckedMinutes: 300 },
    }),
    smartMoneyBias: 'accumulating',
  },
  {
    symbol: 'CARPET',
    name: 'Carpet Labs',
    category: 'Meme',
    ageMinutes: 88, // risk pill > 20% -> SKIP
    basePrice: 0.0026,
    volatility: 0.11,
    drift: 0.0001,
    cycle: 36,
    cycleAmp: 0.014,
    liquidity: 260_000,
    marketCap: 3_200_000,
    baseVolume: 300_000,
    launch: { ...cleanLaunch(), sellTaxPct: 3.0, buyTaxPct: 3.0, topHolderPct: 29.5 },
    riskPills: cleanPills({ rug: 25, mint: 4, freeze: 4, lp: 18 }),
    socials: socials({
      x: { handle: '@carpetlabs', verified: true, followers: 19_500, engagementRate: 2.8, lastPostMinutes: 100 },
    }),
    smartMoneyBias: 'neutral',
  },
];

const SMART_MONEY_BIASES = ['accumulating', 'neutral', 'distributing'];

// Pool used when the desk spawns a fresh listing to keep the entry band fed.
const SPAWN_POOL = [
  ['MOONCAT', 'Moon Cat', 'Meme'],
  ['SOLAI', 'Sol AI', 'AI Agents'],
  ['FROGE', 'Froge', 'Meme'],
  ['TURBO', 'Turbo Launch', 'DeFi'],
  ['NEKO', 'Neko Network', 'Gaming'],
  ['DEGEN', 'Degen Hub', 'DeFi'],
  ['APEX', 'Apex Launch', 'AI Agents'],
  ['FOMO', 'Fomo Fund', 'Meme'],
];

function hydrateListing(seed, now, index) {
  const launch = { ...cleanLaunch(), ...(seed.launch || {}) };
  const riskPills = cleanPills(seed.riskPills || {});
  const token = {
    symbol: seed.symbol,
    name: seed.name,
    chain: 'solana',
    category: seed.category,
    basePrice: seed.basePrice,
    volatility: seed.volatility ?? TRAITS.volatility,
    drift: seed.drift ?? TRAITS.drift,
    cycle: seed.cycle ?? TRAITS.cycle,
    cycleAmp: seed.cycleAmp ?? TRAITS.cycleAmp,
    liquidity: seed.liquidity,
    marketCap: seed.marketCap,
    baseVolume: seed.baseVolume,
    mint: pseudoAddress(`listing-mint:${seed.symbol}:${index}`),
    simulated: true,
  };
  return {
    ...token,
    listedAt: now - Math.round((seed.ageMinutes ?? 0) * 60_000),
    deployer: pseudoAddress(`deployer:${seed.symbol}:${index}`),
    launch: { ...launch, deployerPct: launch.topHolderPct },
    riskPills,
    socials: seed.socials ?? null,
    smartMoneyBias: seed.smartMoneyBias || 'neutral',
    spawned: Boolean(seed.spawned),
  };
}

let catalog = null;

export function getListingCatalog(now = Date.now()) {
  if (!catalog) {
    catalog = RAW_LISTINGS.map((seed, index) => hydrateListing(seed, now, index));
  }
  return catalog;
}

export function getListing(symbol) {
  return getListingCatalog().find((l) => l.symbol === symbol) ?? null;
}

export function isNewListingSymbol(symbol) {
  return getListingCatalog().some((l) => l.symbol === symbol);
}

export function resetListingCatalogForTests() {
  catalog = null;
}

function buildSpawnSeed(index) {
  const [baseSymbol, name, category] = SPAWN_POOL[index % SPAWN_POOL.length];
  const round = Math.floor(index / SPAWN_POOL.length);
  const symbol = round === 0 ? baseSymbol : `${baseSymbol}${round + 1}`;
  const rand = mulberry32(hashString(`spawn-listing:${index}:${symbol}`));
  const safe = rand() < 0.72;
  const launch = cleanLaunch();
  const riskPills = cleanPills({
    rug: 3 + Math.floor(rand() * 12),
    mint: 1 + Math.floor(rand() * 6),
    freeze: 1 + Math.floor(rand() * 6),
    lp: 3 + Math.floor(rand() * 12),
  });
  if (!safe) {
    const failure = Math.floor(rand() * 6);
    if (failure === 0) launch.mintAuthorityRenounced = false;
    else if (failure === 1) launch.freezeAuthorityRenounced = false;
    else if (failure === 2) {
      launch.sellTaxPct = 8 + Math.floor(rand() * 20);
      launch.ownerCanModifyTax = true;
    } else if (failure === 3) {
      launch.lpLocked = false;
      launch.lpBurned = false;
      launch.lpLockedPct = 0;
      launch.lpOwner = 'deployer';
    } else if (failure === 4) {
      launch.blacklistEnabled = true;
      launch.ownerCanBlacklist = true;
    } else {
      riskPills.rug = 24 + Math.floor(rand() * 30);
    }
  }
  launch.sellTaxPct = safe ? Math.round((0.5 + rand() * 3.5) * 10) / 10 : launch.sellTaxPct;
  launch.buyTaxPct = launch.sellTaxPct;
  launch.topHolderPct = safe ? Math.round((9 + rand() * 30) * 10) / 10 : Math.max(launch.topHolderPct, 52 + rand() * 25);
  launch.top10HolderPct = Math.min(95, launch.topHolderPct + 12 + rand() * 22);
  const followers = Math.floor(1_500 + rand() * 90_000);
  const verified = safe ? rand() < 0.6 : rand() < 0.3;
  const lastPostMinutes = Math.floor(5 + rand() * 600);
  const socialBlock = socials({
    x: { handle: `@${symbol.toLowerCase()}_sol`, verified, followers, engagementRate: Math.round((0.6 + rand() * 6) * 10) / 10, lastPostMinutes },
    telegram:
      rand() < 0.7
        ? { handle: `t.me/${symbol.toLowerCase()}`, verified, members: Math.floor(800 + rand() * 30_000), lastMessageMinutes: Math.floor(1 + rand() * 240) }
        : null,
    website: rand() < 0.6 ? { url: `https://${symbol.toLowerCase()}.xyz`, verified: safe, lastCheckedMinutes: Math.floor(2 + rand() * 120) } : null,
  });
  const biasRand = rand();
  const smartMoneyBias = biasRand < 0.45 ? 'accumulating' : biasRand < 0.72 ? 'neutral' : 'distributing';
  const basePrice = Math.round((0.0004 + rand() * 0.06) * 1e6) / 1e6;
  return {
    symbol,
    name,
    category,
    ageMinutes: 0,
    basePrice,
    volatility: 0.08 + rand() * 0.05,
    drift: (rand() - 0.42) * 0.0012,
    cycle: 30 + Math.floor(rand() * 26),
    cycleAmp: 0.008 + rand() * 0.008,
    liquidity: Math.round(140_000 + rand() * 780_000),
    marketCap: Math.round(1_400_000 + rand() * 10_000_000),
    baseVolume: Math.round(160_000 + rand() * 900_000),
    launch,
    riskPills,
    socials: rand() < 0.12 ? null : socialBlock,
    smartMoneyBias: SMART_MONEY_BIASES.includes(smartMoneyBias) ? smartMoneyBias : 'neutral',
    spawned: true,
  };
}

// Add a fresh listing (age 0) to the catalog. Returns the new listing or null
// when the catalog is already at capacity or the symbol already exists.
// `spawnIndex` is stored so the same deterministic seed can be replayed after a
// restart (see restoreSpawn).
export function spawnListing(now = Date.now()) {
  const list = getListingCatalog(now);
  if (list.length >= 40) return null;
  const index = list.filter((l) => l.spawned).length;
  const seed = buildSpawnSeed(index);
  if (list.some((l) => l.symbol === seed.symbol)) return null;
  const listing = hydrateListing(seed, now, list.length + index);
  listing.spawnIndex = index;
  list.push(listing);
  return listing;
}

// Re-create a previously spawned listing after a restart: same deterministic
// seed (spawnIndex) and its ORIGINAL listedAt, so listing ages never reset.
// Returns null when the symbol already exists or the index is invalid.
export function restoreSpawn({ index, listedAt, now = Date.now() } = {}) {
  const idx = Number(index);
  if (!Number.isInteger(idx) || idx < 0) return null;
  const list = getListingCatalog(now);
  const seed = buildSpawnSeed(idx);
  if (list.some((l) => l.symbol === seed.symbol)) return null;
  const listing = hydrateListing(seed, now, list.length + idx);
  const storedAt = Number(listedAt);
  if (Number.isFinite(storedAt) && storedAt > 0) listing.listedAt = storedAt;
  listing.spawnIndex = idx;
  list.push(listing);
  return listing;
}

// ---------------------------------------------------------------------------
// REAL-MINT (MANUAL) LISTINGS
// ---------------------------------------------------------------------------
// Axiom.trade publishes no usable migration API from this host (api.axiom.trade
// answers 425 to every path - with or without our token - and axiom.trade/pulse
// answers 403 to non-browser clients), so the operator pastes mint addresses from
// Axiom's "Migrated" column (see services/manualListings.js) and each mint is
// resolved by the keyless sources the scanner already trusts: DexScreener
// (mint -> pair: symbol, price, liquidity, volume, pairCreatedAt) and Solana RPC
// (mint/freeze authority, supply, largest accounts).
//
// NOTHING about a pasted coin's launch safety is simulated. Every field a launch
// scanner would have to read is UNKNOWN (null) and the blocking verdict comes
// from the fail-closed on-chain risk gate (services/onChainRisk.js): FAIL ->
// ONCHAIN_SKIP, UNKNOWN -> ONCHAIN_UNKNOWN_SKIP. riskPills is null (no simulator)
// and socials/smart-money are UNKNOWN, exactly like the rest of the desk.
export function unverifiedLaunch() {
  return {
    mintAuthorityRenounced: null, // filled from the Solana RPC mint account read
    freezeAuthorityRenounced: null, // filled from the Solana RPC mint account read
    sellTaxPct: null, // UNKNOWN - no launch scanner covers a pasted mint
    buyTaxPct: null,
    ownerCanModifyTax: null,
    lpLocked: null, // UNKNOWN - no locker registry
    lpBurned: null,
    lpLockedPct: null,
    lpOwner: null,
    sellSimulation: null, // UNKNOWN - no dust-sell simulation
    blacklistEnabled: null,
    ownerCanBlacklist: null,
    pauseEnabled: null,
    topHolderPct: null, // the RPC largest-account read is the holder gate
    top10HolderPct: null,
  };
}

// Add a real-mint listing built ONLY from resolved on-chain/DEX values.
// `pair` is a raw DEX Screener pair (see manualListings.js) - it must exist and
// carry a positive price, otherwise nothing is added (an unresolved mint has no
// honest price to show and must never get a generated walk).
// Returns null on a symbol collision: the caller picks the next free symbol.
export function upsertManualListing({ mint, symbol, name = null, listedAt, listedAtSource = 'pair', pair = null, addedAt = Date.now() } = {}) {
  if (!mint || !symbol) return null;
  if (!(Number(pair?.priceUsd) > 0)) return null;
  const list = getListingCatalog();
  const existing = list.find((l) => l.manual && l.mint === mint);
  if (existing) return existing;
  if (list.some((l) => l.symbol === symbol)) return null;
  const listing = {
    symbol,
    name: name || symbol,
    chain: 'solana',
    category: 'Migrated',
    basePrice: Number(pair.priceUsd), // real DEX price at registration (no synthetic seed)
    volatility: TRAITS.volatility, // indicator history only: the live pair drives the price
    drift: 0,
    cycle: TRAITS.cycle,
    cycleAmp: 0,
    liquidity: Number(pair.liquidity?.usd ?? 0) || 0,
    marketCap: Number(pair.marketCap ?? pair.fdv ?? 0) || null,
    baseVolume: Number(pair.volume?.h24 ?? 0) || 0,
    mint,
    simulated: false, // real on-chain mint (services/dexScreenerProvider realMint())
    manual: true,
    source: 'manual',
    launchMetadata: 'unverified', // honeypot reports UNKNOWN instead of a clean launch
    deployer: null,
    listedAt,
    listedAtSource, // 'pair' = pairCreatedAt (migration time) | 'added' = paste time
    addedAt,
    launch: unverifiedLaunch(),
    riskPills: null, // no simulator: the on-chain risk gate is the verdict
    socials: null, // UNKNOWN (no verified feed)
    smartMoneyBias: 'neutral', // UNKNOWN, carries no weight
    spawned: false,
    pairAddress: pair.pairAddress ?? null,
    dexId: pair.dexId ?? null,
  };
  list.push(listing);
  return listing;
}

// Drop a pasted listing from the catalog (explicit operator removal).
export function removeManualListing(mint) {
  const list = getListingCatalog();
  const idx = list.findIndex((l) => l.manual && l.mint === mint);
  if (idx < 0) return null;
  const [gone] = list.splice(idx, 1);
  return gone;
}
