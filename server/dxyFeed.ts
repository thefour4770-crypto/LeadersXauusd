import type { Candle, DxyConfirmationSnapshot } from '../src/types/market.ts';
import { emaArray } from './indicators.ts';

const DXY_URL = 'https://query1.finance.yahoo.com/v8/finance/chart/DX-Y.NYB?interval=15m&range=5d';
const DXY_CACHE_TTL_MS = 90_000;
const DXY_FETCH_TIMEOUT_MS = 5_000;
const DXY_MAX_STALE_MS = 35 * 60_000; // 35 minutes for 15m FX/index bars

// Strong opposing Dollar threshold: avoids blocking normal Gold trends during flat DXY chop
export const DXY_STRONG_MOVE_1H_PCT = 0.15;

let cachedDxy: { snapshot: DxyConfirmationSnapshot; fetchedAtMs: number } | null = null;
let inFlightDxy: Promise<DxyConfirmationSnapshot> | null = null;

export function evaluateDxySnapshotFromCandles(
  candles: Candle[],
  nowMs = Date.now(),
  source = 'Yahoo Finance DX-Y.NYB'
): DxyConfirmationSnapshot {
  const closed = candles
    .filter((c) => c && Number.isFinite(c.close) && c.close > 0 && Number.isFinite(c.time))
    .filter((c) => (c.time + 900) * 1000 <= nowMs + 60_000)
    .sort((a, b) => a.time - b.time);

  if (closed.length < 22) {
    return {
      available: false,
      price: null,
      trend: 'NEUTRAL',
      strongMove: false,
      change1hPct: null,
      ema9: null,
      ema21: null,
      asOfUtc: null,
      source,
      reason: 'DXY 15M history insufficient — DXY filter bypassed safely.',
    };
  }

  const latest = closed[closed.length - 1];
  const latestBarCloseMs = (latest.time + 900) * 1000;
  if (nowMs - latestBarCloseMs > DXY_MAX_STALE_MS) {
    return {
      available: false,
      price: Number(latest.close.toFixed(3)),
      trend: 'NEUTRAL',
      strongMove: false,
      change1hPct: null,
      ema9: null,
      ema21: null,
      asOfUtc: new Date(latestBarCloseMs).toISOString(),
      source,
      reason: 'DXY feed stale or market closed — DXY filter bypassed safely.',
    };
  }

  const closes = closed.map((c) => c.close);
  const ema9Series = emaArray(closes, 9);
  const ema21Series = emaArray(closes, 21);
  const ema9 = ema9Series[ema9Series.length - 1];
  const ema21 = ema21Series[ema21Series.length - 1];
  const ref4 = closed[Math.max(0, closed.length - 5)]; // ~1H prior close (4 x 15m bars)
  const change1hPct =
    ref4 && ref4.close > 0 ? Number((((latest.close - ref4.close) / ref4.close) * 100).toFixed(3)) : 0;

  let trend: DxyConfirmationSnapshot['trend'] = 'NEUTRAL';
  if (ema9 != null && ema21 != null) {
    if (ema9 > ema21 && latest.close >= ema21) trend = 'BULLISH';
    else if (ema9 < ema21 && latest.close <= ema21) trend = 'BEARISH';
  }

  const strongMove =
    (trend === 'BULLISH' && change1hPct >= DXY_STRONG_MOVE_1H_PCT) ||
    (trend === 'BEARISH' && change1hPct <= -DXY_STRONG_MOVE_1H_PCT);

  const sign = change1hPct >= 0 ? '+' : '';
  const reason = strongMove
    ? `DXY ${trend === 'BULLISH' ? 'surging' : 'plunging'} (${sign}${change1hPct.toFixed(2)}% 1H, ${latest.close.toFixed(2)}).`
    : `DXY ${trend.toLowerCase()} (${sign}${change1hPct.toFixed(2)}% 1H, ${latest.close.toFixed(2)}) — no extreme opposing USD surge.`;

  return {
    available: true,
    price: Number(latest.close.toFixed(3)),
    trend,
    strongMove,
    change1hPct,
    ema9: ema9 != null ? Number(ema9.toFixed(3)) : null,
    ema21: ema21 != null ? Number(ema21.toFixed(3)) : null,
    asOfUtc: new Date(latestBarCloseMs).toISOString(),
    source,
    reason,
  };
}

function unavailableSnapshot(reason: string): DxyConfirmationSnapshot {
  return {
    available: false,
    price: null,
    trend: 'NEUTRAL',
    strongMove: false,
    change1hPct: null,
    ema9: null,
    ema21: null,
    asOfUtc: null,
    source: 'Yahoo Finance DX-Y.NYB',
    reason,
  };
}

/**
 * Fetches live 15M DXY (US Dollar Index) confirmation for XAU/USD SURE mode.
 * Cached for 90s and degrades gracefully (non-blocking) if upstream is unavailable.
 */
export async function getLiveDxyConfirmation(nowMs = Date.now()): Promise<DxyConfirmationSnapshot> {
  if (cachedDxy && nowMs - cachedDxy.fetchedAtMs < DXY_CACHE_TTL_MS) {
    return cachedDxy.snapshot;
  }
  if (inFlightDxy) {
    return inFlightDxy;
  }

  inFlightDxy = (async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DXY_FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(DXY_URL, {
        headers: {
          'User-Agent': 'Mozilla/5.0',
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        return unavailableSnapshot(`DXY feed unavailable (HTTP ${res.status}) — filter bypassed safely.`);
      }
      const json = (await res.json()) as {
        chart?: {
          result?: Array<{
            timestamp?: number[];
            indicators?: {
              quote?: Array<{
                open?: Array<number | null>;
                high?: Array<number | null>;
                low?: Array<number | null>;
                close?: Array<number | null>;
                volume?: Array<number | null>;
              }>;
            };
          }>;
        };
      };
      const result = json.chart?.result?.[0];
      const timestamps = result?.timestamp ?? [];
      const quote = result?.indicators?.quote?.[0];
      if (!quote || timestamps.length === 0) {
        return unavailableSnapshot('DXY response empty — filter bypassed safely.');
      }
      const candles: Candle[] = [];
      for (let i = 0; i < timestamps.length; i++) {
        const ts = timestamps[i];
        const o = quote.open?.[i];
        const h = quote.high?.[i];
        const l = quote.low?.[i];
        const c = quote.close?.[i];
        if (
          typeof ts === 'number' &&
          Number.isFinite(ts) &&
          typeof o === 'number' &&
          typeof h === 'number' &&
          typeof l === 'number' &&
          typeof c === 'number' &&
          c > 0
        ) {
          candles.push({
            time: ts,
            open: o,
            high: h,
            low: l,
            close: c,
            volume: typeof quote.volume?.[i] === 'number' ? (quote.volume[i] as number) : 0,
          });
        }
      }
      const snapshot = evaluateDxySnapshotFromCandles(candles, nowMs);
      cachedDxy = { snapshot, fetchedAtMs: nowMs };
      return snapshot;
    } catch {
      return unavailableSnapshot('DXY fetch failed — filter bypassed safely.');
    } finally {
      clearTimeout(timeout);
      inFlightDxy = null;
    }
  })();

  return inFlightDxy;
}

export function __resetDxyCacheForTest(): void {
  cachedDxy = null;
  inFlightDxy = null;
}
