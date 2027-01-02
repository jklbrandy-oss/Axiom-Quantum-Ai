#!/usr/bin/env node
// AXIOM QUANTUM AI - optional operator-side "Migrated" bridge (Phase 3).
//
// WHY THIS LIVES OUTSIDE THE SERVER
//   axiom.trade/pulse sits behind a Cloudflare managed challenge, so the trading
//   server cannot read it (and must not try). This tool runs on the OPERATOR
//   machine only: it opens Axiom.trade in a real Chromium window with a
//   persistent profile, lets the operator solve the challenge by hand ONCE, then
//   every N seconds copies the mint addresses of the Pulse "Migrated" list and
//   POSTs them to the same endpoint a manual paste uses:
//       POST {AXIOM_BRIDGE_URL}/api/new-listings/manual  { "text": "<mints>" }
//   The server still resolves every mint with DexScreener + Solana RPC and
//   decides entries automatically - this tool only replaces the copy/paste.
//
// RULES
//   - Never bypasses, solves or scripts around a Cloudflare challenge.
//   - No credentials, no cookies in git: the browser session lives in the
//     profile directory (.profile/ by default), which is gitignored.
//   - Read-only towards Axiom.trade: it only loads the page and copies text.
//   - Not referenced by render.yaml, the npm workspaces or any server import.
//
// Usage (from tools/axiom-bridge/):
//   npm install && npm run install-browser
//   npm run dry                             # print what it would send, send nothing
//   AXIOM_BRIDGE_HEADLESS=false npm start   # first run: solve the challenge
import process from 'node:process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const HELP = `AXIOM bridge - copy the Axiom.trade Pulse "Migrated" mints into AXIOM QUANTUM AI

  node bridge.mjs [--once] [--dry-run] [--help]

  --once      run one cycle and exit (use it to verify the setup)
  --dry-run   extract + print the mints, POST nothing

Environment:
  AXIOM_BRIDGE_URL               AXIOM server base url       (default http://127.0.0.1:4183)
  AXIOM_BRIDGE_SOURCE_URL        page to read                (default https://axiom.trade/pulse)
  AXIOM_BRIDGE_INTERVAL_MS       poll cadence, >= 15000      (default 45000)
  AXIOM_BRIDGE_SETTLE_MS         wait after the tab click    (default 2500)
  AXIOM_BRIDGE_CHALLENGE_WAIT_MS max wait for a manual solve (default 120000, visible window only)
  AXIOM_BRIDGE_MAX_MINTS         mints per POST, <= 100      (default 100)
  AXIOM_BRIDGE_HEADLESS=false    show the window (needed the first time)
  AXIOM_BRIDGE_PROFILE_DIR       persistent Chromium profile (default ./.profile)
`;

function readConfig(argv) {
  const args = new Set(argv.slice(2));
  const num = (value, fallback, min, max = Number.MAX_SAFE_INTEGER) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= min ? Math.min(n, max) : fallback;
  };
  return {
    help: args.has('--help') || args.has('-h'),
    once: args.has('--once'),
    dryRun: args.has('--dry-run') || /^(1|true|yes)$/i.test(String(process.env.AXIOM_BRIDGE_DRY_RUN || '')),
    target: String(process.env.AXIOM_BRIDGE_URL || 'http://127.0.0.1:4183').replace(/\/+$/, ''),
    sourceUrl: process.env.AXIOM_BRIDGE_SOURCE_URL || 'https://axiom.trade/pulse',
    intervalMs: num(process.env.AXIOM_BRIDGE_INTERVAL_MS, 45_000, 15_000),
    settleMs: num(process.env.AXIOM_BRIDGE_SETTLE_MS, 2_500, 500, 30_000),
    challengeWaitMs: num(process.env.AXIOM_BRIDGE_CHALLENGE_WAIT_MS, 120_000, 5_000, 600_000),
    maxMints: num(process.env.AXIOM_BRIDGE_MAX_MINTS, 100, 1, 100),
    headless: String(process.env.AXIOM_BRIDGE_HEADLESS ?? 'true').toLowerCase() !== 'false',
    profileDir: process.env.AXIOM_BRIDGE_PROFILE_DIR || path.join(here, '.profile'),
  };
}

// A Cloudflare interstitial is never fought: it is detected and reported so the
// operator can solve it in a visible window (once - the profile keeps the cookie).
const CHALLENGE_TEXT = /just a moment|checking your browser|verify you are human|attention required/i;

async function isChallenged(page) {
  try {
    const title = await page.title();
    if (CHALLENGE_TEXT.test(title)) return true;
    const text = await page.evaluate(() => (document.body?.innerText || '').slice(0, 4000));
    return CHALLENGE_TEXT.test(text);
  } catch {
    return true; // unreadable page: treat as blocked, never guess
  }
}

async function waitForPage(page, cfg) {
  if (cfg.headless) {
    if (await isChallenged(page)) return { ok: false, reason: 'cloudflare challenge (headless)' };
    return { ok: true };
  }
  const deadline = Date.now() + cfg.challengeWaitMs;
  let warned = false;
  while (Date.now() < deadline) {
    if (!(await isChallenged(page))) return { ok: true };
    if (!warned) {
      console.log('[bridge] Cloudflare challenge detected - solve it in the browser window (the bridge never bypasses it).');
      warned = true;
    }
    await sleep(2000);
  }
  return { ok: false, reason: 'challenge not cleared in time' };
}

// Click the "Migrated" tab/view if it is not the default one. Best effort: the
// page may already show the migrated list without a tab.
async function openMigratedView(page) {
  return page
    .evaluate(() => {
      const nodes = [...document.querySelectorAll('button, [role="tab"], a, [class*="tab" i]')];
      const hit = nodes.find((el) => {
        const label = (el.textContent || '').replace(/\s+/g, ' ').trim();
        const box = el.getBoundingClientRect();
        return /^migrated\b/i.test(label) && box.width > 0 && box.height > 0;
      });
      if (!hit) return false;
      hit.click();
      return true;
    })
    .catch(() => false);
}

// Mint addresses printed in table rows (and carried in links). Only the shape is
// used - the server validates every candidate as a base58 mint and resolves it
// against DexScreener, so a stray string can never become a listing.
async function collectMints(page, maxMints) {
  const raw = await page
    .evaluate(() => {
      const RE = /(?<![0-9A-Za-z])[1-9A-HJ-NP-Za-km-z]{32,44}(?![0-9A-Za-z])/g;
      const found = new Set();
      for (const anchor of document.querySelectorAll('a[href]')) {
        const href = anchor.getAttribute('href') || '';
        for (const mint of href.match(RE) || []) found.add(mint);
      }
      const rows = document.querySelectorAll('tr, [role="row"], li');
      for (const row of rows) {
        const text = (row.textContent || '').slice(0, 4000);
        for (const mint of text.match(RE) || []) found.add(mint);
      }
      return [...found];
    })
    .catch(() => []);
  const mints = [];
  const seen = new Set();
  for (const mint of Array.isArray(raw) ? raw : []) {
    const value = String(mint ?? '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    mints.push(value);
    if (mints.length >= maxMints) break;
  }
  return mints;
}

async function postMints(cfg, mints) {
  const started = Date.now();
  try {
    const res = await fetch(`${cfg.target}/api/new-listings/manual`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: mints.join('\n') }),
    });
    const body = await res.json().catch(() => null);
    const ms = Date.now() - started;
    if (!res.ok) return { ok: false, status: res.status, error: body?.error ?? body?.message ?? 'request failed', ms };
    return { ok: true, status: res.status, body, ms };
  } catch (error) {
    return { ok: false, status: 0, error: String(error?.message || error), ms: Date.now() - started };
  }
}

const stamp = () => new Date().toISOString().slice(11, 19);

function summarize(out) {
  const body = out.body ?? {};
  const n = (key) => (Array.isArray(body[key]) ? body[key].length : 0);
  return `http ${out.status} in ${out.ms}ms -> added=${n('added')} pending=${n('pending')} unresolved=${n('unresolved')} duplicates=${n('duplicates')} rejected=${n('rejected')}`;
}

async function oneCycle(page, cfg) {
  try {
    await page.goto(cfg.sourceUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  } catch (error) {
    console.log(`[bridge ${stamp()}] page load failed: ${String(error?.message || error).slice(0, 160)}`);
    return { ok: false };
  }
  const gate = await waitForPage(page, cfg);
  if (!gate.ok) {
    console.log(`[bridge ${stamp()}] skipped: ${gate.reason}`);
    return { ok: false, reason: gate.reason };
  }
  const clicked = await openMigratedView(page);
  if (clicked) await sleep(cfg.settleMs);
  const mints = await collectMints(page, cfg.maxMints);
  if (!mints.length) {
    console.log(`[bridge ${stamp()}] no mint address found on ${cfg.sourceUrl} (DOM changed? check with --dry-run)`);
    return { ok: false, reason: 'no mints' };
  }
  if (cfg.dryRun) {
    console.log(`[bridge ${stamp()}] DRY RUN: ${mints.length} mint(s), nothing posted`);
    for (const mint of mints.slice(0, 5)) console.log(`    ${mint}`);
    if (mints.length > 5) console.log(`    ... and ${mints.length - 5} more`);
    return { ok: true, mints: mints.length };
  }
  const out = await postMints(cfg, mints);
  if (!out.ok) {
    console.log(`[bridge ${stamp()}] POST failed (${out.status}): ${String(out.error).slice(0, 160)} - is AXIOM running on ${cfg.target}?`);
    return { ok: false };
  }
  console.log(`[bridge ${stamp()}] ${mints.length} mint(s) posted - ${summarize(out)}`);
  return { ok: true, mints: mints.length, out };
}

async function main() {
  const cfg = readConfig(process.argv);
  if (cfg.help) {
    console.log(HELP);
    return 0;
  }
  let chromium = null;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    console.error(
      '[bridge] playwright is not installed. Run this inside tools/axiom-bridge:\n' +
        '    npm install\n' +
        '    npm run install-browser\n' +
        'It is a separate, operator-side tool - the AXIOM server never needs it.'
    );
    return 2;
  }
  console.log(`[bridge] target ${cfg.target} | source ${cfg.sourceUrl} | headless=${cfg.headless} | every ${Math.round(cfg.intervalMs / 1000)}s${cfg.dryRun ? ' | DRY RUN' : ''}`);
  console.log(`[bridge] profile ${cfg.profileDir} (the Axiom session lives here - kept out of git)`);

  let stopping = false;
  let context = null;
  const stop = async () => {
    stopping = true;
    try {
      await context?.close();
    } catch {
      /* already closed */
    }
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  try {
    // A PERSISTENT profile: the operator logs into Axiom.trade (and clears the
    // Cloudflare challenge) once; later runs reuse that session.
    context = await chromium.launchPersistentContext(cfg.profileDir, {
      headless: cfg.headless,
      viewport: { width: 1440, height: 900 },
      args: ['--disable-blink-features=AutomationControlled'],
    });
  } catch (error) {
    console.error(`[bridge] could not launch Chromium: ${String(error?.message || error).slice(0, 200)}`);
    console.error('[bridge] run `npm run install-browser` inside tools/axiom-bridge first.');
    return 2;
  }

  const page = context.pages()[0] ?? (await context.newPage());
  let failures = 0;
  while (!stopping) {
    const result = await oneCycle(page, cfg);
    failures = result.ok ? 0 : failures + 1;
    if (cfg.once) break;
    if (failures >= 3) {
      // Three empty/blocked cycles in a row: back off so a stale tab or a closed
      // session does not hammer axiom.trade.
      const backoff = Math.min(cfg.intervalMs * 4, 300_000);
      console.log(`[bridge ${stamp()}] ${failures} failed cycles in a row - waiting ${Math.round(backoff / 1000)}s`);
      await sleep(backoff);
    } else {
      await sleep(cfg.intervalMs);
    }
  }
  try {
    await context.close();
  } catch {
    /* ignored */
  }
  return 0;
}

main()
  .then((code) => process.exit(code ?? 0))
  .catch((error) => {
    console.error(`[bridge] fatal: ${String(error?.stack || error).slice(0, 400)}`);
    process.exit(1);
  });
