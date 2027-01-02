// AXIOM QUANTUM AI - Axiom.trade READ-ONLY endpoint probe.
//
// Diagnostic only: reports the HTTP status and the shape (top-level JSON keys,
// first-item keys, normalised quote count) of candidate read-only price
// endpoints so the adapter defaults can be locked in. It never prints, logs or
// stores a token value, and it never calls anything but GET + the auth refresh POST.
//
// Usage (from server/): node scripts/axiomProbe.js
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertReadOnlyPath, decodeJwtExp, normalizeAxiomPrices } from '../src/services/axiomData.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const envFile = path.resolve(here, '..', '..', '.env');
if (fs.existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(envFile);
  } catch {
    /* env already provided by the shell */
  }
}

const baseUrl = (process.env.AXIOM_API_BASE_URL || 'https://api.axiom.trade').replace(/\/+$/, '');
const pricePath = process.env.AXIOM_PRICE_PATH || '/price';
const refreshPath = process.env.AXIOM_REFRESH_PATH || '/auth/refresh';
const timeoutMs = Math.max(2000, Number(process.env.AXIOM_DATA_TIMEOUT_MS) || 8000);
const access = String(process.env.AXIOM_ACCESS_TOKEN ?? '').trim();
const refresh = String(process.env.AXIOM_REFRESH_TOKEN ?? '').trim();
const exp = decodeJwtExp(access);

const describeToken = (value) => (value ? `present (len ${value.length})` : 'missing');
const hasToken = Boolean(access);
const migratedConfigured = String(process.env.AXIOM_MIGRATED_PATH || '').trim();
console.log('axiom-data probe (read-only, prices only + dormant migration slot)');
console.log(`  base url     : ${baseUrl}`);
console.log(
  `  access token : ${describeToken(access)}${
    exp ? ` | exp ${new Date(exp * 1000).toISOString()}${exp * 1000 < Date.now() ? ' [EXPIRED]' : ''}` : ' | no JWT exp'
  }`
);
console.log(`  refresh token: ${describeToken(refresh)}`);
console.log(`  price path   : ${pricePath}`);
console.log(`  refresh path : ${refreshPath}`);
console.log(`  migrated path: ${migratedConfigured || '(unset - dormant slot disabled)'}`);
if (!hasToken) {
  console.log('\nNo AXIOM_ACCESS_TOKEN -> the price adapter stays disabled (fallback: dexscreener).');
}

const sampleMints = [
  'So11111111111111111111111111111111111111112',
  'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
];
const scrub = (text) => {
  let out = String(text ?? '');
  for (const secret of [access, refresh]) {
    if (secret && secret.length > 8) out = out.split(secret).join('***');
  }
  return out.slice(0, 160);
};

async function readJson(pathname, { method = 'GET', body = null } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = {
      Accept: 'application/json',
      'User-Agent': 'AXIOM-QUANTUM-AI (paper-only, read-only)',
    };
    if (method === 'GET') headers.Authorization = `Bearer ${access}`;
    if (body) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${baseUrl}${assertReadOnlyPath(pathname)}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* non-JSON body (e.g. an edge/Cloudflare page) */
    }
    return { status: response.status, contentType: response.headers.get('content-type') ?? '', json, text };
  } catch (error) {
    const message = error?.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : error?.message || error;
    return { status: 0, contentType: '', json: null, text: scrub(message) };
  } finally {
    clearTimeout(timer);
  }
}

const query = `?mints=${sampleMints.join(',')}`;
const candidates = [
  pricePath.includes('{mint}') ? pricePath.replace('{mint}', sampleMints[0]) : `${pricePath}${query}`,
  ...['/price', '/prices', '/token-price', '/token/prices', '/tokens/prices']
    .filter((p) => p !== pricePath)
    .map((p) => `${p}${query}`),
];

let anyOk = false;
let sawUnauthorized = false;

if (hasToken) {
  console.log('\nGET price candidates');
  for (const candidate of candidates) {
    const res = await readJson(candidate);
    const keys = res.json && typeof res.json === 'object' && !Array.isArray(res.json) ? Object.keys(res.json).slice(0, 8).join(',') : '';
    const first = Array.isArray(res.json) ? res.json[0] : null;
    const quotes = res.json ? normalizeAxiomPrices(res.json, Date.now()).size : 0;
    if (res.status === 200 && quotes > 0) anyOk = true;
    if (res.status === 401 || res.status === 403) sawUnauthorized = true;
    console.log(
      `  ${candidate} -> ${res.status || 'error'} ${res.contentType}` +
        (keys ? ` | keys: ${keys}` : '') +
        (first ? ` | first item keys: ${Object.keys(first).slice(0, 10).join(',')}` : '') +
        ` | normalised quotes: ${quotes}` +
        (res.json ? '' : ` | body: ${scrub(res.text).slice(0, 80)}`)
    );
  }
} else {
  console.log('\n(price candidates skipped - no token)');
}

if (hasToken && sawUnauthorized && refresh) {
  const res = await readJson(candidate);
  const keys = res.json && typeof res.json === 'object' && !Array.isArray(res.json) ? Object.keys(res.json).slice(0, 8).join(',') : '';
  const first = Array.isArray(res.json) ? res.json[0] : null;
  const quotes = res.json ? normalizeAxiomPrices(res.json, Date.now()).size : 0;
  if (res.status === 200 && quotes > 0) anyOk = true;
  if (res.status === 401 || res.status === 403) sawUnauthorized = true;
  console.log(
    `  ${candidate} -> ${res.status || 'error'} ${res.contentType}` +
      (keys ? ` | keys: ${keys}` : '') +
      (first ? ` | first item keys: ${Object.keys(first).slice(0, 10).join(',')}` : '') +
      ` | normalised quotes: ${quotes}` +
      (res.json ? '' : ` | body: ${scrub(res.text).slice(0, 80)}`)
  );
}

if (sawUnauthorized && refresh) {
  console.log('\nPOST refresh (refresh token in the body only)');
  const res = await readJson(refreshPath, { method: 'POST', body: { refreshToken: refresh } });
  const json = res.json;
  const next = String(
    json?.accessToken ?? json?.access_token ?? json?.token ?? json?.data?.accessToken ?? ''
  ).trim();
  console.log(
    `  ${refreshPath} -> ${res.status || 'error'} | new access token: ${
      next ? `received (len ${next.length})` : 'not present'
    }${res.json ? '' : ` | body: ${scrub(res.text).slice(0, 80)}`}`
  );
}

console.log(
  anyOk
    ? '\naxiom-data: at least one read-only price endpoint answered.'
    : '\naxiom-data: no read-only price endpoint answered -> adapter stays on fallback (dexscreener + solana-rpc).'
);

// --- dormant migration-list probe -------------------------------------------
// Axiom.trade has no usable migration endpoint from this host (api.axiom.trade
// answers HTTP 425 on every path, with or without our token; axiom.trade/pulse
// is behind a Cloudflare challenge), so this section only REPORTS status and
// shape. AXIOM_MIGRATED_PATH (and the adapter's dormant slot) stays empty until
// one of these answers 200 with a JSON list of mints - only then is there
// anything to wire. Shape only: a mint COUNT is printed, never the mint list.
const MINT_LIKE = /(?<![0-9A-Za-z])[1-9A-HJ-NP-Za-km-z]{32,44}(?![0-9A-Za-z])/g;
const countMints = (json) => {
  const seen = new Set();
  const walk = (node, depth) => {
    if (depth > 6 || node == null) return;
    if (typeof node === 'string') {
      for (const mint of node.match(MINT_LIKE) ?? []) seen.add(mint);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 200)) walk(item, depth + 1);
      return;
    }
    if (typeof node === 'object') for (const value of Object.values(node)) walk(value, depth + 1);
  };
  walk(json, 0);
  return seen.size;
};
const itemCount = (json) => {
  if (Array.isArray(json)) return json.length;
  if (!json || typeof json !== 'object') return null;
  for (const key of ['data', 'items', 'tokens', 'result', 'migrations', 'pairs', 'rows', 'list']) {
    const value = json[key];
    if (Array.isArray(value)) return value.length;
    if (value && typeof value === 'object') {
      for (const inner of ['items', 'tokens', 'rows', 'list']) {
        if (Array.isArray(value[inner])) return value[inner].length;
      }
    }
  }
  return null;
};

const migratedCandidates = [...new Set([migratedConfigured, '/migrated', '/migrations', '/pulse/migrated', '/tokens/migrated', '/latest-migrations'].filter(Boolean))];
let migratedOk = false;
console.log('\nMigrated-list candidates (read-only GET, shape only, nothing wired)');
for (const candidate of migratedCandidates) {
  let safe = '';
  try {
    safe = assertReadOnlyPath(candidate);
  } catch (error) {
    console.log(`  ${candidate} -> REFUSED by the read-only guard (${error.message})`);
    continue;
  }
  const res = await readJson(safe);
  const json = res.json;
  const keys = json && typeof json === 'object' && !Array.isArray(json) ? Object.keys(json).slice(0, 8).join(',') : '';
  const first = Array.isArray(json) ? json[0] : null;
  const items = json ? itemCount(json) : null;
  const mints = json ? countMints(json) : 0;
  if (res.status === 200 && json && mints > 0) migratedOk = true;
  console.log(
    `  ${safe} -> ${res.status || 'error'} ${res.contentType}` +
      (keys ? ` | keys: ${keys}` : '') +
      (first ? ` | first item keys: ${Object.keys(first).slice(0, 10).join(',')}` : '') +
      ` | items: ${items ?? 'n/a'} | mint-like addresses: ${mints}` +
      (json ? '' : ` | body: ${scrub(res.text).slice(0, 80)}`)
  );
}

console.log(
  `\naxiom-data: price ${anyOk ? 'OK' : 'fallback'} | migrated-list ${
    migratedOk ? 'OK (a path answered 200 with mints - safe to wire next)' : 'unavailable -> AXIOM_MIGRATED_PATH stays dormant, the pasted mint list is the feed'
  }`
);
process.exit(anyOk || migratedOk ? 0 : 1);
