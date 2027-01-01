// AXIOM QUANTUM AI - on-chain risk engine probe (OFFLINE, local stubs only).
//
// Proves the migrated-coin risk engine (services/onChainRisk.js) end to end
// without a network call, a real RPC endpoint or a real API key:
//   1. thresholds + weights + check list are exactly the agreed spec
//   2. clean migrated coin            -> PASS
//   3. active mint / freeze authority -> FAIL
//   4. Token-2022 transfer fee 500 bps PASS / 501 bps FAIL, classic SPL = 0
//   5. top5 30.1% / top10 45.1%       -> FAIL
//   6. liquidity $14,999 FAIL / $15,000 PASS
//   7. buy+sell impact model (650 clip) and its 8% ceiling
//   8. composite riskScore > 40       -> FAIL even with every check PASS
//   9. creator wallet is advisory     -> UNKNOWN, never blocks, never scored
//  10. venue / pump-mint / impact / LP-lock are labelled approx or UNKNOWN
//  11. every unreadable path          -> UNKNOWN (blocking, fail-closed)
//  12. simulated listing              -> NOT_APPLICABLE (desk ladder unchanged)
//  13. desk gate outcomes             -> ONCHAIN_SKIP / ONCHAIN_UNKNOWN_SKIP
//  14. status + rules blocks          -> thresholds, weights, no secrets
//  15. unchanged guardrails            -> band, requireLiveFeed, maxRiskPill
//
// Usage: node server/scripts/probe-onchain-risk.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// --- environment must be fixed BEFORE config/index.js is imported ----------
const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-onchain-probe-'));
process.env.AXIOM_DATA_DIR = tmpDataDir;
process.env.SOLANA_RPC_URL = 'https://mainnet.helius-rpc.com/?api-key=PROBE_SECRET_KEY';
process.env.DEEPSEEK_API_KEY = '';
process.env.AXIOM_AI_FALLBACK_ON_DEGRADED = 'false';

const db = await import('../src/db/index.js');
const registry = await import('../src/services/registry.js');
const oc = await import('../src/services/onChainRisk.js');
const rpcReader = await import('../src/services/solanaRpcReader.js');
const desk = await import('../src/services/newListingDesk.js');
const settings = await import('../src/services/settings.js');
const brain = await import('../src/services/tradeBrain.js');
const deepSeek = await import('../src/services/deepSeek.js');
const { assertNoSecretMaterial } = await import('../src/core/security.js');

db.migrate();
registry.seedCore();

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
const near = (actual, expected, tol, message) => assert(Math.abs(actual - expected) <= tol, `${message || 'value mismatch'}: got ${actual}, expected ~${expected}`);

// --- fixtures ---------------------------------------------------------------
const MIGRATED_MINT = 'So11111111111111111111111111111111111111112pump';
const TH = oc.ONCHAIN_THRESHOLDS;

const mintAccount = (over = {}) => ({
  exists: true,
  address: MIGRATED_MINT,
  slot: 100,
  programId: rpcReader.TOKEN_PROGRAM_ID,
  token2022: false,
  supply: 1e15,
  decimals: 6,
  supplyUi: 1e9,
  mintAuthority: null,
  freezeAuthority: null,
  isInitialized: true,
  extensions: [],
  transferFeeConfig: null,
  note: null,
  ...over,
});

const largest = (rows, mint = MIGRATED_MINT) => ({ mint, slot: 100, accounts: rows.map(([address, uiAmount]) => ({ address, uiAmount, decimals: 6 })) });
// 8 evenly sized accounts = top5 10%, top10 16% of a 1e9 supply.
const spread = () => largest(Array.from({ length: 8 }, (_, i) => [`acct${i + 1}`, 20_000_000]));

const ticker = (over = {}) => ({
  symbol: 'MIGR',
  live: true,
  mint: MIGRATED_MINT,
  dexId: 'pumpswap',
  price: 0.01,
  liquidity: 60_000,
  dataSource: 'dexscreener',
  ...over,
});

const verdictOf = (extra = {}) =>
  oc.buildVerdict({ symbol: 'MIGR', ticker: ticker(), mintAccount: mintAccount(), largest: spread(), now: 1_700_000_000_000, ...extra });
const checkOf = (verdict, id) => verdict.checks.find((c) => c.id === id);

// ---------------------------------------------------------------------------
// 1. Thresholds / weights / check list (the agreed spec, nothing else)
// ---------------------------------------------------------------------------
await check('thresholds are exactly the agreed spec', () => {
  assertEqual(TH.maxTop10Pct, 45);
  assertEqual(TH.maxTop5Pct, 30);
  assertEqual(TH.minLiquidityUsd, 15_000);
  assertEqual(TH.maxImpactPct, 8);
  assertEqual(TH.maxTransferFeeBps, 500);
  assertEqual(TH.maxRiskScore, 40);
  assertEqual(TH.simNotionalUsd, 650, 'paper clip must be the confirmed 650 USD');
});

await check('risk weights sum to 100 and the creator check carries none', () => {
  const total = Object.values(oc.RISK_WEIGHTS).reduce((a, b) => a + b, 0);
  assertEqual(total, 100);
  assertEqual(oc.RISK_WEIGHTS.mint_authority, 15);
  assertEqual(oc.RISK_WEIGHTS.freeze_authority, 15);
  assertEqual(oc.RISK_WEIGHTS.token2022_transfer_fee, 15);
  assertEqual(oc.RISK_WEIGHTS.top_holder_concentration, 25);
  assertEqual(oc.RISK_WEIGHTS.liquidity_lp, 15);
  assertEqual(oc.RISK_WEIGHTS.buy_sell_simulation, 15);
  assertEqual(oc.RISK_WEIGHTS.creator_advisory, undefined, 'creator must not be weighted');
  const ids = oc.ONCHAIN_CHECKS.map((c) => c.id);
  assertEqual(ids.length, 7);
  assertEqual(oc.ONCHAIN_CHECKS.filter((c) => c.kind === 'blocking').length, 6);
  assertEqual(oc.ONCHAIN_CHECKS.filter((c) => c.kind === 'advisory').map((c) => c.id).join(','), 'creator_advisory');
});

// ---------------------------------------------------------------------------
// 2. A clean migrated coin passes
// ---------------------------------------------------------------------------
await check('clean migrated coin -> PASS with a low composite score', () => {
  const v = verdictOf();
  assertEqual(v.state, 'PASS');
  assertEqual(v.blocking, false);
  assertEqual(v.checks.length, 7);
  assertEqual(v.feeBps, 0);
  assertEqual(v.venue.id, 'pumpswap');
  assertEqual(v.venue.migrated, true);
  assertEqual(v.pumpMint.kind, 'pump');
  assert(v.riskScore != null && v.riskScore <= TH.maxRiskScore, `score must be within the ceiling, got ${v.riskScore}`);
  near(v.riskScore, 16.62, 0.2, 'composite score for the clean fixture');
  assertEqual(v.checks.filter((c) => c.kind === 'blocking' && c.status !== 'PASS').length, 0);
});

// ---------------------------------------------------------------------------
// 3. Authorities
// ---------------------------------------------------------------------------
await check('active mint authority -> FAIL (blocking)', () => {
  const v = verdictOf({ mintAccount: mintAccount({ mintAuthority: 'MintAuth111' }) });
  assertEqual(checkOf(v, 'mint_authority').status, 'FAIL');
  assertEqual(v.state, 'FAIL');
  assertEqual(v.blocking, true);
  assert(/mint_authority/.test(v.reason), 'reason must name the failed check');
});

await check('active freeze authority -> FAIL (blocking)', () => {
  const v = verdictOf({ mintAccount: mintAccount({ freezeAuthority: 'FreezeAuth111' }) });
  assertEqual(checkOf(v, 'freeze_authority').status, 'FAIL');
  assertEqual(v.state, 'FAIL');
});

// ---------------------------------------------------------------------------
// 4. Token-2022 transfer fee
// ---------------------------------------------------------------------------
const token2022Mint = (bps) =>
  mintAccount({
    programId: rpcReader.TOKEN_2022_PROGRAM_ID,
    token2022: true,
    extensions: ['transferFeeConfig'],
    transferFeeConfig: { olderTransferFee: { transferFeeBasisPoints: 100 }, newerTransferFee: { transferFeeBasisPoints: bps } },
  });

await check('Token-2022 transfer fee: 500 bps passes, 501 bps fails', () => {
  const ok = verdictOf({ mintAccount: token2022Mint(500) });
  assertEqual(checkOf(ok, 'token2022_transfer_fee').status, 'PASS');
  assertEqual(ok.feeBps, 500);
  const bad = verdictOf({ mintAccount: token2022Mint(501) });
  assertEqual(checkOf(bad, 'token2022_transfer_fee').status, 'FAIL');
  assertEqual(bad.state, 'FAIL');
  assertEqual(bad.feeBps, 501);
});

await check('classic SPL mint carries no transfer fee and the parser reports the max fee', () => {
  assertEqual(oc.parseTransferFeeBps(mintAccount()).feeBps, 0);
  assertEqual(oc.parseTransferFeeBps(mintAccount()).token2022, false);
  assertEqual(oc.parseTransferFeeBps(token2022Mint(250)).feeBps, 250, 'max(older, newer) must win');
  assertEqual(oc.parseTransferFeeBps({ exists: true, token2022: true, extensions: ['transferFeeConfig'], transferFeeConfig: null }).feeBps, null);
  const risky = oc.parseTransferFeeBps(mintAccount({ token2022: true, extensions: ['transferHook'], programId: rpcReader.TOKEN_2022_PROGRAM_ID }));
  assertEqual(risky.riskyExtensions.join(','), 'transferHook');
});

// ---------------------------------------------------------------------------
// 5. Top-holder concentration
// ---------------------------------------------------------------------------
await check('top5 30.1% -> FAIL; top10 45.1% with top5 30% -> FAIL', () => {
  const top5Fail = largest([
    ['a1', 60_200_000],
    ['a2', 60_200_000],
    ['a3', 60_200_000],
    ['a4', 60_200_000],
    ['a5', 60_200_000],
    ['a6', 1_000_000],
  ]);
  const v5 = verdictOf({ largest: top5Fail });
  assertEqual(checkOf(v5, 'top_holder_concentration').status, 'FAIL');
  assertEqual(v5.concentration.top5Pct, 30.1);
  assertEqual(v5.state, 'FAIL');

  const top10Fail = largest([
    ['b1', 60_000_000],
    ['b2', 60_000_000],
    ['b3', 60_000_000],
    ['b4', 60_000_000],
    ['b5', 60_000_000],
    ['b6', 30_200_000],
    ['b7', 30_200_000],
    ['b8', 30_200_000],
    ['b9', 30_200_000],
    ['b10', 30_200_000],
  ]);
  const v10 = verdictOf({ largest: top10Fail });
  assertEqual(v10.concentration.top5Pct, 30);
  assertEqual(v10.concentration.top10Pct, 45.1);
  assertEqual(checkOf(v10, 'top_holder_concentration').status, 'FAIL');
  assertEqual(v10.state, 'FAIL');
});

// ---------------------------------------------------------------------------
// 6. Liquidity floor
// ---------------------------------------------------------------------------
await check('liquidity $14,999 -> FAIL; $15,000 -> PASS; LP lock stays UNKNOWN', () => {
  const thin = verdictOf({ ticker: ticker({ liquidity: 14_999 }) });
  assertEqual(checkOf(thin, 'liquidity_lp').status, 'FAIL');
  assertEqual(thin.state, 'FAIL');
  const floor = verdictOf({ ticker: ticker({ liquidity: 15_000 }) });
  assertEqual(checkOf(floor, 'liquidity_lp').status, 'PASS');
  assert(/LP lock\/burn UNKNOWN/.test(checkOf(floor, 'liquidity_lp').detail), 'LP lock must be reported as UNKNOWN');
  assertEqual(floor.state, 'PASS', 'a listing at exactly the floors must still pass');
  assert(/no locker registry/.test(checkOf(floor, 'liquidity_lp').detail));
});

// ---------------------------------------------------------------------------
// 7. Buy + sell impact model
// ---------------------------------------------------------------------------
await check('impact model: 650 clip, 8% ceiling, symmetric legs, declared approx', () => {
  const atFloor = oc.estimateRoundTripImpact({ liquidityUsd: 15_000 });
  assertEqual(atFloor.notionalUsd, 650);
  near(atFloor.buyImpactPct, 7.99, 0.01, 'buy leg at the $15k floor');
  assertEqual(atFloor.buyImpactPct, atFloor.sellImpactPct, 'model is symmetric');
  assertEqual(atFloor.passed, true);
  assertEqual(atFloor.approx, true);
  assert(/depth model/.test(atFloor.method));
  const thin = oc.estimateRoundTripImpact({ liquidityUsd: 5_000 });
  near(thin.buyImpactPct, 20.63, 0.02);
  assertEqual(thin.passed, false);
  assertEqual(oc.estimateRoundTripImpact({ liquidityUsd: 0 }), null, 'no depth -> no model');
  const v = verdictOf({ ticker: ticker({ liquidity: 5_000 }) });
  assertEqual(checkOf(v, 'buy_sell_simulation').status, 'FAIL');
  assertEqual(v.state, 'FAIL');
});

// ---------------------------------------------------------------------------
// 8. Composite score ceiling
// ---------------------------------------------------------------------------
await check('composite riskScore > 40 -> FAIL even when every check passes', () => {
  const nearLimit = largest([
    ['c1', 59_800_000],
    ['c2', 59_800_000],
    ['c3', 59_800_000],
    ['c4', 59_800_000],
    ['c5', 59_800_000],
    ['c6', 30_000_000],
    ['c7', 30_000_000],
    ['c8', 30_000_000],
    ['c9', 30_000_000],
    ['c10', 30_000_000],
  ]);
  const v = verdictOf({ ticker: ticker({ liquidity: 15_000 }), largest: nearLimit });
  assertEqual(v.checks.filter((c) => c.kind === 'blocking' && c.status !== 'PASS').length, 0, 'no individual check may fail here');
  assert(v.riskScore > TH.maxRiskScore, `score must exceed the ceiling, got ${v.riskScore}`);
  assertEqual(v.state, 'FAIL');
  assert(/risk_score/.test(v.reason), 'reason must name the composite score');
});

// ---------------------------------------------------------------------------
// 9. Creator wallet is advisory only
// ---------------------------------------------------------------------------
await check('creator wallet is UNKNOWN, advisory, unweighted and never blocking', () => {
  const v = verdictOf();
  const creator = checkOf(v, 'creator_advisory');
  assertEqual(creator.status, 'UNKNOWN');
  assertEqual(creator.kind, 'advisory');
  assertEqual(creator.blocking, false);
  assertEqual(creator.weight, 0);
  assertEqual(creator.severity, null, 'advisory check must never be scored');
  assertEqual(v.creator.advisory, true);
  assertEqual(v.creator.blocking, false);
  assertEqual(v.state, 'PASS', 'an UNKNOWN advisory check must not fail the verdict');
  const bad = verdictOf({ mintAccount: mintAccount({ mintAuthority: 'MintAuth111' }) });
  assert(bad.riskScore < 100, 'creator must not add score weight');
});

// ---------------------------------------------------------------------------
// 10. Approx / UNKNOWN labelling
// ---------------------------------------------------------------------------
await check('venue, pump mint, concentration and impact are flagged approx', () => {
  const v = verdictOf();
  assertEqual(v.venue.approx, true);
  assertEqual(v.pumpMint.approx, true);
  assert(/approx/.test(v.venue.label), 'venue label must say approx');
  assert(/approx/.test(v.pumpMint.label), 'mint label must say approx');
  assertEqual(v.impact.approx, true);
  assertEqual(v.concentration.approx, true);
  assertEqual(v.approx.lpLock, 'UNKNOWN');
  assertEqual(v.approx.venue, true);
  assertEqual(oc.detectVenue({ dexId: 'raydium' }).migrated, false);
  assertEqual(oc.detectVenue({ dexId: 'pumpswap' }).venue, 'pumpswap');
  assertEqual(oc.detectPumpMint('4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkPUMP').kind, 'pump');
  assertEqual(oc.detectPumpMint('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v').kind, 'spl');
});

await check('LP-vault exclusion is approximate, reported, and only drops one account', () => {
  // liquidity 60k at price 0.01 -> implied pool base reserve 3,000,000 UI
  const rows = [
    { address: 'vault', uiAmount: 3_000_000 },
    { address: 'w1', uiAmount: 50_000_000 },
    { address: 'w2', uiAmount: 40_000_000 },
  ];
  const res = oc.computeConcentration({ largest: rows, supplyUi: 1e9, liquidityUsd: 60_000, price: 0.01 });
  assertEqual(res.excluded.address, 'vault');
  near(res.excluded.matchedWithinPct, 0, 0.01);
  assertEqual(res.top5Pct, 9, 'only the two wallets count once the vault is excluded');
  assert(/approximate LP-vault detection/.test(res.note));
  const none = oc.computeConcentration({ largest: [{ address: 'x', uiAmount: 1_000 }], supplyUi: 1e9, liquidityUsd: 60_000, price: 0.01 });
  assertEqual(none.excluded, null);
  assert(/includes any LP vault/.test(none.note), 'a miss must be reported, never silent');
});

// ---------------------------------------------------------------------------
// 11. Every unreadable path is UNKNOWN and blocking (fail-closed)
// ---------------------------------------------------------------------------
await check('unreadable mint account -> every mint check UNKNOWN and blocking', () => {
  const v = verdictOf({ mintAccount: null, error: new Error('RPC error -32601 Method not found') });
  assertEqual(v.state, 'UNKNOWN');
  assertEqual(v.blocking, true);
  for (const id of ['mint_authority', 'freeze_authority', 'token2022_transfer_fee']) assertEqual(checkOf(v, id).status, 'UNKNOWN', id);
  assertEqual(v.riskScore, null, 'no score is invented from an unreadable mint');
  assert(/Method not found/.test(v.error));
});

await check('empty largest-account list -> concentration UNKNOWN and blocking', () => {
  const v = verdictOf({ largest: null });
  assertEqual(checkOf(v, 'top_holder_concentration').status, 'UNKNOWN');
  assertEqual(v.state, 'UNKNOWN');
  assertEqual(v.riskScore, null);
});

await check('missing liquidity -> liquidity + impact UNKNOWN and blocking', () => {
  const v = verdictOf({ ticker: ticker({ liquidity: 0 }) });
  assertEqual(checkOf(v, 'liquidity_lp').status, 'UNKNOWN');
  assertEqual(checkOf(v, 'buy_sell_simulation').status, 'UNKNOWN');
  assertEqual(v.state, 'UNKNOWN');
  assertEqual(v.blocking, true);
});

await check('cachedOnChainRisk before any read -> UNKNOWN/blocking; simulated -> NOT_APPLICABLE', () => {
  oc.resetOnChainRiskForTests();
  const cold = oc.cachedOnChainRisk(ticker(), { symbol: 'MIGR' });
  assertEqual(cold.state, 'UNKNOWN', 'a real mint with no read yet must never be PASS');
  assertEqual(cold.blocking, true);
  const sim = oc.cachedOnChainRisk({ symbol: 'SIMX', live: false, mint: 'SIMX111', price: 1, liquidity: 10_000 }, { symbol: 'SIMX' });
  assertEqual(sim.state, 'NOT_APPLICABLE');
  assertEqual(sim.blocking, false);
  assertEqual(sim.checks.length, 0);
  assertEqual(sim.notApplicable, true);
});

await check('a live ticker keeps a real mint; a SIM mint never becomes a real one', () => {
  assertEqual(oc.realMintOf({ live: true, mint: MIGRATED_MINT }), MIGRATED_MINT);
  assertEqual(oc.realMintOf({ live: false, mint: MIGRATED_MINT }), null, 'an unresolved feed has no on-chain mint');
  assertEqual(oc.realMintOf({ live: true, mint: 'SIMABC123' }), null, 'synthetic catalog mints are not chain mints');
  assertEqual(oc.realMintOf({ live: true, mint: '' }), null);
});

// ---------------------------------------------------------------------------
// 12. Async read path: cache, 60 s fail backoff, never throws
// ---------------------------------------------------------------------------
function stubReader({ mintOver = {}, largestRows = null, fail = null } = {}) {
  const reader = {
    mintCalls: 0,
    largestCalls: 0,
    async readMint(address) {
      reader.mintCalls += 1;
      if (fail) throw new Error(fail);
      return mintAccount({ address, ...mintOver });
    },
    async readLargestAccounts(address) {
      reader.largestCalls += 1;
      if (fail) throw new Error(fail);
      return largestRows ? largest(largestRows, address) : spread();
    },
  };
  return reader;
}

await check('evaluateOnChainRisk reads once, caches for 5 minutes and never throws', async () => {
  oc.resetOnChainRiskForTests();
  const reader = stubReader();
  const v = await oc.evaluateOnChainRisk({ symbol: 'MIGR', ticker: ticker(), reader, now: 1_700_000_000_000 });
  assertEqual(v.state, 'PASS');
  assertEqual(reader.mintCalls, 1);
  assertEqual(reader.largestCalls, 1);
  const cached = await oc.evaluateOnChainRisk({ symbol: 'MIGR', ticker: ticker(), reader, now: 1_700_000_060_000 });
  assertEqual(cached.cached, true);
  assertEqual(reader.mintCalls, 1, 'a cached verdict must not re-read the chain');
  assertEqual(oc.cachedOnChainRisk(ticker(), { symbol: 'MIGR' }).state, 'PASS');
});

await check('a failed read is UNKNOWN + blocking and backs off for 60 s', async () => {
  oc.resetOnChainRiskForTests();
  const broken = stubReader({ fail: 'RPC error -32005 node unhealthy' });
  const now = Date.now();
  const v = await oc.evaluateOnChainRisk({ symbol: 'MIGR', ticker: ticker(), reader: broken, now });
  assertEqual(v.state, 'UNKNOWN');
  assertEqual(v.blocking, true);
  assertEqual(broken.mintCalls, 1);
  const during = await oc.evaluateOnChainRisk({ symbol: 'MIGR', ticker: ticker(), reader: broken, now: now + 30_000 });
  assertEqual(during.backoff, true, 'no RPC call may be made during the backoff window');
  assertEqual(broken.mintCalls, 1);
  assertEqual(during.state, 'UNKNOWN');
  const after = await oc.evaluateOnChainRisk({ symbol: 'MIGR', ticker: ticker(), reader: stubReader(), now: now + 61_000 });
  assertEqual(after.state, 'PASS', 'the engine must recover after the backoff');
});

await check('no RPC reader configured -> UNKNOWN (fail-closed), not a crash', async () => {
  oc.resetOnChainRiskForTests();
  const v = await oc.evaluateOnChainRisk({ symbol: 'MIGR', ticker: ticker(), reader: null, now: 1_700_000_000_000 });
  assertEqual(v.state, 'UNKNOWN');
  assertEqual(v.blocking, true);
  assert(/SOLANA_RPC_URL/.test(v.error), `error must name the missing endpoint: ${v.error}`);
});

// ---------------------------------------------------------------------------
// 13. SolanaRpcReader parsers + JSON-RPC plumbing (stubbed fetch, no network)
// ---------------------------------------------------------------------------
const fetchReply = (payload, ok = true, status = 200) => async () => ({ ok, status, headers: { get: () => null }, json: async () => payload });
const rpcUrl = 'https://mainnet.helius-rpc.com/?api-key=PROBE_SECRET_KEY';

await check('parseMintLookup reads authorities, program, supply and the Token-2022 fee state', () => {
  const parsed = rpcReader.parseMintLookup(
    {
      context: { slot: 42 },
      value: {
        owner: rpcReader.TOKEN_2022_PROGRAM_ID,
        data: {
          parsed: {
            info: {
              supply: '1000000000000000',
              decimals: 6,
              mintAuthority: null,
              freezeAuthority: null,
              isInitialized: true,
              extensions: [{ extension: 'transferFeeConfig', state: { olderTransferFee: { transferFeeBasisPoints: 100 }, newerTransferFee: { transferFeeBasisPoints: 300 } } }],
            },
          },
        },
      },
    },
    MIGRATED_MINT
  );
  assertEqual(parsed.exists, true);
  assertEqual(parsed.token2022, true);
  assertEqual(parsed.extensions.join(','), 'transferFeeConfig');
  assertEqual(parsed.supplyUi, 1e9);
  assertEqual(parsed.mintAuthority, null);
  assertEqual(oc.parseTransferFeeBps(parsed).feeBps, 300, 'the newer (max) fee basis points must win');
  assertEqual(rpcReader.parseMintLookup({ context: { slot: 1 }, value: null }, MIGRATED_MINT).exists, false);
  const rows = rpcReader.parseLargestAccounts({ context: { slot: 7 }, value: [{ address: 'A', uiAmount: 5, decimals: 6 }, { address: 'B', uiAmountString: '2' }] }, MIGRATED_MINT);
  assertEqual(rows.accounts.length, 2);
  assertEqual(rows.accounts[1].uiAmount, 2);
  assertEqual(rows.mint, MIGRATED_MINT);
});

await check('readMint / readLargestAccounts use lookupCall, RPC_* codes and never leak the key', async () => {
  const okReader = new rpcReader.SolanaRpcReader({
    url: rpcUrl,
    autoRefresh: false,
    fetchImpl: fetchReply({
      jsonrpc: '2.0',
      id: 1,
      result: { context: { slot: 9 }, value: { owner: rpcReader.TOKEN_PROGRAM_ID, data: { parsed: { info: { supply: '1000000000000000', decimals: 6, mintAuthority: null, freezeAuthority: null } } } } },
    }),
  });
  const mint = await okReader.readMint(MIGRATED_MINT);
  assertEqual(mint.exists, true);
  assertEqual(mint.token2022, false);
  assertEqual(mint.supplyUi, 1e9);

  const rpcError = new rpcReader.SolanaRpcReader({ url: rpcUrl, autoRefresh: false, fetchImpl: fetchReply({ error: { code: -32601, message: 'Method not found' } }) });
  let code = null;
  try {
    await rpcError.readMint(MIGRATED_MINT);
  } catch (error) {
    code = error.code;
    assert(!String(error.message).includes('PROBE_SECRET_KEY'), 'the RPC key must never appear in an error');
  }
  assertEqual(code, 'RPC_ERROR');

  const httpError = new rpcReader.SolanaRpcReader({ url: rpcUrl, autoRefresh: false, fetchImpl: fetchReply({}, false, 500) });
  let httpCode = null;
  try {
    await httpError.readLargestAccounts(MIGRATED_MINT);
  } catch (error) {
    httpCode = error.code;
    assert(!String(error.message).includes('PROBE_SECRET_KEY'), 'the RPC key must never appear in an error');
  }
  assertEqual(httpCode, 'RPC_HTTP');
});

// ---------------------------------------------------------------------------
// 14. Desk gate outcomes (the two new statuses) + ladder unchanged otherwise
// ---------------------------------------------------------------------------
const gateNow = Date.now();
const CLEAN_LAUNCH = {
  mintAuthorityRenounced: true,
  freezeAuthorityRenounced: true,
  sellTaxPct: 0,
  ownerCanModifyTax: false,
  lpBurned: true,
  sellSimulation: { passed: true, note: 'stub dust sell routed' },
  blacklistEnabled: false,
  pauseEnabled: false,
  topHolderPct: 10,
  top10HolderPct: 25,
};
const deskListing = () => ({
  symbol: 'MIGR',
  name: 'Migrated Coin',
  category: 'meme',
  chain: 'solana',
  mint: MIGRATED_MINT,
  liquidity: 60_000,
  marketCap: 1_200_000,
  basePrice: 0.01,
  listedAt: gateNow - 240 * 60_000, // inside the 3h55m-4h05m band
  riskPills: {},
  launch: { ...CLEAN_LAUNCH },
});
const providerFor = (t) => ({
  dataSource: 'dexscreener',
  getListingTicker: () => t,
  getPrices: () => ({ [t.symbol]: t.price }),
  getFeedVolatility: () => null,
});
const evaluate = (t) => desk.evaluateListing({ listing: deskListing(), provider: providerFor(t), configs: desk.readDeskConfigs(), now: gateNow, prices: { MIGR: t.price } });

await check('desk gate: PASS -> CANDIDATE (reviewed), not skipped', async () => {
  oc.resetOnChainRiskForTests();
  await oc.evaluateOnChainRisk({ symbol: 'MIGR', ticker: ticker(), reader: stubReader(), now: Date.now() });
  const ev = evaluate(ticker());
  assertEqual(ev.onChainVerdict, 'PASS');
  assertEqual(ev.onChainBlocking, false);
  assertEqual(ev.status, 'CANDIDATE');
  assertEqual(ev.needsReview, true);
});

await check('desk gate: FAIL -> ONCHAIN_SKIP (hard skip, no review)', async () => {
  oc.resetOnChainRiskForTests();
  await oc.evaluateOnChainRisk({ symbol: 'MIGR', ticker: ticker(), reader: stubReader({ mintOver: { mintAuthority: 'MintAuth111' } }), now: Date.now() });
  const ev = evaluate(ticker());
  assertEqual(ev.onChainVerdict, 'FAIL');
  assertEqual(ev.onChainBlocking, true);
  assertEqual(ev.status, 'ONCHAIN_SKIP');
  assertEqual(ev.needsReview, false);
  assert(/On-chain risk FAIL/.test(ev.reason), `reason must name the on-chain failure: ${ev.reason}`);
});

await check('desk gate: UNKNOWN -> ONCHAIN_UNKNOWN_SKIP (fail-closed)', async () => {
  oc.resetOnChainRiskForTests();
  await oc.evaluateOnChainRisk({ symbol: 'MIGR', ticker: ticker(), reader: stubReader({ fail: 'RPC_TIMEOUT' }), now: Date.now() });
  const ev = evaluate(ticker());
  assertEqual(ev.onChainVerdict, 'UNKNOWN');
  assertEqual(ev.onChainBlocking, true);
  assertEqual(ev.status, 'ONCHAIN_UNKNOWN_SKIP');
  assertEqual(ev.needsReview, false);
  assert(/fail-closed/.test(ev.reason));
});

await check('desk gate: a simulated listing is NOT_APPLICABLE and keeps the old ladder', async () => {
  oc.resetOnChainRiskForTests();
  const ev = evaluate({ symbol: 'MIGR', live: false, mint: 'SIMmint0001', dexId: null, price: 0.01, liquidity: 60_000, dataSource: 'simulated' });
  assertEqual(ev.onChainVerdict, 'NOT_APPLICABLE');
  assertEqual(ev.onChainBlocking, false);
  assertEqual(ev.status, 'NON_LIVE_SKIP', 'the pre-existing requireLiveFeed gate must still decide');
});

await check('primeOnChainRisk skips simulated listings and reads real mints only', async () => {
  oc.resetOnChainRiskForTests();
  const reader = stubReader();
  const res = await oc.primeOnChainRisk({
    tickers: [
      { symbol: 'MIGR', ticker: ticker() },
      { symbol: 'SIMX', ticker: { symbol: 'SIMX', live: false, mint: 'SIMmint0002', price: 1, liquidity: 1000 } },
    ],
    reader,
    now: Date.now(),
  });
  assertEqual(res.primed, 1, 'only the resolved live pair is read');
  assertEqual(reader.mintCalls, 1);
});

// ---------------------------------------------------------------------------
// 15. Context, status and rules blocks
// ---------------------------------------------------------------------------
await check('DeepSeek review context carries the onChain block (blocking + approx flags)', async () => {
  oc.resetOnChainRiskForTests();
  await oc.evaluateOnChainRisk({ symbol: 'MIGR', ticker: ticker(), reader: stubReader(), now: Date.now() });
  const base = {
    symbol: 'MIGR',
    listing: { symbol: 'MIGR', name: 'Migrated Coin', category: 'meme', liquidity: 60_000, marketCap: 1_200_000, basePrice: 0.01 },
    honeypot: { passed: true, passedCount: 8, ruleCount: 8, youngListing: false, blockers: [] },
    social: {},
    smartMoney: {},
    market: { price: 0.01, changeSinceListingPct: 1, change1hPct: 0 },
  };
  const okCtx = deepSeek.buildReviewContext({ ...base, ticker: ticker() });
  assertEqual(okCtx.onChain.state, 'PASS');
  assertEqual(okCtx.onChain.blocking, false);
  assertEqual(okCtx.onChain.approx.impact, true);
  assertEqual(okCtx.onChain.checks.length, 7);
  assert(/NOT chain reads/.test(okCtx.onChain.note), 'the context note must say approx fields are not chain reads');
  assertEqual(okCtx.onChain.thresholds.simNotionalUsd, 650);

  oc.resetOnChainRiskForTests();
  await oc.evaluateOnChainRisk({ symbol: 'MIGR', ticker: ticker(), reader: stubReader({ mintOver: { freezeAuthority: 'FreezeAuth111' } }), now: Date.now() });
  const badCtx = deepSeek.buildReviewContext({ ...base, ticker: ticker() });
  assertEqual(badCtx.onChain.state, 'FAIL');
  assertEqual(badCtx.onChain.blocking, true);
  assert(badCtx.onChain.checks.some((c) => c.id === 'freeze_authority' && c.status === 'FAIL'));

  const simCtx = deepSeek.buildReviewContext({ ...base, ticker: { symbol: 'MIGR', live: false, mint: 'SIMmint0003', price: 0.01, liquidity: 60_000 } });
  assertEqual(simCtx.onChain.state, 'NOT_APPLICABLE');
  assertEqual(simCtx.onChain.notApplicable, true);
  assertEqual(simCtx.onChain.blocking, false);
});

await check('brainStatus exposes the onChain engine and rules/status agree with it', () => {
  const status = brain.brainStatus();
  assert(status.onChain, 'brainStatus must expose onChain');
  assertEqual(status.onChain.engine, 'on-chain-risk');
  assertEqual(status.onChain.failClosed, true);
  assertEqual(status.onChain.thresholds.maxRiskScore, 40);
  assertEqual(status.onChain.thresholds.simNotionalUsd, 650);
  assertEqual(status.onChain.cache.max, 200);
  assertEqual(status.onChain.blockingStates.join(','), 'FAIL,UNKNOWN');
  assertEqual(status.onChain.advisory.join(','), 'creator_advisory');
  assertNoSecretMaterial(status);
  assert(!JSON.stringify(status).includes('PROBE_SECRET_KEY'), 'status must never leak the RPC key');

  const rules = oc.onChainRules();
  assertEqual(rules.thresholds.minLiquidityUsd, 15_000);
  assertEqual(rules.thresholds.maxTransferFeeBps, 500);
  assertEqual(rules.blocking.length, 6);
  assertEqual(rules.advisory.join(','), 'creator_advisory');
  assertEqual(rules.lpLock, 'UNKNOWN');
  assert(/ONCHAIN_SKIP/.test(rules.rule) && /ONCHAIN_UNKNOWN_SKIP/.test(rules.rule), 'the rule text must name both skip statuses');
  assertEqual(rules.venues.join(','), 'pumpswap,pumpfun');

  const status2 = oc.onChainRiskStatus();
  assertEqual(status2.lpLock, 'UNKNOWN');
  assertEqual(typeof status2.verdicts.PASS, 'number');
});

// ---------------------------------------------------------------------------
// 16. Untouched guardrails (risk profile, TP ladder, band, live feed, brain)
// ---------------------------------------------------------------------------
await check('desk / risk / engine guardrails are unchanged', () => {
  const deskCfg = settings.getDeskConfig();
  const riskCfg = settings.getRiskConfig();
  const engineCfg = settings.getEngineConfig();
  assertEqual(deskCfg.maxRiskPill, 20);
  assertEqual(deskCfg.requireLiveFeed, true);
  assertEqual(deskCfg.windowHours, 4);
  assertEqual(deskCfg.entryAgeToleranceMinutes, 5);
  assertEqual(deskCfg.aiRefreshMinutes, 5);
  assertEqual(deskCfg.confidenceSizing, false);
  assertEqual(riskCfg.deskStopLossPct, 1.5);
  assertEqual(riskCfg.tp1Pct, 1.5);
  assertEqual(riskCfg.tp2Pct, 3);
  assertEqual(riskCfg.tp3Pct, 4.5);
  assertEqual(riskCfg.tpTrailPct, 1);
  assertEqual(riskCfg.maxOpenPositions, 3);
  assertEqual(engineCfg.buyThreshold, 0.35);
  assertEqual(engineCfg.sellThreshold, -0.35);
  assertEqual(engineCfg.minConfidence, 35);
  assertEqual(engineCfg.autoTradeMinConfidence, 45);
  const band = desk.entryBand(deskCfg);
  assertEqual(band.label, '3h55m-4h05m');
  assertEqual(band.minMinutes, 235);
  assertEqual(band.maxMinutes, 245);
});

// ---------------------------------------------------------------------------
// Done
// ---------------------------------------------------------------------------
db.closeDb();
try {
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
} catch {
  /* temp dir cleanup is best-effort */
}
console.log(`\n${passed} passed, ${failed} failed.`);
if (failed === 0) console.log('On-chain risk probe: all checks passed (offline stubs only, no RPC call was made).');
process.exit(failed === 0 ? 0 : 1);
