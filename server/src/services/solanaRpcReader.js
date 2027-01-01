// Solana JSON-RPC reader (SOLANA_RPC_URL, e.g. Helius / Triton / QuickNode).
//
// A Solana RPC endpoint publishes no OHLCV or pair prices, so this reader is NOT
// a price source: DEX Screener stays the price / liquidity / volume feed. What
// the chain can legitimately contribute as market data is on-chain token state,
// which is read here with ONE batched `getMultipleAccounts` (jsonParsed) call
// per refresh for the scanner universe mints:
//   supply, decimals, mintAuthority, freezeAuthority, isInitialized + chain slot
//
// SAFETY:
// - Purely additive: callers merge these values into NEW `onChain` fields; no
//   existing ticker field (price, liquidity, volume, marketCap, candles) is ever
//   overwritten, so scanner scores / strategies / risk / execution are unchanged.
// - Never throws into the engine tick: failures only update status and schedule
//   an exponential backoff (Retry-After aware) while the caller keeps serving
//   the keyless DEX Screener feed.
// - The RPC credential never leaves this module in clear text: status exposes a
//   redacted endpoint and every stored / reported error is sanitized.
const RPC_METHOD = 'getMultipleAccounts';
const MAX_BACKOFF_MS = 10 * 60 * 1000;

// SPL program ids. Token-2022 mints are the ones that can carry a transfer-fee
// extension, so services/onChainRisk.js needs to tell the two programs apart.
export const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

// 'https://mainnet.helius-rpc.com/?api-key=abc' -> 'https://mainnet.helius-rpc.com/?api-key=***'
export function redactUrl(url) {
  const text = String(url ?? '');
  if (!text) return null;
  try {
    const parsed = new URL(text);
    const keys = [...parsed.searchParams.keys()];
    const query = keys.length ? `?${keys.map((k) => `${k}=***`).join('&')}` : '';
    return `${parsed.origin}${parsed.pathname}${query}`;
  } catch {
    return 'rpc-endpoint';
  }
}

// Strip the raw endpoint and any credential-looking query value from messages.
export function sanitizeText(text, url = '') {
  let out = String(text ?? '');
  const raw = String(url ?? '');
  if (raw) out = out.split(raw).join('rpc-endpoint');
  return out.replace(/([?&](?:api[-_]?key|token|access[-_]?token)=)[^&\s"']+/gi, '$1***');
}

// Normalise one jsonParsed mint account into the numeric shape the tickers use.
export function parseMintAccount(entry) {
  const info = entry?.data?.parsed?.info;
  if (!info) return null;
  const supply = Number(info.supply);
  const decimals = Number(info.decimals);
  if (!Number.isFinite(supply) || !Number.isFinite(decimals)) return null;
  return {
    supply,
    decimals,
    mintAuthority: info.mintAuthority ? String(info.mintAuthority) : null,
    freezeAuthority: info.freezeAuthority ? String(info.freezeAuthority) : null,
    isInitialized: info.isInitialized !== false,
  };
}

// getMultipleAccounts result -> { slot, accounts: Map(symbol -> mint info) }.
// `symbols` must be in the same order as the requested mint addresses.
export function parseMintAccounts(result, symbols = []) {
  const rawSlot = result?.context?.slot;
  const slotNumber = Number(rawSlot);
  const value = Array.isArray(result?.value) ? result.value : [];
  const accounts = new Map();
  const count = Math.min(symbols.length, value.length);
  for (let i = 0; i < count; i += 1) {
    const info = parseMintAccount(value[i]);
    if (info) accounts.set(symbols[i], info);
  }
  return { slot: Number.isFinite(slotNumber) ? slotNumber : null, accounts };
}

// getAccountInfo(jsonParsed) result for ONE mint -> the shape the on-chain risk
// engine scores (authorities, supply in UI units, program, extensions + the
// Token-2022 transfer-fee state when the extension is present).
export function parseMintLookup(result, address = null) {
  const rawSlot = Number(result?.context?.slot);
  const slot = Number.isFinite(rawSlot) ? rawSlot : null;
  const value = result?.value ?? null;
  if (!value) {
    return {
      exists: false,
      address,
      slot,
      programId: null,
      token2022: false,
      supply: null,
      decimals: null,
      supplyUi: null,
      mintAuthority: null,
      freezeAuthority: null,
      isInitialized: false,
      extensions: [],
      transferFeeConfig: null,
      note: 'account not found on-chain',
    };
  }
  const info = value?.data?.parsed?.info ?? null;
  if (!info) {
    return {
      exists: false,
      address,
      slot,
      programId: value?.owner ? String(value.owner) : null,
      token2022: String(value?.owner ?? '') === TOKEN_2022_PROGRAM_ID,
      supply: null,
      decimals: null,
      supplyUi: null,
      mintAuthority: null,
      freezeAuthority: null,
      isInitialized: false,
      extensions: [],
      transferFeeConfig: null,
      note: 'account is not a jsonParsed mint',
    };
  }
  const supply = Number(info.supply);
  const decimals = Number(info.decimals);
  const programId = value?.owner ? String(value.owner) : null;
  const rawExtensions = Array.isArray(info.extensions) ? info.extensions : [];
  const extensions = rawExtensions.map((e) => String(e?.extension ?? e));
  const feeExtension = rawExtensions.find((e) => String(e?.extension) === 'transferFeeConfig') ?? null;
  return {
    exists: true,
    address,
    slot,
    programId,
    token2022: programId === TOKEN_2022_PROGRAM_ID,
    supply: Number.isFinite(supply) ? supply : null,
    decimals: Number.isFinite(decimals) ? decimals : null,
    supplyUi: Number.isFinite(supply) && Number.isFinite(decimals) ? supply / 10 ** decimals : null,
    mintAuthority: info.mintAuthority ? String(info.mintAuthority) : null,
    freezeAuthority: info.freezeAuthority ? String(info.freezeAuthority) : null,
    isInitialized: info.isInitialized !== false,
    extensions,
    transferFeeConfig: feeExtension?.state ?? null,
    note: null,
  };
}

// getTokenLargestAccounts result -> { mint, slot, accounts: [{ address, uiAmount }] }.
// uiAmount is the UI (decimal-adjusted) balance; the risk engine divides it by
// the mint's UI supply, so both sides stay in the same unit.
export function parseLargestAccounts(result, mint = null) {
  const rawSlot = Number(result?.context?.slot);
  const value = Array.isArray(result?.value) ? result.value : [];
  const accounts = value
    .map((entry) => ({
      address: entry?.address ? String(entry.address) : null,
      uiAmount: Number(entry?.uiAmount ?? entry?.uiAmountString),
      decimals: Number.isFinite(Number(entry?.decimals)) ? Number(entry.decimals) : null,
    }))
    .filter((entry) => entry.address && Number.isFinite(entry.uiAmount));
  return { mint, slot: Number.isFinite(rawSlot) ? rawSlot : null, accounts };
}

export class SolanaRpcReader {
  // mints: { SYMBOL: mintAddress } (the scanner universe; kept out of the
  // provider module to avoid a circular import).
  // fetchImpl / autoRefresh are injectable for offline verification.
  constructor({
    url,
    mints = {},
    refreshMs = 120_000,
    timeoutMs = 8_000,
    fetchImpl = globalThis.fetch,
    autoRefresh = true,
  } = {}) {
    this.kind = 'solana-rpc';
    this.dataSource = 'solana-rpc';
    this.url = String(url ?? '').trim();
    this.endpoint = redactUrl(this.url);
    this.mintMap = { ...mints };
    this.refreshMs = Math.max(30_000, Number(refreshMs) || 120_000);
    this.timeoutMs = Math.max(2_000, Number(timeoutMs) || 8_000);
    this.fetchImpl = fetchImpl;
    this.autoRefresh = autoRefresh !== false;
    this.accounts = new Map(); // symbol -> { supply, decimals, mintAuthority, freezeAuthority, slot, syncedAt }
    this.refreshing = false;
    this.pendingForce = false; // a forced read asked for while a cycle was in flight
    this.lastAttemptAt = 0;
    this.nextAttemptAt = 0;
    this.failures = 0;
    this.backoffMs = 0;
    this.status = {
      provider: 'solana-rpc',
      endpoint: this.endpoint,
      live: false,
      ok: false,
      requests: 0,
      failures: 0,
      slot: null,
      mintTotal: Object.keys(this.mintMap).length,
      mintResolved: 0,
      lastAttemptAt: null,
      lastSyncAt: null,
      lastError: null,
      backoffMs: 0,
      nextAttemptAt: null,
    };
  }

  // Fire-and-forget first read; safe to call repeatedly.
  bootstrap() {
    this.maybeRefresh({ force: true });
  }

  // Called from the provider tick: schedules a background refresh when due.
  tick() {
    this.maybeRefresh();
  }

  maybeRefresh({ force = false } = {}) {
    if (!this.autoRefresh || !this.url) return false;
    if (this.refreshing) {
      // A forced read (a freshly pasted mint, addMint) that lands while a cycle is
      // already in flight is QUEUED, not dropped: otherwise the new mint would wait
      // for the next poll (up to refreshMs) before its mint account is read.
      if (force) this.pendingForce = true;
      return false;
    }
    const now = Date.now();
    if (!force && now < this.nextAttemptAt) return false;
    if (!force && now - this.lastAttemptAt < this.refreshMs) return false;
    this.lastAttemptAt = now;
    void this.refresh().catch(() => {});
    return true;
  }

  async rpcCall(body) {
    if (typeof this.fetchImpl !== 'function') throw new Error('fetch unavailable in this runtime');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(this.url, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'AXIOM-QUANTUM-AI/0.1 (paper-only)',
        },
        body: JSON.stringify(body),
      });
      if (!res || !res.ok) {
        const error = new Error(`HTTP ${res?.status ?? 'error'}`);
        const retryAfter = Number(res?.headers?.get?.('retry-after'));
        if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfterMs = retryAfter * 1000;
        throw error;
      }
      return await res.json();
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error(`timeout after ${this.timeoutMs}ms`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  // Single JSON-RPC read used by the migrated-coin risk engine
  // (services/onChainRisk.js). Returns `result` and throws RPC_* codes; the
  // credential never appears in the error text (sanitized like every other path).
  async lookupCall(method, params = []) {
    try {
      const json = await this.rpcCall({ jsonrpc: '2.0', id: 1, method, params });
      if (json?.error) {
        const error = new Error(`RPC error ${json.error.code ?? ''} ${String(json.error.message ?? '')}`.trim());
        error.code = 'RPC_ERROR';
        throw error;
      }
      return json?.result ?? null;
    } catch (error) {
      const message = String(error?.message || error);
      const code = String(error?.code ?? '').startsWith('RPC_')
        ? error.code
        : /timeout/i.test(message)
          ? 'RPC_TIMEOUT'
          : /HTTP \d+/.test(message)
            ? 'RPC_HTTP'
            : 'RPC_NETWORK';
      const wrapped = new Error(sanitizeText(message, this.url).slice(0, 180));
      wrapped.code = code;
      throw wrapped;
    }
  }

  // Mint account (jsonParsed): authorities, supply, program, extensions.
  async readMint(mint) {
    const address = String(mint ?? '');
    if (!address) throw Object.assign(new Error('mint address required'), { code: 'RPC_BAD_REQUEST' });
    const result = await this.lookupCall('getAccountInfo', [address, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    return parseMintLookup(result, address);
  }

  // Top token accounts by balance (concentration source).
  async readLargestAccounts(mint) {
    const address = String(mint ?? '');
    if (!address) throw Object.assign(new Error('mint address required'), { code: 'RPC_BAD_REQUEST' });
    const result = await this.lookupCall('getTokenLargestAccounts', [address, { commitment: 'confirmed' }]);
    return parseLargestAccounts(result, address);
  }

  // One read cycle. Never throws: failures degrade status and schedule backoff.
  async refresh() {
    if (this.refreshing || !this.url) return this.getStatus();
    this.refreshing = true;
    const startedAt = Date.now();
    this.lastAttemptAt = startedAt;
    this.status.requests += 1;
    this.status.lastAttemptAt = startedAt;
    try {
      const symbols = Object.keys(this.mintMap);
      if (!symbols.length) throw new Error('no universe mints configured');
      const json = await this.rpcCall({
        jsonrpc: '2.0',
        id: 1,
        method: RPC_METHOD,
        params: [symbols.map((symbol) => this.mintMap[symbol]), { encoding: 'jsonParsed', commitment: 'confirmed' }],
      });
      if (json?.error) {
        throw new Error(`RPC error ${json.error.code ?? ''} ${String(json.error.message ?? '')}`.trim());
      }
      const { slot, accounts } = parseMintAccounts(json?.result, symbols);
      if (accounts.size === 0) throw new Error('no mint accounts returned');
      const syncedAt = Date.now();
      for (const [symbol, info] of accounts) {
        this.accounts.set(symbol, { ...info, slot, syncedAt, source: 'solana-rpc' });
      }
      this.status.slot = slot;
      this.status.mintTotal = symbols.length;
      this.status.mintResolved = accounts.size;
      this.status.lastSyncAt = syncedAt;
      this.status.lastError = null;
      this.status.live = true;
      this.status.ok = true;
      this.failures = 0;
      this.backoffMs = 0;
      this.nextAttemptAt = syncedAt + this.refreshMs;
      this.status.backoffMs = 0;
      this.status.nextAttemptAt = this.nextAttemptAt;
    } catch (error) {
      this.failures += 1;
      this.status.failures += 1;
      this.status.lastError = sanitizeText(error?.message || error, this.url).slice(0, 200);
      this.status.live = false;
      this.status.ok = false;
      const retryAfterMs = Number(error?.retryAfterMs) || 0;
      const step = this.refreshMs * 2 ** Math.min(this.failures - 1, 5);
      this.backoffMs = Math.min(Math.max(retryAfterMs, step, 1_000), MAX_BACKOFF_MS);
      this.nextAttemptAt = Date.now() + this.backoffMs;
      this.status.backoffMs = this.backoffMs;
      this.status.nextAttemptAt = this.nextAttemptAt;
    } finally {
      this.refreshing = false;
    }
    if (this.pendingForce) {
      // A forced read arrived mid-cycle (new mint registered): run it now.
      this.pendingForce = false;
      this.maybeRefresh({ force: true });
    }
    return this.getStatus();
  }

  // Register one extra mint (a pasted / manual listing) so its mint account is
  // read on the next cycle. Keyed by the listing symbol, exactly like the scanner
  // universe. Returns true when the mint map actually changed.
  addMint(symbol, mint) {
    if (!symbol || !mint) return false;
    if (this.mintMap[symbol] === mint) return false;
    this.mintMap[symbol] = mint;
    this.status.mintTotal = Object.keys(this.mintMap).length;
    this.nextAttemptAt = 0; // read it on the next tick
    return true;
  }

  // Drop a mint from the read set (manual listing removed).
  removeMint(symbol) {
    if (!symbol || !(symbol in this.mintMap)) return false;
    delete this.mintMap[symbol];
    this.accounts.delete(symbol);
    const total = Object.keys(this.mintMap).length;
    this.status.mintTotal = total;
    // Keep the status counter honest until the next cycle: resolved can never be
    // larger than the number of mints actually being read.
    this.status.mintResolved = Math.min(Number(this.status.mintResolved) || 0, total);
    return true;
  }

  getMint(symbol) {
    return this.accounts.get(symbol) ?? null;
  }

  getSupply(symbol) {
    const info = this.accounts.get(symbol);
    return info ? info.supply : null;
  }

  getStatus() {
    return { ...this.status, refreshing: this.refreshing, refreshMs: this.refreshMs };
  }
}
