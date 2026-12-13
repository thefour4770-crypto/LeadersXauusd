import fs from 'node:fs/promises';
import path from 'node:path';
import type { Candle, CandleDataset, FreshnessStatus, MarketQuote, Timeframe } from '../src/types/market.ts';

export const BTC_TIMEFRAME_SECONDS: Record<Timeframe, number> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '30m': 1800,
  '1H': 3600,
  '4H': 14400,
  '1D': 86400,
  '1W': 604800,
};

const COINBASE_GRANULARITY: Partial<Record<Timeframe, number>> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '1H': 3600,
  '1D': 86400,
};

const KRAKEN_INTERVAL: Record<Timeframe, number> = {
  '1m': 1,
  '5m': 5,
  '15m': 15,
  '30m': 30,
  '1H': 60,
  '4H': 240,
  '1D': 1440,
  '1W': 10080,
};

const BITSTAMP_STEP: Partial<Record<Timeframe, number>> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '30m': 1800,
  '1H': 3600,
  '4H': 14400,
  '1D': 86400,
};

const FETCH_TIMEOUT_MS = 9_000;
const QUOTE_FRESH_CACHE_MS = 1_500;
const QUOTE_STREAM_INTERVAL_MS = 1_500;
const MIN_BTC_PRICE = 1_000;
const MAX_BTC_PRICE = 2_000_000;
const SPOT_1M_RETENTION_MAX_BARS = 4_500;
const BTC_CANDLE_CACHE_TTL_MS: Record<Timeframe, number> = {
  '1m': 12_000,
  '5m': 20_000,
  '15m': 35_000,
  '30m': 45_000,
  '1H': 60_000,
  '4H': 90_000,
  '1D': 180_000,
  '1W': 300_000,
};
const BTC_DISK_CACHE_MAX_AGE_MS = 24 * 60 * 60_000;

const DATA_DIR = path.resolve(process.cwd(), 'data');
const BTC_CANDLE_CACHE_FILE = path.join(DATA_DIR, 'btc-candles-cache.json');
const BTC_LIVE_SPOT_1M_FILE = path.join(DATA_DIR, 'btc-live-spot-1m.json');

type BtcQuoteListener = (quote: MarketQuote) => void;

const btcQuoteListeners = new Set<BtcQuoteListener>();
let btcQuoteStreamTimer: NodeJS.Timeout | null = null;
let lastSuccessfulBtcQuote: MarketQuote | null = null;
let inFlightBtcQuotePromise: Promise<MarketQuote> | null = null;
let lastRecordedBtcSpotBarTimeSec = 0;

const btcCandleCache = new Map<Timeframe, { dataset: CandleDataset; cachedAt: number }>();
const inFlightBtcCandlePromises = new Map<Timeframe, Promise<CandleDataset>>();
let btcCandleDiskHydrated = false;
let btcDiskSaveTimer: NodeJS.Timeout | null = null;

let recordedBtcSpot1mMap = new Map<number, Candle>();
let recordedBtcSpot1mLoaded = false;
let btcSpot1mSaveTimer: NodeJS.Timeout | null = null;
let cachedCoinbaseOpen24h: { value: number; fetchedAt: number } | null = null;
let skipDiskPersistenceForTest = false;

const COINBASE_STATS_CACHE_MS = 300_000;

export function __resetBtcMarketDataCachesForTest(): void {
  skipDiskPersistenceForTest = true;
  btcCandleCache.clear();
  inFlightBtcCandlePromises.clear();
  lastSuccessfulBtcQuote = null;
  inFlightBtcQuotePromise = null;
  lastRecordedBtcSpotBarTimeSec = 0;
  btcCandleDiskHydrated = true;
  cachedCoinbaseOpen24h = null;
  if (btcDiskSaveTimer) {
    clearTimeout(btcDiskSaveTimer);
    btcDiskSaveTimer = null;
  }
  recordedBtcSpot1mMap.clear();
  recordedBtcSpot1mLoaded = true;
  if (btcSpot1mSaveTimer) {
    clearTimeout(btcSpot1mSaveTimer);
    btcSpot1mSaveTimer = null;
  }
}

async function fetchJsonWithTimeout(url: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; LeadersBtcusdBot/1.0)',
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function toFiniteNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const num = Number(val);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

function isSaneBtcPrice(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val >= MIN_BTC_PRICE && val <= MAX_BTC_PRICE;
}

function sanitizeCandles(candles: Candle[]): Candle[] {
  const byTime = new Map<number, Candle>();
  for (const c of candles) {
    if (
      !c ||
      !Number.isFinite(c.time) ||
      !isSaneBtcPrice(c.open) ||
      !isSaneBtcPrice(c.high) ||
      !isSaneBtcPrice(c.low) ||
      !isSaneBtcPrice(c.close)
    ) {
      continue;
    }
    const low = Math.min(c.low, c.open, c.close, c.high);
    const high = Math.max(c.high, c.open, c.close, c.low);
    const vol = Number.isFinite(c.volume) && c.volume >= 0 ? c.volume : 0;
    byTime.set(Math.floor(c.time), {
      time: Math.floor(c.time),
      open: Number(c.open.toFixed(2)),
      high: Number(high.toFixed(2)),
      low: Number(low.toFixed(2)),
      close: Number(c.close.toFixed(2)),
      volume: Number(vol.toFixed(6)),
    });
  }
  return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
}

function formatUtcDateKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function getPreviousUtcMidnightTsSec(nowMs = Date.now()): number {
  const d = new Date(nowMs);
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 1000);
}

async function fetchCoinbaseStatsOpen(): Promise<number | undefined> {
  const now = Date.now();
  if (cachedCoinbaseOpen24h && now - cachedCoinbaseOpen24h.fetchedAt < COINBASE_STATS_CACHE_MS) {
    return cachedCoinbaseOpen24h.value;
  }
  try {
    const raw = (await fetchJsonWithTimeout('https://api.exchange.coinbase.com/products/BTC-USD/stats', 6_000)) as {
      open?: unknown;
    };
    const open = toFiniteNumber(raw?.open);
    if (isSaneBtcPrice(open)) {
      const cleanOpen = Number(open.toFixed(2));
      cachedCoinbaseOpen24h = { value: cleanOpen, fetchedAt: now };
      return cleanOpen;
    }
    return cachedCoinbaseOpen24h?.value;
  } catch {
    return cachedCoinbaseOpen24h?.value;
  }
}

async function fetchCoinbaseQuote(): Promise<MarketQuote> {
  const [tickerRaw, open24h] = await Promise.all([
    fetchJsonWithTimeout('https://api.exchange.coinbase.com/products/BTC-USD/ticker', FETCH_TIMEOUT_MS),
    fetchCoinbaseStatsOpen(),
  ]);
  const ticker = tickerRaw as {
    bid?: unknown;
    ask?: unknown;
    price?: unknown;
    time?: unknown;
  };
  const rawBid = toFiniteNumber(ticker?.bid);
  const rawAsk = toFiniteNumber(ticker?.ask);
  const lastPrice = toFiniteNumber(ticker?.price);

  const bid = isSaneBtcPrice(rawBid) ? rawBid : isSaneBtcPrice(lastPrice) ? lastPrice : null;
  const ask = isSaneBtcPrice(rawAsk) ? rawAsk : isSaneBtcPrice(lastPrice) ? lastPrice : null;
  if (bid == null || ask == null || ask < bid * 0.99 || bid > ask * 1.01) {
    throw new Error('Coinbase BTC-USD ticker returned invalid BBO prices');
  }
  const cleanBid = Number(Math.min(bid, ask).toFixed(2));
  const cleanAsk = Number(Math.max(bid, ask).toFixed(2));
  const mid = Number(((cleanBid + cleanAsk) / 2).toFixed(2));
  const spread = Number((cleanAsk - cleanBid).toFixed(2));
  const parsedTime = typeof ticker?.time === 'string' ? Date.parse(ticker.time) : NaN;
  const nowMs = Date.now();
  const timestamp = Number.isFinite(parsedTime) && Math.abs(nowMs - parsedTime) < 60_000 ? parsedTime : nowMs;
  const previousClose = open24h ?? lastSuccessfulBtcQuote?.previousClose;
  const changeAbs = previousClose != null ? Number((mid - previousClose).toFixed(2)) : undefined;
  const changePct =
    previousClose != null && previousClose > 0
      ? Number(((changeAbs! / previousClose) * 100).toFixed(2))
      : undefined;

  return {
    symbol: 'BTC/USD',
    bid: cleanBid,
    ask: cleanAsk,
    mid,
    spread,
    timestamp,
    freshness: 'LIVE',
    source: 'Coinbase Exchange (BTC-USD Spot BBO)',
    previousClose,
    changeAbs,
    changePct,
  };
}

async function fetchKrakenQuote(): Promise<MarketQuote> {
  const json = (await fetchJsonWithTimeout('https://api.kraken.com/0/public/Ticker?pair=XBTUSD', FETCH_TIMEOUT_MS)) as {
    error?: unknown[];
    result?: Record<string, { b?: unknown[]; a?: unknown[]; c?: unknown[]; o?: unknown }>;
  };
  if (Array.isArray(json?.error) && json.error.length > 0) {
    throw new Error(`Kraken error: ${String(json.error[0])}`);
  }
  const pairData = json?.result ? Object.values(json.result)[0] : undefined;
  const rawBid = toFiniteNumber(pairData?.b?.[0]);
  const rawAsk = toFiniteNumber(pairData?.a?.[0]);
  const lastPrice = toFiniteNumber(pairData?.c?.[0]);
  const openPrice = toFiniteNumber(pairData?.o);

  const bid = isSaneBtcPrice(rawBid) ? rawBid : isSaneBtcPrice(lastPrice) ? lastPrice : null;
  const ask = isSaneBtcPrice(rawAsk) ? rawAsk : isSaneBtcPrice(lastPrice) ? lastPrice : null;
  if (bid == null || ask == null) {
    throw new Error('Kraken XBTUSD ticker returned invalid prices');
  }
  const cleanBid = Number(Math.min(bid, ask).toFixed(2));
  const cleanAsk = Number(Math.max(bid, ask).toFixed(2));
  const mid = Number(((cleanBid + cleanAsk) / 2).toFixed(2));
  const spread = Number((cleanAsk - cleanBid).toFixed(2));
  const previousClose = isSaneBtcPrice(openPrice) ? Number(openPrice.toFixed(2)) : lastSuccessfulBtcQuote?.previousClose;
  const changeAbs = previousClose != null ? Number((mid - previousClose).toFixed(2)) : undefined;
  const changePct =
    previousClose != null && previousClose > 0
      ? Number(((changeAbs! / previousClose) * 100).toFixed(2))
      : undefined;

  return {
    symbol: 'BTC/USD',
    bid: cleanBid,
    ask: cleanAsk,
    mid,
    spread,
    timestamp: Date.now(),
    freshness: 'LIVE',
    source: 'Kraken Spot (XBT/USD BBO)',
    previousClose,
    changeAbs,
    changePct,
  };
}

async function fetchBitstampQuote(): Promise<MarketQuote> {
  const json = (await fetchJsonWithTimeout('https://www.bitstamp.net/api/v2/ticker/btcusd/', FETCH_TIMEOUT_MS)) as {
    bid?: unknown;
    ask?: unknown;
    last?: unknown;
    open?: unknown;
    timestamp?: unknown;
  };
  const rawBid = toFiniteNumber(json?.bid);
  const rawAsk = toFiniteNumber(json?.ask);
  const lastPrice = toFiniteNumber(json?.last);
  const openPrice = toFiniteNumber(json?.open);

  const bid = isSaneBtcPrice(rawBid) ? rawBid : isSaneBtcPrice(lastPrice) ? lastPrice : null;
  const ask = isSaneBtcPrice(rawAsk) ? rawAsk : isSaneBtcPrice(lastPrice) ? lastPrice : null;
  if (bid == null || ask == null) {
    throw new Error('Bitstamp btcusd ticker returned invalid prices');
  }
  const cleanBid = Number(Math.min(bid, ask).toFixed(2));
  const cleanAsk = Number(Math.max(bid, ask).toFixed(2));
  const mid = Number(((cleanBid + cleanAsk) / 2).toFixed(2));
  const spread = Number((cleanAsk - cleanBid).toFixed(2));
  const rawTs = toFiniteNumber(json?.timestamp);
  const parsedTsMs = rawTs != null ? rawTs * 1000 : Date.now();
  const nowMs = Date.now();
  const timestamp = Math.abs(nowMs - parsedTsMs) < 60_000 ? parsedTsMs : nowMs;
  const previousClose = isSaneBtcPrice(openPrice) ? Number(openPrice.toFixed(2)) : lastSuccessfulBtcQuote?.previousClose;
  const changeAbs = previousClose != null ? Number((mid - previousClose).toFixed(2)) : undefined;
  const changePct =
    previousClose != null && previousClose > 0
      ? Number(((changeAbs! / previousClose) * 100).toFixed(2))
      : undefined;

  return {
    symbol: 'BTC/USD',
    bid: cleanBid,
    ask: cleanAsk,
    mid,
    spread,
    timestamp,
    freshness: 'LIVE',
    source: 'Bitstamp Spot (BTC/USD BBO)',
    previousClose,
    changeAbs,
    changePct,
  };
}

function normalizeRecordedBtcSpotMap(): Candle[] {
  return Array.from(recordedBtcSpot1mMap.values()).sort((a, b) => a.time - b.time);
}

async function ensureBtcSpot1mLoaded(): Promise<void> {
  if (skipDiskPersistenceForTest || recordedBtcSpot1mLoaded) return;
  recordedBtcSpot1mLoaded = true;
  try {
    const raw = await fs.readFile(BTC_LIVE_SPOT_1M_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Candle[];
    if (Array.isArray(parsed)) {
      for (const bar of sanitizeCandles(parsed)) {
        recordedBtcSpot1mMap.set(bar.time, bar);
      }
      if (recordedBtcSpot1mMap.size > SPOT_1M_RETENTION_MAX_BARS) {
        const trimmed = normalizeRecordedBtcSpotMap().slice(-SPOT_1M_RETENTION_MAX_BARS);
        recordedBtcSpot1mMap = new Map(trimmed.map((c) => [c.time, c]));
      }
    }
  } catch {
    // Missing initial file is normal on first boot
  }
}

function scheduleBtcSpot1mPersist(): void {
  if (skipDiskPersistenceForTest || btcSpot1mSaveTimer) return;
  btcSpot1mSaveTimer = setTimeout(async () => {
    btcSpot1mSaveTimer = null;
    try {
      await fs.mkdir(DATA_DIR, { recursive: true });
      const payload = normalizeRecordedBtcSpotMap().slice(-SPOT_1M_RETENTION_MAX_BARS);
      await fs.writeFile(BTC_LIVE_SPOT_1M_FILE, JSON.stringify(payload), 'utf8');
    } catch {
      // Ignore disk write issues on read-only environments
    }
  }, 5_000);
  btcSpot1mSaveTimer.unref?.();
}

function recordBtcLiveSpotQuoteBar(quote: MarketQuote): void {
  if (quote.freshness !== 'LIVE' || !isSaneBtcPrice(quote.mid)) return;
  const barTime = Math.floor(quote.timestamp / 60_000) * 60;
  lastRecordedBtcSpotBarTimeSec = Math.max(lastRecordedBtcSpotBarTimeSec, barTime);
  const price = Number(quote.mid.toFixed(2));
  const prev = recordedBtcSpot1mMap.get(barTime);
  if (!prev) {
    recordedBtcSpot1mMap.set(barTime, {
      time: barTime,
      open: price,
      high: price,
      low: price,
      close: price,
      volume: 1,
    });
  } else {
    recordedBtcSpot1mMap.set(barTime, {
      time: barTime,
      open: prev.open,
      high: Number(Math.max(prev.high, price).toFixed(2)),
      low: Number(Math.min(prev.low, price).toFixed(2)),
      close: price,
      volume: prev.volume + 1,
    });
  }

  if (recordedBtcSpot1mMap.size > SPOT_1M_RETENTION_MAX_BARS + 200) {
    const trimmed = normalizeRecordedBtcSpotMap().slice(-SPOT_1M_RETENTION_MAX_BARS);
    recordedBtcSpot1mMap = new Map(trimmed.map((c) => [c.time, c]));
  }
  scheduleBtcSpot1mPersist();
}

export async function getRecordedBtcSpot1mCandlesSince(startTimeSec: number): Promise<Candle[]> {
  await ensureBtcSpot1mLoaded();
  return normalizeRecordedBtcSpotMap().filter((c) => c.time >= startTimeSec);
}

function notifyBtcQuoteListeners(quote: MarketQuote): void {
  for (const listener of btcQuoteListeners) {
    try {
      listener(quote);
    } catch {
      // Ignore closed stream listener
    }
  }
}

export async function fetchLiveBtcUsdQuote(options?: { bypassFreshCache?: boolean }): Promise<MarketQuote> {
  await ensureBtcSpot1mLoaded();
  const now = Date.now();
  if (
    !options?.bypassFreshCache &&
    lastSuccessfulBtcQuote &&
    lastSuccessfulBtcQuote.freshness === 'LIVE' &&
    now - lastSuccessfulBtcQuote.timestamp < QUOTE_FRESH_CACHE_MS
  ) {
    return lastSuccessfulBtcQuote;
  }

  if (inFlightBtcQuotePromise) {
    return inFlightBtcQuotePromise;
  }

  inFlightBtcQuotePromise = (async () => {
    const fetchers = [fetchCoinbaseQuote, fetchKrakenQuote, fetchBitstampQuote];
    let lastError = 'All BTC/USD Spot BBO feeds failed';
    for (let i = 0; i < fetchers.length; i++) {
      const fetcher = fetchers[i];
      try {
        const quote = await fetcher();
        if (quote.mid <= 0 || quote.spread < 0 || quote.spread > quote.mid * 0.015) {
          lastError = `Rejected abnormal spread tick from ${quote.source} ($${quote.spread.toFixed(2)})`;
          continue;
        }
        if (
          i > 0 &&
          lastSuccessfulBtcQuote &&
          now - lastSuccessfulBtcQuote.timestamp < 30_000 &&
          lastSuccessfulBtcQuote.mid > 0
        ) {
          const jumpPct = Math.abs(quote.mid - lastSuccessfulBtcQuote.mid) / lastSuccessfulBtcQuote.mid;
          if (jumpPct > 0.0065) {
            lastError = `Rejected cross-exchange fallback spike from ${quote.source} (${(jumpPct * 100).toFixed(2)}% jump)`;
            continue;
          }
        }
        lastSuccessfulBtcQuote = quote;
        recordBtcLiveSpotQuoteBar(quote);
        notifyBtcQuoteListeners(quote);
        return quote;
      } catch (err) {
        lastError = err instanceof Error ? err.message : lastError;
      }
    }

    if (lastSuccessfulBtcQuote && now - lastSuccessfulBtcQuote.timestamp < 120_000) {
      const delayedQuote: MarketQuote = {
        ...lastSuccessfulBtcQuote,
        freshness: 'DELAYED',
      };
      return delayedQuote;
    }

    return {
      symbol: 'BTC/USD',
      bid: 0,
      ask: 0,
      mid: 0,
      spread: 0,
      timestamp: now,
      freshness: 'UNAVAILABLE',
      source: lastError,
    };
  })();

  try {
    return await inFlightBtcQuotePromise;
  } finally {
    inFlightBtcQuotePromise = null;
  }
}

export function subscribeBtcLiveQuotes(listener: BtcQuoteListener): () => void {
  btcQuoteListeners.add(listener);
  if (!btcQuoteStreamTimer) {
    btcQuoteStreamTimer = setInterval(() => {
      if (btcQuoteListeners.size === 0) return;
      void fetchLiveBtcUsdQuote({ bypassFreshCache: true });
    }, QUOTE_STREAM_INTERVAL_MS);
    btcQuoteStreamTimer.unref?.();
  }
  return () => {
    btcQuoteListeners.delete(listener);
    if (btcQuoteListeners.size === 0 && btcQuoteStreamTimer) {
      clearInterval(btcQuoteStreamTimer);
      btcQuoteStreamTimer = null;
    }
  };
}

function buildCandleDataset(
  timeframe: Timeframe,
  candleSource: string,
  candles: Candle[],
  freshnessOverride?: FreshnessStatus
): CandleDataset {
  const clean = sanitizeCandles(candles);
  const latest = clean[clean.length - 1];
  const tfSec = BTC_TIMEFRAME_SECONDS[timeframe];
  const latestTimestamp = latest ? (latest.time + tfSec) * 1000 : Date.now();
  const nonZeroCount = clean.filter((c) => c.volume > 0).length;
  const nonZeroVolumeRatio = clean.length > 0 ? Number((nonZeroCount / clean.length).toFixed(3)) : 0;
  const hasExchangeVolume = nonZeroVolumeRatio >= 0.4;

  const maxLiveAgeMs = Math.max(180_000, tfSec * 3 * 1000);
  const freshness: FreshnessStatus =
    freshnessOverride ??
    (clean.length >= 20 && Date.now() - latestTimestamp <= maxLiveAgeMs
      ? 'LIVE'
      : 'DELAYED');

  return {
    symbol: 'BTC/USD',
    candleSource,
    timeframe,
    candles: clean,
    latestTimestamp,
    freshness,
    hasExchangeVolume,
    nonZeroVolumeRatio,
    volumeNote: hasExchangeVolume
      ? `Exchange BTC/USD spot volume verified (${Math.round(nonZeroVolumeRatio * 100)}% active bars).`
      : 'Sparse exchange volume; tick-range proxy applied where needed.',
  };
}

async function fetchCoinbaseCandles(timeframe: Timeframe): Promise<CandleDataset> {
  const gran = COINBASE_GRANULARITY[timeframe];
  if (!gran) {
    throw new Error(`Coinbase does not natively support ${timeframe}`);
  }
  const url = `https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=${gran}`;
  const raw = (await fetchJsonWithTimeout(url, FETCH_TIMEOUT_MS)) as unknown;
  if (!Array.isArray(raw)) {
    throw new Error('Coinbase candles payload is not an array');
  }

  const parsed: Candle[] = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const t = toFiniteNumber(row[0]);
    const low = toFiniteNumber(row[1]);
    const high = toFiniteNumber(row[2]);
    const open = toFiniteNumber(row[3]);
    const close = toFiniteNumber(row[4]);
    const volume = toFiniteNumber(row[5]) ?? 0;
    if (t == null || low == null || high == null || open == null || close == null) continue;
    parsed.push({ time: t, open, high, low, close, volume });
  }

  const clean = sanitizeCandles(parsed);
  if (clean.length < 30) {
    throw new Error(`Coinbase returned only ${clean.length} ${timeframe} bars`);
  }
  return buildCandleDataset(timeframe, 'Coinbase Exchange Spot (BTC-USD)', clean);
}

async function fetchKrakenCandles(timeframe: Timeframe): Promise<CandleDataset> {
  const interval = KRAKEN_INTERVAL[timeframe];
  const url = `https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=${interval}`;
  const raw = (await fetchJsonWithTimeout(url, FETCH_TIMEOUT_MS)) as {
    error?: unknown[];
    result?: Record<string, unknown>;
  };
  if (Array.isArray(raw?.error) && raw.error.length > 0) {
    throw new Error(`Kraken OHLC error: ${String(raw.error[0])}`);
  }
  const seriesEntry = raw?.result
    ? Object.entries(raw.result).find(([key, val]) => key !== 'last' && Array.isArray(val))
    : undefined;
  const rows = Array.isArray(seriesEntry?.[1]) ? (seriesEntry[1] as unknown[]) : [];
  if (rows.length === 0) {
    throw new Error(`Kraken returned empty ${timeframe} candles`);
  }

  const parsed: Candle[] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 7) continue;
    const t = toFiniteNumber(row[0]);
    const open = toFiniteNumber(row[1]);
    const high = toFiniteNumber(row[2]);
    const low = toFiniteNumber(row[3]);
    const close = toFiniteNumber(row[4]);
    const volume = toFiniteNumber(row[6]) ?? 0;
    if (t == null || open == null || high == null || low == null || close == null) continue;
    parsed.push({ time: t, open, high, low, close, volume });
  }

  const clean = sanitizeCandles(parsed);
  if (clean.length < 30) {
    throw new Error(`Kraken returned only ${clean.length} ${timeframe} bars`);
  }
  return buildCandleDataset(timeframe, 'Kraken Spot (XBT/USD)', clean);
}

async function fetchBitstampCandles(timeframe: Timeframe): Promise<CandleDataset> {
  const step = BITSTAMP_STEP[timeframe];
  if (!step) {
    throw new Error(`Bitstamp does not natively support ${timeframe}`);
  }
  const url = `https://www.bitstamp.net/api/v2/ohlc/btcusd/?step=${step}&limit=300`;
  const raw = (await fetchJsonWithTimeout(url, FETCH_TIMEOUT_MS)) as {
    data?: { ohlc?: Array<Record<string, unknown>> };
  };
  const rows = raw?.data?.ohlc;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error(`Bitstamp returned empty ${timeframe} candles`);
  }

  const parsed: Candle[] = [];
  for (const row of rows) {
    const t = toFiniteNumber(row?.timestamp);
    const open = toFiniteNumber(row?.open);
    const high = toFiniteNumber(row?.high);
    const low = toFiniteNumber(row?.low);
    const close = toFiniteNumber(row?.close);
    const volume = toFiniteNumber(row?.volume) ?? 0;
    if (t == null || open == null || high == null || low == null || close == null) continue;
    parsed.push({ time: t, open, high, low, close, volume });
  }

  const clean = sanitizeCandles(parsed);
  if (clean.length < 30) {
    throw new Error(`Bitstamp returned only ${clean.length} ${timeframe} bars`);
  }
  return buildCandleDataset(timeframe, 'Bitstamp Spot (BTC/USD)', clean);
}

function aggregateDailyToWeeklyCandles(dailyCandles: Candle[]): Candle[] {
  const byWeek = new Map<number, Candle>();
  for (const bar of sanitizeCandles(dailyCandles)) {
    const d = new Date(bar.time * 1000);
    const day = d.getUTCDay(); // 0=Sun..6=Sat
    const diffToMon = (day + 6) % 7;
    const mondayMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diffToMon);
    const weekStartSec = Math.floor(mondayMs / 1000);
    const existing = byWeek.get(weekStartSec);
    if (!existing) {
      byWeek.set(weekStartSec, { ...bar, time: weekStartSec });
    } else {
      byWeek.set(weekStartSec, {
        time: weekStartSec,
        open: existing.open,
        high: Number(Math.max(existing.high, bar.high).toFixed(2)),
        low: Number(Math.min(existing.low, bar.low).toFixed(2)),
        close: bar.close,
        volume: Number((existing.volume + bar.volume).toFixed(6)),
      });
    }
  }
  return Array.from(byWeek.values()).sort((a, b) => a.time - b.time);
}

async function fetchWeeklyAggregatedFromCoinbase(): Promise<CandleDataset> {
  const daily = await fetchCoinbaseCandles('1D');
  const weekly = aggregateDailyToWeeklyCandles(daily.candles);
  if (weekly.length < 20) {
    throw new Error(`Insufficient weekly BTC bars aggregated from Coinbase (${weekly.length})`);
  }
  return buildCandleDataset('1W', 'Coinbase Exchange Spot (BTC-USD Weekly)', weekly);
}

function aggregate15mTo30mOr1HTo4H(base: Candle[], tf: '30m' | '4H', sourceName: string): CandleDataset {
  const bucketSec = BTC_TIMEFRAME_SECONDS[tf];
  const buckets = new Map<number, Candle>();
  for (const bar of sanitizeCandles(base)) {
    const bucket = Math.floor(bar.time / bucketSec) * bucketSec;
    const prev = buckets.get(bucket);
    if (!prev) {
      buckets.set(bucket, { ...bar, time: bucket });
    } else {
      buckets.set(bucket, {
        time: bucket,
        open: prev.open,
        high: Number(Math.max(prev.high, bar.high).toFixed(2)),
        low: Number(Math.min(prev.low, bar.low).toFixed(2)),
        close: bar.close,
        volume: Number((prev.volume + bar.volume).toFixed(6)),
      });
    }
  }
  const agg = Array.from(buckets.values()).sort((a, b) => a.time - b.time);
  if (agg.length < 30) {
    throw new Error(`Insufficient aggregated ${tf} BTC candles (${agg.length})`);
  }
  return buildCandleDataset(tf, sourceName, agg);
}

async function hydrateBtcDiskCacheOnce(): Promise<void> {
  if (skipDiskPersistenceForTest || btcCandleDiskHydrated) return;
  btcCandleDiskHydrated = true;
  try {
    const raw = await fs.readFile(BTC_CANDLE_CACHE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, { dataset: CandleDataset; cachedAt: number }>;
    if (!parsed || typeof parsed !== 'object') return;
    const now = Date.now();
    for (const [tfKey, entry] of Object.entries(parsed)) {
      const tfSec = BTC_TIMEFRAME_SECONDS[tfKey as Timeframe];
      if (!tfSec) continue;
      if (
        entry?.dataset &&
        Array.isArray(entry.dataset.candles) &&
        entry.dataset.candles.length >= 20 &&
        typeof entry.cachedAt === 'number' &&
        now - entry.cachedAt <= BTC_DISK_CACHE_MAX_AGE_MS
      ) {
        const isStaleDiskBar =
          now - entry.dataset.latestTimestamp > Math.max(180_000, tfSec * 3 * 1000);
        btcCandleCache.set(tfKey as Timeframe, {
          cachedAt: entry.cachedAt,
          dataset: isStaleDiskBar
            ? { ...entry.dataset, freshness: 'DELAYED' }
            : entry.dataset,
        });
      }
    }
  } catch {
    // Normal when cache doesn't exist yet
  }
}

function scheduleBtcCandleDiskSave(): void {
  if (skipDiskPersistenceForTest || btcDiskSaveTimer) return;
  btcDiskSaveTimer = setTimeout(async () => {
    btcDiskSaveTimer = null;
    try {
      await fs.mkdir(DATA_DIR, { recursive: true });
      const serializable: Record<string, { dataset: CandleDataset; cachedAt: number }> = {};
      for (const [tf, entry] of btcCandleCache.entries()) {
        serializable[tf] = {
          dataset: {
            ...entry.dataset,
            candles: entry.dataset.candles.slice(-300),
          },
          cachedAt: entry.cachedAt,
        };
      }
      await fs.writeFile(BTC_CANDLE_CACHE_FILE, JSON.stringify(serializable), 'utf8');
    } catch {
      // Ignore write failures
    }
  }, 3_000);
  btcDiskSaveTimer.unref?.();
}

function getCandleDatasetAgeSec(dataset: CandleDataset, nowSec = Math.floor(Date.now() / 1000)): number {
  const last = dataset.candles[dataset.candles.length - 1];
  if (!last) return Number.POSITIVE_INFINITY;
  const tfSec = BTC_TIMEFRAME_SECONDS[dataset.timeframe];
  return Math.max(0, nowSec - (last.time + tfSec));
}

function stitchRecordedSpot1mTail(dataset: CandleDataset, nowSec = Math.floor(Date.now() / 1000)): CandleDataset {
  if (dataset.timeframe !== '1m' || dataset.candles.length === 0) return dataset;
  const ageSec = getCandleDatasetAgeSec(dataset, nowSec);
  if (ageSec <= 90 || recordedBtcSpot1mMap.size === 0) return dataset;

  const lastExchangeBar = dataset.candles[dataset.candles.length - 1];
  const newerRecorded = normalizeRecordedBtcSpotMap().filter((bar) => bar.time > lastExchangeBar.time);
  if (newerRecorded.length === 0) return dataset;

  const stitched = [...dataset.candles];
  let prevTime = lastExchangeBar.time;
  for (const bar of newerRecorded) {
    // Only stitch contiguous recent BBO 1m bars within a 10-minute window (preserve original exchange bars)
    if (bar.time - prevTime > 600) break;
    stitched.push(bar);
    prevTime = bar.time;
  }

  if (stitched.length === dataset.candles.length) {
    return dataset;
  }
  return buildCandleDataset('1m', `${dataset.candleSource} + Live BBO Tail`, stitched);
}

export async function fetchBtcCandles(timeframe: Timeframe): Promise<CandleDataset> {
  await hydrateBtcDiskCacheOnce();
  await ensureBtcSpot1mLoaded();

  const tfSec = BTC_TIMEFRAME_SECONDS[timeframe];
  const maxCachedBarAgeMs = Math.max(180_000, tfSec * 2 * 1000);
  const cached = btcCandleCache.get(timeframe);
  const ttl = BTC_CANDLE_CACHE_TTL_MS[timeframe];
  if (
    cached &&
    Date.now() - cached.cachedAt <= ttl &&
    Date.now() - cached.dataset.latestTimestamp <= maxCachedBarAgeMs
  ) {
    return cached.dataset;
  }

  const existingPromise = inFlightBtcCandlePromises.get(timeframe);
  if (existingPromise) {
    return existingPromise;
  }

  const work: Promise<CandleDataset> = (async (): Promise<CandleDataset> => {
    const candidates: Array<() => Promise<CandleDataset>> = [];
    if (timeframe === '30m') {
      candidates.push(
        () => fetchKrakenCandles('30m'),
        () => fetchBitstampCandles('30m'),
        async () => {
          const base = await fetchCoinbaseCandles('15m');
          return aggregate15mTo30mOr1HTo4H(base.candles, '30m', 'Coinbase Exchange Spot (BTC-USD 30m)');
        }
      );
    } else if (timeframe === '4H') {
      candidates.push(
        () => fetchKrakenCandles('4H'),
        () => fetchBitstampCandles('4H'),
        async () => {
          const base = await fetchCoinbaseCandles('1H');
          return aggregate15mTo30mOr1HTo4H(base.candles, '4H', 'Coinbase Exchange Spot (BTC-USD 4H)');
        }
      );
    } else if (timeframe === '1W') {
      candidates.push(
        () => fetchKrakenCandles('1W'),
        () => fetchWeeklyAggregatedFromCoinbase()
      );
    } else {
      // Align 1m/5m/15m/1H OHLC candles with primary Coinbase Spot BBO (deeper volume, zero cross-exchange drift);
      // keep Kraken and Bitstamp as live fallbacks if Coinbase ever lags or fails.
      candidates.push(
        () => fetchCoinbaseCandles(timeframe),
        () => fetchKrakenCandles(timeframe),
        () => fetchBitstampCandles(timeframe)
      );
    }

    const maxAcceptableLagSec = timeframe === '1m' ? 120 : Math.max(150, tfSec * 2);
    let bestCandidate: { ds: CandleDataset; ageSec: number } | null = null;
    let lastErr: unknown;

    for (const loader of candidates) {
      try {
        const rawDs = await loader();
        const nowSec = Math.floor(Date.now() / 1000);
        const ds = timeframe === '1m' ? stitchRecordedSpot1mTail(rawDs, nowSec) : rawDs;
        const ageSec = getCandleDatasetAgeSec(ds, nowSec);

        if (!bestCandidate || ageSec < bestCandidate.ageSec) {
          bestCandidate = { ds, ageSec };
        }
        if (ageSec <= maxAcceptableLagSec) {
          break;
        }
      } catch (err) {
        lastErr = err;
      }
    }

    if (bestCandidate) {
      const ds = bestCandidate.ds;
      if (timeframe === '1m') {
        for (const bar of ds.candles.slice(-120)) {
          if (!recordedBtcSpot1mMap.has(bar.time)) {
            recordedBtcSpot1mMap.set(bar.time, bar);
          }
        }
        scheduleBtcSpot1mPersist();
      }
      btcCandleCache.set(timeframe, { dataset: ds, cachedAt: Date.now() });
      scheduleBtcCandleDiskSave();
      return ds;
    }

    if (cached && cached.dataset.candles.length >= 20) {
      return {
        ...cached.dataset,
        freshness: 'DELAYED',
      };
    }

    throw new Error(
      lastErr instanceof Error ? lastErr.message : `Unable to fetch live BTC/USD ${timeframe} candles`
    );
  })();

  inFlightBtcCandlePromises.set(timeframe, work);
  try {
    return await work;
  } finally {
    inFlightBtcCandlePromises.delete(timeframe);
  }
}

export function validateBtcCandleSeriesIntegrity(
  candles: Candle[],
  timeframe: Timeframe,
  nowSec = Math.floor(Date.now() / 1000),
  maxDelaySec = Math.max(240, BTC_TIMEFRAME_SECONDS[timeframe] * 3)
): {
  valid: boolean;
  ohlcErrors: string[];
  gapWarnings: string[];
  staleReason: string | null;
} {
  const ohlcErrors: string[] = [];
  const gapWarnings: string[] = [];
  let staleReason: string | null = null;

  if (!candles || candles.length === 0) {
    return {
      valid: false,
      ohlcErrors: [`${timeframe}: Empty candle dataset`],
      gapWarnings,
      staleReason: `${timeframe}: No candle bars returned`,
    };
  }

  let prevTime = 0;
  const tfSec = BTC_TIMEFRAME_SECONDS[timeframe];
  const recentWindowStart = Math.max(1, candles.length - 40);

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (
      !Number.isFinite(c.time) ||
      !isSaneBtcPrice(c.open) ||
      !isSaneBtcPrice(c.high) ||
      !isSaneBtcPrice(c.low) ||
      !isSaneBtcPrice(c.close)
    ) {
      ohlcErrors.push(`${timeframe}: Corrupted OHLC values at index ${i}`);
      break;
    }
    if (c.high < Math.max(c.open, c.close) || c.low > Math.min(c.open, c.close) || c.low > c.high) {
      ohlcErrors.push(`${timeframe}: Invalid high/low bounds at ${new Date(c.time * 1000).toISOString()}`);
      break;
    }
    if (c.time <= prevTime) {
      ohlcErrors.push(`${timeframe}: Non-monotonic timestamp sequence detected`);
      break;
    }
    if (i >= recentWindowStart && prevTime > 0 && c.time - prevTime > tfSec * 4) {
      const missedBars = Math.round((c.time - prevTime) / tfSec) - 1;
      gapWarnings.push(`${timeframe}: ${missedBars} missing bars near ${formatUtcDateKey(c.time * 1000)}`);
    }
    prevTime = c.time;
  }

  const latest = candles[candles.length - 1];
  const barCloseSec = latest.time + tfSec;
  const ageSec = Math.max(0, nowSec - barCloseSec);
  if (ageSec > maxDelaySec) {
    staleReason = `${timeframe} BTC/USD candle feed is stale by ${Math.round(ageSec / 60)}m (limit ${Math.round(
      maxDelaySec / 60
    )}m)`;
  }

  return {
    valid: ohlcErrors.length === 0 && staleReason == null,
    ohlcErrors,
    gapWarnings: gapWarnings.slice(-5),
    staleReason,
  };
}

export function getBtcUtcSessionInfo(nowMs = Date.now()): { utcMidnightSec: number } {
  return { utcMidnightSec: getPreviousUtcMidnightTsSec(nowMs) };
}
