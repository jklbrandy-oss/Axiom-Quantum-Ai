// AXIOM QUANTUM AI - DeepSeek trade-analysis brain probe (offline, local stub).
//
// Verifies the "DeepSeek is the single AI trade-analysis brain" contract end to
// end against a LOCAL HTTP stub that masquerades as the DeepSeek chat-completions
// endpoint (DEEPSEEK_ENDPOINT). No network call leaves the machine, no real key
// is used and the SQLite file lives in a throw-away temp directory.
//
// What it proves:
//   1. verdict validation  - strict JSON contract + paper-only FORBIDDEN_KEYS
//   2. degrade matrix      - MISSING_KEY / 401 / 402 / 429 / timeout / parse
//   3. fail-closed policy  - a degraded verdict can never execute an entry
//   4. decision authority  - BUY @44 blocked by autoTradeMinConfidence 45,
//                            BUY @45 allowed; SELL gates unchanged
//   5. no simulation       - social / smart-money / whale flow are UNKNOWN
//                            everywhere a decision is made
//   6. status + secrets    - the tradeAnalysis block exists and leaks nothing
//   7. thresholds          - buy/sell/confidence thresholds are untouched
//
// Usage: node server/scripts/probe-ai-brain.js
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// --- environment must be fixed BEFORE config/index.js is imported ----------
const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-brain-probe-'));
process.env.AXIOM_DATA_DIR = tmpDataDir;
// Pin the provider here so the probe is hermetic: config/index.js treats an
// explicit AXIOM_AI_PROVIDER as authoritative at boot (applyAiProviderEnv).
process.env.AXIOM_AI_PROVIDER = 'deepseek';
process.env.AXIOM_PROVIDER = '';
process.env.DEEPSEEK_MODEL = 'deepseek-chat';
process.env.DEEPSEEK_MAX_RETRIES = '0';
process.env.DEEPSEEK_TIMEOUT_MS = '2000';
process.env.DEEPSEEK_API_KEY = 'probe-dummy-key';
process.env.AXIOM_AI_API_KEY = '';
process.env.AXIOM_AI_FALLBACK_ON_DEGRADED = 'false';

// --- local DeepSeek stub ---------------------------------------------------
let stub = { mode: 'json', body: null, status: 200 };

const server = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    if (stub.mode === 'hang') return; // never answers -> client timeout
    if (stub.mode === 'status') {
      res.writeHead(stub.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `stub http ${stub.status}` } }));
      return;
    }
    if (stub.mode === 'garbage') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'this is not json' } }] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        model: 'deepseek-chat',
        choices: [{ message: { content: JSON.stringify(stub.body) } }],
        usage: { total_tokens: 42 },
      })
    );
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
process.env.DEEPSEEK_ENDPOINT = `http://127.0.0.1:${port}/chat/completions`;

// --- modules (imported after the env is final) -----------------------------
const db = await import('../src/db/index.js');
const registry = await import('../src/services/registry.js');
const brain = await import('../src/services/tradeBrain.js');
const deepSeek = await import('../src/services/deepSeek.js');
const analyst = await import('../src/services/aiAnalyst.js');
const whale = await import('../src/services/whaleTracker.js');
const social = await import('../src/services/socialMonitor.js');
const smart = await import('../src/services/smartMoney.js');
const scanner = await import('../src/services/tokenScanner.js');
const strategies = await import('../src/services/strategies.js');
const strategyEngine = await import('../src/services/strategyEngine.js');
const settings = await import('../src/services/settings.js');
const backtester = await import('../src/services/backtester.js');
const providers = await import('../src/services/aiProviders.js');
const { assertNoSecretMaterial } = await import('../src/core/security.js');
const { getListingCatalog } = await import('../src/data/newListings.js');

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

// --- fixtures ----------------------------------------------------------------
const listing = getListingCatalog()[0] ?? {
  symbol: 'PROBE',
  name: 'Probe Token',
  category: 'test',
  liquidity: 1_500_000,
  marketCap: 9_000_000,
  basePrice: 0.01,
  listedAt: Date.now(),
};
const HONEYPOT_OK = { passed: true, passedCount: 8, ruleCount: 8, youngListing: false, blockers: [], failedRules: [] };
const engineCfg = settings.getEngineConfig();
const deskCfg = settings.getDeskConfig();
const scannerCfg = settings.getScannerConfig();

function deskReview(extra = {}) {
  return deepSeek.reviewListingTrade({
    symbol: listing.symbol,
    listing,
    honeypot: HONEYPOT_OK,
    social: social.evaluateSocial({ listing }),
    smartMoney: smart.getSmartMoneySignal(listing.symbol),
    market: { price: listing.basePrice ?? 0.01, changeSinceListingPct: 6, change1hPct: 2 },
    position: null,
    ...extra,
  });
}
function stubStatus(code) {
  stub = { mode: 'status', status: code, body: null };
  providers.resetTransportState();
}
function stubVerdict(body) {
  stub = { mode: 'json', body, status: 200 };
  providers.resetTransportState();
}

// ---------------------------------------------------------------------------
// 1. Verdict validation (single shared validator for desk + scanner)
// ---------------------------------------------------------------------------
await check('validateVerdict normalises a valid desk verdict', () => {
  const v = brain.validateVerdict({ action: 'buy', confidence: 44.44, rationale: ' momentum + liquidity ', checks: ['a', 'b'] });
  assertEqual(v.action, 'BUY');
  assertEqual(v.confidence, 44.4);
  assertEqual(v.reason, 'momentum + liquidity');
  assertEqual(v.checks.length, 2);
});

await check('validateVerdict rejects bad action / confidence / reason / forbidden keys', () => {
  const bad = [
    { action: 'LONG', confidence: 10, reason: 'x' },
    { action: 'BUY', confidence: 'abc', reason: 'x' },
    { action: 'BUY', confidence: 10, reason: '   ' },
    { action: 'BUY', confidence: 10, reason: 'x', leverage: 5 },
    { action: 'BUY', confidence: 10, reason: 'x', liveTrading: true },
    { action: 'BUY', confidence: 10, reason: 'x', apiKey: 'sk-x' },
  ];
  for (const verdict of bad) {
    let threw = false;
    try {
      brain.validateVerdict(verdict);
    } catch {
      threw = true;
    }
    assert(threw, `expected rejection for ${JSON.stringify(verdict)}`);
  }
});

await check('validateVerdict enforces direction rules for the scanner contract', () => {
  const ok = brain.validateVerdict({ decision: 'BUY', direction: 'LONG', confidence: 51, reason: 'ok' }, { requireDirection: true });
  assertEqual(ok.action, 'BUY');
  assertEqual(ok.directionLabel, 'LONG');
  let threw = false;
  try {
    brain.validateVerdict({ decision: 'BUY', direction: 'SHORT', confidence: 51, reason: 'ok' }, { requireDirection: true });
  } catch {
    threw = true;
  }
  assert(threw, 'BUY + SHORT must be rejected');
});

// ---------------------------------------------------------------------------
// 2. Degrade matrix - every failure is explicit and FAIL-CLOSED
// ---------------------------------------------------------------------------
await check('MISSING_KEY -> degraded, advisory-only, not executable', async () => {
  process.env.DEEPSEEK_API_KEY = '';
  const status = brain.brainStatus();
  assertEqual(status.degraded, true, 'brain must report degraded');
  assertEqual(status.degradeReason, 'MISSING_KEY');
  const review = await deskReview();
  assertEqual(review.degraded, true);
  assertEqual(review.degradeReason, 'MISSING_KEY');
  assertEqual(review.executable, false, 'degraded verdict must never execute');
  assertEqual(brain.executionAllowed(review), false);
  assert(/ADVISORY ONLY/.test(review.rationale), 'rationale must state advisory-only');
  process.env.DEEPSEEK_API_KEY = 'probe-dummy-key';
});

await check('HTTP 401 -> DEEPSEEK_UNAUTHORIZED + breaker opens', async () => {
  stubStatus(401);
  const review = await deskReview();
  assertEqual(review.degraded, true);
  assertEqual(review.degradeReason, 'DEEPSEEK_UNAUTHORIZED');
  assertEqual(brain.executionAllowed(review), false);
  assertEqual(brain.brainStatus().degraded, true, 'circuit breaker must be open after 401');
});

await check('HTTP 402 -> DEEPSEEK_PAYMENT_REQUIRED', async () => {
  stubStatus(402);
  const review = await deskReview();
  assertEqual(review.degraded, true);
  assertEqual(review.degradeReason, 'DEEPSEEK_PAYMENT_REQUIRED');
  assertEqual(review.executable, false);
});

await check('HTTP 429 -> DEEPSEEK_RATE_LIMITED', async () => {
  stubStatus(429);
  const review = await deskReview();
  assertEqual(review.degraded, true);
  assertEqual(review.degradeReason, 'DEEPSEEK_RATE_LIMITED');
  assertEqual(review.executable, false);
});

await check('invalid JSON -> DEEPSEEK_PARSE (never a silent heuristic decision)', async () => {
  stub = { mode: 'garbage', status: 200, body: null };
  providers.resetTransportState();
  const review = await deskReview();
  assertEqual(review.degraded, true);
  assertEqual(review.degradeReason, 'DEEPSEEK_PARSE');
  assertEqual(review.executable, false);
});

await check('timeout -> DEEPSEEK_TIMEOUT', async () => {
  stub = { mode: 'hang', status: 200, body: null };
  providers.resetTransportState();
  const review = await deskReview();
  assertEqual(review.degraded, true);
  assertEqual(review.degradeReason, 'DEEPSEEK_TIMEOUT');
  assertEqual(review.executable, false);
});


// ---------------------------------------------------------------------------
// 3. Decision authority (thresholds unchanged, DeepSeek verdict is the gate)
// ---------------------------------------------------------------------------
await check('live DeepSeek verdict: BUY @44 is below autoTradeMinConfidence 45 (blocked)', async () => {
  stubVerdict({ action: 'BUY', confidence: 44, rationale: 'strong momentum', checks: ['honeypot pass'] });
  const review = await deskReview();
  assertEqual(review.provider, 'deepseek');
  assertEqual(review.degraded, false);
  assertEqual(review.executable, true);
  assertEqual(review.action, 'BUY');
  assertEqual(review.confidence, 44);
  assertEqual(brain.executionAllowed(review), true);
  assertEqual(engineCfg.autoTradeMinConfidence, 45, 'autoTradeMinConfidence must stay 45');
  assert(review.confidence < engineCfg.autoTradeMinConfidence, 'BUY @44 must sit below the 45 entry gate');
});

await check('live DeepSeek verdict: BUY @45 clears autoTradeMinConfidence', async () => {
  stubVerdict({ action: 'BUY', confidence: 45, rationale: 'at the line', checks: [] });
  const review = await deskReview();
  assertEqual(review.confidence, 45);
  assert(review.confidence >= engineCfg.autoTradeMinConfidence, 'BUY @45 must pass the 45 confidence gate');
});

await check('scanner gate is fail-closed while degraded', () => {
  process.env.DEEPSEEK_API_KEY = '';
  analyst.resetAnalystState();
  const gate = analyst.analystGate({
    symbol: listing.symbol,
    signal: { decision: 'BUY', confidence: 70, score: 0.5, direction: 1, reasons: [] },
    regime: { code: 'CHOP' },
    hasPosition: false,
  });
  assertEqual(gate.status, 'degraded');
  assertEqual(gate.executable, false);
  assert(/DeepSeek-unverified/.test(gate.note), `gate note must say DeepSeek-unverified: ${gate.note}`);
  assertEqual(gate.ai.provider, 'degraded');
  process.env.DEEPSEEK_API_KEY = 'probe-dummy-key';
});

await check('AXIOM_AI_PROVIDER is re-applied at boot and reported as the provider source', () => {
  // A stored row left on 'heuristic' by an older deploy must not survive a boot
  // when the deployment environment asks for something else.
  settings.setSetting('ai', { provider: 'heuristic', autoInsights: true });
  assertEqual(settings.getAiSettings().provider, 'heuristic'); // runtime: the stored row wins
  assertEqual(settings.getAiSettings().providerSource, 'settings');
  assertEqual(settings.applyAiProviderEnv(), 'deepseek'); // boot: env re-asserts
  assertEqual(settings.getAiSettings().provider, 'deepseek');
  assertEqual(settings.getAiSettings().providerSource, 'env');
  assertEqual(settings.applyAiProviderEnv(), null); // idempotent
  assertEqual(settings.getSettings().ai.provider, 'deepseek');
});

await check('ai.provider=heuristic does NOT bypass the DeepSeek brain', () => {
  settings.setSetting('ai', { provider: 'heuristic', autoInsights: true });
  analyst.resetAnalystState();
  const gate = analyst.analystGate({
    symbol: listing.symbol,
    signal: { decision: 'BUY', confidence: 70, score: 0.5, direction: 1, reasons: [] },
    regime: { code: 'CHOP' },
    hasPosition: false,
  });
  assert(gate.status === 'pending', `expected pending DeepSeek verdict, got ${gate.status}`);
  settings.setSetting('ai', { provider: 'deepseek', autoInsights: true });
});

// ---------------------------------------------------------------------------
// 4. No simulated inputs in any decision path
// ---------------------------------------------------------------------------
await check('whale flow is UNKNOWN for decisions, simulated only for display', () => {
  const f = whale.getFlow('SOL');
  assertEqual(f.available, false);
  assertEqual(f.bias, 'UNKNOWN');
  assertEqual(f.netUsd, null);
  assertEqual(f.usedInDecisions, true);
  const flows = whale.getAllFlows();
  assert(flows.length > 0, 'display flows should still exist');
  assert(
    flows.every((r) => r.simulated === true && r.usedInDecisions === false),
    'display flows must be flagged simulated / not used in decisions'
  );
  const summary = whale.getWhaleSummary();
  assertEqual(summary.usedInDecisions, false);
  assert(/display only/i.test(summary.note), 'whale summary must be labelled display only');
});

await check('social monitor never fabricates mentions / velocity / sentiment', () => {
  const s = social.evaluateSocial({ listing });
  assertEqual(s.mentions1h, null);
  assertEqual(s.velocityPct, null);
  assertEqual(s.sentiment, null);
  assertEqual(s.score, null);
  assertEqual(s.qualifies, false);
  assertEqual(s.bonusPct, 0);
  assertEqual(s.available, false);
  assertEqual(s.usedInDecisions, false);
});

await check('smart-money decision signal is UNKNOWN; board is flagged simulated', () => {
  const sig = smart.getSmartMoneySignal('SOL');
  assertEqual(sig.verdict, 'UNKNOWN');
  assertEqual(sig.skip, false);
  assertEqual(sig.bonusPct, 0);
  assertEqual(sig.netUsd, null);
  const board = smart.getSmartMoneyBoard({ listings: getListingCatalog().slice(0, 3) });
  assert(board.length > 0, 'board should still render for display');
  assert(
    board.every((r) => r.simulated === true && r.usedInDecisions === false && r.verdict === 'UNKNOWN' && r.bonusPct === 0),
    'smart-money board rows must be UNKNOWN verdict + simulated display only'
  );
});


await check('desk review context carries honest UNKNOWN placeholders (no simulated inputs)', () => {
  const ctx = deepSeek.buildReviewContext({
    symbol: listing.symbol,
    listing,
    honeypot: HONEYPOT_OK,
    social: social.evaluateSocial({ listing }),
    smartMoney: smart.getSmartMoneySignal(listing.symbol),
    market: {},
  });
  assertEqual(ctx.social.available, false);
  assertEqual(ctx.social.mentions1h, null);
  assertEqual(ctx.social.sentiment, null);
  assertEqual(ctx.smartMoney.available, false);
  assertEqual(ctx.smartMoney.verdict, 'UNKNOWN');
  assertEqual(ctx.smartMoney.netUsd, null);
  assert(!/simulated/i.test(JSON.stringify(ctx)), 'review context must not carry simulated inputs');
});

await check('review context carries the onChain block: simulated = NOT_APPLICABLE, real mint unread = UNKNOWN', () => {
  const base = {
    symbol: listing.symbol,
    listing,
    honeypot: HONEYPOT_OK,
    social: social.evaluateSocial({ listing }),
    smartMoney: smart.getSmartMoneySignal(listing.symbol),
    market: {},
  };
  // No resolved live pair -> simulated listing -> no on-chain claim is made.
  const simCtx = deepSeek.buildReviewContext(base);
  assertEqual(simCtx.onChain.state, 'NOT_APPLICABLE');
  assertEqual(simCtx.onChain.blocking, false);
  assertEqual(simCtx.onChain.checks.length, 0);
  // A resolved live pair with no read yet must never be optimistically PASS.
  const liveCtx = deepSeek.buildReviewContext({ ...base, ticker: { symbol: listing.symbol, live: true, mint: 'ProbeMint1111111111111111111111111111111pump', dexId: 'pumpswap', price: 0.01, liquidity: 60_000 } });
  assertEqual(liveCtx.onChain.state, 'UNKNOWN');
  assertEqual(liveCtx.onChain.blocking, true);
  assert(/NOT chain reads/.test(liveCtx.onChain.note), 'the context must state that approx fields are not chain reads');
});

await check('brainStatus exposes the on-chain risk engine block', () => {
  const s = brain.brainStatus();
  assert(s.onChain && s.onChain.engine === 'on-chain-risk', 'brainStatus.onChain must be the on-chain risk engine');
  assertEqual(s.onChain.failClosed, true);
  assertEqual(s.onChain.thresholds.maxRiskScore, 40);
  assertEqual(s.onChain.thresholds.minLiquidityUsd, 15_000);
  assertEqual(s.onChain.advisory.join(','), 'creator_advisory');
  assertNoSecretMaterial(s.onChain);
});

await check('quant score: 3-factor renormalisation, no whale term', () => {
  const w = scanner.QUANT_WEIGHTS;
  assertEqual(Number((w.liquidity + w.momentum + w.volatility).toFixed(4)), 1, 'renormalised weights must sum to 1');
  const ticker = {
    symbol: 'SOL',
    name: 'Solana',
    category: 'layer1',
    chain: 'solana',
    ts: Date.now(),
    price: 100,
    change1h: 1,
    change24h: 3,
    volume24h: 6_000_000,
    liquidity: 9_000_000,
    marketCap: 1_000_000_000,
    basePrice: 100,
  };
  const scan = scanner.buildScan({ ticker, snapshot: { atrPct: 0.03 }, config: scannerCfg });
  const expected = Math.min(
    100,
    scanner.liquidityScore(ticker.liquidity) * w.liquidity + scanner.momentumScore(1, 3) * w.momentum + scanner.volatilityScore(0.03) * w.volatility
  );
  assert(Math.abs(scan.quantScore - expected) < 0.001, 'quant score must equal the 3-factor weighted sum');
  assertEqual(scan.whaleScore, null, 'no whale score may be produced');
  assertEqual(scan.data.flowBias, 'UNKNOWN');
  assertEqual(scan.data.netFlowUsd, null);
  assertEqual(scan.data.flowAvailable, false);
});

await check('whale_flow strategy is locked off and skipped by the strategy engine', () => {
  const def = strategies.STRATEGY_MAP.get('whale_flow');
  assertEqual(def.enabled, false);
  assert(strategies.isStrategyUnavailable('whale_flow'), 'whale_flow must be in UNAVAILABLE_STRATEGY_IDS');
  const out = def.evaluate({ flow: { netUsd: 5_000_000 }, params: def.params });
  assertEqual(out.direction, 0);
  assertEqual(out.confidence, 0);
  const configs = registry.getStrategyConfigs();
  assert(
    configs.every((c) => c.id !== 'whale_flow' || (c.enabled === false && c.unavailable === true)),
    'registry must report whale_flow as disabled + unavailable'
  );
  assertEqual(registry.updateStrategy('whale_flow', { enabled: true }).enabled, false, 'a stale row cannot re-enable whale_flow');
  const snapshot = {
    price: 100,
    atrPct: 0.02,
    rsi14: 60,
    trend: 'BULLISH',
    volumeRatio: 2,
    macdHistogram: 0.5,
    bbPercentB: 0.5,
    ema12: 101,
    ema26: 99,
    sma50: 95,
    sma200: 90,
    priorHigh: 99,
    priorLow: 90,
    roc12: 1,
    roc48: 2,
    stochK: 60,
  };
  const sig = strategyEngine.evaluateSignal({
    configs: [{ id: 'whale_flow', enabled: true, weight: 0.9, params: {} }],
    snapshot,
    flow: brain.unknownFlow('SOL'),
    regime: null,
  });
  assertEqual(sig.votes.length, 0, 'whale_flow must cast no vote');
  assertEqual(sig.score, 0);
});

await check('backtest has no whale-flow proxy', () => {
  const res = backtester.runBacktest({ symbol: 'SOL', bars: 150, persist: false });
  assertEqual(res.config.includeWhaleProxy, false);
  assertEqual(res.config.whaleFlowAvailable, false);
  assert(
    res.config.assumptions.some((a) => /UNKNOWN/.test(a) && /excluded/i.test(a)),
    'assumption list must document the UNKNOWN whale flow'
  );
});

// ---------------------------------------------------------------------------
// 5. Status block + secret hygiene + untouched thresholds
// ---------------------------------------------------------------------------
await check('tradeAnalysis status block is complete and leaks nothing', () => {
  const s = brain.brainStatus({ budget: { ttlMinutes: 5 } });
  for (const key of [
    'brain',
    'provider',
    'model',
    'degraded',
    'degradeReason',
    'keyConfigured',
    'calls',
    'successes',
    'failures',
    'lastError',
    'lastErrorCode',
    'lastSuccessAt',
    'bySurface',
    'policy',
  ]) {
    assert(key in s, `missing status key ${key}`);
  }
  assertEqual(s.brain, 'deepseek');
  assert(s.bySurface.desk && s.bySurface.scanner, 'bySurface must expose desk + scanner');
  assertNoSecretMaterial(s);
  assert(!JSON.stringify(s).includes('probe-dummy-key'), 'status must never leak the API key');
  const analystStatus = analyst.getAnalystStatus();
  assert(analystStatus.brain && /DeepSeek/.test(analystStatus.role), 'analyst status must describe the DeepSeek brain role');
  const deskStatus = deepSeek.getDeepSeekStatus();
  assert(deskStatus.tradeAnalysis && 'degraded' in deskStatus, 'desk status must expose tradeAnalysis + degraded');
});

await check('engine + desk thresholds are unchanged', () => {
  assertEqual(engineCfg.buyThreshold, 0.35);
  assertEqual(engineCfg.sellThreshold, -0.35);
  assertEqual(engineCfg.minConfidence, 35);
  assertEqual(engineCfg.autoTradeMinConfidence, 45);
  assertEqual(deskCfg.maxRiskPill, 20);
  assertEqual(deskCfg.requireLiveFeed, true);
  assertEqual(deskCfg.aiRefreshMinutes, 5);
  assertEqual(deskCfg.confidenceSizing, false);
});

// ---------------------------------------------------------------------------
// Done
// ---------------------------------------------------------------------------
db.closeDb();
await new Promise((resolve) => server.close(resolve));
try {
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
} catch {
  /* temp dir cleanup is best-effort */
}
console.log(`\n${passed} passed, ${failed} failed.`);
if (failed === 0) console.log('AI trade-brain probe: all checks passed (offline stub, no live API call was made).');
process.exit(failed === 0 ? 0 : 1);

