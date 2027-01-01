// MANUAL MIGRATED-COIN LIST: mint addresses pasted from Axiom.trade's "Migrated"
// column.
//
// Why a paste and not a fetch: Axiom.trade has no usable migration API from this
// host. api.axiom.trade answers HTTP 425 to EVERY path (with and without the
// AXIOM_ACCESS_TOKEN we hold, and 425 is not an auth code, so services/axiomData.js
// can never refresh its way out) and axiom.trade/pulse answers 403 to non-browser
// clients - scraping would need a headless browser and would break on every deploy.
// services/axiomData.js therefore stays a read-only PRICE fallback, never a
// discovery source.
//
// So the operator pastes the mints and AXIOM does the rest with the keyless
// sources it already trusts:
//   1. parse + validate the base58 mints (strict boundaries, dedupe, cap)
//   2. mint -> pair on DexScreener (/latest/dex/tokens/{mint}), batched with the
//      same guards as the scanner universe (major/stable quote, +-1000% 24h,
//      within 5x the median price, deepest-wins fallback). The mint path cannot be
//      symbol-collided and cannot be starved by the 30-pair batch cap.
//   3. the listing is built ONLY from the resolved pair: symbol, name, price,
//      liquidity, volume, market cap and listedAt = pairCreatedAt (the real
//      migration time, so the ~4h entry band is measured from the migration, not
//      from the paste)
//   4. everything a launch scanner would have to report stays UNKNOWN; the
//      blocking verdict is the fail-closed on-chain risk gate
//      (services/onChainRisk.js: mint/freeze authority, Token-2022 fee, top5/top10
//      concentration, liquidity, buy+sell impact) plus the DeepSeek review - the
//      same automatic treatment as any other listing. No manual approval step.
// A mint with no pair (or below MIN_MANUAL_LIQUIDITY_USD - e.g. still on the
// pump.fun bonding curve with $0 liquidity) is REPORTED as unresolved and never
// added: no invented price, no generated walk, nothing to trade.
import { getSetting, setSetting } from './settings.js';
import { getListingCatalog, upsertManualListing, removeManualListing } from '../data/newListings.js';
import { DEX_TOKEN_MINTS } from './dexScreenerProvider.js';
import { logEvent } from '../core/activity.js';

export const MAX_MANUAL_MINTS = 25; // per paste
export const MAX_TRACKED_MANUAL = 40; // hard cap on stored/registered pasted coins
export const MIN_MANUAL_LIQUIDITY_USD = 1_000; // same floor as the listing symbol search
const STORE_KEY = 'manualListings';
// Strict BASE58 boundaries on BOTH sides: an 88-char signature or a longer blob
// must not be truncated into a fake 44-char "mint", and a base58 run sitting
// inside a longer alphanumeric token (e.g. "SIMfake...", a mangled paste) is not
// a mint either. Alphanumeric boundaries are used (not just base58 ones) because
// 0/O/I/l are the characters people get wrong, and "I" is exactly what makes a
// simulated "SIM..." ticker impossible to match here.
const MINT_RE = /(?<![0-9A-Za-z])[1-9A-HJ-NP-Za-km-z]{32,44}(?![0-9A-Za-z])/g;
// Mint-shaped but not base58: same 32-44 char span, any alphanumeric. Used only to
// REPORT what was skipped ("0 instead of O", simulated SIM tickers, mangled
// pastes) instead of dropping it silently.
const MINT_LIKE_RE = /(?<![0-9A-Za-z])[0-9A-Za-z]{32,44}(?![0-9A-Za-z])/g;

const round2 = (v) => Math.round(Number(v || 0) * 100) / 100;

function readStored() {
  const stored = getSetting(STORE_KEY, null);
  return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
}

function writeStored(next) {
  setSetting(STORE_KEY, next);
}

// Pull Solana mint addresses out of whatever the operator pasted (a column of
// addresses, whole table rows, a comma list, an explorer URL). Anything that is
// not a base58 mint is reported back, never silently dropped.
export function parseMintList(text = '') {
  const raw = String(text ?? '');
  const found = raw.match(MINT_RE) ?? [];
  const mints = [];
  const rejected = [];
  const seen = new Set();
  const base58 = new Set(found);
  for (const token of found) {
    if (token.startsWith('SIM')) {
      rejected.push({ value: token, reason: 'synthetic SIM mint (simulated catalog), not a Solana mint' });
      continue;
    }
    if (seen.has(token)) continue;
    seen.add(token);
    mints.push(token);
  }
  // Mint-shaped tokens that are NOT base58: report them with the reason instead
  // of pretending nothing was pasted. Simulated SIM tickers land here too (the
  // "I" of "SIM" alone disqualifies them as base58).
  const reported = new Set(rejected.map((r) => r.value));
  for (const token of raw.match(MINT_LIKE_RE) ?? []) {
    if (base58.has(token) || reported.has(token)) continue;
    reported.add(token);
    rejected.push({
      value: token,
      reason: token.startsWith('SIM')
        ? 'synthetic SIM mint (simulated catalog), not a Solana mint'
        : 'not a base58 Solana mint (0, O, I and l are not valid mint characters)',
    });
  }
  if (!mints.length && raw.trim() && !rejected.length) {
    rejected.push({ value: raw.trim().slice(0, 24), reason: 'no base58 Solana mint address found in the input' });
  }
  return { mints, rejected };
}

// A pasted coin is keyed by symbol across the desk (listing series, AI cache,
// paper book), so a ticker that already exists - scanner universe, simulated
// catalog or another pasted coin - gets a numeric suffix instead of overwriting it.
function nextListingSymbol(base, provider = null) {
  const clean =
    String(base ?? '')
      .trim()
      .replace(/^\$/, '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 10) || 'MIG';
  const taken = new Set([
    ...Object.keys(DEX_TOKEN_MINTS),
    ...getListingCatalog().map((l) => l.symbol),
    ...(provider?.listingSeries ? [...provider.listingSeries.keys()] : []),
    ...(provider?.series ? [...provider.series.keys()] : []),
  ]);
  if (!taken.has(clean)) return clean;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${clean}${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${clean}${String(Date.now()).slice(-4)}`;
}

// Rebuild the DEX pair fields we persist, so a restart does not need the network
// to re-register a pasted coin (the next poll refreshes it anyway).
function pairFromStored(entry = {}) {
  return {
    pairAddress: entry.pairAddress ?? null,
    dexId: entry.dexId ?? null,
    priceUsd: entry.priceUsd ?? null,
    liquidity: { usd: entry.liquidityUsd ?? 0 },
    volume: { h24: entry.volume24hUsd ?? 0 },
    marketCap: entry.marketCapUsd ?? null,
    pairCreatedAt: entry.pairCreatedAt ?? null,
  };
}

function storeEntry(listing, pair, now) {
  return {
    mint: listing.mint,
    symbol: listing.symbol,
    name: listing.name,
    listedAt: listing.listedAt,
    listedAtSource: listing.listedAtSource,
    pairAddress: pair?.pairAddress ?? listing.pairAddress ?? null,
    dexId: pair?.dexId ?? listing.dexId ?? null,
    priceUsd: Number(pair?.priceUsd ?? listing.basePrice) || null,
    liquidityUsd: Number(pair?.liquidity?.usd ?? listing.liquidity) || 0,
    volume24hUsd: Number(pair?.volume?.h24 ?? listing.baseVolume) || 0,
    marketCapUsd: Number(pair?.marketCap ?? pair?.fdv ?? listing.marketCap ?? 0) || null,
    pairCreatedAt: Number(pair?.pairCreatedAt) || null,
    addedAt: now,
  };
}


// Wire a pasted listing into the live data path: the Solana RPC reads its mint
// account (real mint/freeze authority for the honeypot) and the resolved pair is
// pinned live immediately instead of waiting for the next poll.
export function primeManualListing({ listing, provider = null, pair = null } = {}) {
  if (!listing?.manual || !provider) return false;
  if (provider.rpc?.addMint && provider.rpc.addMint(listing.symbol, listing.mint)) provider.rpc.bootstrap?.();
  const raw = pair ?? pairFromStored(readStored()[listing.mint] ?? { pairAddress: listing.pairAddress, dexId: listing.dexId });
  if (raw?.priceUsd && typeof provider.applyListingPair === 'function') provider.applyListingPair(listing.symbol, raw);
  return true;
}

// Re-add stored pasted coins to the catalog on boot (sync: no network). The desk
// registers them with the provider right after (bootstrapDesk) and primes them.
export function restoreManualListings({ now = Date.now() } = {}) {
  const stored = readStored();
  let restored = 0;
  for (const entry of Object.values(stored)) {
    if (!entry?.mint || !entry?.symbol) continue;
    const listing = upsertManualListing({
      mint: entry.mint,
      symbol: entry.symbol,
      name: entry.name ?? entry.symbol,
      listedAt: Number(entry.listedAt) || now,
      listedAtSource: entry.listedAtSource ?? 'added',
      pair: pairFromStored(entry),
      addedAt: Number(entry.addedAt) || now,
    });
    if (listing) restored += 1;
  }
  return restored;
}

export function manualListingState(now = Date.now()) {
  const stored = readStored();
  const catalog = getListingCatalog();
  const listings = Object.values(stored).map((entry) => {
    const listedAt = Number(entry.listedAt) || null;
    return {
      mint: entry.mint,
      symbol: entry.symbol,
      name: entry.name ?? null,
      dexId: entry.dexId ?? null,
      pairAddress: entry.pairAddress ?? null,
      listedAt,
      listedAtSource: entry.listedAtSource ?? null,
      ageMinutes: listedAt ? Math.max(0, Math.round((now - listedAt) / 60_000)) : null,
      addedAt: Number(entry.addedAt) || null,
      inCatalog: catalog.some((l) => l.manual && l.mint === entry.mint),
    };
  });
  return {
    count: listings.length,
    max: MAX_TRACKED_MANUAL,
    maxPerPaste: MAX_MANUAL_MINTS,
    minLiquidityUsd: MIN_MANUAL_LIQUIDITY_USD,
    dataSource: 'dexscreener mint -> pair + Solana RPC (nothing simulated)',
    gate: 'automatic: on-chain risk gate + DeepSeek review, same as every other listing',
    listings,
  };
}

// Paste -> validate -> resolve (DexScreener mint -> pair) -> register. Nothing is
// invented: a mint that does not resolve to a real, liquid Solana pair is
// returned as `unresolved` with the reason and never enters the catalog.
export async function addManualListings({ text = '', provider = null, now = Date.now() } = {}) {
  const { mints, rejected } = parseMintList(text);
  const out = { ok: true, added: [], unresolved: [], duplicates: [], rejected, parsed: mints.length };
  if (!mints.length) return out;
  for (const mint of mints.slice(MAX_MANUAL_MINTS)) {
    out.rejected.push({ value: mint, reason: `over the ${MAX_MANUAL_MINTS}-mint paste cap` });
  }
  const stored = readStored();
  const known = new Set([...Object.keys(stored), ...getListingCatalog().filter((l) => l.manual).map((l) => l.mint)]);
  const fresh = [];
  for (const mint of mints.slice(0, MAX_MANUAL_MINTS)) (known.has(mint) ? out.duplicates : fresh).push(mint);
  if (!fresh.length) return out;
  const room = Math.max(0, MAX_TRACKED_MANUAL - known.size);
  const wanted = fresh.slice(0, room);
  for (const mint of fresh.slice(room)) {
    out.rejected.push({ value: mint, reason: `pasted-coin list is full (${MAX_TRACKED_MANUAL} mints) - remove one first` });
  }
  if (!wanted.length) return out;
  if (!provider || typeof provider.resolveListingMints !== 'function') {
    for (const mint of wanted) out.unresolved.push({ mint, reason: 'market provider unavailable - nothing downloaded' });
    return out;
  }
  const pairs = await provider.resolveListingMints(wanted);
  const nextStored = { ...stored };
  for (const mint of wanted) {
    const pair = pairs.get(mint) ?? null;
    if (!pair) {
      out.unresolved.push({ mint, reason: 'no Solana pair on DexScreener (unlisted or still on the bonding curve)' });
      continue;
    }
    const liquidity = Number(pair.liquidity?.usd ?? 0) || 0;
    if (liquidity < MIN_MANUAL_LIQUIDITY_USD) {
      out.unresolved.push({
        mint,
        reason: `best pair ${pair.dexId ?? '?'} has $${Math.round(liquidity)} liquidity (min $${MIN_MANUAL_LIQUIDITY_USD}) - not migrated / no market yet`,
      });
      continue;
    }
    const created = Number(pair.pairCreatedAt) || null;
    const listedAt = created && created <= now ? created : now;
    const symbol = nextListingSymbol(pair.baseToken?.symbol ?? pair.baseToken?.name ?? mint.slice(0, 6), provider);
    const listing = upsertManualListing({
      mint,
      symbol,
      name: pair.baseToken?.name ?? pair.baseToken?.symbol ?? symbol,
      listedAt,
      listedAtSource: created && created <= now ? 'pair' : 'added',
      pair,
      addedAt: now,
    });
    if (!listing) {
      out.unresolved.push({ mint, reason: 'listing could not be registered (symbol collision)' });
      continue;
    }
    if (typeof provider.registerListing === 'function') provider.registerListing(listing);
    primeManualListing({ listing, provider, pair });
    nextStored[mint] = storeEntry(listing, pair, now);
    out.added.push({
      mint,
      symbol: listing.symbol,
      name: listing.name,
      dexId: pair.dexId ?? null,
      pairAddress: pair.pairAddress ?? null,
      priceUsd: Number(pair.priceUsd),
      liquidityUsd: round2(liquidity),
      volume24hUsd: round2(pair.volume?.h24 ?? 0),
      pairCreatedAt: created,
      listedAt,
      listedAtSource: listing.listedAtSource,
      ageMinutes: Math.round((now - listedAt) / 60_000),
      live: true,
      simulated: false,
    });
  }
  if (Object.keys(nextStored).length !== Object.keys(stored).length) writeStored(nextStored);
  if (out.added.length) {
    logEvent({
      level: 'info',
      category: 'desk',
      message: `Migrated coins added from a pasted mint list: ${out.added.map((a) => `${a.symbol} (${a.dexId ?? '?'}, $${Math.round(a.liquidityUsd / 1000)}k)`).join(', ')} - resolved mint -> pair on DexScreener, launch metadata UNKNOWN, on-chain gate decides`,
      meta: { added: out.added.length, unresolved: out.unresolved.length, duplicates: out.duplicates.length, simulated: false, paperOnly: true },
    });
  }
  return out;
}

// Explicit removal of a pasted coin (the only manual action in this feature).
export function removeManualListingByMint({ mint, provider = null } = {}) {
  if (!mint) return null;
  const stored = readStored();
  const entry = stored[mint] ?? null;
  const gone = removeManualListing(mint);
  if (!gone && !entry) return null;
  if (entry) {
    delete stored[mint];
    writeStored(stored);
  }
  const symbol = gone?.symbol ?? entry?.symbol ?? null;
  if (symbol) {
    provider?.listingSeries?.delete?.(symbol);
    provider?.listingPairs?.delete?.(symbol);
    provider?.live?.delete?.(symbol);
    provider?.rpc?.removeMint?.(symbol);
  }
  logEvent({
    level: 'info',
    category: 'desk',
    message: `Pasted migrated coin removed: ${symbol ?? mint}`,
    meta: { mint, symbol, simulated: false },
  });
  return { mint, symbol, removed: true };
}
