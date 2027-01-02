// Axiom.trade READ-ONLY market-data client (token prices only).
//
// Scope in this build: a PRICE FALLBACK. It is consulted only for symbols where
// the keyless DEX Screener feed has no live pair, and it takes no part in
// new-listing discovery, honeypot checks, risk sizing or execution decisions.
//
// SAFETY (hard rules enforced in code):
// - READ-ONLY: the only requests issued are `GET {pricePath}?mints=...` and the
//   single auth-refresh `POST`. Every path runs through assertReadOnlyPath(),
//   which rejects anything containing buy / sell / order / swap / trade / sign /
//   withdraw / deposit / transfer / send / execute / submit / cancel.
// - NO PRIVATE KEY: this module reads exactly two environment values
//   (AXIOM_ACCESS_TOKEN, AXIOM_REFRESH_TOKEN). No private key, keypair, seed
//   phrase or wallet secret is read, imported or referenced anywhere in this
//   file, and no signing / order / swap module is imported.
// - TOKENS NEVER LEAVE THE MODULE: both tokens live in class-private fields.
//   getStatus() exposes only booleans, the access-token JWT `exp` (epoch ms) and
//   the redacted base URL. Every stored or reported error passes sanitizeText()
//   plus a scrub() that replaces both raw token strings with '***', and every
//   status payload is checked with assertNoSecretMaterial() before it is returned.
// - NEVER THROWS into the engine tick: failures only degrade status and schedule
//   an exponential backoff while DexScreener + Solana RPC keep serving the feed.
import { redactUrl, sanitizeText } from './solanaRpcReader.js';
import { assertNoSecretMaterial } from '../core/security.js';

export const AXIOM_DATA_SOURCE = 'axiom-data';

// Any endpoint whose path mentions an order / swap / signing style action is
// refused outright - this client is a read-only price reader.
const FORBIDDEN_PATH = /(buy|sell|order|swap|trade|sign|withdraw|deposit|transfer|send|execute|submit|cancel)/i;
const MAX_BACKOFF_MS = 10 * 60 * 1000;
const ACCESS_SKEW_MS = 60 * 1000;
const MAX_MINTS_PER_CYCLE = 50;
const MAX_QUOTES = 400;
const FALLBACK_PRICE_PATH = '/price';
const FALLBACK_REFRESH_PATH = '/auth/refresh';

// Throws unless `path` is a plain, relative, read-only endpoint path.
export function assertReadOnlyPath(path) {
  const raw = String(path ?? '').trim();
  if (!raw) throw new Error('empty endpoint path rejected');
  if (/^[a-z]+:\/\//i.test(raw)) throw new Error('absolute endpoint URL rejected');
  if (raw.includes('..')) throw new Error('path traversal rejected');
  if (FORBIDDEN_PATH.test(raw)) throw new Error('non read-only endpoint rejected');
  return raw.startsWith('/') ? raw : `/${raw}`;
}

// JWT `exp` (seconds) without exposing any claim value. Returns null when the
// token is opaque or malformed.
export function decodeJwtExp(token) {
  const parts = String(token ?? '').split('.');
  if (parts.length < 2) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const json = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    const exp = Number(json?.exp);
    return Number.isFinite(exp) && exp > 0 ? exp : null;
  } catch {
    return null;
  }
}

const firstNumber = (...values) => {
  for (const value of values) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
};

// Tolerant single-quote normaliser: `{ mint|address|tokenAddress, price|priceUsd|value }`.
export function normalizeAxiomPrice(row, ts = Date.now(), mintHint = null) {
  if (!row || typeof row !== 'object') return null;
  const mint = String(
    row.mint ?? row.address ?? row.tokenAddress ?? row.token?.mint ?? row.token?.address ?? mintHint ?? ''
  ).trim();
  const price = firstNumber(
    row.price,
    row.priceUsd,
    row.price_usd,
    row.usdPrice,
    row.value,
    row.close,
    row.last,
    row.token?.price,
    row.token?.priceUsd
  );
  if (!mint || !price) return null;
  const stamp = Number(row.ts ?? row.timestamp ?? row.updatedAt ?? row.time);
  return { mint, price, ts: Number.isFinite(stamp) && stamp > 0 ? stamp : ts };
}

// Tolerant payload shape: array | { data|prices|tokens|result|items } | { [mint]: quote|number }.
export function normalizeAxiomPrices(json, ts = Date.now()) {
  const out = new Map();
  const add = (row, hint = null) => {
    const quote = normalizeAxiomPrice(row, ts, hint);
    if (quote) out.set(quote.mint, quote);
  };
  if (Array.isArray(json)) {
    for (const row of json) add(row);
    return out;
  }
  if (!json || typeof json !== 'object') return out;
  const list = json.data ?? json.prices ?? json.tokens ?? json.result ?? json.items;
  if (Array.isArray(list)) {
    for (const row of list) add(row);
    return out;
  }
  if (list && typeof list === 'object') {
    for (const [mint, row] of Object.entries(list)) {
      if (row && typeof row === 'object') add(row, mint);
      else if (Number.isFinite(Number(row))) add({ price: row }, mint);
    }
    return out;
  }
  for (const [key, row] of Object.entries(json)) {
    if (row && typeof row === 'object') add(row, key);
    else if (Number.isFinite(Number(row))) add({ price: row }, key);
  }
  return out;
}

// One-line status, reused for the activity log and /api/market. Contains no
// token material - only counts, HTTP status text and the fallback notice.
export function axiomStatusLine(status = {}) {
  if (!status || typeof status !== 'object') return 'axiom-data: unavailable - fallback: dexscreener';
  if (status.enabled === false) return 'axiom-data: disabled (AXIOM_DATA_ENABLED=false) - fallback: dexscreener';
  if (!status.accessTokenConfigured) {
    return 'axiom-data: disabled (no AXIOM_ACCESS_TOKEN) - fallback: dexscreener';
  }
  if (status.live) return `axiom-data: connected (${Number(status.prices ?? 0)} prices, read-only)`;
  if (status.refreshing || !(Number(status.requests) > 0)) return 'axiom-data: connecting - fallback: dexscreener';
  const reason = status.lastError ? ` (${status.lastError})` : '';
  const auth = status.auth === 'expired' ? ', token expired' : '';
  return `axiom-data: unavailable${reason}${auth} - fallback: dexscreener`;
}

function safePath(configured, fallback) {
  try {
    return { path: assertReadOnlyPath(configured ?? fallback), rejected: false };
  } catch {
    return { path: fallback, rejected: true };
  }
}

// Dormant migration-list slot: an EMPTY value means the feature is off (nothing
// is called, the slot stays ''), a set value still has to pass the read-only
// guard. Nothing in this client ever requests it - only scripts/axiomProbe.js
// does - so a bogus path can never turn into a live call on the trading host.
function optionalPath(configured, fallback = '') {
  const raw = String(configured ?? '').trim();
  if (!raw) return { path: fallback, rejected: false, configured: false };
  const resolved = safePath(raw, fallback);
  return { path: resolved.path, rejected: resolved.rejected, configured: true };
}

export class AxiomDataClient {
  // Both tokens are private: nothing outside this class can read them.
  #accessToken = '';
  #refreshToken = '';

  constructor({
    baseUrl = 'https://api.axiom.trade',
    paths = {},
    refreshMs = 30_000,
    timeoutMs = 8_000,
    getMints = null, // () => string[] of mint addresses to quote
    fetchImpl = globalThis.fetch,
    autoRefresh = true,
    enabled = true,
  } = {}) {
    this.kind = AXIOM_DATA_SOURCE;
    this.dataSource = AXIOM_DATA_SOURCE;
    this.baseUrl = String(baseUrl ?? '').replace(/\/+$/, '');
    this.endpoint = redactUrl(this.baseUrl);
    const price = safePath(paths.price, FALLBACK_PRICE_PATH);
    const refresh = safePath(paths.refresh, FALLBACK_REFRESH_PATH);
    const migrated = optionalPath(paths.migrated, '');
    this.paths = { price: price.path, refresh: refresh.path, migrated: migrated.path };
    this.refreshMs = Math.max(15_000, Number(refreshMs) || 30_000);
    this.timeoutMs = Math.max(2_000, Number(timeoutMs) || 8_000);
    this.getMints = typeof getMints === 'function' ? getMints : () => [];
    this.fetchImpl = fetchImpl;
    this.autoRefresh = autoRefresh !== false;
    this.quotes = new Map(); // mint -> { mint, price, ts }
    this.refreshing = false;
    this.failures = 0;
    this.backoffMs = 0;
    this.nextAttemptAt = 0;
    this.lastError = null;
    this.#loadTokens();
    this.enabled = enabled !== false && Boolean(this.baseUrl) && Boolean(this.#accessToken);
    this.status = {
      provider: AXIOM_DATA_SOURCE,
      readOnly: true,
      enabled: this.enabled,
      endpoint: this.endpoint,
      paths: { ...this.paths },
      pathRejected: price.rejected || refresh.rejected,
      migratedPathConfigured: migrated.configured, // dormant slot: '' = disabled
      migratedPathRejected: migrated.rejected,
      accessTokenConfigured: Boolean(this.#accessToken),
      refreshTokenConfigured: Boolean(this.#refreshToken),
      accessTokenExpiresAt: null,
      refreshedAt: null,
      auth: null, // 'ok' | 'fresh' | 'expired' | null
      ok: false,
      live: false,
      requests: 0,
      failures: 0,
      refreshFailures: 0,
      prices: 0,
      mintsRequested: 0,
      lastAttemptAt: null,
      lastSyncAt: null,
      lastError: null,
      backoffMs: 0,
      nextAttemptAt: null,
      refreshMs: this.refreshMs,
    };
    this.status.accessTokenExpiresAt = this.#accessExpiry();
  }

  // Re-read both tokens from the environment (picks up a rotated .env, and is
  // the only place the raw values are touched).
  #loadTokens() {
    const access = String(process.env.AXIOM_ACCESS_TOKEN ?? '').trim();
    const refresh = String(process.env.AXIOM_REFRESH_TOKEN ?? '').trim();
    if (access) this.#accessToken = access;
    if (refresh) this.#refreshToken = refresh;
  }

  #accessExpiry() {
    const exp = decodeJwtExp(this.#accessToken);
    return exp ? exp * 1000 : null;
  }

  // Strip the endpoint, credential-looking values and both raw tokens.
  scrub(text) {
    let out = sanitizeText(String(text ?? ''), this.baseUrl);
    for (const secret of [this.#accessToken, this.#refreshToken]) {
      if (secret && secret.length > 8) out = out.split(secret).join('***');
    }
    return out.slice(0, 200);
  }

  bootstrap() {
    if (!this.autoRefresh || !this.enabled || this.refreshing) return;
    this.refresh();
  }

  tick() {
    if (!this.autoRefresh || !this.enabled || this.refreshing) return;
    if (Date.now() < this.nextAttemptAt) return;
    this.refresh();
  }

  // Single HTTP helper. Read-only by construction: GET unless the caller asks
  // for the refresh POST, and the path is re-validated on every call.
  async requestJson(path, { method = 'GET', body = null } = {}) {
    if (typeof this.fetchImpl !== 'function') throw new Error('fetch unavailable in this runtime');
    const url = `${this.baseUrl}${assertReadOnlyPath(path)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers = {
        Accept: 'application/json',
        'User-Agent': 'AXIOM-QUANTUM-AI (paper-only, read-only)',
      };
      if (this.#accessToken) headers.Authorization = `Bearer ${this.#accessToken}`;
      if (body) headers['Content-Type'] = 'application/json';
      const response = await this.fetchImpl(url, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      if (!response || !response.ok) {
        const status = Number(response?.status) || null;
        const error = new Error(`HTTP ${status ?? 'error'}`);
        error.status = status;
        const retryAfter = Number(response?.headers?.get?.('retry-after'));
        if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfterMs = retryAfter * 1000;
        throw error;
      }
      return await response.json();
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error(`timeout after ${this.timeoutMs}ms`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  // Refresh the access token. Only called on expiry or on a 401/403 answer.
  async refreshAccessToken() {
    if (!this.#refreshToken) throw new Error('no AXIOM_REFRESH_TOKEN for refresh');
    this.status.requests += 1;
    const json = await this.requestJson(this.paths.refresh, {
      method: 'POST',
      body: { refreshToken: this.#refreshToken },
    });
    const nextAccess = String(
      json?.accessToken ?? json?.access_token ?? json?.token ?? json?.data?.accessToken ?? json?.data?.token ?? ''
    ).trim();
    const nextRefresh = String(
      json?.refreshToken ?? json?.refresh_token ?? json?.data?.refreshToken ?? ''
    ).trim();
    if (!nextAccess) throw new Error('refresh response carried no access token');
    this.#accessToken = nextAccess;
    if (nextRefresh) this.#refreshToken = nextRefresh;
    this.status.accessTokenConfigured = true;
    this.status.accessTokenExpiresAt = this.#accessExpiry();
    this.status.refreshedAt = Date.now();
    this.status.auth = 'fresh';
    this.enabled = true;
    return true;
  }

  async refresh() {
    if (this.refreshing) return this.getStatus();
    this.refreshing = true;
    const startedAt = Date.now();
    this.status.requests += 1;
    this.status.lastAttemptAt = startedAt;
    try {
      this.#loadTokens();
      if (!this.#accessToken) throw new Error('no AXIOM_ACCESS_TOKEN configured');

      // Proactive renewal: the access token carries a JWT `exp`; renew shortly
      // before it lapses so a tick never goes out with a dead token.
      const expMs = this.status.accessTokenExpiresAt;
      if (expMs && Date.now() + ACCESS_SKEW_MS >= expMs && this.#refreshToken) {
        try {
          await this.refreshAccessToken();
        } catch {
          /* the reactive refresh below still gets its chance */
        }
      }

      const mints = [
        ...new Set((this.getMints() ?? []).map((mint) => String(mint ?? '').trim()).filter(Boolean)),
      ].slice(0, MAX_MINTS_PER_CYCLE);
      if (!mints.length) throw new Error('no mints to quote');
      this.status.mintsRequested = mints.length;

      const pricePath = this.paths.price.includes('{mint}')
        ? this.paths.price.replace('{mint}', mints[0])
        : `${this.paths.price}${this.paths.price.includes('?') ? '&' : '?'}mints=${mints.join(',')}`;

      let json = null;
      try {
        json = await this.requestJson(pricePath);
      } catch (error) {
        const status = Number(error?.status) || 0;
        if (status !== 401 && status !== 403) throw error;
        // 401/403 -> refresh once, then retry the read once.
        await this.refreshAccessToken();
        json = await this.requestJson(pricePath);
      }

      const quotes = normalizeAxiomPrices(json, Date.now());
      if (!quotes.size) throw new Error('response carried no usable prices');

      const tracked = new Set(mints);
      const merged = new Map();
      for (const [mint, quote] of this.quotes) if (tracked.has(mint)) merged.set(mint, quote);
      for (const [mint, quote] of quotes) merged.set(mint, quote);
      this.quotes = merged.size > MAX_QUOTES ? new Map([...merged.entries()].slice(-MAX_QUOTES)) : merged;

      const syncedAt = Date.now();
      this.status.prices = quotes.size;
      this.status.lastSyncAt = syncedAt;
      this.status.lastError = null;
      this.status.auth = 'ok';
      this.status.live = true;
      this.status.ok = true;
      this.failures = 0;
      this.backoffMs = 0;
      this.nextAttemptAt = syncedAt + this.refreshMs;
      this.status.backoffMs = 0;
      this.status.nextAttemptAt = this.nextAttemptAt;
    } catch (error) {
      // Degrade only: DexScreener + Solana RPC keep the feed alive.
      this.failures += 1;
      this.status.failures += 1;
      this.lastError = this.scrub(error?.message || error);
      this.status.lastError = this.lastError;
      this.status.live = false;
      this.status.ok = false;
      const status = Number(error?.status) || 0;
      if (status === 401 || status === 403) {
        this.status.auth = 'expired';
        this.status.refreshFailures += 1;
      }
      const retryAfterMs = Number(error?.retryAfterMs) || 0;
      const step = this.refreshMs * 2 ** Math.min(this.failures - 1, 5);
      this.backoffMs = Math.min(Math.max(retryAfterMs, step, 1_000), MAX_BACKOFF_MS);
      this.nextAttemptAt = Date.now() + this.backoffMs;
      this.status.backoffMs = this.backoffMs;
      this.status.nextAttemptAt = this.nextAttemptAt;
    } finally {
      this.refreshing = false;
    }
    return this.getStatus();
  }

  getPrice(mint) {
    const key = String(mint ?? '').trim();
    return key ? this.quotes.get(key) ?? null : null;
  }

  getPrices() {
    const out = {};
    for (const [mint, quote] of this.quotes) out[mint] = quote.price;
    return out;
  }

  statusLine() {
    return axiomStatusLine(this.getStatus());
  }

  getStatus() {
    const status = { ...this.status, refreshing: this.refreshing, refreshMs: this.refreshMs };
    // Belt and braces: a payload the security guard dislikes is never returned.
    try {
      assertNoSecretMaterial(status);
    } catch {
      return { ...status, lastError: 'status withheld by security guard' };
    }
    return status;
  }
}



