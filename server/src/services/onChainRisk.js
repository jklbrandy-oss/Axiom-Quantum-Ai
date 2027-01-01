// On-chain risk engine for MIGRATED coins (new-listing desk).
//
// A listing only carries a REAL on-chain mint when the keyless DEX feed resolved
// a live Solana pair for it (ticker.live === true + ticker.mint = the pair's
// base token). Simulated catalog rows carry a synthetic 'SIM...' mint and have
// nothing to read on-chain, so this engine reports NOT_APPLICABLE and the desk
// ladder stays exactly as it was for them.
//
// BLOCKING checks (Solana JSON-RPC reads only, via services/solanaRpcReader.js):
//   1. mint authority renounced
//   2. freeze authority renounced
//   3. Token-2022 transfer fee <= 500 bps (classic SPL carries no fee extension)
//   4. top-holder concentration: top5 <= 30%, top10 <= 45%
//   5. liquidity depth: resolved pool liquidity >= $15,000 (LP lock/burn UNKNOWN)
//   6. buy + sell simulation: leg impact <= 8% for a $650 paper clip (approx)
//   +  composite riskScore <= 40 (weights 15/15/15/25/15/15 = 100)
// ADVISORY (never blocks, never scored): creator wallet identity / rug history.
//
// HONESTY RULES (same spirit as services/tradeBrain.js):
// - No number is ever invented: a field the RPC cannot answer stays null and the
//   verdict becomes UNKNOWN, which is BLOCKING (fail-closed) for a real mint.
// - No locker registry and no swap router/simulator are connected, so LP lock
//   status is UNKNOWN (non-blocking) and the buy/sell simulation is a declared
//   constant-product DEPTH MODEL flagged `approx: true`. Venue (pumpswap) and
//   pump-mint detection are heuristics, also flagged `approx: true`.
// - Nothing here touches risk limits, TP ladder, stop, entry band, sentiment or
//   paper-only execution: the engine only produces a gate verdict + context.
import { createLogger } from '../core/logger.js';
import { TOKEN_2022_PROGRAM_ID, sanitizeText } from './solanaRpcReader.js';

const log = createLogger('onchain:risk');

export const ONCHAIN_THRESHOLDS = {
  maxTop10Pct: 45,
  maxTop5Pct: 30,
  minLiquidityUsd: 15_000,
  maxImpactPct: 8,
  maxTransferFeeBps: 500,
  maxRiskScore: 40,
  // Reference paper clip for the impact model. $650 is the size at which an 8%
  // round-trip leg impact equals exactly the $15,000 liquidity floor
  // (650 / (7500 + 650) = 7.98%), so both thresholds bite at the same point.
  simNotionalUsd: 650,
};

export const RISK_WEIGHTS = {
  mint_authority: 15,
  freeze_authority: 15,
  token2022_transfer_fee: 15,
  top_holder_concentration: 25,
  liquidity_lp: 15,
  buy_sell_simulation: 15,
};

export const ONCHAIN_CHECKS = [
  { id: 'mint_authority', label: 'Mint authority renounced', kind: 'blocking', description: 'Mint account must report mintAuthority = null.' },
  { id: 'freeze_authority', label: 'Freeze authority renounced', kind: 'blocking', description: 'Mint account must report freezeAuthority = null.' },
  { id: 'token2022_transfer_fee', label: 'Transfer fee within ceiling', kind: 'blocking', description: 'Token-2022 transfer-fee extension at or below 500 bps (classic SPL has none).' },
  { id: 'top_holder_concentration', label: 'Top-holder concentration', kind: 'blocking', description: 'top5 <= 30% and top10 <= 45% of supply after an approximate LP-vault exclusion.' },
  { id: 'liquidity_lp', label: 'Liquidity depth', kind: 'blocking', description: 'Resolved pool liquidity >= $15,000; LP lock/burn is UNKNOWN (no locker registry).' },
  { id: 'buy_sell_simulation', label: 'Buy + sell simulation', kind: 'blocking', description: 'Buy and sell leg impact <= 8% for a $650 paper clip (approx: pool-depth model).' },
  { id: 'creator_advisory', label: 'Creator wallet (advisory)', kind: 'advisory', description: 'Creator identity / rug history is UNKNOWN - reported, never blocking or scored.' },
];

const PUMP_VENUES = new Set(['pumpswap', 'pumpfun']);
const RISKY_EXTENSIONS = ['permanentDelegate', 'transferHook', 'nonTransferable', 'defaultAccountState', 'pausableConfig'];
const VAULT_TOLERANCE = 0.25; // +-25% of (liquidity / 2) / price
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_MAX = 200;
const FAIL_BACKOFF_MS = 60_000;
const READ_TIMEOUT_MS = 6_000;

const clamp01 = (v) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);
const round2 = (v) => Math.round(v * 100) / 100;
const usd = (v) => `$${Math.round(Number(v) || 0).toLocaleString('en-US')}`;

// ---------------------------------------------------------------------------
// Approximate chain-shape detection (always flagged approx:true)
// ---------------------------------------------------------------------------

// A listing's on-chain mint exists only when the live DEX feed resolved a real
// Solana pair for it; synthetic catalog mints start with 'SIM'.
export function realMintOf(ticker) {
  const mint = String(ticker?.mint ?? '');
  if (ticker?.live !== true || !mint || mint.startsWith('SIM')) return null;
  return mint;
}

// Venue from the DEX feed's dexId (pumpswap = post-migration pump.fun pool).
export function detectVenue(ticker) {
  const dexId = String(ticker?.dexId ?? '').toLowerCase();
  const migrated = PUMP_VENUES.has(dexId);
  return {
    id: dexId || 'unknown',
    venue: dexId === 'pumpswap' ? 'pumpswap' : dexId === 'pumpfun' ? 'pump.fun bonding curve' : dexId || 'unknown',
    migrated,
    label: migrated ? `${dexId} (migrated, approx)` : `${dexId || 'unknown'} (approx)`,
    approx: true,
    source: 'dexId heuristic from the DEX feed',
  };
}

// pump.fun mints are vanity addresses ending in "pump" - a heuristic, not proof.
export function detectPumpMint(mint) {
  const m = String(mint ?? '');
  if (!m) return { kind: 'unknown', approx: true, label: 'mint unknown' };
  if (/pump$/i.test(m)) return { kind: 'pump', approx: true, label: 'pump-style mint (approx)' };
  return { kind: 'spl', approx: true, label: 'standard mint (approx)' };
}

// ---------------------------------------------------------------------------
// Pure check inputs (unit-testable offline, no network)
// ---------------------------------------------------------------------------

// Token-2022 transfer fee from the parsed mint account (max of older/newer fee).
export function parseTransferFeeBps(mintAccount = {}) {
  const token2022 = mintAccount?.token2022 === true || String(mintAccount?.programId ?? '') === TOKEN_2022_PROGRAM_ID;
  const extensions = Array.isArray(mintAccount?.extensions) ? mintAccount.extensions.map((e) => String(e)) : [];
  const riskyExtensions = extensions.filter((e) => RISKY_EXTENSIONS.includes(e));
  const known = mintAccount?.exists === true;
  if (!token2022) {
    return { token2022: false, feeBps: 0, extensions, riskyExtensions, known, note: 'classic SPL mint - no transfer fee extension' };
  }
  if (!extensions.includes('transferFeeConfig')) {
    return { token2022: true, feeBps: 0, extensions, riskyExtensions, known: true, note: 'Token-2022 mint without a transfer-fee extension' };
  }
  const state = mintAccount?.transferFeeConfig ?? null;
  const values = [Number(state?.olderTransferFee?.transferFeeBasisPoints), Number(state?.newerTransferFee?.transferFeeBasisPoints)].filter((v) =>
    Number.isFinite(v)
  );
  if (!values.length) {
    return { token2022: true, feeBps: null, extensions, riskyExtensions, known: false, note: 'transfer-fee extension present but basis points unreadable' };
  }
  const feeBps = Math.max(...values);
  return { token2022: true, feeBps, extensions, riskyExtensions, known: true, note: `Token-2022 transfer fee ${feeBps} bps` };
}

// Buy + sell round-trip impact. DECLARED MODEL (no swap router / simulator is
// connected): constant product against a quote reserve assumed to be
// liquidity / 2. Symmetric legs, base-token transfer fee reported separately.
export function estimateRoundTripImpact({ liquidityUsd, notionalUsd = ONCHAIN_THRESHOLDS.simNotionalUsd, transferFeeBps = 0, thresholds = ONCHAIN_THRESHOLDS } = {}) {
  const liq = Number(liquidityUsd);
  const clip = Number(notionalUsd);
  if (!Number.isFinite(liq) || liq <= 0 || !Number.isFinite(clip) || clip <= 0) return null;
  const reserve = liq / 2;
  const feePct = (Math.max(0, Number(transferFeeBps) || 0) / 10_000) * 100;
  const legImpactPct = (clip / (reserve + clip)) * 100;
  return {
    approx: true,
    method: 'constant-product depth model (quote reserve = liquidity / 2)',
    liquidityUsd: round2(liq),
    notionalUsd: round2(clip),
    buyImpactPct: round2(legImpactPct),
    sellImpactPct: round2(legImpactPct),
    transferFeePct: round2(feePct),
    roundTripPct: round2(legImpactPct * 2 + feePct * 2),
    maxLegImpactPct: round2(legImpactPct),
    passed: legImpactPct <= Number(thresholds.maxImpactPct),
    note: 'No swap router / on-chain simulation is connected: impact is modelled from DEX pool depth (approx)',
  };
}

// LP-vault approximation: a generic RPC cannot prove which top token account is
// the pool vault, so the account whose balance matches the pool's implied base
// reserve (liquidity / 2 / price, +-25%) is excluded from concentration and the
// exclusion is reported (approx), never silent.
export function excludeLpVault({ largest = [], liquidityUsd = null, price = null } = {}) {
  const liq = Number(liquidityUsd);
  const px = Number(price);
  if (!(liq > 0) || !(px > 0)) {
    return { excluded: null, approx: true, note: 'no depth/price reference - concentration includes any LP vault' };
  }
  const impliedBase = liq / 2 / px;
  let best = null;
  for (const acct of largest) {
    const bal = Number(acct?.uiAmount);
    if (!Number.isFinite(bal) || bal <= 0) continue;
    const diff = Math.abs(bal - impliedBase) / impliedBase;
    if (diff <= VAULT_TOLERANCE && (!best || diff < best.diff)) best = { address: acct?.address ?? null, uiAmount: bal, diff };
  }
  if (!best) {
    return {
      excluded: null,
      approx: true,
      note: `no top account matched the implied pool base reserve (${impliedBase.toPrecision(3)}) - concentration includes any LP vault`,
    };
  }
  return {
    excluded: { address: best.address, uiAmount: round2(best.uiAmount), matchedWithinPct: round2(best.diff * 100) },
    approx: true,
    note: `excluded 1 top account matching the pool base reserve (liquidity/2/price, +-${VAULT_TOLERANCE * 100}%) - approximate LP-vault detection`,
  };
}

export function computeConcentration({ largest = [], supplyUi = null, liquidityUsd = null, price = null } = {}) {
  const rows = (Array.isArray(largest) ? largest : [])
    .map((a) => ({ address: a?.address ?? null, uiAmount: Number(a?.uiAmount) }))
    .filter((a) => Number.isFinite(a.uiAmount) && a.uiAmount > 0)
    .sort((a, b) => b.uiAmount - a.uiAmount);
  const supply = Number(supplyUi);
  if (!rows.length || !(supply > 0)) {
    return { top1Pct: null, top5Pct: null, top10Pct: null, accounts: rows.length, known: false, excluded: null, approx: true, note: 'largest token accounts or mint supply unreadable' };
  }
  const vault = excludeLpVault({ largest: rows, liquidityUsd, price });
  const counted = rows.filter((a) => !vault.excluded || a.address !== vault.excluded.address);
  const pct = (list) => round2((list.reduce((sum, a) => sum + a.uiAmount, 0) / supply) * 100);
  return {
    top1Pct: pct(counted.slice(0, 1)),
    top5Pct: pct(counted.slice(0, 5)),
    top10Pct: pct(counted.slice(0, 10)),
    accounts: counted.length,
    known: true,
    approx: true,
    excluded: vault.excluded,
    note: vault.note,
  };
}

// ---------------------------------------------------------------------------
// Verdict (pure): snapshot of raw reads -> per-check PASS/FAIL/UNKNOWN + score
// ---------------------------------------------------------------------------
function makeCheck(id, status, detail, extra = {}) {
  const def = ONCHAIN_CHECKS.find((c) => c.id === id) ?? { id, label: id, kind: 'blocking' };
  const blockingKind = def.kind === 'blocking';
  const scored = blockingKind && (status === 'PASS' || status === 'FAIL');
  return {
    id,
    label: def.label,
    kind: def.kind,
    status,
    detail,
    weight: blockingKind ? Number(RISK_WEIGHTS[id] ?? 0) : 0,
    blocking: blockingKind && status !== 'PASS',
    // severity 0..1 drives the composite score; an advisory check is never scored
    severity: scored ? clamp01(Number(extra.severity) || 0) : null,
    approx: extra.approx === true,
  };
}

export function buildVerdict({
  symbol = null,
  ticker = null,
  mintAccount = null,
  largest = null,
  error = null,
  now = Date.now(),
  thresholds = ONCHAIN_THRESHOLDS,
  source = 'solana-rpc',
} = {}) {
  const th = { ...ONCHAIN_THRESHOLDS, ...(thresholds || {}) };
  const mint = realMintOf(ticker) ?? mintAccount?.address ?? largest?.mint ?? null;
  const venue = detectVenue(ticker);
  const pumpMint = detectPumpMint(mint);
  const liquidityUsd = Number(ticker?.liquidity);
  const price = Number(ticker?.price);
  const readError = error ? sanitizeText(error?.message || error).slice(0, 200) : null;
  const mintKnown = mintAccount?.exists === true;
  const feeInfo = mintKnown ? parseTransferFeeBps(mintAccount) : null;
  const checks = [];

  // 1-3. mint authority, freeze authority, Token-2022 transfer fee
  if (!mintKnown) {
    const why = readError ? `mint account unreadable (${readError})` : 'mint account not read yet';
    checks.push(makeCheck('mint_authority', 'UNKNOWN', why));
    checks.push(makeCheck('freeze_authority', 'UNKNOWN', why));
    checks.push(makeCheck('token2022_transfer_fee', 'UNKNOWN', why, { approx: true }));
  } else {
    const mintAuthority = mintAccount.mintAuthority ?? null;
    const freezeAuthority = mintAccount.freezeAuthority ?? null;
    checks.push(
      makeCheck('mint_authority', mintAuthority ? 'FAIL' : 'PASS', mintAuthority ? `mint authority still active (${mintAuthority}) - supply can be inflated` : 'mintAuthority = null (renounced)', {
        severity: mintAuthority ? 1 : 0,
      })
    );
    checks.push(
      makeCheck('freeze_authority', freezeAuthority ? 'FAIL' : 'PASS', freezeAuthority ? `freeze authority still active (${freezeAuthority}) - accounts can be frozen` : 'freezeAuthority = null (renounced)', {
        severity: freezeAuthority ? 1 : 0,
      })
    );
    const fee = feeInfo;
    const risky = fee.riskyExtensions.length ? ` · risky extensions: ${fee.riskyExtensions.join(', ')}` : '';
    if (fee.feeBps == null) {
      checks.push(makeCheck('token2022_transfer_fee', 'UNKNOWN', `${fee.note}${risky}`, { approx: true }));
    } else {
      const over = fee.feeBps > th.maxTransferFeeBps;
      checks.push(
        makeCheck('token2022_transfer_fee', over ? 'FAIL' : 'PASS', `${fee.note}${risky} (ceiling ${th.maxTransferFeeBps} bps)`, {
          severity: clamp01(fee.feeBps / th.maxTransferFeeBps),
          approx: true,
        })
      );
    }
  }

  // 4. top-holder concentration
  const concentration = computeConcentration({
    largest: Array.isArray(largest?.accounts) ? largest.accounts : [],
    supplyUi: mintAccount?.supplyUi ?? null,
    liquidityUsd,
    price,
  });
  if (!concentration.known) {
    checks.push(makeCheck('top_holder_concentration', 'UNKNOWN', `${concentration.note}${readError ? ` - ${readError}` : ''}`, { approx: true }));
  } else {
    const over10 = concentration.top10Pct > th.maxTop10Pct;
    const over5 = concentration.top5Pct > th.maxTop5Pct;
    const severity = Math.max(concentration.top5Pct / th.maxTop5Pct, concentration.top10Pct / th.maxTop10Pct);
    checks.push(
      makeCheck(
        'top_holder_concentration',
        over10 || over5 ? 'FAIL' : 'PASS',
        `top1 ${concentration.top1Pct}% · top5 ${concentration.top5Pct}% (<= ${th.maxTop5Pct}%) · top10 ${concentration.top10Pct}% (<= ${th.maxTop10Pct}%) - ${concentration.note}`,
        { severity: clamp01(severity), approx: true }
      )
    );
  }

  // 5. liquidity depth (LP lock/burn is UNKNOWN: no locker registry is connected)
  if (!Number.isFinite(liquidityUsd) || liquidityUsd <= 0) {
    checks.push(makeCheck('liquidity_lp', 'UNKNOWN', 'no resolved pool liquidity from the DEX feed; LP lock/burn UNKNOWN (no locker registry)'));
  } else {
    const thin = liquidityUsd < th.minLiquidityUsd;
    checks.push(
      makeCheck('liquidity_lp', thin ? 'FAIL' : 'PASS', `pool liquidity ${usd(liquidityUsd)} (floor ${usd(th.minLiquidityUsd)}) · LP lock/burn UNKNOWN (no locker registry) - non-blocking`, {
        severity: clamp01(th.minLiquidityUsd / liquidityUsd),
      })
    );
  }

  // 6. buy + sell simulation (declared depth model, approx)
  // The reported fee is the real parsed value (never a silent 0): a failing fee
  // is reported as-is, and only a PASSing fee is folded into the impact model.
  const feeBps = feeInfo?.feeBps ?? null;
  const impactFeeBps = feeBps != null && feeBps <= th.maxTransferFeeBps ? feeBps : 0;
  const impact = estimateRoundTripImpact({ liquidityUsd, notionalUsd: th.simNotionalUsd, transferFeeBps: impactFeeBps, thresholds: th });
  if (!impact) {
    checks.push(makeCheck('buy_sell_simulation', 'UNKNOWN', 'no pool depth to model buy/sell impact; no swap router is connected', { approx: true }));
  } else {
    checks.push(
      makeCheck(
        'buy_sell_simulation',
        impact.passed ? 'PASS' : 'FAIL',
        `buy ${impact.buyImpactPct}% / sell ${impact.sellImpactPct}% for ${usd(impact.notionalUsd)} (limit ${th.maxImpactPct}%) · ${impact.method}`,
        { severity: clamp01(impact.maxLegImpactPct / th.maxImpactPct), approx: true }
      )
    );
  }

  // 7. creator wallet: ADVISORY ONLY - no deployer / clustered-wallet feed exists
  checks.push(
    makeCheck('creator_advisory', 'UNKNOWN', 'creator identity + rug history UNKNOWN (no deployer / clustered-wallet feed) - advisory only, never blocks or scores')
  );

  // Composite score: the 6 blocking check weights (15/15/15/25/15/15 = 100) x
  // their severity. The advisory creator check carries no weight.
  const scored = checks.filter((c) => c.kind === 'blocking');
  const incomplete = scored.length < 6 || scored.some((c) => c.severity == null);
  const riskScore = incomplete ? null : round2(checks.reduce((sum, c) => sum + (c.weight ?? 0) * (c.severity ?? 0), 0));
  const scoreOver = riskScore != null && riskScore > th.maxRiskScore;

  const blockingChecks = scored;
  const failed = blockingChecks.filter((c) => c.status === 'FAIL');
  const unknown = blockingChecks.filter((c) => c.status === 'UNKNOWN');

  // FAIL and UNKNOWN are both blocking (fail-closed) for a real mint.
  let state = 'PASS';
  if (failed.length) state = 'FAIL';
  else if (unknown.length) state = 'UNKNOWN';
  else if (riskScore == null || scoreOver) state = 'FAIL';

  const reasons = [...failed.map((c) => `${c.id}: ${c.detail}`), ...unknown.map((c) => `${c.id}: UNKNOWN (${c.detail})`)];
  if (state === 'FAIL' && !failed.length && !unknown.length) {
    reasons.push(
      scoreOver
        ? `risk_score: composite ${riskScore} exceeds the ${th.maxRiskScore} ceiling`
        : 'risk_score: not computable - treated as FAIL (fail-closed)'
    );
  }
  const reason =
    reasons.length > 0
      ? reasons.join(' | ').slice(0, 420)
      : `All ${blockingChecks.length} blocking on-chain checks passed (score ${riskScore}/${th.maxRiskScore}); creator wallet is advisory UNKNOWN`;

  return {
    symbol,
    mint,
    venue,
    pumpMint,
    state,
    blocking: state !== 'PASS',
    reason,
    riskScore,
    riskScoreCeiling: th.maxRiskScore,
    thresholds: th,
    checks,
    concentration,
    impact,
    feeBps,
    liquidity: { usd: Number.isFinite(liquidityUsd) ? round2(liquidityUsd) : null, price: Number.isFinite(price) ? price : null },
    creator: { status: 'UNKNOWN', advisory: true, blocking: false, note: 'no deployer / clustered-wallet feed connected' },
    approx: { venue: true, pumpMint: true, concentration: true, impact: true, lpLock: 'UNKNOWN' },
    source,
    readAt: now,
    error: readError,
  };
}

// ---------------------------------------------------------------------------
// Cache + async read (never throws into the engine tick)
// ---------------------------------------------------------------------------
const cache = new Map(); // mint -> { ts, ttl, verdict }
const failState = { until: 0, error: null, at: null, mint: null };

function withTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// A listing with no resolved live pair has nothing to read on-chain: the desk
// ladder stays byte-for-byte as it was (no new skip, no new score).
export function notApplicableVerdict({ symbol = null, ticker = null, now = Date.now() } = {}) {
  return {
    symbol,
    mint: null,
    venue: detectVenue(ticker),
    pumpMint: detectPumpMint(null),
    state: 'NOT_APPLICABLE',
    blocking: false,
    reason: 'No resolved live DEX pair for this listing (synthetic price walk) - no on-chain mint to read; the desk ladder is unchanged',
    riskScore: null,
    riskScoreCeiling: ONCHAIN_THRESHOLDS.maxRiskScore,
    thresholds: ONCHAIN_THRESHOLDS,
    checks: [],
    concentration: null,
    impact: null,
    feeBps: null,
    liquidity: { usd: Number.isFinite(Number(ticker?.liquidity)) ? round2(Number(ticker.liquidity)) : null, price: null },
    creator: null,
    approx: { venue: true, pumpMint: true, concentration: true, impact: true, lpLock: 'UNKNOWN' },
    source: 'none',
    notApplicable: true,
    readAt: now,
    error: null,
  };
}

// Read mint + largest accounts for one real mint. NEVER throws: a failed read is
// recorded as an UNKNOWN verdict (blocking, fail-closed) with a 60 s backoff.
export async function evaluateOnChainRisk({ symbol = null, ticker = null, reader = null, now = Date.now(), force = false } = {}) {
  const mint = realMintOf(ticker);
  if (!mint) return notApplicableVerdict({ symbol, ticker, now });
  const hit = cache.get(mint);
  if (!force && hit && now - hit.ts < hit.ttl) return { ...hit.verdict, cached: true };
  if (!force && now < failState.until) {
    const backoffVerdict = buildVerdict({ symbol, ticker, error: failState.error ?? 'on-chain read backoff', now });
    return { ...backoffVerdict, cached: false, backoff: true };
  }
  if (!reader || typeof reader.readMint !== 'function' || typeof reader.readLargestAccounts !== 'function') {
    const error = new Error('no Solana RPC reader configured (SOLANA_RPC_URL unset / reader off)');
    failState.error = sanitizeText(error.message).slice(0, 180);
    failState.at = now;
    failState.until = now + FAIL_BACKOFF_MS;
    failState.mint = mint;
    const verdict = buildVerdict({ symbol, ticker, error, now: Date.now(), source: 'none' });
    return verdict;
  }
  let mintAccount = null;
  let largest = null;
  let error = null;
  try {
    const [mintRes, largestRes] = await withTimeout(
      Promise.all([reader.readMint(mint), reader.readLargestAccounts(mint)]),
      READ_TIMEOUT_MS
    );
    mintAccount = mintRes ?? null;
    largest = largestRes ?? null;
    if (!mintAccount?.exists) error = new Error('mint account not found on-chain (jsonParsed)');
  } catch (err) {
    error = new Error(sanitizeText(err?.message || err).slice(0, 180));
    if (err?.code) error.code = err.code;
  }
  const readAt = Date.now();
  const verdict = buildVerdict({ symbol, ticker, mintAccount, largest, error, now: readAt });
  verdict.mint = mint;
  if (error) {
    failState.error = verdict.error;
    failState.at = readAt;
    failState.until = readAt + FAIL_BACKOFF_MS;
    failState.mint = mint;
    log.warn(`on-chain read failed for ${symbol ?? mint}: ${verdict.error} - UNKNOWN is blocking (fail-closed), retry in ${Math.round(FAIL_BACKOFF_MS / 1000)}s`);
    // No verdict is cached on failure: the 60 s fail backoff governs the retry.
  } else {
    failState.error = null;
    failState.at = null;
    failState.until = 0;
    failState.mint = null;
    cache.set(mint, { ts: readAt, ttl: CACHE_TTL_MS, verdict });
  }
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
  return verdict;
}

// Synchronous read of the last verdict for the desk's gate ladder. Before the
// first read a real mint is UNKNOWN (blocking) - never optimistically PASS.
export function cachedOnChainRisk(ticker = null, { symbol = null, now = Date.now() } = {}) {
  const mint = realMintOf(ticker);
  if (!mint) return notApplicableVerdict({ symbol, ticker, now });
  const hit = cache.get(mint);
  if (hit) return { ...hit.verdict, stale: now - hit.ts >= hit.ttl };
  if (failState.error) return { ...buildVerdict({ symbol, ticker, error: failState.error, now }), backoff: true };
  return buildVerdict({ symbol, ticker, now }); // NOT_READ_YET -> UNKNOWN, blocking
}

// Warm the cache for the listings inside the ~4h band before the gate ladder
// runs (band-filtered: the desk does not spend RPC calls on expired coins).
export async function primeOnChainRisk({ tickers = [], reader = null, now = Date.now() } = {}) {
  const targets = (Array.isArray(tickers) ? tickers : []).filter((t) => realMintOf(t?.ticker));
  if (!targets.length) return { primed: 0, attempted: 0 };
  await Promise.all(
    targets.map((t) =>
      evaluateOnChainRisk({ symbol: t.symbol ?? null, ticker: t.ticker, reader, now }).catch((err) => {
        log.warn(`prime failed for ${t?.symbol ?? 'unknown'}: ${sanitizeText(err?.message || err).slice(0, 120)}`);
      })
    )
  );
  return { primed: targets.length, attempted: targets.length };
}

// ---------------------------------------------------------------------------
// Context for the DeepSeek review (services/deepSeek.js buildReviewContext)
// ---------------------------------------------------------------------------
export function onChainContext(ticker = null, { symbol = null, now = Date.now() } = {}) {
  const verdict = cachedOnChainRisk(ticker, { symbol, now });
  const checks = Array.isArray(verdict?.checks) ? verdict.checks : [];
  return {
    state: verdict.state,
    blocking: verdict.blocking,
    reason: verdict.reason,
    notApplicable: Boolean(verdict.notApplicable),
    riskScore: verdict.riskScore,
    riskScoreCeiling: verdict.riskScoreCeiling ?? ONCHAIN_THRESHOLDS.maxRiskScore,
    thresholds: { ...ONCHAIN_THRESHOLDS },
    mint: verdict.mint,
    venue: verdict.venue?.venue ?? 'unknown',
    venueApprox: true,
    pumpMint: verdict.pumpMint?.kind ?? 'unknown',
    liquidityUsd: verdict.liquidity?.usd ?? null,
    liquiditySource: 'DEX pool liquidity (dexscreener); LP lock/burn UNKNOWN - no locker registry',
    concentration: verdict.concentration
      ? { top1Pct: verdict.concentration.top1Pct, top5Pct: verdict.concentration.top5Pct, top10Pct: verdict.concentration.top10Pct, approx: true, note: verdict.concentration.note }
      : null,
    impact: verdict.impact
      ? { buyImpactPct: verdict.impact.buyImpactPct, sellImpactPct: verdict.impact.sellImpactPct, roundTripPct: verdict.impact.roundTripPct, notionalUsd: verdict.impact.notionalUsd, approx: true, method: verdict.impact.method }
      : null,
    creator: verdict.creator ?? { status: 'UNKNOWN', advisory: true, blocking: false },
    checks: checks.map((c) => ({ id: c.id, kind: c.kind, status: c.status, blocking: Boolean(c.blocking), detail: c.detail })),
    approx: { venue: true, pumpMint: true, concentration: true, impact: true, lpLock: 'UNKNOWN' },
    source: verdict.source ?? 'solana-rpc',
    note:
      'Fields flagged approx are heuristics / depth models, NOT chain reads: the venue and pump-mint labels are guesses from the DEX feed, the ' +
      'buy/sell impact is a constant-product model and LP lock status is UNKNOWN. Only mint/freeze authority, Token-2022 transfer fee and the ' +
      'largest-account list are real JSON-RPC reads. A NOT_APPLICABLE state means the listing has no resolved live pair (no on-chain mint).',
  };
}

// Status block merged into tradeBrain.brainStatus().onChain (/api/health,
// /api/overview, /api/ai/status).
export function onChainRiskStatus() {
  const byState = { PASS: 0, FAIL: 0, UNKNOWN: 0, NOT_APPLICABLE: 0 };
  for (const entry of cache.values()) {
    const s = entry?.verdict?.state;
    if (s in byState) byState[s] += 1;
  }
  return {
    engine: 'on-chain-risk',
    scope: 'migrated coins (resolved live Solana pair) on the new-listing desk',
    thresholds: { ...ONCHAIN_THRESHOLDS },
    weights: { ...RISK_WEIGHTS },
    checkIds: ONCHAIN_CHECKS.map((c) => c.id),
    advisory: ONCHAIN_CHECKS.filter((c) => c.kind === 'advisory').map((c) => c.id),
    failClosed: true,
    blockingStates: ['FAIL', 'UNKNOWN'],
    lpLock: 'UNKNOWN',
    approx: ['venue', 'pumpMint', 'concentration', 'impact'],
    cache: { entries: cache.size, max: CACHE_MAX, ttlMinutes: CACHE_TTL_MS / 60_000, failBackoffSeconds: FAIL_BACKOFF_MS / 1000 },
    verdicts: byState,
    lastError: failState.error,
    lastErrorAt: failState.at,
    backoffUntil: failState.until || null,
    note: 'On-chain reads come from SOLANA_RPC_URL only. FAIL and UNKNOWN both block a desk entry (fail-closed); the creator check is advisory.',
  };
}

// Rules block exposed by /api/desk/rules.
export function onChainRules() {
  return {
    active: true,
    thresholds: { ...ONCHAIN_THRESHOLDS },
    weights: { ...RISK_WEIGHTS },
    checks: ONCHAIN_CHECKS.map((c) => ({ ...c })),
    blocking: ONCHAIN_CHECKS.filter((c) => c.kind === 'blocking').map((c) => c.id),
    advisory: ONCHAIN_CHECKS.filter((c) => c.kind === 'advisory').map((c) => c.id),
    venues: [...PUMP_VENUES],
    lpLock: 'UNKNOWN',
    failClosed: true,
    simulatedListings: 'NOT_APPLICABLE (no on-chain mint - desk ladder unchanged)',
    rule:
      'Migrated coins with a resolved live DEX pair must pass 6 blocking on-chain checks (mint/freeze authority, Token-2022 transfer fee <= 500 bps, ' +
      'top5 <= 30% / top10 <= 45%, liquidity >= $15,000, buy+sell impact <= 8% for a $650 clip) and a composite riskScore <= 40. ' +
      'FAIL = ONCHAIN_SKIP, UNKNOWN = ONCHAIN_UNKNOWN_SKIP (both block the entry). Creator check is advisory only.',
  };
}

// Test/diagnostic hook: clear the verdict cache and the fail backoff.
export function resetOnChainRiskForTests() {
  cache.clear();
  failState.until = 0;
  failState.error = null;
  failState.at = null;
  failState.mint = null;
}
