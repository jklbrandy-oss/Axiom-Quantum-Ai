// Market data provider layer.
// The foundation ships a deterministic simulated provider. Future adapters
// (Birdeye, Jupiter, DEX Screener, exchange APIs) implement the same surface:
//   bootstrap(), tick(), getCandles(symbol, limit), getTickers(), getPrices(),
//   getMarketSummary(), getNow()
import { TOKENS, hashString, mulberry32 } from '../data/universe.js';
import { feedVolatility } from './feedQuality.js';

// Per-symbol tick samples kept for the feed-quality gate (4-tick window today,
// headroom for a wider window without a restart).
const MAX_TICK_SAMPLES = 12;

function gaussian(rand) {
  const u = Math.max(rand(), 1e-9);
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// Build one simulated 5m bar deterministically from the previous bar.
export function buildBar(token, prev, index, ts) {
  const rand = mulberry32(hashString(`${token.symbol}:${index}`));
  const cycle = Math.sin((index / token.cycle) * Math.PI * 2) * token.cycleAmp;
  const drift = token.drift + cycle;
  let shock = 0;
  if (rand() < 0.015) shock = (rand() < 0.5 ? -1 : 1) * token.volatility * (2 + rand() * 2);
  const ret = drift + gaussian(rand) * token.volatility + shock;
  const open = prev.close;
  const close = open * Math.exp(ret);
  const wick = token.volatility * 0.45;
  const high = Math.max(open, close) * (1 + rand() * wick);
  const low = Math.min(open, close) * (1 - rand() * wick);
  const volume = token.baseVolume * (0.55 + rand() * 1.1) * (1 + Math.min(6, Math.abs(ret) / token.volatility) * 0.8);
  return { ts, open, high, low, close, volume };
}

export function generateSeries(token, bars, endTs, barIntervalMs, startIndex = 0) {
  const series = [];
  const firstTs = endTs - (bars - 1) * barIntervalMs;
  let prev = {
    ts: firstTs - barIntervalMs,
    open: token.basePrice,
    high: token.basePrice,
    low: token.basePrice,
    close: token.basePrice,
    volume: token.baseVolume,
  };
  for (let i = 0; i < bars; i += 1) {
    const bar = buildBar(token, prev, startIndex + i, firstTs + i * barIntervalMs);
    series.push(bar);
    prev = bar;
  }
  return series;
}

export class SimulatedMarketProvider {
  constructor({ historyBars, barIntervalMs }) {
    this.kind = 'simulated';
    this.dataSource = 'simulated';
    this.historyBars = historyBars;
    this.barIntervalMs = barIntervalMs;
    this.maxBars = Math.max(historyBars + 400, 740);
    this.series = new Map();
    this.listingSeries = new Map(); // new-listing desk symbols (kept out of the main scanner)
    this.tickHistory = new Map(); // symbol -> last tick prices (feed-quality gate)
    this.bootstrapped = false;
  }

  bootstrap() {
    const endTs = Math.floor(Date.now() / this.barIntervalMs) * this.barIntervalMs;
    for (const token of TOKENS) {
      const bars = generateSeries(token, this.historyBars, endTs, this.barIntervalMs, 0);
      this.series.set(token.symbol, { token, bars, nextIndex: this.historyBars });
    }
    this.bootstrapped = true;
  }

  // Register a new-listing symbol with its own price series that starts at the
  // listing timestamp. Listing series are advanced on every tick but are NOT
  // returned by getTickers(), so the main scanner universe is unaffected.
  registerListing(listing, { maxBars = 600 } = {}) {
    if (!listing?.symbol) return null;
    if (this.listingSeries.has(listing.symbol)) return this.getListingTicker(listing.symbol);
    const now = Date.now();
    const listedAt = listing.listedAt ?? now;
    const ageBars = Math.max(1, Math.floor((now - listedAt) / this.barIntervalMs));
    const bars = generateSeries(listing, Math.min(ageBars + 1, maxBars), listedAt + ageBars * this.barIntervalMs, this.barIntervalMs, 0);
    // Force the first bar to open exactly at the listing price.
    bars[0].open = listing.basePrice;
    const entry = { token: { ...listing, chain: listing.chain || 'solana', mint: listing.mint, simulated: true }, bars, nextIndex: bars.length, listedAt, maxBars };
    this.listingSeries.set(listing.symbol, entry);
    return this.getListingTicker(listing.symbol);
  }

  advanceListing(symbol) {
    const entry = this.listingSeries.get(symbol);
    if (!entry) return null;
    const last = entry.bars[entry.bars.length - 1];
    const bar = buildBar(entry.token, last, entry.nextIndex, last.ts + this.barIntervalMs);
    entry.nextIndex += 1;
    entry.bars.push(bar);
    if (entry.bars.length > entry.maxBars) entry.bars.splice(0, entry.bars.length - entry.maxBars);
    return bar;
  }

  getListingEntry(symbol) {
    return this.listingSeries.get(symbol) ?? null;
  }

  getListingTicker(symbol) {
    const entry = this.listingSeries.get(symbol);
    if (!entry) return null;
    const base = this.tickerFor(entry);
    const listingPrice = entry.bars[0].open;
    const ageMinutes = Math.max(0, (Date.now() - entry.listedAt) / 60000);
    return {
      ...base,
      listingPrice,
      listedAt: entry.listedAt,
      ageMinutes,
      changeSinceListingPct: listingPrice > 0 ? (base.price / listingPrice - 1) * 100 : 0,
    };
  }

  getListingCandles(symbol, limit = 200) {
    const entry = this.listingSeries.get(symbol);
    if (!entry) return [];
    return entry.bars.slice(-limit);
  }

  getNow() {
    const first = this.series.values().next().value;
    return first ? first.bars[first.bars.length - 1].ts : Date.now();
  }

  tick() {
    if (!this.bootstrapped) this.bootstrap();
    this.advanceBars();
    this.recordTickPrices();
  }

  // Advance every bar series by one bar. Shared with the DEX Screener adapter,
  // which pins live prices between advancing and sampling the tick.
  advanceBars() {
    for (const entry of this.series.values()) {
      const last = entry.bars[entry.bars.length - 1];
      const bar = buildBar(entry.token, last, entry.nextIndex, last.ts + this.barIntervalMs);
      entry.nextIndex += 1;
      entry.bars.push(bar);
      if (entry.bars.length > this.maxBars) entry.bars.splice(0, entry.bars.length - this.maxBars);
    }
    for (const symbol of this.listingSeries.keys()) this.advanceListing(symbol);
  }

  // Append this tick's tradable price for every symbol. Runs AFTER the price
  // for the tick is settled (the DEX adapter re-pins live prices first), so the
  // gate measures the feed the engine would actually fill on.
  recordTickPrices() {
    for (const [symbol, price] of Object.entries(this.getPrices())) {
      if (!(price > 0)) continue;
      let list = this.tickHistory.get(symbol);
      if (!list) {
        list = [];
        this.tickHistory.set(symbol, list);
      }
      list.push(price);
      if (list.length > MAX_TICK_SAMPLES) list.splice(0, list.length - MAX_TICK_SAMPLES);
    }
  }

  // Feed-quality metric (4-tick range) for one symbol, or null when the
  // history is too short - fail-open.
  getFeedVolatility(symbol, ticks = 4) {
    return feedVolatility(this.tickHistory.get(symbol) ?? [], ticks);
  }

  getTokens() {
    return [...this.series.values()].map((e) => e.token);
  }

  getToken(symbol) {
    return this.series.get(symbol)?.token ?? this.listingSeries.get(symbol)?.token ?? null;
  }

  getCandles(symbol, limit = 300) {
    const entry = this.series.get(symbol) ?? this.listingSeries.get(symbol);
    if (!entry) return [];
    return entry.bars.slice(-limit);
  }

  getTickers() {
    const out = [];
    for (const entry of this.series.values()) {
      out.push(this.tickerFor(entry));
    }
    return out;
  }

  tickerFor(entry) {
    const { token, bars } = entry;
    const last = bars[bars.length - 1];
    const price = last.close;
    const back = (n) => bars[Math.max(0, bars.length - 1 - n)].close;
    const change1h = ((price / back(12)) - 1) * 100;
    const change24h = ((price / back(288)) - 1) * 100;
    const window = bars.slice(-288);
    let volume24h = 0;
    let high24h = -Infinity;
    let low24h = Infinity;
    for (const b of window) {
      volume24h += b.volume;
      if (b.high > high24h) high24h = b.high;
      if (b.low < low24h) low24h = b.low;
    }
    return {
      symbol: token.symbol,
      name: token.name,
      chain: token.chain,
      category: token.category,
      mint: token.mint,
      price,
      change1h,
      change24h,
      volume24h,
      liquidity: token.liquidity,
      marketCap: token.marketCap * (price / token.basePrice),
      high24h,
      low24h,
      ts: last.ts,
      dataSource: 'simulated',
    };
  }

  getTicker(symbol) {
    const entry = this.series.get(symbol) ?? this.listingSeries.get(symbol);
    return entry ? this.tickerFor(entry) : null;
  }

  getPrices() {
    const prices = {};
    for (const [symbol, entry] of this.series) prices[symbol] = entry.bars[entry.bars.length - 1].close;
    for (const [symbol, entry] of this.listingSeries) prices[symbol] = entry.bars[entry.bars.length - 1].close;
    return prices;
  }

  getMarketSummary() {
    const tickers = this.getTickers();
    let totalMarketCap = 0;
    let totalVolume24h = 0;
    let sumChange = 0;
    let up = 0;
    let topGainer = tickers[0];
    let topLoser = tickers[0];
    let solPrice = 0;
    for (const t of tickers) {
      totalMarketCap += t.marketCap;
      totalVolume24h += t.volume24h;
      sumChange += t.change24h;
      if (t.change24h > 0) up += 1;
      if (t.change24h > topGainer.change24h) topGainer = t;
      if (t.change24h < topLoser.change24h) topLoser = t;
      if (t.symbol === 'SOL') solPrice = t.price;
    }
    return {
      totalMarketCap,
      totalVolume24h,
      avgChange24h: sumChange / Math.max(1, tickers.length),
      breadthPct: (up / Math.max(1, tickers.length)) * 100,
      tokensTracked: tickers.length,
      solPrice,
      topGainer: { symbol: topGainer.symbol, change24h: topGainer.change24h, price: topGainer.price },
      topLoser: { symbol: topLoser.symbol, change24h: topLoser.change24h, price: topLoser.price },
      dataSource: 'simulated',
      ts: this.getNow(),
    };
  }
}
