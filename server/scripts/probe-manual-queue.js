// AXIOM QUANTUM AI - pasted/migrated mint queue probe (OFFLINE, local stub only).
//
// Proves the pasted-mint pipeline (services/manualListings.js) end to end without
// touching the network or the real database:
//   1. junk paste                  -> rejected, nothing added, NOTHING queued
//   2. paste cap                   -> MAX_MANUAL_MINTS (100) per paste, rest reported
//   3. mint with no pair yet       -> unresolved + queued (never added, never invented)
//   4. mint with a $0-liquidity pair -> unresolved + queued (not migrated)
//   5. retry before the backoff    -> no request spent
//   6. retry after the backoff     -> pair now indexed => promoted to the catalog,
//                                     removed from the queue
//   7. failed retry                -> attempts++ and stays queued (still not added)
//   8. TTL expiry                  -> queue entry dropped, nothing added
//   9. full queue                  -> extra mints are NOT queued (reported instead)
//  10. removal of a pending-only mint -> the queue entry goes away
//
// Usage: node server/scripts/probe-manual-queue.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// --- environment must be fixed BEFORE config/index.js is imported ----------
const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-manual-probe-'));
process.env.AXIOM_DATA_DIR = tmpDataDir;
process.env.AXIOM_DB_FILE = 'probe.db';
process.env.DEEPSEEK_API_KEY = '';

const db = await import('../src/db/index.js');
const manual = await import('../src/services/manualListings.js');
const catalog = await import('../src/data/newListings.js');

db.migrate();

let failed = 0;
let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}: ${error?.message || error}`);
  }
}
function assert(cond, message) {
  if (!cond) throw new Error(message || 'assertion failed');
}
function assertEqual(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message || 'value mismatch'}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}

// --- fixtures ---------------------------------------------------------------
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const mintAt = (i) => {
  const body = [...String(i)].map((digit) => ALPHABET[Number(digit) % ALPHABET.length]).join('');
  return `M${body}${ALPHABET[0].repeat(42 - body.length)}`.slice(0, 44);
};

// Stub provider: resolveListingMints answers from `pairs`, which the checks fill
// in to simulate DexScreener indexing a coin late.
const pairs = new Map();
const calls = [];
const provider = {
  resolveListingMints: async (mints) => {
    calls.push(mints.length);
    const out = new Map();
    for (const mint of mints) if (pairs.has(mint)) out.set(mint, pairs.get(mint));
    return out;
  },
  registerListing: () => {},
};

const pairFor = (mint, { symbol = 'MIG', liquidityUsd = 25_000, createdAt = null } = {}) => ({
  pairAddress: `pair-${mint.slice(0, 8)}`,
  dexId: 'pumpswap',
  priceUsd: '0.00042',
  liquidity: { usd: liquidityUsd },
  volume: { h24: 120_000 },
  marketCap: 420_000,
  pairCreatedAt: createdAt,
  baseToken: { symbol, name: `${symbol} coin` },
});

const pendingMints = () => manual.manualListingState().pending.map((p) => p.mint);
const catalogMints = () => catalog.getListingCatalog().filter((l) => l.manual).map((l) => l.mint);

const T0 = Date.now();
const A_MINTS = Array.from({ length: 6 }, (_, i) => mintAt(i + 10));

// --- 1. junk input is rejected and NEVER queued -----------------------------
await check('junk paste -> rejected, nothing added, nothing queued', async () => {
  const out = await manual.addManualListings({ text: 'hello world, definitely not a mint address', provider, now: T0 });
  assertEqual(out.added.length, 0, 'added');
  assert(out.rejected.length >= 1, 'junk must be reported as rejected');
  assertEqual(out.pending.length, 0, 'queued');
  assertEqual(pendingMints().length, 0, 'pending queue must stay empty');
  assertEqual(calls.length, 0, 'junk must not trigger a DexScreener call');
});

// --- 2. a mint with no pair yet is unresolved + queued, never added ---------
await check('unresolved mints -> unresolved + queued, catalog untouched', async () => {
  const out = await manual.addManualListings({ text: A_MINTS.slice(0, 5).join('\n'), provider, now: T0 });
  assertEqual(out.added.length, 0, 'added');
  assertEqual(out.unresolved.length, 5, 'unresolved');
  assertEqual(out.pending.length, 5, 'queued');
  assertEqual(catalogMints().length, 0, 'nothing may enter the catalog without a liquid pair');
  assertEqual(pendingMints().length, 5, 'pending queue size');
  assert(out.pending[0].retryInSeconds >= 1, 'a retry delay must be reported');
});

// --- 3. a $0-liquidity pair is not a migration: unresolved + queued ---------
await check('pair with $0 liquidity -> unresolved + queued (not migrated)', async () => {
  pairs.set(A_MINTS[5], pairFor(A_MINTS[5], { liquidityUsd: 0 }));
  const out = await manual.addManualListings({ text: A_MINTS[5], provider, now: T0 });
  assertEqual(out.added.length, 0, 'a $0-liquidity pair must not be added');
  assertEqual(out.unresolved.length, 1, 'unresolved');
  assert(/liquidity/i.test(out.unresolved[0].reason), `reason must name the liquidity floor (got: ${out.unresolved[0].reason})`);
  assertEqual(pendingMints().length, A_MINTS.length, 'pending queue size');
});

// --- 4. the retry respects the backoff (no request spent) -------------------
await check('retry before the backoff -> no request spent', async () => {
  const before = calls.length;
  const out = await manual.retryPendingManualListings({ provider, now: T0 + 5_000 });
  assertEqual(out.due, 0, 'due');
  assertEqual(calls.length, before, 'no DexScreener call may be made before the backoff elapses');
  assertEqual(pendingMints().length, A_MINTS.length, 'pending queue size');
});

// --- 5. indexing succeeds late -> promoted out of the queue -----------------
await check('retry after the backoff -> late-indexed coins promoted, queue drained', async () => {
  pairs.set(A_MINTS[0], pairFor(A_MINTS[0], { symbol: 'LATEA' }));
  pairs.set(A_MINTS[1], pairFor(A_MINTS[1], { symbol: 'LATEB' }));
  const out = await manual.retryPendingManualListings({ provider, now: T0 + 20_000 });
  assertEqual(out.added.length, 2, 'added');
  assertEqual(out.stillPending.length, A_MINTS.length - 2, 'still pending');
  assertEqual(catalogMints().length, 2, 'catalog manual entries');
  assert(catalogMints().includes(A_MINTS[0]) && catalogMints().includes(A_MINTS[1]), 'both resolved mints must be in the catalog');
  assert(!pendingMints().includes(A_MINTS[0]), 'a promoted mint must leave the queue');
  assert(out.added.every((a) => a.simulated === false && a.live === true && a.liquidityUsd > 0), 'promoted coins must be real + live');
});

// --- 6. a failed retry increments attempts and keeps the mint queued --------
await check('failed retry -> attempts++, mint stays queued, still not added', async () => {
  const before = manual.manualListingState().pending.find((p) => p.mint === A_MINTS[2]);
  const out = await manual.retryPendingManualListings({ provider, now: T0 + 60_000 });
  assertEqual(out.added.length, 0, 'added');
  assertEqual(out.stillPending.length, A_MINTS.length - 2, 'still pending');
  const after = manual.manualListingState().pending.find((p) => p.mint === A_MINTS[2]);
  assertEqual(after.attempts, before.attempts + 1, 'attempts');
  assert(!catalogMints().includes(A_MINTS[2]), 'an unresolved mint must never be added');
});

// --- 7. the TTL drops the entry instead of retrying forever -----------------
await check('TTL expiry -> queue entry dropped, nothing added', async () => {
  const out = await manual.retryPendingManualListings({ provider, now: T0 + manual.PENDING_TTL_MS + 1 });
  assertEqual(out.added.length, 0, 'added');
  assertEqual(out.expired.length, A_MINTS.length - 2, 'expired');
  assertEqual(pendingMints().length, 0, 'pending queue must be empty after the TTL');
  assertEqual(catalogMints().length, 2, 'catalog manual entries');
});

// --- 8. the per-paste cap and the tracked cap both report the overflow ------
await check(`paste cap (${manual.MAX_MANUAL_MINTS}) + tracked cap (${manual.MAX_TRACKED_MANUAL}) reported`, async () => {
  const many = Array.from({ length: manual.MAX_MANUAL_MINTS + 20 }, (_, i) => mintAt(i + 300));
  const room = manual.MAX_TRACKED_MANUAL - catalogMints().length; // 2 coins are already tracked
  const out = await manual.addManualListings({ text: many.join('\n'), provider, now: T0 + 100 });
  const overCap = out.rejected.filter((r) => /paste cap/.test(r.reason)).length;
  const full = out.rejected.filter((r) => /list is full/.test(r.reason)).length;
  assertEqual(overCap, 20, 'rejected over the paste cap');
  assertEqual(out.pending.length, room, 'queued');
  assertEqual(full, manual.MAX_MANUAL_MINTS - room, 'rejected because the tracked list is full');
  assertEqual(pendingMints().length, room, 'pending queue size');
});

// --- 9. nothing can be queued past the tracked cap --------------------------
await check('a paste past the tracked cap is rejected, the queue does not grow', async () => {
  const before = pendingMints().length;
  const out = await manual.addManualListings({ text: mintAt(999), provider, now: T0 + 200 });
  assertEqual(out.added.length, 0, 'added');
  assertEqual(out.pending.length, 0, 'queued');
  assertEqual(out.rejected.length, 1, 'rejected');
  assert(/list is full/.test(out.rejected[0].reason), `reason must say the list is full (got: ${out.rejected[0].reason})`);
  assertEqual(pendingMints().length, before, 'pending queue must not grow');
});

// --- 10. a pending-only mint can be dropped by hand -------------------------
await check('removal of a pending-only mint clears the queue entry', async () => {
  const target = pendingMints()[0];
  assert(Boolean(target), 'a pending mint must exist for this check');
  const before = pendingMints().length;
  const out = manual.removeManualListingByMint({ mint: target, provider });
  assert(Boolean(out?.removed), 'removal must report removed=true');
  assertEqual(out.pending, true, 'removal must report that the mint was only pending');
  assertEqual(pendingMints().length, before - 1, 'pending queue size');
  assertEqual(manual.removeManualListingByMint({ mint: target, provider }), null, 'a second removal must be a no-op (404)');
});

// --- 11. the desk reserves enough catalog slots for every tracked mint ------
await check('desk catalog reserves room for MAX_TRACKED_MANUAL pasted coins', async () => {
  const { catalogLimits } = await import('../src/services/newListingDesk.js');
  const limits = catalogLimits();
  assert(
    limits.maxManual >= manual.MAX_TRACKED_MANUAL,
    `maxManual ${limits.maxManual} must be >= MAX_TRACKED_MANUAL ${manual.MAX_TRACKED_MANUAL}`
  );
  assertEqual(limits.maxCatalog, limits.maxSimulated + limits.maxManual, 'maxCatalog');
  assert(limits.maxSimulated >= 24, 'the simulated budget must not shrink below desk.maxTrackedListings');
});

console.log(failed === 0 ? `\nAll ${passed} manual-queue checks passed.` : `\n${failed} manual-queue check(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
