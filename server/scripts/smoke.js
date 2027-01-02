// AXIOM QUANTUM AI - API smoke test.
// Hits the running server (default http://127.0.0.1:4000) and verifies every
// dashboard-facing route answers 200 with the expected top-level keys.
// PAPER TRADING ONLY: this script never places live orders.
const BASE = process.env.AXIOM_BASE_URL || `http://${process.env.HOST || '127.0.0.1'}:${process.env.PORT || 4000}`;

const checks = [
  { method: 'GET', path: '/api/health', keys: ['status', 'engine', 'intelligence', 'analyst', 'tradeAnalysis'] },
  { method: 'GET', path: '/api/overview', keys: ['engine', 'regime', 'account', 'scanner', 'signals', 'risk', 'intelligence', 'ai'] },
  { method: 'GET', path: '/api/scanner', keys: ['scans', 'counts', 'config'] },
  { method: 'GET', path: '/api/market', keys: ['summary', 'tickers', 'dataSource', 'marketData'] },
  { method: 'GET', path: '/api/signals?limit=10', keys: ['signals', 'stats'] },
  { method: 'POST', path: '/api/signals/evaluate', body: { symbol: 'SOL' }, keys: ['symbol', 'signal', 'snapshot'] },
  { method: 'GET', path: '/api/paper', keys: ['account', 'positions', 'orders', 'closedTrades', 'riskConfig'] },
  { method: 'GET', path: '/api/trades?limit=5', keys: ['trades', 'count', 'total', 'stats', 'filters'] },
  { method: 'GET', path: '/api/strategies', keys: ['strategies'] },
  { method: 'GET', path: '/api/risk', keys: ['config', 'snapshot', 'day', 'exposure', 'entryBlockedReasons', 'tradesToday'] },
  { method: 'GET', path: '/api/whales?limit=20', keys: ['summary', 'wallets', 'flows', 'activity'] },
  { method: 'GET', path: '/api/backtests?limit=5', keys: ['backtests'] },
  { method: 'GET', path: '/api/settings', keys: ['settings', 'safety', 'intelligence', 'aiProviders', 'analyst'] },
  { method: 'GET', path: '/api/providers', keys: ['providers', 'aiProviders', 'intelligence'] },
  { method: 'GET', path: '/api/ai/status', keys: ['intelligence', 'analyst', 'tradeAnalysis', 'providers', 'selected'] },
  { method: 'GET', path: '/api/ai/decisions?limit=5', keys: ['decisions'] },
  { method: 'GET', path: '/api/agent/manifest', keys: ['actions', 'endpoints', 'policy'] },
  { method: 'GET', path: '/api/agent/audit', keys: ['audit'] },
  { method: 'GET', path: '/api/new-listings', keys: ['listings', 'stats', 'window', 'rules', 'rules.onChain', 'stats.onChainSkips', 'stats.onChainUnknownSkips', 'stats.manualPending', 'catalog.maxManual', 'smartMoney', 'social', 'approvals', 'pending', 'decisions', 'positions', 'safety'] },
  { method: 'GET', path: '/api/new-listings/manual', keys: ['count', 'max', 'maxPerPaste', 'minLiquidityUsd', 'pending', 'pendingMax', 'pendingTtlMinutes', 'listings'] },
  { method: 'GET', path: '/api/smart-money', keys: ['board', 'cohort', 'config', 'rules'] },
  { method: 'GET', path: '/api/social', keys: ['board', 'config', 'rules'] },
  { method: 'GET', path: '/api/approvals?limit=5', keys: ['approvals', 'stats', 'ai', 'safety'] },
  { method: 'GET', path: '/api/desk/rules', keys: ['honeypot', 'riskPills', 'windowHours', 'entryWindow', 'maxRiskPill', 'onChain'] },
];

// Keys may be dotted paths ("rules.onChain") so nested payloads can be checked.
function valueAt(body, key) {
  return String(key)
    .split('.')
    .reduce((acc, part) => (acc == null ? acc : acc[part]), body);
}

// Routes that depend on live desk data are resolved at run time.
async function dynamicChecks() {
  const results = [];
  const desk = await fetch(BASE + '/api/new-listings').then((r) => r.json()).catch(() => null);
  const rows = Array.isArray(desk?.listings) ? desk.listings : [];
  const symbol = (rows.find((r) => r.inWindow) ?? rows[0])?.symbol;
  if (!symbol) return results;
  results.push({ method: 'GET', path: `/api/new-listings/${symbol}`, keys: ['symbol', 'status', 'onChain', 'onChain.state', 'onChain.checks', 'honeypot', 'social', 'smartMoney', 'rules', 'approvals'] });
  results.push({ method: 'POST', path: `/api/new-listings/${symbol}/review`, body: {}, keys: ['symbol', 'review', 'honeypot', 'smartMoney'] });
  results.push({ method: 'GET', path: `/api/approvals?limit=3&symbol=${symbol}`, keys: ['approvals', 'stats'] });
  return results;
}

// The scanner must actually PERSIST its rows, not merely answer 200 with the
// right keys: a NOT NULL write failure on token_scans.whale_score left
// /api/scanner returning { scans: [], counts: {0,0,0} } and the key-only check
// above still passed. Waits briefly so a just-started engine can tick.
async function scannerPersistenceCheck({ attempts = 6, waitMs = 1000 } = {}) {
  let last = 'no attempt made';
  for (let i = 0; i < attempts; i += 1) {
    try {
      const res = await fetch(BASE + '/api/scanner');
      const body = await res.json().catch(() => null);
      const scans = Array.isArray(body?.scans) ? body.scans : [];
      const counts = body?.counts ?? {};
      const counted = (counts.qualified ?? 0) + (counts.watch ?? 0) + (counts.avoid ?? 0);
      const complete = scans.every((s) => s && s.symbol && s.status && typeof s.quantScore === 'number');
      const ok = res.ok && scans.length > 0 && counted === scans.length && complete;
      const line =
        `SCANNER persistence -> ${scans.length} row(s), counts qualified=${counts.qualified ?? 0} ` +
        `watch=${counts.watch ?? 0} avoid=${counts.avoid ?? 0}`;
      if (ok) {
        console.log(`PASS ${line}`);
        return true;
      }
      last = line;
    } catch (error) {
      last = `SCANNER persistence -> ${error.message}`;
    }
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  console.log(`FAIL ${last}`);
  return false;
}

// Pasted migrated-coin endpoint (POST /api/new-listings/manual). Junk input must be
// REJECTED and nothing may be invented for it (no listing, no price, and NOTHING
// queued for retry). With AXIOM_SMOKE_PASTE_MINT set, the real mint is POSTed too
// and must resolve to a live DexScreener pair (added) or come back as an
// unresolved entry with a reason - never as a simulated listing. An unresolved
// real mint must also be on the pending queue (it is retried by the desk tick).
async function manualPasteCheck() {
  const post = async (text) => {
    const res = await fetch(`${BASE}/api/new-listings/manual`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  try {
    const junk = await post('hello world, definitely not a mint address');
    const rejected = Array.isArray(junk.body?.rejected) ? junk.body.rejected.length : 0;
    const added = Array.isArray(junk.body?.added) ? junk.body.added.length : 0;
    const queued = Array.isArray(junk.body?.pending) ? junk.body.pending.length : 0;
    if (junk.status !== 200 || added !== 0 || rejected < 1 || queued !== 0) {
      console.log(
        `FAIL PASTE junk mint list -> ${junk.status} added=${added} rejected=${rejected} queued=${queued} (expected added=0, rejected>=1, queued=0)`
      );
      return false;
    }
    console.log(`PASS PASTE junk mint list -> rejected=${rejected}, added=0, queued=0 (nothing invented, nothing retried)`);
  } catch (error) {
    console.log(`FAIL PASTE junk mint list -> ${error.message}`);
    return false;
  }
  const mint = String(process.env.AXIOM_SMOKE_PASTE_MINT || '').trim();
  if (!mint) return true;
  try {
    const out = await post(mint);
    const added = Array.isArray(out.body?.added) ? out.body.added : [];
    const unresolved = Array.isArray(out.body?.unresolved) ? out.body.unresolved : [];
    const dupes = Array.isArray(out.body?.duplicates) ? out.body.duplicates : [];
    const pending = Array.isArray(out.body?.pending) ? out.body.pending : [];
    const seen = [...added, ...unresolved, ...dupes, ...pending].some((r) => String(r.mint ?? r ?? '') === mint);
    const honest = added.every((a) => a.simulated === false && a.live === true && Boolean(a.pairAddress));
    // Fail-closed on the queue: a mint that did NOT resolve must be queued (not
    // silently dropped) and a mint that was added (or was already known from an
    // earlier run) must NOT be queued again.
    const queuedMint = pending.some((p) => String(p.mint ?? '') === mint);
    const duped = dupes.some((r) => String(r.mint ?? r ?? '') === mint);
    const queueOk = added.length || duped ? !queuedMint : queuedMint;
    const ok = out.status === 200 && seen && honest && queueOk;
    console.log(
      `${ok ? 'PASS' : 'FAIL'} PASTE real mint ${mint.slice(0, 6)}... -> added=${added.length} unresolved=${unresolved.length} duplicates=${dupes.length} pending=${pending.length}` +
        (unresolved[0]?.reason ? ` (${unresolved[0].reason})` : '') +
        (queueOk ? '' : ' [queue invariant broken]')
    );
    return ok;
  } catch (error) {
    console.log(`FAIL PASTE real mint -> ${error.message}`);
    return false;
  }
}

async function run() {
  let failed = 0;
  const all = [...checks];
  try {
    all.push(...(await dynamicChecks()));
  } catch {
    /* dynamic checks are optional when the desk is not seeded yet */
  }
  for (const check of all) {
    const started = Date.now();
    try {
      const res = await fetch(BASE + check.path, {
        method: check.method,
        headers: check.body ? { 'Content-Type': 'application/json' } : undefined,
        body: check.body ? JSON.stringify(check.body) : undefined,
      });
      const body = await res.json().catch(() => null);
      const missing = check.keys.filter((k) => !body || valueAt(body, k) === undefined);
      const ok = res.ok && missing.length === 0;
      if (!ok) failed += 1;
      console.log(
        `${ok ? 'PASS' : 'FAIL'} ${check.method} ${check.path} -> ${res.status} (${Date.now() - started}ms)` +
          (missing.length ? ` missing keys: ${missing.join(', ')}` : '')
      );
    } catch (error) {
      failed += 1;
      console.log(`FAIL ${check.method} ${check.path} -> ${error.message}`);
    }
  }
  if (!(await scannerPersistenceCheck())) failed += 1;
  if (!(await manualPasteCheck())) failed += 1;
  console.log(failed === 0 ? '\nAll API smoke checks passed.' : `\n${failed} smoke check(s) failed.`);
  process.exit(failed === 0 ? 0 : 1);
}

run();
