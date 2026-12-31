import crypto from 'node:crypto';
import {
  AUTO_PERFECT_TIMEFRAMES,
  createAutoPerfectIndicators,
} from '../src/constants/indicators.ts';
import type {
  Candle,
  MarketQuote,
  SureSignalCheckItem,
  SureSignalEntry,
  SureSignalScanStatus,
  SureSignalStatus,
} from '../src/types/market.ts';
import { fetchStrategyDatasets } from './analyzer.ts';
import {
  fetchLiveXauUsdQuote,
  fetchTradingViewSpotCandles,
  getRecordedSpot1mCandlesSince,
  subscribeLiveQuotes,
} from './marketData.ts';
import { evaluateCurrentNewsProtection } from './newsCalendar.ts';
import { isGoldMarketWeekendClosed } from '../src/utils/marketHours.ts';
import { getLiveDxyConfirmation } from './dxyFeed.ts';
import {
  computePartialTpPrice,
  evaluateSignalCandlesWithPartialTp,
  evaluateSignalTickWithPartialTp,
  evaluateStrictMultiTimeframeStrategy,
  getSureSessionLiquidityBlockReason,
  hasRecoveryCandleGap,
  mergeRecoveryCandlesWithGapBackfill,
} from './strategyEngine.ts';
import {
  computeSureHistoryStats,
  listSureSignals,
  saveSureSignal,
  updateSureSignal,
} from './sureSignalsStore.ts';
import { sendSureOutcomeWebPush, sendSureSignalWebPush } from './webPushStore.ts';

export const SURE_SCAN_INTERVAL_MS = 60_000;
const SCAN_SECOND_OFFSET_MS = 3_000; // Scan 3s past each UTC minute close
const POST_TP_COOLDOWN_MS = 240 * 60_000; // Wait 4h after TP/BE hit before same-direction re-entry to avoid chasing the same wave
const POST_SL_SAME_DIR_COOLDOWN_MS = 90 * 60_000; // Wait 90m after SL hit before same-direction re-entry to block back-to-back whipsaws
const POST_SL_ANY_COOLDOWN_MS = 15 * 60_000; // Wait 15m after any SL hit for whipsaw volatility to settle
const CONSECUTIVE_SL_COOLDOWN_MS = 90 * 60_000; // Pause 90m after 2 consecutive SL hits to avoid choppy whipsaw

export function getNextUtcMinuteScanMs(nowMs = Date.now()): number {
  const minuteFloor = Math.floor(nowMs / SURE_SCAN_INTERVAL_MS) * SURE_SCAN_INTERVAL_MS;
  const candidate = minuteFloor + SCAN_SECOND_OFFSET_MS;
  return candidate > nowMs + 1_000 ? candidate : candidate + SURE_SCAN_INTERVAL_MS;
}

export function isSureStatusStaleForMinute(
  status: Pick<SureSignalScanStatus, 'tradeLocked' | 'lastScannedAt'>,
  nowMs = Date.now()
): boolean {
  if (status.tradeLocked) return false;
  if (!status.lastScannedAt) return true;
  const lastMs = new Date(status.lastScannedAt).getTime();
  if (!Number.isFinite(lastMs)) return true;
  if (nowMs - lastMs >= 65_000) return true;
  const lastMinute = Math.floor(lastMs / SURE_SCAN_INTERVAL_MS);
  const nowMinute = Math.floor(nowMs / SURE_SCAN_INTERVAL_MS);
  const msIntoMinute = nowMs - nowMinute * SURE_SCAN_INTERVAL_MS;
  return nowMinute > lastMinute && msIntoMinute >= SCAN_SECOND_OFFSET_MS;
}

type SureSignalListener = (event: {
  type: 'sure_signal' | 'sure_status' | 'sure_outcome';
  status: SureSignalScanStatus;
  newSignal?: SureSignalEntry;
  closedSignal?: SureSignalEntry;
}) => void;

const listeners = new Set<SureSignalListener>();
let scannerTimer: NodeJS.Timeout | null = null;
let unavailableRetryTimer: NodeJS.Timeout | null = null;
let quoteUnsubscribe: (() => void) | null = null;
let inFlightScan: Promise<SureSignalScanStatus> | null = null;
let outcomeCheckPromise: Promise<boolean> | null = null;
let pendingOutcomeCheck: { price: number; nowMs: number } | null = null;
let pendingSlConfirmation: { signalId: string; firstAtMs: number } | null = null;

function scheduleFastRecoveryScan(delayMs = 20_000): void {
  if (unavailableRetryTimer !== null) return;
  unavailableRetryTimer = setTimeout(() => {
    unavailableRetryTimer = null;
    void runSureSignalScan();
  }, delayMs);
  unavailableRetryTimer.unref?.();
}

let latestStatus: SureSignalScanStatus = {
  scanning: false,
  tradeLocked: false,
  lastScannedAt: null,
  nextScanAt: null,
  scanIntervalMs: SURE_SCAN_INTERVAL_MS,
  monitoringMode: 'REALTIME_SPOT_BBO',
  marketState: 'NO_SURE_SIGNAL',
  latestPrice: null,
  latestConfidencePct: 0,
  latestScore: 0,
  latestSetupScore: 0,
  latestAdx: null,
  reason: 'SCANNING FOR HIGH-QUALITY SETUP',
  checks: [],
  activeSignal: null,
  history: [],
  stats: {
    totalSignals: 0,
    tpHits: 0,
    slHits: 0,
    ambiguousOutcomes: 0,
    activeSignals: 0,
    winRatePct: null,
    avgRiskReward: null,
    avgDurationMs: null,
    netPnlPoints: 0,
  },
};

export function subscribeSureSignalUpdates(listener: SureSignalListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function broadcast(
  type: 'sure_signal' | 'sure_status' | 'sure_outcome',
  payload?: { newSignal?: SureSignalEntry; closedSignal?: SureSignalEntry }
): void {
  for (const listener of listeners) {
    try {
      listener({
        type,
        status: latestStatus,
        newSignal: payload?.newSignal,
        closedSignal: payload?.closedSignal,
      });
    } catch {
      // Ignore closed client listener errors
    }
  }
}

function findActiveTrade(history: SureSignalEntry[]): SureSignalEntry | null {
  return history.find((item) => item.status === 'ACTIVE') ?? null;
}

function pickSpotlightSignal(history: SureSignalEntry[]): SureSignalEntry | null {
  const active = findActiveTrade(history);
  if (active) return active;
  return history[0] ?? null;
}

function formatOutcomeBanner(status: SureSignalStatus): string {
  if (status === 'TP_HIT') return 'TP HIT';
  if (status === 'SL_HIT') return 'SL HIT';
  if (status === 'AMBIGUOUS') return 'AMBIGUOUS';
  return 'ACTIVE';
}

const IS_TEST_ENV = Boolean(
  process.env.NODE_TEST_CONTEXT || process.argv.some((a) => a.includes('--test'))
);

export function resolveCandleClosedAtMs(
  candleTimeSec: number,
  createdAtIso: string,
  nowMs = Date.now(),
  barDurationSec = 60
): number {
  const createdMs = new Date(createdAtIso).getTime();
  const rawCloseMs = (candleTimeSec + barDurationSec) * 1000;
  const boundedLow = Number.isFinite(createdMs) ? Math.max(createdMs, rawCloseMs) : rawCloseMs;
  return Math.min(nowMs, boundedLow);
}

async function getRecoverySpot1mCandlesSince(
  startSec: number
): Promise<{ candles: Candle[]; durationByTime: Map<number, number> }> {
  const nowSec = Math.floor(Date.now() / 1000);
  const recorded = await getRecordedSpot1mCandlesSince(startSec).catch(() => [] as Candle[]);
  const tvDataset = IS_TEST_ENV
    ? null
    : await fetchTradingViewSpotCandles('1m', 300).catch(() => null);

  const fineByTime = new Map<number, Candle>();
  if (tvDataset && tvDataset.candles.length > 0) {
    for (const bar of tvDataset.candles) {
      if (bar.time >= startSec && bar.time + 60 <= nowSec) {
        fineByTime.set(bar.time, bar);
      }
    }
  }
  for (const bar of recorded) {
    if (bar.time >= startSec && bar.time + 60 <= nowSec) {
      fineByTime.set(bar.time, bar);
    }
  }

  const fine1m = Array.from(fineByTime.values()).sort((a, b) => a.time - b.time);

  // Backfill any leading, mid-window, or trailing >= 5m gap using strictly closed 5m and 15m Spot candles.
  let candles5m: Candle[] = [];
  let candles15m: Candle[] = [];
  if (!IS_TEST_ENV && hasRecoveryCandleGap(fine1m, startSec, nowSec)) {
    const [ds5m, ds15m] = await Promise.all([
      fetchTradingViewSpotCandles('5m', 500).catch(() => null),
      fetchTradingViewSpotCandles('15m', 500).catch(() => null),
    ]);
    candles5m = ds5m?.candles ?? [];
    candles15m = ds15m?.candles ?? [];
  }

  return mergeRecoveryCandlesWithGapBackfill({
    startSec,
    nowSec,
    fine1m,
    candles5m,
    candles15m,
  });
}

/**
 * Checks if any missed closed Spot candles occurred while server was offline/restarting
 * and settles the active trade accurately (TP_HIT, SL_HIT, or AMBIGUOUS).
 */
export async function reconcileMissedSpotCandlesForActiveTrade(): Promise<SureSignalEntry | null> {
  const history = await listSureSignals();
  const active = findActiveTrade(history);
  if (!active) return null;

  const createdMs = new Date(active.createdAt).getTime();
  const startSec = Number.isFinite(createdMs) ? Math.floor(createdMs / 1000) : Math.floor(Date.now() / 1000) - 3_600;
  const { candles: candlesSince, durationByTime } = await getRecoverySpot1mCandlesSince(startSec);
  if (candlesSince.length === 0) return null;

  const outcome = evaluateSignalCandlesWithPartialTp(active, candlesSince, durationByTime);

  if (!outcome) return null;

  if (outcome.type === 'PARTIAL_TP_ONLY') {
    const updated = await updateSureSignal(active.id, {
      partialTpPrice: outcome.partialTpPrice,
      partialTpHit: true,
      partialTpHitAt: outcome.partialTpHitAt,
      partialTpPnlPoints: outcome.partialTpPnlPoints,
      breakevenSlMoved: true,
      lastCheckedAt: outcome.partialTpHitAt,
      lastCheckedPrice: outcome.lastCheckedPrice,
    });
    if (updated) {
      pendingSlConfirmation = null;
      const nextHistory = await listSureSignals();
      latestStatus = {
        ...latestStatus,
        tradeLocked: true,
        latestPrice: outcome.lastCheckedPrice,
        reason: `50% PROFIT LOCKED @ 1.0R ($${outcome.partialTpPrice.toFixed(2)}, +${outcome.partialTpPnlPoints.toFixed(
          2
        )} pts) — SL moved to Breakeven $${active.tradeLevels.referencePrice.toFixed(2)}.`,
        activeSignal: updated,
        history: nextHistory,
        stats: computeSureHistoryStats(nextHistory),
      };
      broadcast('sure_status');
    }
    return updated;
  }

  const closedAtMs = resolveCandleClosedAtMs(
    outcome.candleTime,
    active.createdAt,
    Date.now(),
    durationByTime.get(outcome.candleTime) ?? 60
  );
  const closedAt = new Date(closedAtMs).toISOString();
  const durationMs = Number.isFinite(createdMs) ? Math.max(0, closedAtMs - createdMs) : 0;

  const updated = await updateSureSignal(active.id, {
    status: outcome.status,
    closedAt,
    closePrice: outcome.closePrice,
    pnlPoints: outcome.pnlPoints,
    durationMs,
    lastCheckedAt: closedAt,
    lastCheckedPrice: outcome.closePrice,
    ...(outcome.partialTpHit
      ? {
          partialTpHit: true,
          partialTpPrice: outcome.partialTpPrice ?? active.partialTpPrice,
          partialTpHitAt: outcome.partialTpHitAt ?? active.partialTpHitAt,
          partialTpPnlPoints: outcome.partialTpPnlPoints ?? active.partialTpPnlPoints,
          breakevenSlMoved: true,
        }
      : {}),
  });

  if (updated) {
    pendingSlConfirmation = null;
    const nextHistory = await listSureSignals();
    const partialNote = outcome.partialTpHit ? ' (50% booked @ 1.0R + BE)' : '';
    latestStatus = {
      ...latestStatus,
      tradeLocked: false,
      marketState: 'NO_SURE_SIGNAL',
      latestPrice: outcome.closePrice,
      reason: `${formatOutcomeBanner(outcome.status)}${partialNote} recorded on recovery for SURE ${
        updated.direction
      } at $${Number(outcome.closePrice).toFixed(2)}.`,
      activeSignal: updated,
      history: nextHistory,
      stats: computeSureHistoryStats(nextHistory),
    };
    broadcast('sure_outcome', { closedSignal: updated });
    void sendSureOutcomeWebPush(updated).catch(() => {});
  }

  return updated;
}

async function executeOutcomeCheckAtPrice(
  price: number,
  nowMs: number
): Promise<boolean> {
  if (!Number.isFinite(price) || price <= 0) return false;

  const history = await listSureSignals();
  const active = findActiveTrade(history);
  if (!active) {
    pendingSlConfirmation = null;
    return false;
  }

  const hit = evaluateSignalTickWithPartialTp(active, price, nowMs);
  if (!hit) {
    if (pendingSlConfirmation?.signalId === active.id) {
      pendingSlConfirmation = null;
    }
    return false;
  }

  if (hit.type === 'PARTIAL_TP_HIT') {
    pendingSlConfirmation = null;
    const updated = await updateSureSignal(active.id, hit.patch);
    if (!updated) return false;
    const nextHistory = await listSureSignals();
    latestStatus = {
      ...latestStatus,
      tradeLocked: true,
      latestPrice: hit.patch.lastCheckedPrice,
      reason: `50% PROFIT LOCKED @ 1.0R ($${hit.patch.partialTpPrice.toFixed(2)}, +${hit.patch.partialTpPnlPoints.toFixed(
        2
      )} pts) on SURE ${updated.direction} — SL moved to Breakeven ($${updated.tradeLevels.referencePrice.toFixed(2)}).`,
      activeSignal: updated,
      history: nextHistory,
      stats: computeSureHistoryStats(nextHistory),
    };
    broadcast('sure_status');
    return true;
  }

  // Require 2 consecutive live SL-breaching (or BE-SL-breaching) ticks within 15s to prevent single-tick outlier spikes
  if (hit.status === 'SL_HIT' || hit.isBreakevenStop) {
    const isConfirmedSecondTick =
      pendingSlConfirmation != null &&
      pendingSlConfirmation.signalId === active.id &&
      nowMs - pendingSlConfirmation.firstAtMs <= 15_000;
    if (!isConfirmedSecondTick) {
      pendingSlConfirmation = { signalId: active.id, firstAtMs: nowMs };
      return false;
    }
  }
  pendingSlConfirmation = null;

  const closedAt = new Date(nowMs).toISOString();
  const createdMs = new Date(active.createdAt).getTime();
  const durationMs = Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : 0;
  const updated = await updateSureSignal(active.id, {
    status: hit.status,
    closedAt,
    closePrice: hit.closePrice,
    pnlPoints: hit.pnlPoints,
    durationMs,
    lastCheckedAt: closedAt,
    lastCheckedPrice: hit.closePrice,
  });

  if (!updated) return false;

  const nextHistory = await listSureSignals();
  const outcomeText = hit.isBreakevenStop
    ? 'PARTIAL TP + BREAKEVEN EXIT'
    : active.partialTpHit
    ? 'FULL TP HIT (50% @ 1.0R + 50% @ TP)'
    : formatOutcomeBanner(hit.status);
  const pnlSign = hit.pnlPoints >= 0 ? '+' : '';

  latestStatus = {
    ...latestStatus,
    scanning: false,
    tradeLocked: false,
    nextScanAt: new Date(nowMs + 3_500).toISOString(),
    marketState: 'NO_SURE_SIGNAL',
    latestPrice: hit.closePrice,
    reason: `${outcomeText} on SURE ${updated.direction} at $${Number(hit.closePrice).toFixed(
      2
    )} (${pnlSign}${Number(hit.pnlPoints).toFixed(2)} pts). Scanner unlocked for next high-quality setup.`,
    activeSignal: updated,
    history: nextHistory,
    stats: computeSureHistoryStats(nextHistory),
  };

  broadcast('sure_outcome', { closedSignal: updated });
  void sendSureOutcomeWebPush(updated).catch(() => {});

  const timer = setTimeout(() => {
    void runSureSignalScan().catch(() => {});
  }, 3_500);
  timer.unref?.();

  return true;
}

function consumePendingOutcomeCheck(): { price: number; nowMs: number } | null {
  const next = pendingOutcomeCheck;
  pendingOutcomeCheck = null;
  return next;
}

export async function checkAndCloseActiveSignalAtPrice(
  price: number,
  nowMs = Date.now()
): Promise<boolean> {
  if (!Number.isFinite(price) || price <= 0) return false;
  if (outcomeCheckPromise) {
    pendingOutcomeCheck = { price, nowMs };
    return outcomeCheckPromise;
  }

  outcomeCheckPromise = (async () => {
    let closed = false;
    let currentPrice = price;
    let currentNowMs = nowMs;

    try {
      while (true) {
        pendingOutcomeCheck = null;
        const didClose = await executeOutcomeCheckAtPrice(currentPrice, currentNowMs);
        if (didClose) {
          closed = true;
          break;
        }
        const nextPending = consumePendingOutcomeCheck();
        if (!nextPending) break;
        currentPrice = nextPending.price;
        currentNowMs = nextPending.nowMs;
      }
      return closed;
    } finally {
      outcomeCheckPromise = null;
      pendingOutcomeCheck = null;
    }
  })();

  return outcomeCheckPromise;
}

export async function getSureSignalStatus(): Promise<SureSignalScanStatus> {
  const quote = IS_TEST_ENV ? null : await fetchLiveXauUsdQuote().catch(() => null);
  let history = await listSureSignals();
  let active = findActiveTrade(history);

  if (active && quote && quote.freshness !== 'UNAVAILABLE' && quote.mid > 0) {
    const closed = await checkAndCloseActiveSignalAtPrice(quote.mid).catch(() => false);
    if (closed) {
      history = await listSureSignals();
      active = findActiveTrade(history);
    }
  }

  const spotlight = pickSpotlightSignal(history);
  const newsProtection = IS_TEST_ENV
    ? null
    : await evaluateCurrentNewsProtection({ quote }).catch(() => null);

  const isNewsBlocked = newsProtection?.blocked === true;

  latestStatus = {
    ...latestStatus,
    scanning: isNewsBlocked ? false : latestStatus.scanning,
    tradeLocked: Boolean(active),
    marketState: isNewsBlocked
      ? newsProtection?.safeFallbackActive
        ? 'UNAVAILABLE'
        : 'NEWS_PAUSED'
      : active
      ? active.direction === 'BUY'
        ? 'SURE_BUY'
        : 'SURE_SELL'
      : latestStatus.marketState === 'SURE_BUY' ||
        latestStatus.marketState === 'SURE_SELL' ||
        latestStatus.marketState === 'NEWS_PAUSED'
      ? 'NO_SURE_SIGNAL'
      : latestStatus.marketState,
    latestPrice:
      quote && quote.freshness !== 'UNAVAILABLE' && quote.mid > 0
        ? quote.mid
        : latestStatus.latestPrice,
    reason: isNewsBlocked
      ? newsProtection?.safeFallbackActive
        ? `NEWS DATA UNVERIFIED — ${newsProtection.subtext}`
        : `HIGH IMPACT NEWS — TRADING PAUSED. Because High Impact News Coming (${newsProtection?.activeEvent?.title ?? 'USD Red Event'}).`
      : !active && latestStatus.reason.startsWith('HIGH IMPACT NEWS')
      ? 'High-impact news window cleared — resuming live XAU/USD SURE scanner.'
      : latestStatus.reason,
    history,
    stats: computeSureHistoryStats(history),
    activeSignal: isNewsBlocked ? null : spotlight,
    checks: isNewsBlocked ? [] : latestStatus.checks,
    strategyEvaluation: isNewsBlocked ? undefined : latestStatus.strategyEvaluation,
    newsProtection: newsProtection ?? latestStatus.newsProtection,
  };
  return latestStatus;
}

export async function handleSureSignalDeleted(deletedId: string): Promise<SureSignalScanStatus> {
  if (pendingSlConfirmation?.signalId === deletedId) {
    pendingSlConfirmation = null;
  }
  const wasActive = latestStatus.activeSignal?.id === deletedId;
  const status = await getSureSignalStatus();
  if (wasActive && !status.tradeLocked) {
    latestStatus = {
      ...latestStatus,
      reason: 'Active SURE trade cleared. SCANNING FOR HIGH-QUALITY SETUP',
    };
    broadcast('sure_status');
    const timer = setTimeout(() => {
      void runSureSignalScan().catch(() => {});
    }, 500);
    timer.unref?.();
  }
  return status;
}

const WEEKEND_IDLE_RESCAN_MS = 5 * 60_000;

export async function runSureSignalScan(options?: {
  forceRefresh?: boolean;
}): Promise<SureSignalScanStatus> {
  if (inFlightScan) {
    return inFlightScan;
  }

  inFlightScan = (async () => {
    const indicators = createAutoPerfectIndicators();
    const scanStartedMs = Date.now();
    const nextScanIso = new Date(getNextUtcMinuteScanMs(scanStartedMs)).toISOString();

    try {
      // Step 1: Settle any active trade on missed candles or latest quote before considering any new scan
      await reconcileMissedSpotCandlesForActiveTrade();

      const quote = await fetchLiveXauUsdQuote();
      if (quote.freshness !== 'UNAVAILABLE' && quote.mid > 0) {
        await checkAndCloseActiveSignalAtPrice(quote.mid);
      }

      const preHistory = await listSureSignals();
      const lockedTrade = findActiveTrade(preHistory);
      if (lockedTrade) {
        const lockedNewsProtection = await evaluateCurrentNewsProtection({ quote }).catch(() => null);
        const lockedNewsBlocked = lockedNewsProtection?.blocked === true;
        latestStatus = {
          ...latestStatus,
          scanning: false,
          tradeLocked: true,
          nextScanAt: null,
          monitoringMode: quote.freshness === 'LIVE' ? 'REALTIME_SPOT_BBO' : 'UNAVAILABLE',
          marketState: lockedNewsBlocked
            ? lockedNewsProtection?.safeFallbackActive
              ? 'UNAVAILABLE'
              : 'NEWS_PAUSED'
            : lockedTrade.direction === 'BUY'
            ? 'SURE_BUY'
            : 'SURE_SELL',
          latestPrice:
            quote.freshness !== 'UNAVAILABLE' && quote.mid > 0
              ? quote.mid
              : latestStatus.latestPrice ?? lockedTrade.spotPrice,
          latestConfidencePct: lockedTrade.confidencePct,
          latestScore: lockedTrade.combinedScore,
          latestSetupScore: lockedTrade.setupScore,
          latestAdx: lockedTrade.adxValue,
          reason: lockedNewsBlocked
            ? `HIGH IMPACT NEWS — TRADING PAUSED. Because High Impact News Coming (${lockedNewsProtection?.activeEvent?.title ?? 'USD High Impact Event'}).`
            : `Monitoring ACTIVE SURE ${lockedTrade.direction} (Entry $${lockedTrade.tradeLevels.referencePrice.toFixed(
                2
              )} · SL $${lockedTrade.tradeLevels.stopLoss.toFixed(
                2
              )} · TP $${lockedTrade.tradeLevels.takeProfit1.toFixed(
                2
              )}). New scan paused until SL or TP hits.`,
          checks: lockedNewsBlocked ? [] : lockedTrade.checks,
          activeSignal: lockedNewsBlocked ? null : lockedTrade,
          history: preHistory,
          stats: computeSureHistoryStats(preHistory),
          newsProtection: lockedNewsProtection ?? latestStatus.newsProtection,
        };
        broadcast('sure_status');
        return latestStatus;
      }

      const lastScanMs = latestStatus.lastScannedAt ? new Date(latestStatus.lastScannedAt).getTime() : 0;
      const weekendIdleCached =
        !options?.forceRefresh &&
        isGoldMarketWeekendClosed(scanStartedMs) &&
        quote.freshness !== 'LIVE' &&
        latestStatus.marketState === 'UNAVAILABLE' &&
        Number.isFinite(lastScanMs) &&
        scanStartedMs - lastScanMs < WEEKEND_IDLE_RESCAN_MS;

      if (weekendIdleCached) {
        const nextWeekendIso = new Date(lastScanMs + WEEKEND_IDLE_RESCAN_MS).toISOString();
        latestStatus = {
          ...latestStatus,
          scanning: false,
          tradeLocked: false,
          nextScanAt: nextWeekendIso,
          monitoringMode: 'UNAVAILABLE',
          latestPrice:
            quote.freshness !== 'UNAVAILABLE' && quote.mid > 0
              ? quote.mid
              : latestStatus.latestPrice,
          history: preHistory,
          stats: computeSureHistoryStats(preHistory),
        };
        return latestStatus;
      }

      latestStatus = { ...latestStatus, scanning: true, tradeLocked: false };

      const [datasets, existingHistory] = await Promise.all([
        fetchStrategyDatasets(),
        listSureSignals(),
      ]);

      // Centralized high-impact news protection check before directional SURE evaluation
      const newsProtection = await evaluateCurrentNewsProtection({
        quote,
        candles5m: datasets.tf5m.candles,
        candles1m: datasets.tf1m.candles,
        nowMs: scanStartedMs,
      });

      if (newsProtection.blocked) {
        latestStatus = {
          ...latestStatus,
          scanning: false,
          tradeLocked: false,
          lastScannedAt: new Date(scanStartedMs).toISOString(),
          nextScanAt: nextScanIso,
          scanIntervalMs: SURE_SCAN_INTERVAL_MS,
          monitoringMode:
            quote.freshness === 'LIVE'
              ? 'REALTIME_SPOT_BBO'
              : quote.freshness === 'DELAYED'
              ? 'DELAYED_POLL'
              : 'UNAVAILABLE',
          marketState: newsProtection.safeFallbackActive ? 'UNAVAILABLE' : 'NEWS_PAUSED',
          latestPrice:
            quote.freshness !== 'UNAVAILABLE' && quote.mid > 0
              ? quote.mid
              : latestStatus.latestPrice,
          latestConfidencePct: 0,
          latestScore: 0,
          latestSetupScore: 0,
          latestAdx: null,
          reason: newsProtection.safeFallbackActive
            ? `NEWS DATA UNVERIFIED — ${newsProtection.subtext}`
            : `HIGH IMPACT NEWS — TRADING PAUSED. Because High Impact News Coming (${newsProtection.activeEvent?.title ?? 'USD High Impact Event'}).`,
          checks: [],
          activeSignal: null,
          history: existingHistory,
          stats: computeSureHistoryStats(existingHistory),
          strategyEvaluation: undefined,
          newsProtection,
        };
        broadcast('sure_status');
        return latestStatus;
      }

      const dxyContext = IS_TEST_ENV ? null : await getLiveDxyConfirmation(scanStartedMs).catch(() => null);

      const { evaluation, tradeLevels } = evaluateStrictMultiTimeframeStrategy({
        datasets,
        quote,
        indicatorConfigs: indicators,
        mode: 'SURE',
        nowMs: scanStartedMs,
        dxyContext,
      });

      const checks: SureSignalCheckItem[] = evaluation.mandatoryGates.map((g) => ({
        label: g.label,
        passed: g.passed,
        detail: g.detail,
      }));

      const adxValue = evaluation.trend1H.adxValue;
      const monitoringMode: SureSignalScanStatus['monitoringMode'] = !evaluation.feedIntegrity.valid
        ? 'UNAVAILABLE'
        : quote.freshness === 'LIVE'
        ? 'REALTIME_SPOT_BBO'
        : 'DELAYED_POLL';

      let updatedHistory = existingHistory;
      let emittedNewSignal: SureSignalEntry | undefined;
      let cooldownBlockedReason: string | null = null;
      let spotlight = pickSpotlightSignal(existingHistory);

      if (
        (evaluation.action === 'BUY' || evaluation.action === 'SELL') &&
        tradeLevels &&
        evaluation.totalScore >= 78
      ) {
        const recentDecided = existingHistory.filter(
          (h) => h.status === 'TP_HIT' || h.status === 'SL_HIT'
        );
        const lastClosed = recentDecided[0] ?? null;
        const closedAtMs = lastClosed?.closedAt != null ? new Date(lastClosed.closedAt).getTime() : NaN;
        const closedAgeMs =
          Number.isFinite(closedAtMs) ? scanStartedMs - closedAtMs : Number.POSITIVE_INFINITY;
        const twoConsecutiveSl =
          recentDecided.length >= 2 &&
          recentDecided[0].status === 'SL_HIT' &&
          recentDecided[1].status === 'SL_HIT';

        const requiredCooldownMs = twoConsecutiveSl
          ? CONSECUTIVE_SL_COOLDOWN_MS
          : lastClosed?.status === 'SL_HIT'
          ? lastClosed.direction === evaluation.action
            ? POST_SL_SAME_DIR_COOLDOWN_MS
            : POST_SL_ANY_COOLDOWN_MS
          : lastClosed?.direction === evaluation.action
          ? POST_TP_COOLDOWN_MS
          : 0;

        const inPostCloseCooldown = lastClosed != null && closedAgeMs < requiredCooldownMs;

        if (inPostCloseCooldown) {
          const remainMin = Math.max(1, Math.ceil((requiredCooldownMs - closedAgeMs) / 60_000));
          cooldownBlockedReason =
            lastClosed?.status === 'SL_HIT'
              ? `Post-SL Capital Protection Active (${remainMin}m remaining cooldown after prior SL hit before next ${evaluation.action}).`
              : `Post-TP Cooldown Active (${remainMin}m wait before repeating ${evaluation.action}).`;
        } else {
          const newEntry: SureSignalEntry = {
            id: crypto.randomUUID(),
            createdAt: new Date(scanStartedMs).toISOString(),
            direction: evaluation.action,
            spotPrice: tradeLevels.referencePrice,
            confidencePct: evaluation.totalScore,
            combinedScore: Number(((evaluation.totalScore / 100) * (evaluation.action === 'BUY' ? 1 : -1)).toFixed(3)),
            setupScore: evaluation.totalScore,
            scoreCategory: evaluation.scoreCategory,
            adxValue: adxValue ?? 0,
            timeframes: [...AUTO_PERFECT_TIMEFRAMES],
            tradeLevels,
            riskRewardRatio: tradeLevels.rewardRiskRatio1,
            partialTpPrice: computePartialTpPrice(
              evaluation.action,
              tradeLevels.referencePrice,
              tradeLevels.stopLoss
            ),
            summary: `${evaluation.action} confirmed (${evaluation.totalScore}/100 · ${evaluation.scoreCategory}) across 1H Trend -> 15M BOS/CHoCH -> 5M Sweep/Retest -> 1M Closed Candle.`,
            checks,
            status: 'ACTIVE',
            lastCheckedAt: new Date(scanStartedMs).toISOString(),
            lastCheckedPrice: tradeLevels.referencePrice,
          };

          const saveResult = await saveSureSignal(newEntry);
          if (saveResult.saved) {
            updatedHistory = [saveResult.entry, ...existingHistory].slice(0, 200);
            spotlight = saveResult.entry;
            emittedNewSignal = saveResult.entry;
          } else {
            updatedHistory = await listSureSignals();
            spotlight = pickSpotlightSignal(updatedHistory);
          }
        }
      }

      const activeAfter = findActiveTrade(updatedHistory);
      const marketState: SureSignalScanStatus['marketState'] = !evaluation.feedIntegrity.valid
        ? 'UNAVAILABLE'
        : activeAfter
        ? activeAfter.direction === 'BUY'
          ? 'SURE_BUY'
          : 'SURE_SELL'
        : 'NO_SURE_SIGNAL';

      const sessionPauseReason = getSureSessionLiquidityBlockReason(scanStartedMs);
      const firstBlocker = evaluation.blockers[0] ?? 'Market data integrity check failed.';
      const reason = !evaluation.feedIntegrity.valid
        ? firstBlocker.startsWith('DATA UNAVAILABLE')
          ? firstBlocker
          : `DATA UNAVAILABLE — ${firstBlocker}`
        : emittedNewSignal
        ? `SURE ${emittedNewSignal.direction} ACTIVE (Score ${emittedNewSignal.setupScore}/100, R:R ${emittedNewSignal.riskRewardRatio}). Tracking live XAU/USD Spot until TP HIT or SL HIT.`
        : cooldownBlockedReason
        ? cooldownBlockedReason
        : sessionPauseReason
        ? `SESSION PAUSED — ${sessionPauseReason}`
        : `SCANNING FOR HIGH-QUALITY SETUP — ${evaluation.blockers[0] ?? `Score ${evaluation.totalScore}/100 (< 78/100 SURE minimum)`}`;

      const weekendClosedNow = isGoldMarketWeekendClosed(scanStartedMs) && quote.freshness !== 'LIVE';
      if (marketState === 'UNAVAILABLE' && !activeAfter && !weekendClosedNow) {
        scheduleFastRecoveryScan(20_000);
      }

      latestStatus = {
        scanning: false,
        tradeLocked: Boolean(activeAfter),
        lastScannedAt: new Date(scanStartedMs).toISOString(),
        nextScanAt: activeAfter
          ? null
          : weekendClosedNow
          ? new Date(scanStartedMs + WEEKEND_IDLE_RESCAN_MS).toISOString()
          : marketState === 'UNAVAILABLE'
          ? new Date(Date.now() + 20_000).toISOString()
          : nextScanIso,
        scanIntervalMs: SURE_SCAN_INTERVAL_MS,
        monitoringMode,
        marketState,
        latestPrice: quote.freshness !== 'UNAVAILABLE' && quote.mid > 0 ? quote.mid : latestStatus.latestPrice,
        latestConfidencePct: evaluation.totalScore,
        latestScore: Number((evaluation.totalScore / 100).toFixed(3)),
        latestSetupScore: evaluation.totalScore,
        latestAdx: adxValue,
        reason,
        checks,
        activeSignal: spotlight,
        history: updatedHistory,
        stats: computeSureHistoryStats(updatedHistory),
        feedIntegrity: evaluation.feedIntegrity,
        strategyEvaluation: {
          ...evaluation,
          newsProtection,
        },
        newsProtection,
      };

      broadcast(emittedNewSignal ? 'sure_signal' : 'sure_status', { newSignal: emittedNewSignal });
      if (emittedNewSignal) {
        void sendSureSignalWebPush(emittedNewSignal).catch(() => {});
      }
      return latestStatus;
    } catch (err) {
      const history = await listSureSignals().catch(() => []);
      const active = findActiveTrade(history);
      const weekendClosedNow = isGoldMarketWeekendClosed(scanStartedMs);
      if (!active && !weekendClosedNow) {
        scheduleFastRecoveryScan(20_000);
      }
      latestStatus = {
        ...latestStatus,
        scanning: false,
        tradeLocked: Boolean(active),
        lastScannedAt: new Date(scanStartedMs).toISOString(),
        nextScanAt: active
          ? null
          : new Date(Date.now() + (weekendClosedNow ? WEEKEND_IDLE_RESCAN_MS : 20_000)).toISOString(),
        monitoringMode: 'UNAVAILABLE',
        marketState: active
          ? active.direction === 'BUY'
            ? 'SURE_BUY'
            : 'SURE_SELL'
          : 'UNAVAILABLE',
        latestConfidencePct: active ? latestStatus.latestConfidencePct : 0,
        latestScore: active ? latestStatus.latestScore : 0,
        latestSetupScore: active ? latestStatus.latestSetupScore : 0,
        latestAdx: active ? latestStatus.latestAdx : null,
        reason:
          err instanceof Error
            ? `DATA UNAVAILABLE — ${err.message}`
            : 'DATA UNAVAILABLE — Awaiting live market feed.',
        checks: active ? latestStatus.checks : [],
        strategyEvaluation: active ? latestStatus.strategyEvaluation : undefined,
        activeSignal: pickSpotlightSignal(history),
        history,
        stats: computeSureHistoryStats(history),
      };
      broadcast('sure_status');
      return latestStatus;
    } finally {
      inFlightScan = null;
    }
  })();

  return inFlightScan;
}

export async function restoreActiveSureSignal(
  entry: SureSignalEntry
): Promise<SureSignalScanStatus> {
  if (
    !entry ||
    typeof entry.id !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(entry.id) ||
    entry.status !== 'ACTIVE' ||
    (entry.direction !== 'BUY' && entry.direction !== 'SELL') ||
    !entry.tradeLevels ||
    !Number.isFinite(entry.tradeLevels.referencePrice) ||
    !Number.isFinite(entry.tradeLevels.stopLoss) ||
    !Number.isFinite(entry.tradeLevels.takeProfit1)
  ) {
    throw new Error('Invalid active SURE signal payload');
  }

  const levelsValid =
    entry.direction === 'BUY'
      ? entry.tradeLevels.stopLoss < entry.tradeLevels.referencePrice &&
        entry.tradeLevels.takeProfit1 > entry.tradeLevels.referencePrice
      : entry.tradeLevels.stopLoss > entry.tradeLevels.referencePrice &&
        entry.tradeLevels.takeProfit1 < entry.tradeLevels.referencePrice;

  if (!levelsValid) {
    throw new Error('Invalid SL/TP levels for active SURE signal');
  }

  if (inFlightScan) {
    await inFlightScan.catch(() => null);
  }

  const existing = await listSureSignals();
  const alreadyKnown = existing.find((item) => item.id === entry.id);
  const currentActive = findActiveTrade(existing);

  if (!alreadyKnown && !currentActive) {
    await saveSureSignal({ ...entry, status: 'ACTIVE' });
    await reconcileMissedSpotCandlesForActiveTrade().catch(() => null);
    const quote = IS_TEST_ENV ? null : await fetchLiveXauUsdQuote().catch(() => null);
    if (quote && quote.freshness !== 'UNAVAILABLE' && quote.mid > 0) {
      await checkAndCloseActiveSignalAtPrice(quote.mid);
    }
  } else if (!alreadyKnown && currentActive) {
    // Another ACTIVE signal already holds the server's 1-active lock (e.g. after container restart).
    // Resolve this orphaned Firestore ACTIVE signal cleanly against Spot candles/quote or close as AMBIGUOUS
    // so two ACTIVE signals never coexist across history and Firestore.
    const rawStartSec = Math.floor(new Date(entry.createdAt).getTime() / 1000);
    const startSec = Number.isFinite(rawStartSec)
      ? rawStartSec
      : Math.floor(Date.now() / 1000) - 3_600;
    const { candles: candlesSince, durationByTime } = await getRecoverySpot1mCandlesSince(startSec);
    const candleOutcome =
      candlesSince.length > 0
        ? evaluateSignalCandlesWithPartialTp(entry, candlesSince, durationByTime)
        : null;
    const closedCandleOutcome = candleOutcome && candleOutcome.type === 'CLOSED' ? candleOutcome : null;
    const quote = IS_TEST_ENV ? null : await fetchLiveXauUsdQuote().catch(() => null);
    const validQuotePrice =
      quote && quote.freshness !== 'UNAVAILABLE' && quote.mid > 0 ? quote.mid : null;
    const tickEval =
      !closedCandleOutcome && validQuotePrice != null
        ? evaluateSignalTickWithPartialTp(entry, validQuotePrice)
        : null;
    const tickOutcome = tickEval && tickEval.type === 'CLOSED' ? tickEval : null;

    const nowMs = Date.now();
    const createdMs = new Date(entry.createdAt).getTime();
    const resolvedClosedMs = closedCandleOutcome
      ? resolveCandleClosedAtMs(
          closedCandleOutcome.candleTime,
          entry.createdAt,
          nowMs,
          durationByTime.get(closedCandleOutcome.candleTime) ?? 60
        )
      : nowMs;
    const closedAt = new Date(resolvedClosedMs).toISOString();
    const durationMs = Number.isFinite(createdMs) ? Math.max(0, resolvedClosedMs - createdMs) : 0;

    const finalizedEntry: SureSignalEntry = closedCandleOutcome
      ? {
          ...entry,
          status: closedCandleOutcome.status,
          closedAt,
          closePrice: closedCandleOutcome.closePrice,
          pnlPoints: closedCandleOutcome.pnlPoints,
          durationMs,
          lastCheckedAt: closedAt,
          lastCheckedPrice: closedCandleOutcome.closePrice,
          ...(closedCandleOutcome.partialTpHit
            ? {
                partialTpHit: true,
                partialTpPrice: closedCandleOutcome.partialTpPrice ?? entry.partialTpPrice,
                partialTpHitAt: closedCandleOutcome.partialTpHitAt ?? entry.partialTpHitAt,
                partialTpPnlPoints: closedCandleOutcome.partialTpPnlPoints ?? entry.partialTpPnlPoints,
                breakevenSlMoved: true,
              }
            : {}),
        }
      : tickOutcome
      ? {
          ...entry,
          status: tickOutcome.status,
          closedAt,
          closePrice: tickOutcome.closePrice,
          pnlPoints: tickOutcome.pnlPoints,
          durationMs,
          lastCheckedAt: closedAt,
          lastCheckedPrice: tickOutcome.closePrice,
        }
      : {
          ...entry,
          status: 'AMBIGUOUS',
          closedAt,
          closePrice: validQuotePrice ?? entry.lastCheckedPrice ?? entry.spotPrice,
          pnlPoints: 0,
          durationMs,
          lastCheckedAt: closedAt,
          lastCheckedPrice: validQuotePrice ?? entry.lastCheckedPrice ?? entry.spotPrice,
        };

    await saveSureSignal(finalizedEntry);
  }

  const status = await getSureSignalStatus();
  if (status.tradeLocked) {
    latestStatus = {
      ...status,
      nextScanAt: null,
    };
  }
  broadcast('sure_status');
  return latestStatus;
}

function handleLiveQuoteForSureLifecycle(quote: MarketQuote): void {
  if (quote.freshness === 'UNAVAILABLE' || !Number.isFinite(quote.mid) || quote.mid <= 0) {
    return;
  }
  latestStatus.latestPrice = quote.mid;
  latestStatus.monitoringMode = quote.freshness === 'LIVE' ? 'REALTIME_SPOT_BBO' : 'DELAYED_POLL';
  if (latestStatus.tradeLocked || latestStatus.activeSignal?.status === 'ACTIVE') {
    void checkAndCloseActiveSignalAtPrice(quote.mid).catch(() => {});
  }
}

function scheduleNextAlignedScan(): void {
  if (scannerTimer) return;
  const delayMs = Math.max(1_000, getNextUtcMinuteScanMs(Date.now()) - Date.now());
  scannerTimer = setTimeout(() => {
    scannerTimer = null;
    void runSureSignalScan()
      .catch(() => {})
      .finally(() => {
        scheduleNextAlignedScan();
      });
  }, delayMs);
  scannerTimer.unref?.();
}

export function startSureSignalBackgroundScanner(): void {
  if (!quoteUnsubscribe) {
    quoteUnsubscribe = subscribeLiveQuotes(handleLiveQuoteForSureLifecycle);
  }
  if (scannerTimer) return;

  void reconcileMissedSpotCandlesForActiveTrade()
    .catch(() => null)
    .then(() => getSureSignalStatus().catch(() => latestStatus))
    .finally(() => {
      const bootTimer = setTimeout(() => {
        void runSureSignalScan()
          .catch(() => {})
          .finally(() => {
            scheduleNextAlignedScan();
          });
      }, 3_000);
      bootTimer.unref?.();
    });
}
