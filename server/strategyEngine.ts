import type {
  Candle,
  CandleDataset,
  Confirmation1MSummary,
  DxyConfirmationSnapshot,
  FeedIntegrityReport,
  IndicatorResult,
  MarketQuote,
  ScoreBreakdownItem,
  SelectedIndicatorConfig,
  Setup5MSummary,
  SetupScoreCategory,
  SignalClassification,
  SignalGateCheck,
  StrictSignalAction,
  StrictStrategyEvaluation,
  Structure15MSummary,
  SureSignalEntry,
  SureSignalStatus,
  Timeframe,
  TradeLevelsAnalysis,
  Trend1HSummary,
} from '../src/types/market.ts';
import {
  atrArray,
  bollingerArrays,
  computeSupportResistance,
  dmiAdxSeries,
  emaArray,
  getEffectiveVolumes,
  lastNonNull,
  macdSeries,
  obvSeries,
  rsiArray,
  smaArray,
  supertrendSeries,
} from './indicators.ts';
import { TIMEFRAME_SECONDS, validateCandleSeriesIntegrity } from './marketData.ts';

export interface StrategyDatasetsInput {
  tf1H: CandleDataset;
  tf15m: CandleDataset;
  tf5m: CandleDataset;
  tf1m: CandleDataset;
  spot1mHistory?: Candle[];
}

export interface StrategyEvaluationOptions {
  datasets: StrategyDatasetsInput;
  quote: MarketQuote;
  indicatorConfigs?: SelectedIndicatorConfig[];
  mode: 'ANALYSIS' | 'SURE';
  nowMs?: number;
  maxSpotAgeMs?: number;
  maxFuturesLagSec?: number;
  maxSpotCandleLagSec?: number;
  maxSpreadUsd?: number;
  maxBasisDiffPct?: number;
  dxyContext?: DxyConfirmationSnapshot | null;
}

interface SwingPoint {
  index: number;
  time: number;
  price: number;
  type: 'HIGH' | 'LOW';
}

const DEFAULT_MAX_SPOT_AGE_MS = 120_000;
const DEFAULT_MAX_FUTURES_LAG_SEC = 1_500; // COMEX GC=F carries ~10m exchange delay; block if >25m stale
const DEFAULT_MAX_SPOT_CANDLE_LAG_SEC = 240; // Pure Spot 1m/5m bars must stay within 4 minutes
const DEFAULT_MAX_SPREAD_USD = 2.5;
const DEFAULT_MAX_BASIS_PCT = 1.5;

function getParam(
  configs: SelectedIndicatorConfig[] | undefined,
  id: SelectedIndicatorConfig['id'],
  key: string,
  fallback: number
): number {
  const cfg = configs?.find((c) => c.id === id);
  const val = cfg?.params?.[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

/**
 * Ensures unfinished / still-forming bars are never used for final signal confirmation.
 * Any candle whose closing timestamp (time + tfSeconds) exceeds nowSec is excluded.
 */
export function sliceClosedCandles(
  candles: Candle[],
  timeframe: Timeframe,
  nowSec = Math.floor(Date.now() / 1000)
): { closed: Candle[]; droppedUnfinished: boolean } {
  if (!candles || candles.length === 0) {
    return { closed: [], droppedUnfinished: false };
  }
  const tfSec = TIMEFRAME_SECONDS[timeframe];
  const closed = candles.filter((c) => c.time + tfSec <= nowSec);
  return {
    closed,
    droppedUnfinished: closed.length < candles.length,
  };
}

function detectSwings(candles: Candle[], leftRight = 3): SwingPoint[] {
  const swings: SwingPoint[] = [];
  if (candles.length < leftRight * 2 + 1) return swings;

  for (let i = leftRight; i < candles.length - leftRight; i++) {
    let isHigh = true;
    let isLow = true;
    for (let j = i - leftRight; j <= i + leftRight; j++) {
      if (j === i) continue;
      // Break equal-high/equal-low ties by preferring the rightmost bar of a flat pivot
      if (j < i ? candles[j].high > candles[i].high : candles[j].high >= candles[i].high) {
        isHigh = false;
      }
      if (j < i ? candles[j].low < candles[i].low : candles[j].low <= candles[i].low) {
        isLow = false;
      }
    }
    if (isHigh) {
      swings.push({ index: i, time: candles[i].time, price: candles[i].high, type: 'HIGH' });
    }
    if (isLow) {
      swings.push({ index: i, time: candles[i].time, price: candles[i].low, type: 'LOW' });
    }
  }
  return swings.sort((a, b) => a.index - b.index);
}

/**
 * Identifies genuine higher-timeframe (1H) macro support/resistance swing levels (leftRight=3)
 * that have NOT subsequently been swept/invalidated by a newer higher high or lower low.
 * Prevents minor 15M pullback wicks or already-broken 1H pauses from falsely blocking SURE breakouts.
 */
interface MajorWallLevel1H {
  price: number;
  ageBars: number;
  isRecentClimax: boolean;
}

function detectUnsweptMajorWalls1H(
  candles: Candle[],
  liveProbePrice?: number
): {
  highs: MajorWallLevel1H[];
  lows: MajorWallLevel1H[];
} {
  const win = candles.slice(-160);
  if (win.length < 15) return { highs: [], lows: [] };
  const pivots = detectSwings(win, 3);
  const highMap = new Map<number, MajorWallLevel1H>();
  const lowMap = new Map<number, MajorWallLevel1H>();
  for (const p of pivots) {
    const price = Number(p.price.toFixed(2));
    const ageBars = win.length - 1 - p.index;
    if (p.type === 'HIGH') {
      const swept = win.slice(p.index + 1).some((b) => b.high > p.price);
      if (!swept) highMap.set(price, { price, ageBars, isRecentClimax: false });
    } else {
      const swept = win.slice(p.index + 1).some((b) => b.low < p.price);
      if (!swept) lowMap.set(price, { price, ageBars, isRecentClimax: false });
    }
  }

  // Also capture fresh 24h closed 1H blow-off/climax highs/lows (without blocking normal trend wicks)
  const atr1H = getLatestAtrSafe(win, 14) ?? 10;
  const recent24 = win.slice(-24);
  if (recent24.length >= 4) {
    const lastClosed1H = recent24[recent24.length - 1];
    const hasLiveProbe = typeof liveProbePrice === 'number' && Number.isFinite(liveProbePrice) && liveProbePrice > 0;
    let maxIdx = 0;
    let minIdx = 0;
    for (let i = 1; i < recent24.length; i++) {
      if (recent24[i].high > recent24[maxIdx].high) maxIdx = i;
      if (recent24[i].low < recent24[minIdx].low) minIdx = i;
    }
    const peakBar = recent24[maxIdx];
    const peakRange = Math.max(0.01, peakBar.high - peakBar.low);
    const livePeakPullback = hasLiveProbe ? peakBar.high - liveProbePrice : 0;
    const closedPeakPullback = Math.max(
      peakBar.high - lastClosed1H.close,
      peakBar.high - peakBar.close
    );
    const peakUpperWick = peakBar.high - peakBar.close;
    const peakWickRatio = peakUpperWick / peakRange;
    const peakClimaxCandle =
      (peakRange >= atr1H * 1.35 && peakUpperWick >= atr1H * 0.75 && peakWickRatio >= 0.35) ||
      (peakRange >= atr1H * 0.95 && peakUpperWick >= atr1H * 0.55 && peakWickRatio >= 0.52);
    const peakRejected =
      (maxIdx <= recent24.length - 2 && closedPeakPullback >= atr1H * 1.45) ||
      (peakClimaxCandle && closedPeakPullback >= atr1H * 0.55) ||
      (hasLiveProbe &&
        livePeakPullback >= Math.max(8.0, atr1H * 1.1) &&
        closedPeakPullback >= Math.max(2.0, atr1H * 0.2));
    if (peakRejected) {
      const price = Number(peakBar.high.toFixed(2));
      const ageBars = recent24.length - 1 - maxIdx;
      const prev = highMap.get(price);
      highMap.set(price, {
        price,
        ageBars: prev ? Math.min(prev.ageBars, ageBars) : ageBars,
        isRecentClimax: Boolean(peakClimaxCandle),
      });
    }

    const troughBar = recent24[minIdx];
    const troughRange = Math.max(0.01, troughBar.high - troughBar.low);
    const liveTroughBounce = hasLiveProbe ? liveProbePrice - troughBar.low : 0;
    const closedTroughBounce = Math.max(
      lastClosed1H.close - troughBar.low,
      troughBar.close - troughBar.low
    );
    const troughLowerWick = troughBar.close - troughBar.low;
    const troughWickRatio = troughLowerWick / troughRange;
    const troughClimaxCandle =
      (troughRange >= atr1H * 1.35 && troughLowerWick >= atr1H * 0.75 && troughWickRatio >= 0.35) ||
      (troughRange >= atr1H * 0.95 && troughLowerWick >= atr1H * 0.55 && troughWickRatio >= 0.52);
    const troughRejected =
      (minIdx <= recent24.length - 2 && closedTroughBounce >= atr1H * 1.45) ||
      (troughClimaxCandle && closedTroughBounce >= atr1H * 0.55) ||
      (hasLiveProbe &&
        liveTroughBounce >= Math.max(8.0, atr1H * 1.1) &&
        closedTroughBounce >= Math.max(2.0, atr1H * 0.2));
    if (troughRejected) {
      const price = Number(troughBar.low.toFixed(2));
      const ageBars = recent24.length - 1 - minIdx;
      const prev = lowMap.get(price);
      lowMap.set(price, {
        price,
        ageBars: prev ? Math.min(prev.ageBars, ageBars) : ageBars,
        isRecentClimax: Boolean(troughClimaxCandle),
      });
    }
  }

  return {
    highs: Array.from(highMap.values()).sort((a, b) => a.price - b.price),
    lows: Array.from(lowMap.values()).sort((a, b) => b.price - a.price),
  };
}

function detectDemandSupplyZones(
  candles: Candle[],
  atr: number
): { demandZone: [number, number] | null; supplyZone: [number, number] | null } {
  if (candles.length < 10 || atr <= 0) {
    return { demandZone: null, supplyZone: null };
  }

  let demandZone: [number, number] | null = null;
  let supplyZone: [number, number] | null = null;
  const start = Math.max(2, candles.length - 50);

  for (let i = candles.length - 2; i >= start; i--) {
    const base = candles[i];
    const impulse = candles[i + 1];
    const baseBody = Math.abs(base.close - base.open);
    const impulseBody = impulse.close - impulse.open;

    if (!demandZone && impulseBody >= atr * 1.15 && impulse.close > base.high && baseBody <= atr * 1.1) {
      demandZone = [
        Number(Math.min(base.low, base.open, base.close).toFixed(2)),
        Number(Math.max(base.open, base.close).toFixed(2)),
      ];
    }
    if (!supplyZone && -impulseBody >= atr * 1.15 && impulse.close < base.low && baseBody <= atr * 1.1) {
      supplyZone = [
        Number(Math.min(base.open, base.close).toFixed(2)),
        Number(Math.max(base.high, base.open, base.close).toFixed(2)),
      ];
    }
    if (demandZone && supplyZone) break;
  }

  return { demandZone, supplyZone };
}

function detectMarketStructure15m(candles: Candle[]): {
  direction: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  bosDetected: 'BULLISH' | 'BEARISH' | 'NONE';
  chochDetected: 'BULLISH' | 'BEARISH' | 'NONE';
  lastSwingHigh: number | null;
  lastSwingLow: number | null;
} {
  const win = candles.slice(-120);
  let swings = detectSwings(win, 3);
  let highs = swings.filter((s) => s.type === 'HIGH');
  let lows = swings.filter((s) => s.type === 'LOW');
  if (highs.length < 2 || lows.length < 2) {
    swings = detectSwings(win, 2);
    highs = swings.filter((s) => s.type === 'HIGH');
    lows = swings.filter((s) => s.type === 'LOW');
  }

  const lastSwingHigh = highs.length > 0 ? highs[highs.length - 1].price : null;
  const prevSwingHigh = highs.length > 1 ? highs[highs.length - 2].price : null;
  const lastSwingLow = lows.length > 0 ? lows[lows.length - 1].price : null;
  const prevSwingLow = lows.length > 1 ? lows[lows.length - 2].price : null;

  if (win.length < 15 || lastSwingHigh == null || lastSwingLow == null) {
    return {
      direction: 'NEUTRAL',
      bosDetected: 'NONE',
      chochDetected: 'NONE',
      lastSwingHigh,
      lastSwingLow,
    };
  }

  const latestClose = win[win.length - 1].close;
  const recentCloses = win.slice(-4).map((c) => c.close);
  const ema9Arr = emaArray(win.map((c) => c.close), 9);
  const ema20Arr = emaArray(win.map((c) => c.close), 20);
  const ema50Arr = emaArray(win.map((c) => c.close), 50);
  const ema9Last = lastNonNull(ema9Arr).value;
  const ema20Last = lastNonNull(ema20Arr).value;
  const ema50Last = lastNonNull(ema50Arr).value;

  const higherHighs = prevSwingHigh != null && lastSwingHigh > prevSwingHigh;
  const higherLows = prevSwingLow != null && lastSwingLow > prevSwingLow;
  const lowerHighs = prevSwingHigh != null && lastSwingHigh < prevSwingHigh;
  const lowerLows = prevSwingLow != null && lastSwingLow < prevSwingLow;

  // Prior trend inference before latest swings
  const priorBearish = lowerHighs || (prevSwingLow != null && lastSwingLow < prevSwingLow);
  const priorBullish = higherLows || (prevSwingHigh != null && lastSwingHigh > prevSwingHigh);

  const last3 = win.slice(-3);
  const last4 = win.slice(-4);
  const higherLowSequence15m =
    last4.length === 4 &&
    last4[1].low > last4[0].low &&
    last4[2].low > last4[1].low &&
    last4[3].low > last4[2].low &&
    latestClose > last4[0].low;
  const lowerHighSequence15m =
    last4.length === 4 &&
    last4[1].high < last4[0].high &&
    last4[2].high < last4[1].high &&
    last4[3].high < last4[2].high &&
    latestClose < last4[0].high;

  const activeRebound =
    win.length >= 4 &&
    last3[2].close > last3[1].close &&
    last3[1].close > last3[0].close &&
    last3[2].low > last3[1].low &&
    (ema9Last == null || latestClose > ema9Last);
  const activeSelloff =
    win.length >= 4 &&
    last3[2].close < last3[1].close &&
    last3[1].close < last3[0].close &&
    last3[2].high < last3[1].high &&
    (ema9Last == null || latestClose < ema9Last);

  // Continuation structure trend on 15m
  const emaBearTrend =
    ema20Last != null &&
    ema50Last != null &&
    ema20Last < ema50Last &&
    latestClose < lastSwingHigh &&
    !activeRebound &&
    !higherLowSequence15m;
  const emaBullTrend =
    ema20Last != null &&
    ema50Last != null &&
    ema20Last > ema50Last &&
    latestClose > lastSwingLow &&
    !activeSelloff &&
    !lowerHighSequence15m;

  const swingSpan = Math.max(0.01, lastSwingHigh - lastSwingLow);
  const posInSwingRange = (latestClose - lastSwingLow) / swingSpan;

  // Recent structural break check across last 4 closed 15m candles (ignoring reclaimed traps & active HL/LH sequences)
  const brokeAboveSwingHigh =
    (recentCloses.some((c) => c > lastSwingHigh) && latestClose >= lastSwingHigh * 0.999) ||
    latestClose > lastSwingHigh ||
    (higherHighs && latestClose > lastSwingLow && posInSwingRange >= 0.55 && !activeSelloff && !lowerHighSequence15m);
  const brokeBelowSwingLow =
    (recentCloses.some((c) => c < lastSwingLow) && latestClose <= lastSwingLow * 1.001) ||
    latestClose < lastSwingLow ||
    (lowerLows && latestClose < lastSwingHigh && posInSwingRange <= 0.45 && !activeRebound && !higherLowSequence15m);

  let bosDetected: 'BULLISH' | 'BEARISH' | 'NONE' = 'NONE';
  let chochDetected: 'BULLISH' | 'BEARISH' | 'NONE' = 'NONE';

  if (brokeAboveSwingHigh && (higherLows || higherHighs) && latestClose > lastSwingLow) {
    bosDetected = 'BULLISH';
  } else if (brokeBelowSwingLow && (lowerHighs || lowerLows) && latestClose < lastSwingHigh) {
    bosDetected = 'BEARISH';
  }

  // CHoCH only fires when no opposing BOS is active AND latest close still holds the break (not an already-reclaimed sweep)
  if (bosDetected === 'NONE' && brokeAboveSwingHigh && priorBearish && latestClose >= lastSwingHigh * 0.999) {
    chochDetected = 'BULLISH';
  } else if (bosDetected === 'NONE' && brokeBelowSwingLow && priorBullish && latestClose <= lastSwingLow * 1.001) {
    chochDetected = 'BEARISH';
  }

  // Continuation structure: e.g., EMA20 > EMA50 holding above lastSwingLow in upper range (or vice versa)
  if (
    bosDetected === 'NONE' &&
    (higherHighs || higherLows || posInSwingRange >= 0.55) &&
    latestClose > lastSwingLow &&
    emaBullTrend
  ) {
    bosDetected = 'BULLISH';
    if (chochDetected === 'BEARISH') chochDetected = 'NONE';
  } else if (
    bosDetected === 'NONE' &&
    (lowerHighs || lowerLows || posInSwingRange <= 0.45) &&
    latestClose < lastSwingHigh &&
    emaBearTrend
  ) {
    bosDetected = 'BEARISH';
    if (chochDetected === 'BULLISH') chochDetected = 'NONE';
  }

  // Immediate 4-bar higher-low/lower-high counter-trend CHoCH (catches V-reversals before leftRight=3 pivots lag 45m)
  const recentBullReversal15m =
    higherLowSequence15m &&
    last4[3].close > last4[2].close &&
    last4[2].close > last4[1].close &&
    (ema9Last == null || latestClose > ema9Last) &&
    latestClose > Math.max(last4[0].high, last4[1].high, last4[2].high);
  const recentBearReversal15m =
    lowerHighSequence15m &&
    last4[3].close < last4[2].close &&
    last4[2].close < last4[1].close &&
    (ema9Last == null || latestClose < ema9Last) &&
    latestClose < Math.min(last4[0].low, last4[1].low, last4[2].low);

  if (recentBullReversal15m && bosDetected !== 'BULLISH') {
    if (bosDetected === 'BEARISH') bosDetected = 'NONE';
    chochDetected = 'BULLISH';
  } else if (recentBearReversal15m && bosDetected !== 'BEARISH') {
    if (bosDetected === 'BULLISH') bosDetected = 'NONE';
    chochDetected = 'BEARISH';
  }

  let direction: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = 'NEUTRAL';
  if (bosDetected === 'BULLISH' || chochDetected === 'BULLISH') {
    direction = 'BULLISH';
  } else if (bosDetected === 'BEARISH' || chochDetected === 'BEARISH') {
    direction = 'BEARISH';
  } else if (higherHighs && higherLows && latestClose > lastSwingLow && !lowerHighSequence15m) {
    direction = 'BULLISH';
  } else if (lowerHighs && lowerLows && latestClose < lastSwingHigh && !higherLowSequence15m) {
    direction = 'BEARISH';
  } else if (emaBullTrend && (higherHighs || higherLows)) {
    direction = 'BULLISH';
  } else if (emaBearTrend && (lowerHighs || lowerLows)) {
    direction = 'BEARISH';
  }

  return {
    direction,
    bosDetected,
    chochDetected,
    lastSwingHigh: Number(lastSwingHigh.toFixed(2)),
    lastSwingLow: Number(lastSwingLow.toFixed(2)),
  };
}

function detectSweepAndRetest5m(
  candles: Candle[],
  expectedDirection: 'BULLISH' | 'BEARISH' | 'NEUTRAL',
  atr: number,
  nearestSupport: number | null,
  nearestResistance: number | null,
  demandZone: [number, number] | null,
  supplyZone: [number, number] | null
): {
  liquiditySweep: 'BULLISH_SWEEP' | 'BEARISH_SWEEP' | 'NONE';
  retestConfirmed: boolean;
  sweepLevel: number | null;
} {
  if (candles.length < 25 || atr <= 0) {
    return { liquiditySweep: 'NONE', retestConfirmed: false, sweepLevel: null };
  }

  const recentWindow = candles.slice(-12);
  const referenceWindow = candles.slice(-42, -12);
  if (referenceWindow.length < 10) {
    return { liquiditySweep: 'NONE', retestConfirmed: false, sweepLevel: null };
  }

  const refSwings = detectSwings(candles.slice(-50, -6), 2);
  const refSwingLows = refSwings.filter((s) => s.type === 'LOW').map((s) => s.price);
  const refSwingHighs = refSwings.filter((s) => s.type === 'HIGH').map((s) => s.price);

  const priorLow =
    refSwingLows.length > 0
      ? refSwingLows[refSwingLows.length - 1]
      : Math.min(...referenceWindow.map((c) => c.low));
  const priorHigh =
    refSwingHighs.length > 0
      ? refSwingHighs[refSwingHighs.length - 1]
      : Math.max(...referenceWindow.map((c) => c.high));

  const latest = candles[candles.length - 1];
  const ema9 = lastNonNull(emaArray(candles.map((c) => c.close), 9)).value;
  const ema21 = lastNonNull(emaArray(candles.map((c) => c.close), 21)).value;

  let bullishSweep = false;
  let bearishSweep = false;
  let bullSweepIdx = -1;
  let bearSweepIdx = -1;
  let bullSweepLow: number | null = null;
  let bearSweepHigh: number | null = null;

  for (let i = 0; i < recentWindow.length; i++) {
    const c = recentWindow[i];
    const nextClose = i + 1 < recentWindow.length ? recentWindow[i + 1].close : c.close;
    const lowerWick = Math.min(c.open, c.close) - c.low;
    const upperWick = c.high - Math.max(c.open, c.close);

    // Swept below local prior swing low (or nearby support/demand edge) and closed/reclaimed back above it
    const supportCandidates = Array.from(
      new Set(
        [
          priorLow,
          refSwingLows.length > 1 ? refSwingLows[refSwingLows.length - 2] : undefined,
          nearestSupport,
          demandZone?.[0],
        ].filter((v): v is number => v != null)
      )
    );
    for (const supportRef of supportCandidates) {
      if (
        c.low < supportRef - atr * 0.02 &&
        (c.close > supportRef || (c.close >= supportRef - atr * 0.25 && nextClose > supportRef)) &&
        lowerWick >= atr * 0.12
      ) {
        bullishSweep = true;
        bullSweepIdx = i;
        bullSweepLow = bullSweepLow == null ? c.low : Math.min(bullSweepLow, c.low);
        break;
      }
    }

    // Swept above local prior swing high (or nearby resistance/supply edge) and closed/reclaimed back below it
    const resistanceCandidates = Array.from(
      new Set(
        [
          priorHigh,
          refSwingHighs.length > 1 ? refSwingHighs[refSwingHighs.length - 2] : undefined,
          nearestResistance,
          supplyZone?.[1],
        ].filter((v): v is number => v != null)
      )
    );
    for (const resRef of resistanceCandidates) {
      if (
        c.high > resRef + atr * 0.02 &&
        (c.close < resRef || (c.close <= resRef + atr * 0.25 && nextClose < resRef)) &&
        upperWick >= atr * 0.12
      ) {
        bearishSweep = true;
        bearSweepIdx = i;
        bearSweepHigh = bearSweepHigh == null ? c.high : Math.max(bearSweepHigh, c.high);
        break;
      }
    }
  }

  let liquiditySweep: 'BULLISH_SWEEP' | 'BEARISH_SWEEP' | 'NONE' = 'NONE';
  let sweepLevel: number | null = null;
  let sweepBarIdx = -1;

  if (expectedDirection === 'BULLISH' && bullishSweep) {
    liquiditySweep = 'BULLISH_SWEEP';
    sweepLevel = bullSweepLow;
    sweepBarIdx = bullSweepIdx;
  } else if (expectedDirection === 'BEARISH' && bearishSweep) {
    liquiditySweep = 'BEARISH_SWEEP';
    sweepLevel = bearSweepHigh;
    sweepBarIdx = bearSweepIdx;
  } else if (expectedDirection === 'NEUTRAL') {
    if (bullishSweep && !bearishSweep) {
      liquiditySweep = 'BULLISH_SWEEP';
      sweepLevel = bullSweepLow;
      sweepBarIdx = bullSweepIdx;
    } else if (bearishSweep && !bullishSweep) {
      liquiditySweep = 'BEARISH_SWEEP';
      sweepLevel = bearSweepHigh;
      sweepBarIdx = bearSweepIdx;
    }
  }

  // Retest confirmation:
  // A recent bar (last 5 bars, not stale) tested demand/support/EMA9-21 without breaking it,
  // and latest close stays near value (not already overextended far from EMA21).
  let retestConfirmed = false;
  const tolerance = atr * 0.4;
  const pullbackBars = recentWindow.slice(Math.max(0, recentWindow.length - 8));

  if (expectedDirection === 'BULLISH' || liquiditySweep === 'BULLISH_SWEEP') {
    const testedDemand =
      demandZone != null &&
      pullbackBars.some((b) => b.low <= demandZone[1] + tolerance && b.close >= demandZone[0] - tolerance * 0.25);
    const testedSupport =
      nearestSupport != null &&
      pullbackBars.some((b) => b.low <= nearestSupport + tolerance && b.close >= nearestSupport - tolerance * 0.2);
    const testedEma =
      ema9 != null &&
      ema21 != null &&
      pullbackBars.some((b) => b.low <= Math.max(ema9, ema21) + tolerance * 0.45) &&
      latest.close >= ema21;

    const notOverextended = ema21 == null || latest.close - ema21 <= atr * 1.75;

    retestConfirmed =
      (testedDemand || testedSupport || testedEma) &&
      latest.close >= latest.open - atr * 0.15 &&
      notOverextended &&
      (sweepBarIdx === -1 || sweepBarIdx < recentWindow.length);
  } else if (expectedDirection === 'BEARISH' || liquiditySweep === 'BEARISH_SWEEP') {
    const testedSupply =
      supplyZone != null &&
      pullbackBars.some((b) => b.high >= supplyZone[0] - tolerance && b.close <= supplyZone[1] + tolerance * 0.25);
    const testedResistance =
      nearestResistance != null &&
      pullbackBars.some((b) => b.high >= nearestResistance - tolerance && b.close <= nearestResistance + tolerance * 0.2);
    const testedEma =
      ema9 != null &&
      ema21 != null &&
      pullbackBars.some((b) => b.high >= Math.min(ema9, ema21) - tolerance * 0.45) &&
      latest.close <= ema21;

    const notOverextended = ema21 == null || ema21 - latest.close <= atr * 1.75;

    retestConfirmed =
      (testedSupply || testedResistance || testedEma) &&
      latest.close <= latest.open + atr * 0.15 &&
      notOverextended &&
      (sweepBarIdx === -1 || sweepBarIdx < recentWindow.length);
  }

  return { liquiditySweep, retestConfirmed, sweepLevel };
}

function validateFeedIntegrity(params: {
  datasets: StrategyDatasetsInput;
  closedSets: Record<'tf1H' | 'tf15m' | 'tf5m' | 'tf1m', Candle[]>;
  quote: MarketQuote;
  nowMs: number;
  maxSpotAgeMs: number;
  maxFuturesLagSec: number;
  maxSpotCandleLagSec: number;
  maxSpreadUsd: number;
  maxBasisDiffPct: number;
}): FeedIntegrityReport {
  const {
    datasets,
    closedSets,
    quote,
    nowMs,
    maxSpotAgeMs,
    maxFuturesLagSec,
    maxSpotCandleLagSec,
    maxSpreadUsd,
    maxBasisDiffPct,
  } = params;
  const nowSec = Math.floor(nowMs / 1000);
  const staleFeeds: string[] = [];
  const ohlcErrors: string[] = [];
  const gapWarnings: string[] = [];
  const blockingReasons: string[] = [];

  const entries: Array<{ key: keyof StrategyDatasetsInput; ds: CandleDataset; candles: Candle[] }> = [
    { key: 'tf1H', ds: datasets.tf1H, candles: closedSets.tf1H },
    { key: 'tf15m', ds: datasets.tf15m, candles: closedSets.tf15m },
    { key: 'tf5m', ds: datasets.tf5m, candles: closedSets.tf5m },
    { key: 'tf1m', ds: datasets.tf1m, candles: closedSets.tf1m },
  ];

  const lastClosed15m = closedSets.tf15m[closedSets.tf15m.length - 1];
  const lastClosed1mBar = closedSets.tf1m[closedSets.tf1m.length - 1];
  const live1mSessionActive =
    quote.freshness === 'LIVE' &&
    lastClosed1mBar != null &&
    nowSec - lastClosed1mBar.time <= Math.max(maxSpotCandleLagSec, 300);
  const intradaySessionActive =
    quote.freshness === 'LIVE' &&
    lastClosed15m != null &&
    nowSec - lastClosed15m.time <= 2_700;

  // Detect fresh session reopen (weekend open or >= 50m market break) while higher-TF first bar is still forming
  let recentReopenGapStartSec: number | null = null;
  let recentReopenGapSec = 0;
  if (live1mSessionActive && closedSets.tf1m.length >= 2) {
    const tail1m = closedSets.tf1m.slice(-90);
    for (let k = tail1m.length - 1; k >= 1; k--) {
      const gap = tail1m[k].time - tail1m[k - 1].time;
      if (gap >= 3_000) {
        recentReopenGapStartSec = tail1m[k].time;
        recentReopenGapSec = gap;
        break;
      }
    }
  }

  for (const item of entries) {
    const isSpotStream = item.ds.candleSource.toLowerCase().includes('spot');
    const tfSec = TIMEFRAME_SECONDS[item.ds.timeframe];
    let maxDelaySec = isSpotStream
      ? Math.max(maxSpotCandleLagSec, tfSec * 3)
      : item.ds.timeframe === '1H' && intradaySessionActive
      ? Math.max(maxFuturesLagSec, tfSec * 4 + 1_200)
      : Math.max(maxFuturesLagSec, tfSec * 2 + 1_200);

    const lastClosedTfBar = item.candles[item.candles.length - 1];
    const hasFormingPostBreakBar =
      item.ds.timeframe !== '1m' &&
      live1mSessionActive &&
      lastClosedTfBar != null &&
      ((recentReopenGapStartSec != null &&
        lastClosedTfBar.time < recentReopenGapStartSec &&
        nowSec - recentReopenGapStartSec <= tfSec + 600) ||
        (item.ds.candles[item.ds.candles.length - 1] != null &&
          item.ds.candles[item.ds.candles.length - 1].time > lastClosedTfBar.time &&
          nowSec - item.ds.candles[item.ds.candles.length - 1].time <= tfSec + 300 &&
          lastClosed1mBar.time - lastClosedTfBar.time >= 3_000));

    if (hasFormingPostBreakBar && lastClosedTfBar != null) {
      maxDelaySec = Math.max(maxDelaySec, Math.max(recentReopenGapSec, nowSec - lastClosedTfBar.time) + tfSec + 600);
    }

    if (item.candles.length < 30) {
      ohlcErrors.push(`${item.ds.timeframe}: Insufficient closed candles (${item.candles.length}, minimum 30 required)`);
    }

    const integrity = validateCandleSeriesIntegrity(item.candles, item.ds.timeframe, nowSec, maxDelaySec);
    ohlcErrors.push(...integrity.ohlcErrors);
    gapWarnings.push(...integrity.gapWarnings);
    if (integrity.staleReason) {
      staleFeeds.push(integrity.staleReason);
    }
  }

  const spotQuoteValid =
    quote.freshness === 'LIVE' &&
    Number.isFinite(quote.mid) &&
    quote.mid > 0 &&
    quote.bid > 0 &&
    quote.ask >= quote.bid &&
    Math.max(0, nowMs - quote.timestamp) <= maxSpotAgeMs;

  if (!spotQuoteValid) {
    const ageSec = Math.round(Math.max(0, nowMs - quote.timestamp) / 1000);
    staleFeeds.push(
      quote.freshness === 'UNAVAILABLE'
        ? 'Live XAU/USD Spot BBO quote unavailable'
        : `XAU/USD Spot quote is ${quote.freshness} (${ageSec}s old)`
    );
  }

  const spreadUsd =
    Number.isFinite(quote.spread) && quote.spread >= 0
      ? Number(quote.spread.toFixed(3))
      : quote.ask > 0 && quote.bid > 0
      ? Number((quote.ask - quote.bid).toFixed(3))
      : null;

  const atr5m = closedSets.tf5m.length >= 16 ? getLatestAtrSafe(closedSets.tf5m, 14) : null;
  const maxSpreadThreshold = atr5m != null ? Math.min(maxSpreadUsd, Math.max(1.2, atr5m * 0.65)) : maxSpreadUsd;
  const spreadAcceptable = spreadUsd != null && spreadUsd <= maxSpreadThreshold;

  if (spreadUsd != null && !spreadAcceptable) {
    blockingReasons.push(
      `Abnormal Spot spread $${spreadUsd.toFixed(2)} exceeds $${maxSpreadThreshold.toFixed(2)} limit.`
    );
  }

  // Validate futures vs spot basis if any dataset uses futures GC=F (pick finest GC=F dataset, never Spot tf1m)
  const finestFuturesEntry = [...entries].reverse().find((e) => e.ds.candleSource.includes('GC=F')) ?? null;
  const usesFutures = finestFuturesEntry !== null;
  const spotPrice = spotQuoteValid ? Number(quote.mid.toFixed(2)) : null;
  const futuresBar = finestFuturesEntry
    ? finestFuturesEntry.candles[finestFuturesEntry.candles.length - 1]
    : undefined;
  const futuresPrice = usesFutures && futuresBar ? Number(futuresBar.close.toFixed(2)) : null;

  let basisDiffUsd: number | null = null;
  let basisDiffPct: number | null = null;
  if (usesFutures && finestFuturesEntry && spotPrice != null && futuresPrice != null && futuresBar) {
    let refFuturesForBasis = futuresPrice;
    let refSpotForBasis = spotPrice;
    const refSpotSeries = !datasets.tf1m.candleSource.includes('GC=F')
      ? closedSets.tf1m
      : datasets.spot1mHistory ?? [];

    if (refSpotSeries.length > 0) {
      const tfSec = TIMEFRAME_SECONDS[finestFuturesEntry.ds.timeframe];
      const fCandles = finestFuturesEntry.candles;
      const maxSearch = Math.min(10, fCandles.length);
      const maxTimeDiffSec = finestFuturesEntry.ds.timeframe === '1m' ? 120 : 600;
      for (let k = 1; k <= maxSearch; k++) {
        const probeFBar = fCandles[fCandles.length - k];
        const targetSpotTime = probeFBar.time + tfSec - 60;
        let bestSpotBar: Candle | null = null;
        let bestDiff = maxTimeDiffSec;
        for (let s = refSpotSeries.length - 1; s >= 0; s--) {
          const sBar = refSpotSeries[s];
          const diff = Math.abs(sBar.time - targetSpotTime);
          if (diff <= bestDiff) {
            bestDiff = diff;
            bestSpotBar = sBar;
          }
          if (sBar.time < targetSpotTime - maxTimeDiffSec) break;
        }
        if (bestSpotBar && Number.isFinite(bestSpotBar.close) && bestSpotBar.close > 0) {
          refFuturesForBasis = Number(probeFBar.close.toFixed(2));
          refSpotForBasis = Number(bestSpotBar.close.toFixed(2));
          break;
        }
      }
    }
    basisDiffUsd = Number((refFuturesForBasis - refSpotForBasis).toFixed(2));
    basisDiffPct = Number(((basisDiffUsd / spotPrice) * 100).toFixed(3));
    if (Math.abs(basisDiffPct) > maxBasisDiffPct) {
      blockingReasons.push(
        `COMEX GC=F vs Spot XAU/USD basis anomaly (${basisDiffPct >= 0 ? '+' : ''}${basisDiffPct.toFixed(2)}% = $${basisDiffUsd.toFixed(2)}).`
      );
    }
  } else if (!usesFutures && spotPrice != null) {
    const finestSpotBar =
      closedSets.tf1m[closedSets.tf1m.length - 1] ??
      closedSets.tf5m[closedSets.tf5m.length - 1] ??
      closedSets.tf15m[closedSets.tf15m.length - 1];
    if (finestSpotBar && Number.isFinite(finestSpotBar.close) && finestSpotBar.close > 0) {
      const spotDiffUsd = Number((finestSpotBar.close - spotPrice).toFixed(2));
      const spotDiffPct = Number(((spotDiffUsd / spotPrice) * 100).toFixed(3));
      if (Math.abs(spotDiffPct) > maxBasisDiffPct) {
        blockingReasons.push(
          `Spot OHLC vs live Swissquote XAU/USD anomaly (${spotDiffPct >= 0 ? '+' : ''}${spotDiffPct.toFixed(2)}% = $${spotDiffUsd.toFixed(2)}).`
        );
      }
    }
  }

  const closedCandlesVerified = entries.every((e) => e.candles.length >= 30);

  if (ohlcErrors.length > 0) blockingReasons.push(...ohlcErrors);
  if (staleFeeds.length > 0) blockingReasons.push(...staleFeeds);

  const valid =
    ohlcErrors.length === 0 &&
    staleFeeds.length === 0 &&
    spotQuoteValid &&
    spreadAcceptable &&
    closedCandlesVerified &&
    blockingReasons.length === 0;

  const priceBasis = usesFutures
    ? basisDiffUsd != null
      ? `Structural OHLC: COMEX GC=F (~10m delayed exchange feed, basis ${basisDiffUsd >= 0 ? '+' : ''}$${basisDiffUsd.toFixed(2)} vs Spot) · Execution/Monitoring: Real-time Swissquote Spot XAU/USD BBO`
      : 'Structural OHLC: COMEX GC=F · Execution: Swissquote Spot XAU/USD'
    : datasets.tf15m.candleSource.includes('OANDA')
    ? 'Structural OHLC: Real-time OANDA Spot XAU/USD · Execution/Monitoring: Real-time Swissquote Spot XAU/USD BBO'
    : 'Pure Real-time Swissquote Spot XAU/USD OHLC & BBO Stream';

  return {
    valid,
    spotSource: quote.source,
    candleSource: datasets.tf1m.candleSource,
    priceBasis,
    spotPrice,
    futuresPrice,
    basisDiffUsd,
    basisDiffPct,
    spreadUsd,
    spreadAcceptable,
    staleFeeds,
    ohlcErrors,
    gapWarnings,
    closedCandlesVerified,
    blockingReasons,
  };
}

function getLatestAtrSafe(candles: Candle[], period = 14): number | null {
  return lastNonNull(atrArray(candles, period)).value;
}

function computeAll11IndicatorsSnapshot(
  candles5m: Candle[],
  candles1m: Candle[],
  configs?: SelectedIndicatorConfig[],
  translateLevel: (price: number) => number = (p) => Number(p.toFixed(2))
): {
  indicators: IndicatorResult[];
  trendClusterBias: SignalClassification;
  trendClusterScore: number;
} {
  const evalCandles = candles5m.length >= 205 ? candles5m : candles1m.length >= 60 ? candles1m : candles5m;
  const closes = evalCandles.map((c) => c.close);
  const price = closes[closes.length - 1];
  const spotPriceRef = translateLevel(price);

  const emaPeriodCfg = getParam(configs, 'ema', 'period', 21);
  const smaPeriodCfg = getParam(configs, 'sma', 'period', 50);
  const stPeriod = getParam(configs, 'supertrend', 'period', 10);
  const stMult = getParam(configs, 'supertrend', 'multiplier', 3);
  const adxPeriod = getParam(configs, 'adx', 'period', 14);
  const dmiPeriod = getParam(configs, 'dmi', 'period', 14);
  const rsiPeriod = getParam(configs, 'rsi', 'period', 14);
  const macdFast = getParam(configs, 'macd', 'fast', 12);
  const macdSlow = getParam(configs, 'macd', 'slow', 26);
  const macdSignal = getParam(configs, 'macd', 'signal', 9);
  const bbPeriod = getParam(configs, 'bollinger_bands', 'period', 20);
  const bbStd = getParam(configs, 'bollinger_bands', 'stdDev', 2);
  const atrPeriod = getParam(configs, 'atr', 'period', 14);

  const ema9 = lastNonNull(emaArray(closes, 9)).value;
  const ema21 = lastNonNull(emaArray(closes, emaPeriodCfg)).value;
  const ema50 = lastNonNull(emaArray(closes, 50)).value;
  const ema200 = lastNonNull(emaArray(closes, 200)).value;

  const sma20 = lastNonNull(smaArray(closes, 20)).value;
  const sma50 = lastNonNull(smaArray(closes, smaPeriodCfg)).value;
  const sma200 = lastNonNull(smaArray(closes, 200)).value;

  const st = supertrendSeries(evalCandles, stPeriod, stMult);
  const stLine = lastNonNull(st.line).value;
  const stDir = st.dir[st.dir.length - 1] ?? 0;

  const dmiAdx = dmiAdxSeries(evalCandles, adxPeriod);
  const adxVal = lastNonNull(dmiAdx.adx).value;
  const dmiOnly = dmiAdxSeries(evalCandles, dmiPeriod);
  const plusDI = lastNonNull(dmiOnly.plusDI).value;
  const minusDI = lastNonNull(dmiOnly.minusDI).value;

  const rsiVal = lastNonNull(rsiArray(closes, rsiPeriod)).value;
  const macd = macdSeries(closes, macdFast, macdSlow, macdSignal);
  const bb = bollingerArrays(closes, bbPeriod, bbStd);
  const bbU = lastNonNull(bb.upper).value;
  const bbM = lastNonNull(bb.mid).value;
  const bbL = lastNonNull(bb.lower).value;
  const atrVal = lastNonNull(atrArray(evalCandles, atrPeriod)).value;

  const { volumes, volumeType } = getEffectiveVolumes(evalCandles);
  const volSma20 = lastNonNull(smaArray(volumes, 20)).value;
  const latestVol = volumes[volumes.length - 1] ?? 0;
  const obv = obvSeries(evalCandles, 20);

  // Trend cluster evaluation (EMA + SMA + Supertrend unified into 1 non-redundant trend cluster vote)
  let emaDir = 0;
  if (ema9 != null && ema21 != null && ema50 != null) {
    if (price > ema9 && ema9 > ema21 && ema21 > ema50 && (ema200 == null || ema50 >= ema200)) emaDir = 1;
    else if (price < ema9 && ema9 < ema21 && ema21 < ema50 && (ema200 == null || ema50 <= ema200)) emaDir = -1;
    else if (price > ema21 && ema9 > ema21) emaDir = 0.5;
    else if (price < ema21 && ema9 < ema21) emaDir = -0.5;
  }
  let smaDir = 0;
  if (sma20 != null && sma50 != null) {
    if (price > sma20 && sma20 > sma50 && (sma200 == null || sma50 >= sma200)) smaDir = 1;
    else if (price < sma20 && sma20 < sma50 && (sma200 == null || sma50 <= sma200)) smaDir = -1;
    else if (price > sma20) smaDir = 0.4;
    else if (price < sma20) smaDir = -0.4;
  }

  const trendClusterScore = Number(((emaDir + smaDir + stDir) / 3).toFixed(3));
  const trendClusterBias: SignalClassification =
    trendClusterScore >= 0.35 ? 'BUY' : trendClusterScore <= -0.35 ? 'SELL' : 'HOLD';

  const emaBias: SignalClassification = emaDir >= 0.4 ? 'BUY' : emaDir <= -0.4 ? 'SELL' : 'HOLD';
  const smaBias: SignalClassification = smaDir >= 0.4 ? 'BUY' : smaDir <= -0.4 ? 'SELL' : 'HOLD';
  const stBias: SignalClassification = stDir > 0 ? 'BUY' : stDir < 0 ? 'SELL' : 'HOLD';

  const diDiff = plusDI != null && minusDI != null ? plusDI - minusDI : 0;
  const adxStrong = adxVal != null && adxVal >= 20;
  const adxBias: SignalClassification =
    adxStrong && diDiff >= 3 ? 'BUY' : adxStrong && diDiff <= -3 ? 'SELL' : 'HOLD';
  const dmiBias: SignalClassification =
    plusDI != null && minusDI != null
      ? plusDI > minusDI + 2
        ? 'BUY'
        : minusDI > plusDI + 2
        ? 'SELL'
        : 'HOLD'
      : 'HOLD';

  const rsiBias: SignalClassification =
    rsiVal == null ? 'HOLD' : rsiVal >= 54 && rsiVal <= 74 ? 'BUY' : rsiVal <= 46 && rsiVal >= 26 ? 'SELL' : 'HOLD';
  const macdBias: SignalClassification =
    macd.macd != null && macd.signal != null && macd.hist != null
      ? macd.macd > macd.signal && macd.hist > 0
        ? 'BUY'
        : macd.macd < macd.signal && macd.hist < 0
        ? 'SELL'
        : 'HOLD'
      : 'HOLD';

  let bbBias: SignalClassification = 'HOLD';
  let bbPctB = 0.5;
  if (bbU != null && bbL != null && bbU > bbL) {
    bbPctB = (price - bbL) / (bbU - bbL);
    if (bbPctB > 0.55 && bbPctB <= 0.92) bbBias = 'BUY';
    else if (bbPctB < 0.45 && bbPctB >= 0.08) bbBias = 'SELL';
  }

  const volRatio = volSma20 && volSma20 > 0 ? latestVol / volSma20 : 1;
  const candleUp = price >= evalCandles[evalCandles.length - 1].open;
  const volBias: SignalClassification = volRatio >= 1.05 ? (candleUp ? 'BUY' : 'SELL') : 'HOLD';
  const obvBias: SignalClassification =
    obv.obv != null && obv.signal != null
      ? obv.obv > obv.signal
        ? 'BUY'
        : obv.obv < obv.signal
        ? 'SELL'
        : 'HOLD'
      : 'HOLD';

  const indicators: IndicatorResult[] = [
    {
      id: 'ema',
      name: 'EMA Stack (9/21/50/200)',
      category: 'TREND',
      bias: emaBias,
      primaryValue: ema21 != null ? `$${translateLevel(ema21).toFixed(2)}` : 'N/A',
      secondaryValues: {
        EMA9: ema9 != null ? translateLevel(ema9).toFixed(2) : 'N/A',
        EMA50: ema50 != null ? translateLevel(ema50).toFixed(2) : 'N/A',
        EMA200: ema200 != null ? translateLevel(ema200).toFixed(2) : 'Warmup',
        ClusterWeight: 'Unified Trend Cluster',
      },
      explanation: `EMA 9/21/50/200 alignment (${emaBias}) grouped into unified Trend Cluster to prevent duplicate confidence inflation.`,
      score: Number(emaDir.toFixed(2)),
    },
    {
      id: 'sma',
      name: 'SMA Stack (20/50/200)',
      category: 'TREND',
      bias: smaBias,
      primaryValue: sma50 != null ? `$${translateLevel(sma50).toFixed(2)}` : 'N/A',
      secondaryValues: {
        SMA20: sma20 != null ? translateLevel(sma20).toFixed(2) : 'N/A',
        SMA200: sma200 != null ? translateLevel(sma200).toFixed(2) : 'Warmup',
        ClusterWeight: 'Unified Trend Cluster',
      },
      explanation: `SMA 20/50/200 baseline trend (${smaBias}), deduplicated alongside EMA & Supertrend.`,
      score: Number(smaDir.toFixed(2)),
    },
    {
      id: 'supertrend',
      name: `Supertrend (${stPeriod}, ${stMult})`,
      category: 'TREND',
      bias: stBias,
      primaryValue: stLine != null ? `$${translateLevel(stLine).toFixed(2)} (${stDir > 0 ? 'Bull' : 'Bear'})` : 'N/A',
      secondaryValues: { Direction: stDir > 0 ? 'BULLISH' : stDir < 0 ? 'BEARISH' : 'FLAT' },
      explanation: `ATR trailing band indicates ${stDir > 0 ? 'bullish' : 'bearish'} trend posture.`,
      score: stDir,
    },
    {
      id: 'adx',
      name: `ADX (${adxPeriod})`,
      category: 'TREND',
      bias: adxBias,
      primaryValue: adxVal != null ? `${adxVal.toFixed(1)}` : 'N/A',
      secondaryValues: { Strength: adxVal != null && adxVal >= 25 ? 'Strong' : adxStrong ? 'Trending' : 'Weak/Chop' },
      explanation: `Measures trend intensity (${adxVal != null ? adxVal.toFixed(1) : 'N/A'}), non-directional below 20.`,
      score: adxBias === 'BUY' ? 0.8 : adxBias === 'SELL' ? -0.8 : 0,
    },
    {
      id: 'dmi',
      name: `DMI (+DI / -DI ${dmiPeriod})`,
      category: 'TREND',
      bias: dmiBias,
      primaryValue: plusDI != null && minusDI != null ? `+${plusDI.toFixed(1)} / -${minusDI.toFixed(1)}` : 'N/A',
      secondaryValues: { Spread: `${diDiff >= 0 ? '+' : ''}${diDiff.toFixed(1)}` },
      explanation: `Directional movement comparison (+DI vs -DI) indicates ${dmiBias} pressure.`,
      score: dmiBias === 'BUY' ? 0.75 : dmiBias === 'SELL' ? -0.75 : 0,
    },
    {
      id: 'rsi',
      name: `RSI (${rsiPeriod})`,
      category: 'MOMENTUM',
      bias: rsiBias,
      primaryValue: rsiVal != null ? rsiVal.toFixed(1) : 'N/A',
      secondaryValues: { Regime: rsiVal == null ? 'N/A' : rsiVal > 72 ? 'Overbought' : rsiVal < 28 ? 'Oversold' : 'Balanced' },
      explanation: `RSI(${rsiPeriod}) measures momentum balance and overbought/oversold exhaustion.`,
      score: rsiBias === 'BUY' ? 0.7 : rsiBias === 'SELL' ? -0.7 : 0,
    },
    {
      id: 'macd',
      name: `MACD (${macdFast},${macdSlow},${macdSignal})`,
      category: 'MOMENTUM',
      bias: macdBias,
      primaryValue: macd.hist != null ? `Hist ${macd.hist >= 0 ? '+' : ''}${macd.hist.toFixed(2)}` : 'N/A',
      secondaryValues: {
        MACD: macd.macd != null ? macd.macd.toFixed(2) : 'N/A',
        Signal: macd.signal != null ? macd.signal.toFixed(2) : 'N/A',
      },
      explanation: `MACD line vs signal & histogram slope reflect ${macdBias} momentum.`,
      score: macdBias === 'BUY' ? 0.75 : macdBias === 'SELL' ? -0.75 : 0,
    },
    {
      id: 'bollinger_bands',
      name: `Bollinger Bands (${bbPeriod}, ${bbStd})`,
      category: 'VOLATILITY',
      bias: bbBias,
      primaryValue: bbM != null ? `Mid $${translateLevel(bbM).toFixed(2)} (%B ${Math.round(bbPctB * 100)}%)` : 'N/A',
      secondaryValues: {
        Upper: bbU != null ? translateLevel(bbU).toFixed(2) : 'N/A',
        Lower: bbL != null ? translateLevel(bbL).toFixed(2) : 'N/A',
      },
      explanation: `Price %B position relative to upper/mid/lower volatility envelope.`,
      score: bbBias === 'BUY' ? 0.5 : bbBias === 'SELL' ? -0.5 : 0,
    },
    {
      id: 'atr',
      name: `ATR (${atrPeriod})`,
      category: 'VOLATILITY',
      bias: 'HOLD',
      primaryValue: atrVal != null ? `$${atrVal.toFixed(2)}` : 'N/A',
      secondaryValues: {
        Pct: atrVal != null && spotPriceRef > 0 ? `${((atrVal / spotPriceRef) * 100).toFixed(3)}%` : 'N/A',
      },
      explanation: `True-range volatility gauge used strictly for stop distance, targets, and regime checks.`,
      score: 0,
    },
    {
      id: 'volume',
      name: 'Volume (vs 20-MA)',
      category: 'VOLUME',
      bias: volBias,
      primaryValue: `${volRatio.toFixed(2)}× Avg`,
      secondaryValues: { Source: volumeType === 'EXCHANGE' ? 'Exchange' : 'Tick Proxy' },
      explanation: `Participation strength relative to 20-bar moving average (${volumeType}).`,
      score: volBias === 'BUY' ? 0.6 : volBias === 'SELL' ? -0.6 : 0,
      volumeType,
    },
    {
      id: 'obv',
      name: 'OBV (Cumulative vs 20-EMA)',
      category: 'VOLUME',
      bias: obvBias,
      primaryValue: obv.obv != null ? `${Math.round(obv.obv).toLocaleString()}` : 'N/A',
      secondaryValues: { EMA20: obv.signal != null ? Math.round(obv.signal).toLocaleString() : 'N/A' },
      explanation: `Cumulative volume flow relative to its 20-EMA (${obv.volumeType}).`,
      score: obvBias === 'BUY' ? 0.65 : obvBias === 'SELL' ? -0.65 : 0,
      volumeType: obv.volumeType,
    },
  ];

  return { indicators, trendClusterBias, trendClusterScore };
}

export function isGoldMarketWeekendClosed(nowMs = Date.now()): boolean {
  const d = new Date(nowMs);
  const day = d.getUTCDay(); // 0 = Sun, 5 = Fri, 6 = Sat
  const minsUtc = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (day === 6) return true; // Saturday all day UTC
  if (day === 0 && minsUtc < 23 * 60) return true; // Sunday before 23:00 UTC open
  if (day === 5 && minsUtc >= 22 * 60 + 5) return true; // Friday after 22:05 UTC close
  return false;
}

/**
 * Restricts fresh XAU/USD SURE entries strictly to active London & New York sessions
 * (07:00–20:00 UTC / 12:30 PM – 01:30 AM IST), while still pausing Friday pre-weekend
 * (>= 18:30 UTC), rollover illiquidity (21:45–23:15 UTC), Sunday open stabilization,
 * and weekend closures.
 */
export function getSureSessionLiquidityBlockReason(nowMs = Date.now()): string | null {
  const d = new Date(nowMs);
  const month = d.getUTCMonth(); // 0 = Jan, 11 = Dec
  const dateOfMonth = d.getUTCDate();
  const day = d.getUTCDay();
  const minsUtc = d.getUTCHours() * 60 + d.getUTCMinutes();
  const utcHour = d.getUTCHours();
  if (
    (month === 11 && ((dateOfMonth === 24 && utcHour >= 12) || dateOfMonth === 25 || dateOfMonth === 26)) ||
    (month === 11 && dateOfMonth === 31 && utcHour >= 12) ||
    (month === 0 && dateOfMonth === 1)
  ) {
    return 'Holiday thin-liquidity pause (Christmas / New Year window) — fresh XAU/USD SURE entries paused to avoid fakeout stop hunts.';
  }
  if (day === 5 && minsUtc >= 18 * 60 + 30) {
    return 'Pre-weekend risk window (Friday >= 18:30 UTC) — fresh SURE entries paused to avoid 48h weekend gap risk.';
  }
  if (minsUtc >= 21 * 60 + 45 && minsUtc <= 23 * 60 + 15) {
    return 'Daily rollover / low-liquidity window (21:45–23:15 UTC) — awaiting tight spread & normal volume.';
  }
  if (day === 0 && minsUtc < 23 * 60 + 30) {
    return 'Sunday market-open stabilization window — awaiting initial liquidity & clean candle formation.';
  }
  if (day === 6) {
    return 'Weekend market closed — fresh SURE entries paused.';
  }
  if (day >= 1 && day <= 5 && utcHour >= 1 && utcHour <= 6) {
    return 'Low-liquidity Asian session pause (01:00–06:59 UTC) — awaiting London open (07:00 UTC) liquidity.';
  }
  if (utcHour < 7 || utcHour >= 20) {
    return 'Outside London & New York active sessions (07:00–20:00 UTC / 12:30 PM–01:30 AM IST) — fresh SURE entries paused.';
  }
  return null;
}

function scoreCategoryFromScore(score: number): SetupScoreCategory {
  if (score >= 82) return 'STRONG SIGNAL';
  if (score >= 75) return 'VALID SIGNAL';
  if (score >= 60) return 'WAIT';
  return 'NO TRADE';
}

export function evaluateStrictMultiTimeframeStrategy(
  options: StrategyEvaluationOptions
): { evaluation: StrictStrategyEvaluation; tradeLevels?: TradeLevelsAnalysis } {
  const {
    datasets,
    quote,
    indicatorConfigs,
    mode,
    nowMs = Date.now(),
    maxSpotAgeMs = DEFAULT_MAX_SPOT_AGE_MS,
    maxFuturesLagSec = DEFAULT_MAX_FUTURES_LAG_SEC,
    maxSpotCandleLagSec = DEFAULT_MAX_SPOT_CANDLE_LAG_SEC,
    maxSpreadUsd = DEFAULT_MAX_SPREAD_USD,
    maxBasisDiffPct = DEFAULT_MAX_BASIS_PCT,
    dxyContext = null,
  } = options;

  const nowSec = Math.floor(nowMs / 1000);
  const generatedAt = new Date(nowMs).toISOString();
  const validUntil = new Date(nowMs + (mode === 'SURE' ? 30 : 15) * 60_000).toISOString();

  // Strictly slice ONLY closed candles across all 4 timeframes (never use forming bars)
  const closed1H = sliceClosedCandles(datasets.tf1H.candles, '1H', nowSec).closed;
  const closed15m = sliceClosedCandles(datasets.tf15m.candles, '15m', nowSec).closed;
  const closed5m = sliceClosedCandles(datasets.tf5m.candles, '5m', nowSec).closed;
  const closed1m = sliceClosedCandles(datasets.tf1m.candles, '1m', nowSec).closed;

  const feedIntegrity = validateFeedIntegrity({
    datasets,
    closedSets: { tf1H: closed1H, tf15m: closed15m, tf5m: closed5m, tf1m: closed1m },
    quote,
    nowMs,
    maxSpotAgeMs,
    maxFuturesLagSec,
    maxSpotCandleLagSec,
    maxSpreadUsd,
    maxBasisDiffPct,
  });

  // Basis adjustment helper: translate any GC=F structural levels to Spot XAU/USD scale
  const translateToSpot = (tfDataset: CandleDataset, level: number): number => {
    if (tfDataset.candleSource.includes('GC=F') && feedIntegrity.basisDiffUsd != null) {
      return Number((level - feedIntegrity.basisDiffUsd).toFixed(2));
    }
    return Number(level.toFixed(2));
  };
  const snapshotDataset =
    closed5m.length >= 205 ? datasets.tf5m : closed1m.length >= 60 ? datasets.tf1m : datasets.tf5m;
  const translateSnapshotLevel = (level: number): number => translateToSpot(snapshotDataset, level);

  // Fallback summaries when data integrity fails
  if (!feedIntegrity.valid) {
    const emptyIndicators =
      closed5m.length >= 30 && closed1m.length >= 20
        ? computeAll11IndicatorsSnapshot(closed5m, closed1m, indicatorConfigs, translateSnapshotLevel).indicators
        : [];

    const weekendClosed =
      feedIntegrity.staleFeeds.length > 0 && isGoldMarketWeekendClosed(nowMs);
    const primaryReason = feedIntegrity.blockingReasons[0] ?? 'Market data integrity check failed';
    const blockers = [
      weekendClosed
        ? `DATA UNAVAILABLE: Weekend Market Closed (XAU/USD reopens Sunday 23:00 UTC / Mon 04:30 IST). ${primaryReason}`
        : `DATA UNAVAILABLE: ${primaryReason}`,
      ...feedIntegrity.blockingReasons.slice(1, 5),
    ];

    const emptyTrend1H: Trend1HSummary = {
      bias: 'NEUTRAL',
      emaAlignment: 'Unavailable',
      smaAlignment: 'Unavailable',
      supertrendDir: 'NEUTRAL',
      adxValue: null,
      plusDI: null,
      minusDI: null,
      summary: '1H data unavailable or failed integrity validation.',
    };
    const empty15m: Structure15MSummary = {
      direction: 'NEUTRAL',
      bosDetected: 'NONE',
      chochDetected: 'NONE',
      lastSwingHigh: null,
      lastSwingLow: null,
      agreesWith1H: false,
      rsiValue: null,
      macdHist: null,
      bollingerContext: 'Unavailable',
      summary: '15M structure validation skipped due to feed integrity failure.',
    };
    const empty5m: Setup5MSummary = {
      direction: 'NEUTRAL',
      liquiditySweep: 'NONE',
      retestConfirmed: false,
      nearestSupport: null,
      nearestResistance: null,
      demandZone: null,
      supplyZone: null,
      volatilityRegime: 'TOO_LOW',
      atrValue: null,
      volumeConfirmed: false,
      obvAligned: false,
      setupComplete: false,
      summary: '5M entry setup blocked due to feed integrity failure.',
    };
    const empty1m: Confirmation1MSummary = {
      direction: 'WAIT',
      closedCandleTime: null,
      closedCandleBullish: null,
      emaAligned: false,
      supertrendAligned: false,
      rsiMomentumOk: false,
      macdMomentumOk: false,
      dmiAligned: false,
      volumeOk: false,
      confirmed: false,
      summary: '1M closed-candle confirmation blocked due to feed integrity failure.',
    };

    const gates: SignalGateCheck[] = [
      {
        label: 'Market Data & Feed Integrity',
        passed: false,
        detail: blockers.join(' '),
      },
    ];

    return {
      evaluation: {
        mode,
        action: 'NO TRADE',
        direction: 'NONE',
        totalScore: 0,
        scoreCategory: 'NO TRADE',
        scoreBreakdown: [
          { category: '1H Trend Confirmation', score: 0, maxScore: 15, detail: 'Feed blocked', passed: false },
          { category: '15M Market Structure', score: 0, maxScore: 20, detail: 'Feed blocked', passed: false },
          { category: '5M Entry Setup', score: 0, maxScore: 25, detail: 'Feed blocked', passed: false },
          { category: 'Liquidity Sweep & Retest', score: 0, maxScore: 15, detail: 'Feed blocked', passed: false },
          { category: '1M Entry Confirmation', score: 0, maxScore: 15, detail: 'Feed blocked', passed: false },
          { category: 'Volume & OBV Confirmation', score: 0, maxScore: 5, detail: 'Feed blocked', passed: false },
          { category: 'Momentum Confirmation', score: 0, maxScore: 5, detail: 'Feed blocked', passed: false },
        ],
        overallDirection: 'NEUTRAL',
        trend1H: emptyTrend1H,
        structure15M: empty15m,
        setup5M: empty5m,
        confirmation1M: empty1m,
        all11Indicators: emptyIndicators,
        mandatoryGates: gates,
        confirmations: [],
        blockers,
        generatedAt,
        validUntil,
        feedIntegrity,
      },
    };
  }

  // =========================================================================
  // 1. 1H — MAJOR MARKET TREND (15 points max; EMA+SMA+ST merged into 1 Trend Cluster)
  // =========================================================================
  const c1H = closed1H.map((c) => c.close);
  const price1H = c1H[c1H.length - 1];
  const ema9Arr1H = emaArray(c1H, 9);
  const ema9_1H = lastNonNull(ema9Arr1H).value;
  const ema9Prev_1H = ema9Arr1H.length >= 2 ? ema9Arr1H[ema9Arr1H.length - 2] : null;
  const ema21_1H = lastNonNull(emaArray(c1H, 21)).value;
  const ema50_1H = lastNonNull(emaArray(c1H, 50)).value;
  const ema200_1H = lastNonNull(emaArray(c1H, 200)).value;
  const sma20_1H = lastNonNull(smaArray(c1H, 20)).value;
  const sma50_1H = lastNonNull(smaArray(c1H, 50)).value;
  const sma200_1H = lastNonNull(smaArray(c1H, 200)).value;
  const st1H = supertrendSeries(closed1H, 10, 3);
  const stDir1H = st1H.dir[st1H.dir.length - 1] ?? 0;
  const adx1H = dmiAdxSeries(closed1H, 14);
  const adxVal1H = lastNonNull(adx1H.adx).value;
  const plusDI1H = lastNonNull(adx1H.plusDI).value;
  const minusDI1H = lastNonNull(adx1H.minusDI).value;
  const atr1H = getLatestAtrSafe(closed1H, 14);
  const rsi1H = lastNonNull(rsiArray(c1H, 14)).value;
  const emaDist1HInAtr =
    ema21_1H != null && atr1H != null && atr1H > 0 ? Math.abs(price1H - ema21_1H) / atr1H : 0;
  const climaxExhausted1H = mode === 'SURE' && emaDist1HInAtr > 2.2;

  const emaFastBull1H =
    ema9_1H != null &&
    ema21_1H != null &&
    price1H > ema9_1H &&
    (ema9_1H > ema21_1H ||
      (ema9Prev_1H != null &&
        ema9_1H > ema9Prev_1H &&
        price1H > ema21_1H &&
        (sma20_1H == null || price1H > sma20_1H)));
  const emaFastBear1H =
    ema9_1H != null &&
    ema21_1H != null &&
    price1H < ema9_1H &&
    (ema9_1H < ema21_1H ||
      (ema9Prev_1H != null &&
        ema9_1H < ema9Prev_1H &&
        price1H < ema21_1H &&
        (sma20_1H == null || price1H < sma20_1H)));
  const emaBull1H =
    ema9_1H != null && ema21_1H != null && ema50_1H != null && price1H > ema21_1H && ema9_1H > ema21_1H && ema21_1H >= ema50_1H;
  const emaBear1H =
    ema9_1H != null && ema21_1H != null && ema50_1H != null && price1H < ema21_1H && ema9_1H < ema21_1H && ema21_1H <= ema50_1H;
  const smaBull1H = sma20_1H != null && sma50_1H != null && price1H > sma20_1H && sma20_1H >= sma50_1H;
  const smaBear1H = sma20_1H != null && sma50_1H != null && price1H < sma20_1H && sma20_1H <= sma50_1H;
  const maBreakoutBull1H =
    ema9_1H != null &&
    ema9Prev_1H != null &&
    ema21_1H != null &&
    ema50_1H != null &&
    sma20_1H != null &&
    price1H > ema9_1H &&
    ema9_1H > ema9Prev_1H &&
    price1H > ema21_1H &&
    price1H > ema50_1H &&
    price1H > sma20_1H;
  const maBreakdownBear1H =
    ema9_1H != null &&
    ema9Prev_1H != null &&
    ema21_1H != null &&
    ema50_1H != null &&
    sma20_1H != null &&
    price1H < ema9_1H &&
    ema9_1H < ema9Prev_1H &&
    price1H < ema21_1H &&
    price1H < ema50_1H &&
    price1H < sma20_1H;
  const longTermBull1H = (ema200_1H == null || price1H > ema200_1H) && (sma200_1H == null || price1H > sma200_1H);
  const longTermBear1H = (ema200_1H == null || price1H < ema200_1H) && (sma200_1H == null || price1H < sma200_1H);

  const diSpreadBull1H = plusDI1H != null && minusDI1H != null ? plusDI1H - minusDI1H : -999;
  const diSpreadBear1H = plusDI1H != null && minusDI1H != null ? minusDI1H - plusDI1H : -999;
  const stackPullbackBull1H =
    ema9_1H != null &&
    ema21_1H != null &&
    ema50_1H != null &&
    sma20_1H != null &&
    sma50_1H != null &&
    ema9_1H > ema21_1H &&
    ema21_1H >= ema50_1H &&
    sma20_1H >= sma50_1H &&
    price1H > ema50_1H &&
    price1H >= ema21_1H - (atr1H ?? 8) * 0.45 &&
    stDir1H > 0 &&
    diSpreadBull1H >= 4.0;
  const stackPullbackBear1H =
    ema9_1H != null &&
    ema21_1H != null &&
    ema50_1H != null &&
    sma20_1H != null &&
    sma50_1H != null &&
    ema9_1H < ema21_1H &&
    ema21_1H <= ema50_1H &&
    sma20_1H <= sma50_1H &&
    price1H < ema50_1H &&
    price1H <= ema21_1H + (atr1H ?? 8) * 0.45 &&
    stDir1H < 0 &&
    diSpreadBear1H >= 4.0;

  // Deduplicated Trend Cluster for 1H: Supertrend + MA alignment OR dual EMA+SMA stack OR clean all-4-MA breakout/breakdown
  const bullCluster1H =
    stackPullbackBull1H ||
    ((emaBull1H || smaBull1H || emaFastBull1H) && stDir1H > 0) ||
    (emaBull1H && smaBull1H) ||
    maBreakoutBull1H;
  const bearCluster1H =
    stackPullbackBear1H ||
    ((emaBear1H || smaBear1H || emaFastBear1H) && stDir1H < 0) ||
    (emaBear1H && smaBear1H) ||
    maBreakdownBear1H;
  const fullClusterBull1H = emaBull1H && smaBull1H && stDir1H > 0 && longTermBull1H;
  const fullClusterBear1H = emaBear1H && smaBear1H && stDir1H < 0 && longTermBear1H;

  const minAdx1H = mode === 'SURE' ? 19 : 18;
  const diSpreadBull = diSpreadBull1H;
  const diSpreadBear = diSpreadBear1H;
  const adxOkStandard1H = adxVal1H != null && adxVal1H >= minAdx1H;
  const adxOkReversal1H =
    adxVal1H != null &&
    ((maBreakoutBull1H &&
      diSpreadBull > 0 &&
      adxVal1H >=
        (diSpreadBull >= 10.0 && emaBull1H && stDir1H > 0
          ? 13.0
          : diSpreadBull >= 10.0 && stDir1H > 0
          ? 14.5
          : diSpreadBull >= 8.0 && emaBull1H && stDir1H > 0
          ? 15.5
          : emaBull1H &&
            (diSpreadBull >= 6.0 ||
              (diSpreadBull >= 4.0 && (sma50_1H == null || price1H > sma50_1H)))
          ? 17.5
          : mode === 'SURE'
          ? diSpreadBull >= 8.0
            ? 19.0
            : minAdx1H
          : 17.5)) ||
      (maBreakdownBear1H &&
        diSpreadBear > 0 &&
        adxVal1H >=
          (diSpreadBear >= 10.0 && emaBear1H && stDir1H < 0
            ? 13.0
            : diSpreadBear >= 10.0 && stDir1H < 0
            ? 14.5
            : diSpreadBear >= 8.0 && emaBear1H && stDir1H < 0
            ? 15.5
            : emaBear1H &&
              (diSpreadBear >= 6.0 ||
                (diSpreadBear >= 4.0 && (sma50_1H == null || price1H < sma50_1H)))
            ? 17.5
            : mode === 'SURE'
            ? diSpreadBear >= 8.0
              ? 19.0
              : minAdx1H
            : 17.5)));
  const adxOk1H = adxOkStandard1H || adxOkReversal1H;
  const dmiBull1H = diSpreadBull > 1.5 || (maBreakoutBull1H && diSpreadBull > 0);
  const dmiBear1H = diSpreadBear > 1.5 || (maBreakdownBear1H && diSpreadBear > 0);

  let bias1H: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = 'NEUTRAL';
  if (bullCluster1H && dmiBull1H && adxOk1H) bias1H = 'BULLISH';
  else if (bearCluster1H && dmiBear1H && adxOk1H) bias1H = 'BEARISH';

  const struct15m = detectMarketStructure15m(closed15m);
  const lastClosed1HBar = closed1H[closed1H.length - 1];
  const lastClosed15mBar = closed15m[closed15m.length - 1];
  const atr15mFor1HGuard = getLatestAtrSafe(closed15m, 14) ?? (atr1H ? atr1H * 0.5 : 8);

  const c15m = closed15m.map((c) => c.close);
  const price15m = c15m[c15m.length - 1];
  const ema9_15m = lastNonNull(emaArray(c15m, 9)).value;
  const ema21_15m = lastNonNull(emaArray(c15m, 21)).value;
  const ema50_15m = lastNonNull(emaArray(c15m, 50)).value;
  const st15m = supertrendSeries(closed15m, 10, 3);
  const stDir15m = st15m.dir[st15m.dir.length - 1] ?? 0;
  const dmi15m = dmiAdxSeries(closed15m, 14);
  const adx15m = lastNonNull(dmi15m.adx).value;
  const plusDI15m = lastNonNull(dmi15m.plusDI).value;
  const minusDI15m = lastNonNull(dmi15m.minusDI).value;

  const emaFlow15mBull =
    adx15m != null &&
    adx15m >= 18 &&
    plusDI15m != null &&
    minusDI15m != null &&
    plusDI15m - minusDI15m >= 2.0 &&
    stDir15m > 0 &&
    ema9_15m != null &&
    ema21_15m != null &&
    ema50_15m != null &&
    price15m > ema9_15m &&
    ema9_15m > ema21_15m &&
    ema21_15m >= ema50_15m;
  const emaFlow15mBear =
    adx15m != null &&
    adx15m >= 18 &&
    plusDI15m != null &&
    minusDI15m != null &&
    minusDI15m - plusDI15m >= 2.0 &&
    stDir15m < 0 &&
    ema9_15m != null &&
    ema21_15m != null &&
    ema50_15m != null &&
    price15m < ema9_15m &&
    ema9_15m < ema21_15m &&
    ema21_15m <= ema50_15m;

  let bias1HLiveReversed = false;
  if (mode === 'SURE' && bias1H !== 'NEUTRAL' && lastClosed1HBar && lastClosed15mBar) {
    const strongCounter15Bull =
      bias1H === 'BEARISH' &&
      emaFlow15mBull &&
      struct15m.direction === 'BULLISH' &&
      adx15m != null &&
      adx15m >= 20 &&
      ema9_1H != null &&
      price15m > ema9_1H;
    const strongCounter15Bear =
      bias1H === 'BULLISH' &&
      emaFlow15mBear &&
      struct15m.direction === 'BEARISH' &&
      adx15m != null &&
      adx15m >= 20 &&
      ema9_1H != null &&
      price15m < ema9_1H;

    if (
      strongCounter15Bull ||
      (bias1H === 'BEARISH' &&
        lastClosed15mBar.close > lastClosed1HBar.close + atr15mFor1HGuard * 0.75 &&
        lastClosed15mBar.close > lastClosed15mBar.open &&
        struct15m.direction !== 'BEARISH')
    ) {
      bias1H = 'NEUTRAL';
      bias1HLiveReversed = true;
    } else if (
      strongCounter15Bear ||
      (bias1H === 'BULLISH' &&
        lastClosed15mBar.close < lastClosed1HBar.close - atr15mFor1HGuard * 0.75 &&
        lastClosed15mBar.close < lastClosed15mBar.open &&
        struct15m.direction !== 'BULLISH')
    ) {
      bias1H = 'NEUTRAL';
      bias1HLiveReversed = true;
    }
  }

  // When 1H is mid-transition (NEUTRAL) with supportive fast 1H/Supertrend posture
  // and 15M printing strong directional ADX >= 19 + EMA flow, promote effectiveBias1H while keeping trend1H.bias truthful.
  const minAdx1HLeadOk = adxVal1H != null && adxVal1H >= 15;
  const fast1HOkBull =
    emaFastBull1H ||
    (ema9_1H != null &&
      price1H > ema9_1H &&
      (ema9Prev_1H == null || ema9_1H > ema9Prev_1H || price1H > (ema21_1H ?? ema9_1H) || stDir1H > 0));
  const fast1HOkBear =
    emaFastBear1H ||
    (ema9_1H != null &&
      price1H < ema9_1H &&
      (ema9Prev_1H == null || ema9_1H < ema9Prev_1H || price1H < (ema21_1H ?? ema9_1H) || stDir1H < 0));
  const lead15mBull =
    mode === 'SURE' &&
    bias1H === 'NEUTRAL' &&
    minAdx1HLeadOk &&
    diSpreadBull >= 1.5 &&
    fast1HOkBull &&
    (struct15m.direction === 'BULLISH' || struct15m.direction === 'NEUTRAL') &&
    emaFlow15mBull &&
    adx15m != null &&
    adx15m >= 19;
  const lead15mBear =
    mode === 'SURE' &&
    bias1H === 'NEUTRAL' &&
    minAdx1HLeadOk &&
    diSpreadBear >= 1.5 &&
    fast1HOkBear &&
    (struct15m.direction === 'BEARISH' || struct15m.direction === 'NEUTRAL') &&
    emaFlow15mBear &&
    adx15m != null &&
    adx15m >= 19;
  const is15mLed = lead15mBull || lead15mBear;
  const effectiveBias1H: 'BULLISH' | 'BEARISH' | 'NEUTRAL' =
    bias1H !== 'NEUTRAL' ? bias1H : lead15mBull ? 'BULLISH' : lead15mBear ? 'BEARISH' : 'NEUTRAL';

  const telemetryDir: 'BULLISH' | 'BEARISH' | 'NEUTRAL' =
    effectiveBias1H !== 'NEUTRAL' ? effectiveBias1H : struct15m.direction;

  let score1H = 0;
  if (bias1H !== 'NEUTRAL') {
    const fullStack = bias1H === 'BULLISH' ? fullClusterBull1H : fullClusterBear1H;
    // Unified Trend Cluster contributes up to 8 pts (never double-counted per MA)
    score1H += fullStack ? 8 : 6;
    // ADX & DMI directional strength contributes up to 7 pts
    score1H += adxVal1H != null && adxVal1H >= 25 ? 4 : 3;
    score1H += 3; // DMI alignment confirmed
  } else if (is15mLed) {
    score1H = 12;
  } else if (bullCluster1H || bearCluster1H) {
    score1H += 5;
    if (dmiBull1H || dmiBear1H) score1H += 2;
  } else if (
    stDir1H !== 0 &&
    ((stDir1H > 0 && struct15m.direction === 'BULLISH') ||
      (stDir1H < 0 && struct15m.direction === 'BEARISH'))
  ) {
    // 1H Supertrend already aligns with emerging 15M transition while ADX/EMA catch up
    score1H += adxVal1H != null && adxVal1H >= 16 ? 5 : 4;
  }

  const trend1H: Trend1HSummary = {
    bias: bias1H,
    emaAlignment: emaBull1H
      ? '9 > 21 >= 50 Bullish'
      : emaBear1H
      ? '9 < 21 <= 50 Bearish'
      : emaFastBull1H
      ? 'Price > EMA9 > EMA21 (Bullish)'
      : emaFastBear1H
      ? 'Price < EMA9 < EMA21 (Bearish)'
      : 'Mixed/Flat',
    smaAlignment: smaBull1H ? 'Price > SMA20 >= SMA50' : smaBear1H ? 'Price < SMA20 <= SMA50' : 'Mixed/Flat',
    supertrendDir: stDir1H > 0 ? 'BULLISH' : stDir1H < 0 ? 'BEARISH' : 'NEUTRAL',
    adxValue: adxVal1H != null ? Number(adxVal1H.toFixed(1)) : null,
    plusDI: plusDI1H != null ? Number(plusDI1H.toFixed(1)) : null,
    minusDI: minusDI1H != null ? Number(minusDI1H.toFixed(1)) : null,
    summary:
      bias1H !== 'NEUTRAL'
        ? `1H major trend ${bias1H}: EMA/SMA/Supertrend cluster aligned, ADX ${adxVal1H?.toFixed(1)}, DMI (+${plusDI1H?.toFixed(1)}/-${minusDI1H?.toFixed(1)}).`
        : is15mLed
        ? `15M-Led Intraday Trend ${effectiveBias1H}: 1H EMA9/21 supports flow while 15M ADX ${adx15m?.toFixed(1)}, EMA9/21/50, Supertrend & structure confirm.`
        : bias1HLiveReversed
        ? `1H trend paused (current 15M broke decisively across prior closed 1H close ${lastClosed1HBar?.close?.toFixed(2)} — active intraday reversal).`
        : `1H trend NEUTRAL (${stDir1H > 0 ? 'ST Bull' : 'ST Bear'}, ADX ${adxVal1H?.toFixed(1) ?? 'N/A'} — awaiting clear aligned trend).`,
  };

  // =========================================================================
  // 2. 15M — MARKET STRUCTURE (20 points max)
  // =========================================================================
  const rsi15m = lastNonNull(rsiArray(c15m, 14)).value;
  const macd15m = macdSeries(c15m, 12, 26, 9);
  const bb15m = bollingerArrays(c15m, 20, 2);
  const bbU15m = lastNonNull(bb15m.upper).value;
  const bbL15m = lastNonNull(bb15m.lower).value;
  const bbM15m = lastNonNull(bb15m.mid).value;

  const bbWidth15mPct = bbU15m && bbL15m && bbM15m ? ((bbU15m - bbL15m) / bbM15m) * 100 : 0;
  const bbPos15m = bbU15m && bbL15m && bbU15m > bbL15m ? (price15m - bbL15m) / (bbU15m - bbL15m) : 0.5;
  const bbContext15m =
    bbWidth15mPct < 0.12
      ? 'Tight Volatility Squeeze'
      : bbPos15m > 0.96
      ? 'Extended Upper Band'
      : bbPos15m < 0.04
      ? 'Extended Lower Band'
      : `Healthy Envelope (${Math.round(bbPos15m * 100)}%B)`;

  const matchingEmaFlow15m =
    (effectiveBias1H === 'BULLISH' && emaFlow15mBull) ||
    (effectiveBias1H === 'BEARISH' && emaFlow15mBear);
  const agreesWith1H =
    effectiveBias1H !== 'NEUTRAL' &&
    (struct15m.direction === effectiveBias1H || (struct15m.direction === 'NEUTRAL' && matchingEmaFlow15m));
  const opposingChoch15m =
    (effectiveBias1H === 'BULLISH' && struct15m.chochDetected === 'BEARISH') ||
    (effectiveBias1H === 'BEARISH' && struct15m.chochDetected === 'BULLISH');
  const hasBosOrChoch15m =
    !opposingChoch15m &&
    ((effectiveBias1H === 'BULLISH' && (struct15m.bosDetected === 'BULLISH' || struct15m.chochDetected === 'BULLISH')) ||
      (effectiveBias1H === 'BEARISH' && (struct15m.bosDetected === 'BEARISH' || struct15m.chochDetected === 'BEARISH')));
  const hasBosOrChochTelemetry15m =
    (telemetryDir === 'BULLISH' && (struct15m.bosDetected === 'BULLISH' || struct15m.chochDetected === 'BULLISH')) ||
    (telemetryDir === 'BEARISH' && (struct15m.bosDetected === 'BEARISH' || struct15m.chochDetected === 'BEARISH'));

  const rsi15mMinBull = mode === 'SURE' ? (bbPos15m >= 0.1 ? 41 : 44) : 42;
  const rsi15mMaxBull = mode === 'SURE' ? 68 : 80;
  const rsi15mMinBear = mode === 'SURE' ? 34 : 20;
  const rsi15mMaxBear = mode === 'SURE' ? (bbPos15m <= 0.9 ? 59 : 56) : 58;

  const rsi15mOk =
    telemetryDir === 'BULLISH'
      ? rsi15m != null && rsi15m >= rsi15mMinBull && rsi15m <= rsi15mMaxBull
      : telemetryDir === 'BEARISH'
      ? rsi15m != null && rsi15m >= rsi15mMinBear && rsi15m <= rsi15mMaxBear
      : false;
  const macd15mOk =
    telemetryDir === 'BULLISH'
      ? macd15m.hist != null &&
        (macd15m.hist > 0 ||
          (mode === 'ANALYSIS' && macd15m.prevHist != null && macd15m.hist > macd15m.prevHist))
      : telemetryDir === 'BEARISH'
      ? macd15m.hist != null &&
        (macd15m.hist < 0 ||
          (mode === 'ANALYSIS' && macd15m.prevHist != null && macd15m.hist < macd15m.prevHist))
      : false;
  const bbNotOverextended =
    bbWidth15mPct >= 0.12 &&
    (telemetryDir === 'BULLISH'
      ? bbPos15m <= (mode === 'SURE' ? 0.94 : 0.96)
      : telemetryDir === 'BEARISH'
      ? bbPos15m >= (mode === 'SURE' ? 0.06 : 0.04)
      : false);

  let score15m = 0;
  if (agreesWith1H) {
    score15m += 7;
    if (hasBosOrChoch15m) score15m += 5;
    else if (matchingEmaFlow15m) score15m += 3;
    if (rsi15mOk) score15m += 3;
    if (macd15mOk) score15m += 3;
    if (bbNotOverextended) score15m += 2;
  } else if (effectiveBias1H === 'NEUTRAL' && struct15m.direction !== 'NEUTRAL') {
    score15m += 4;
    if (hasBosOrChochTelemetry15m) score15m += 3;
    if (rsi15mOk) score15m += 2;
    if (macd15mOk) score15m += 2;
    if (bbNotOverextended) score15m += 1;
  } else if (struct15m.direction !== 'NEUTRAL') {
    score15m += 4;
  }

  const structure15M: Structure15MSummary = {
    direction: struct15m.direction,
    bosDetected: struct15m.bosDetected,
    chochDetected: struct15m.chochDetected,
    lastSwingHigh:
      struct15m.lastSwingHigh != null ? translateToSpot(datasets.tf15m, struct15m.lastSwingHigh) : null,
    lastSwingLow:
      struct15m.lastSwingLow != null ? translateToSpot(datasets.tf15m, struct15m.lastSwingLow) : null,
    agreesWith1H,
    rsiValue: rsi15m != null ? Number(rsi15m.toFixed(1)) : null,
    macdHist: macd15m.hist != null ? Number(macd15m.hist.toFixed(2)) : null,
    bollingerContext: bbContext15m,
    summary: agreesWith1H
      ? `15M agrees with ${is15mLed ? 'intraday' : '1H'} bias (${struct15m.direction}${struct15m.direction === 'NEUTRAL' && matchingEmaFlow15m ? '/EMA-Flow' : ''}) — BOS:${struct15m.bosDetected} CHoCH:${struct15m.chochDetected}, RSI ${rsi15m?.toFixed(1)}, ${bbContext15m}.`
      : `15M structure (${struct15m.direction}) conflicts or lacks confirmation vs 1H (${effectiveBias1H}).`,
  };

  // =========================================================================
  // 3. 5M — ENTRY SETUP & LIQUIDITY SWEEP / RETEST (25 pts + 15 pts)
  // =========================================================================
  const atr5mCandidate = getLatestAtrSafe(closed5m, 14);
  const atr5mRaw = atr5mCandidate != null && Number.isFinite(atr5mCandidate) && atr5mCandidate > 0 ? atr5mCandidate : 2.5;
  const price5m = closed5m[closed5m.length - 1].close;
  const atr5mPct = price5m > 0 ? (atr5mRaw / price5m) * 100 : 0;
  const volatilityRegime5m: Setup5MSummary['volatilityRegime'] =
    atr5mPct < 0.025 ? 'TOO_LOW' : atr5mPct > 1.3 ? 'TOO_HIGH' : 'VALID';

  const sr5m = computeSupportResistance(closed5m);
  const nearestSupportRaw = sr5m.supportLevels[0] ?? null;
  const nearestResistanceRaw = sr5m.resistanceLevels[0] ?? null;
  const zones5m = detectDemandSupplyZones(closed5m, atr5mRaw);
  const sweepRetest5m = detectSweepAndRetest5m(
    closed5m,
    telemetryDir,
    atr5mRaw,
    nearestSupportRaw,
    nearestResistanceRaw,
    zones5m.demandZone,
    zones5m.supplyZone
  );

  const volInfo5m = getEffectiveVolumes(closed5m);
  const volMa5m = lastNonNull(smaArray(volInfo5m.volumes, 20)).value ?? 1;
  const volRatio5m = volInfo5m.volumes[volInfo5m.volumes.length - 1] / Math.max(1, volMa5m);
  const obv5m = obvSeries(closed5m, 20);
  const obvBull5m = obv5m.obv != null && obv5m.signal != null && obv5m.obv >= obv5m.signal;
  const obvBear5m = obv5m.obv != null && obv5m.signal != null && obv5m.obv <= obv5m.signal;

  const volumeConfirmed5m = volRatio5m >= 0.85;
  const obvAligned5m =
    telemetryDir === 'BULLISH' ? obvBull5m : telemetryDir === 'BEARISH' ? obvBear5m : false;

  const c5m = closed5m.map((c) => c.close);
  const ema9_5m = lastNonNull(emaArray(c5m, 9)).value;
  const ema21_5m = lastNonNull(emaArray(c5m, 21)).value;
  const ema50_5m = lastNonNull(emaArray(c5m, 50)).value;
  const rsi5m = lastNonNull(rsiArray(c5m, 14)).value;
  const bb5m = bollingerArrays(c5m, 20, 2);
  const bbU5m = lastNonNull(bb5m.upper).value;
  const bbL5m = lastNonNull(bb5m.lower).value;
  const bbPos5m = bbU5m != null && bbL5m != null && bbU5m > bbL5m ? (price5m - bbL5m) / (bbU5m - bbL5m) : 0.5;
  const st5m = supertrendSeries(closed5m, 10, 3);
  const stDir5m = st5m.dir[st5m.dir.length - 1] ?? 0;

  const sweepMatchesTelemetry =
    (telemetryDir === 'BULLISH' && sweepRetest5m.liquiditySweep === 'BULLISH_SWEEP') ||
    (telemetryDir === 'BEARISH' && sweepRetest5m.liquiditySweep === 'BEARISH_SWEEP');
  const sweepMatchesDir = effectiveBias1H !== 'NEUTRAL' && sweepMatchesTelemetry;

  const spotEma21_5m = ema21_5m != null ? translateToSpot(datasets.tf5m, ema21_5m) : null;
  const spotEntryProbe = Number(quote.mid.toFixed(2));
  const emaDist5mInAtr =
    spotEma21_5m != null && atr5mRaw > 0
      ? telemetryDir === 'BULLISH'
        ? (spotEntryProbe - spotEma21_5m) / atr5mRaw
        : telemetryDir === 'BEARISH'
        ? (spotEma21_5m - spotEntryProbe) / atr5mRaw
        : 0
      : 0;
  const notChasing5m =
    mode === 'ANALYSIS' ||
    (emaDist5mInAtr <= 1.75 &&
      (telemetryDir === 'BULLISH'
        ? (rsi5m == null || (rsi5m >= 38 && rsi5m <= 76)) && bbPos5m <= 0.985
        : telemetryDir === 'BEARISH'
        ? (rsi5m == null || (rsi5m >= 24 && rsi5m <= 62)) && bbPos5m >= 0.015
        : false));

  const retestTouchTol = atr5mRaw * 0.18;
  const setup5mBull =
    telemetryDir === 'BULLISH' &&
    volatilityRegime5m === 'VALID' &&
    ema9_5m != null &&
    ema21_5m != null &&
    (price5m > ema21_5m ||
      ((sweepMatchesTelemetry || sweepRetest5m.retestConfirmed) &&
        price5m >= Math.min(ema9_5m, ema21_5m) - retestTouchTol)) &&
    (mode === 'SURE'
      ? stDir5m > 0 || ema9_5m >= ema21_5m
      : stDir5m > 0 || ema9_5m >= ema21_5m * 0.9995 || (ema50_5m != null && ema21_5m > ema50_5m));
  const setup5mBear =
    telemetryDir === 'BEARISH' &&
    volatilityRegime5m === 'VALID' &&
    ema9_5m != null &&
    ema21_5m != null &&
    (price5m < ema21_5m ||
      ((sweepMatchesTelemetry || sweepRetest5m.retestConfirmed) &&
        price5m <= Math.max(ema9_5m, ema21_5m) + retestTouchTol)) &&
    (mode === 'SURE'
      ? stDir5m < 0 || ema9_5m <= ema21_5m
      : stDir5m < 0 || ema9_5m <= ema21_5m * 1.0005 || (ema50_5m != null && ema21_5m < ema50_5m));

  const direction5m: Setup5MSummary['direction'] = setup5mBull
    ? 'BULLISH'
    : setup5mBear
    ? 'BEARISH'
    : 'NEUTRAL';

  const st5mMatchesDir =
    (telemetryDir === 'BULLISH' && stDir5m > 0) || (telemetryDir === 'BEARISH' && stDir5m < 0);

  // Gate 4 evaluates 5M setup, liquidity sweep/retest, and anti-chasing against telemetryDir
  // (Gate 2 & Gate 3 independently enforce 1H trend & 15M agreement before any entry fires)
  const cleanContinuation5m =
    st5mMatchesDir &&
    ema9_5m != null &&
    ema21_5m != null &&
    (telemetryDir === 'BULLISH'
      ? ema9_5m > ema21_5m &&
        (ema50_5m == null || price5m >= ema50_5m) &&
        emaDist5mInAtr >= -0.35 &&
        emaDist5mInAtr <= 1.5
      : ema9_5m < ema21_5m &&
        (ema50_5m == null || price5m <= ema50_5m) &&
        emaDist5mInAtr >= -0.35 &&
        emaDist5mInAtr <= 1.5);
  const lastClosed5m = closed5m[closed5m.length - 1];
  const opposingBody5m =
    telemetryDir === 'BULLISH'
      ? lastClosed5m.open - lastClosed5m.close
      : telemetryDir === 'BEARISH'
      ? lastClosed5m.close - lastClosed5m.open
      : 0;
  const opposing5mCandleBlocked = mode === 'SURE' && opposingBody5m >= atr5mRaw * 0.55;

  const lastClosed15mForWick = closed15m[closed15m.length - 1];
  const range15mWick = lastClosed15mForWick ? Math.max(0.01, lastClosed15mForWick.high - lastClosed15mForWick.low) : 0;
  const oppWickRatio15m =
    lastClosed15mForWick && range15mWick > 0.01
      ? telemetryDir === 'BULLISH'
        ? (lastClosed15mForWick.high - Math.max(lastClosed15mForWick.open, lastClosed15mForWick.close)) / range15mWick
        : telemetryDir === 'BEARISH'
        ? (Math.min(lastClosed15mForWick.open, lastClosed15mForWick.close) - lastClosed15mForWick.low) / range15mWick
        : 0
      : 0;
  const spot15mHigh = lastClosed15mForWick ? translateToSpot(datasets.tf15m, lastClosed15mForWick.high) : null;
  const spot15mLow = lastClosed15mForWick ? translateToSpot(datasets.tf15m, lastClosed15mForWick.low) : null;
  const rejection15mBlocked =
    mode === 'SURE' &&
    lastClosed15mForWick != null &&
    range15mWick >= atr15mFor1HGuard * 0.4 &&
    oppWickRatio15m >= 0.68 &&
    (telemetryDir === 'BULLISH'
      ? spot15mHigh != null && spotEntryProbe <= spot15mHigh
      : telemetryDir === 'BEARISH'
      ? spot15mLow != null && spotEntryProbe >= spot15mLow
      : false);

  const flow5mOk =
    st5mMatchesDir &&
    ema9_5m != null &&
    ema21_5m != null &&
    (telemetryDir === 'BULLISH' ? ema9_5m > ema21_5m : ema9_5m < ema21_5m) &&
    emaDist5mInAtr >= -0.3 &&
    emaDist5mInAtr <= 1.35;

  const setupComplete =
    telemetryDir !== 'NEUTRAL' &&
    direction5m !== 'NEUTRAL' &&
    volatilityRegime5m === 'VALID' &&
    notChasing5m &&
    !opposing5mCandleBlocked &&
    !rejection15mBlocked &&
    (mode === 'SURE'
      ? sweepRetest5m.retestConfirmed
      : sweepRetest5m.retestConfirmed || sweepMatchesTelemetry || st5mMatchesDir);

  let score5mSetup = 0;
  if (direction5m !== 'NEUTRAL') score5mSetup += 10;
  if (volatilityRegime5m === 'VALID') score5mSetup += 5;
  if (
    (telemetryDir === 'BULLISH' && (nearestSupportRaw != null || zones5m.demandZone != null)) ||
    (telemetryDir === 'BEARISH' && (nearestResistanceRaw != null || zones5m.supplyZone != null))
  ) {
    score5mSetup += 5;
  }
  if (volumeConfirmed5m && obvAligned5m) score5mSetup += 5;
  else if (obvAligned5m || volumeConfirmed5m) score5mSetup += 2;

  let scoreSweepRetest = 0;
  if (sweepMatchesTelemetry && sweepRetest5m.retestConfirmed && direction5m !== 'NEUTRAL') scoreSweepRetest = 15;
  else if (sweepMatchesTelemetry && direction5m !== 'NEUTRAL') scoreSweepRetest = 11;
  else if (sweepRetest5m.retestConfirmed && direction5m !== 'NEUTRAL') scoreSweepRetest = 11;
  else if (sweepMatchesTelemetry || sweepRetest5m.retestConfirmed) scoreSweepRetest = 8;
  else if ((cleanContinuation5m || flow5mOk) && direction5m !== 'NEUTRAL') scoreSweepRetest = 8;

  const setup5M: Setup5MSummary = {
    direction: direction5m,
    liquiditySweep: sweepRetest5m.liquiditySweep,
    retestConfirmed: sweepRetest5m.retestConfirmed,
    nearestSupport: nearestSupportRaw != null ? translateToSpot(datasets.tf5m, nearestSupportRaw) : null,
    nearestResistance: nearestResistanceRaw != null ? translateToSpot(datasets.tf5m, nearestResistanceRaw) : null,
    demandZone: zones5m.demandZone
      ? [
          translateToSpot(datasets.tf5m, zones5m.demandZone[0]),
          translateToSpot(datasets.tf5m, zones5m.demandZone[1]),
        ]
      : null,
    supplyZone: zones5m.supplyZone
      ? [
          translateToSpot(datasets.tf5m, zones5m.supplyZone[0]),
          translateToSpot(datasets.tf5m, zones5m.supplyZone[1]),
        ]
      : null,
    volatilityRegime: volatilityRegime5m,
    atrValue: Number(atr5mRaw.toFixed(2)),
    volumeConfirmed: volumeConfirmed5m,
    obvAligned: obvAligned5m,
    setupComplete,
    summary: setupComplete
      ? `5M ${direction5m} setup validated (Sweep:${sweepRetest5m.liquiditySweep}, Retest:${sweepRetest5m.retestConfirmed ? 'YES' : 'NO'}, ATR $${atr5mRaw.toFixed(2)}).`
      : rejection15mBlocked
      ? `Blocked: latest closed 15M bar printed ${Math.round(oppWickRatio15m * 100)}% opposing rejection wick without breakout.`
      : opposing5mCandleBlocked
      ? `Blocked: latest closed 5M candle moved strongly against ${telemetryDir} (${(opposingBody5m / atr5mRaw).toFixed(2)}×ATR).`
      : `5M setup incomplete (${direction5m}, Volatility:${volatilityRegime5m}, Sweep:${sweepRetest5m.liquiditySweep}, Retest:${sweepRetest5m.retestConfirmed ? 'YES' : 'NO'}).`,
  };

  // =========================================================================
  // 4. 1M — FINAL CLOSED-CANDLE ENTRY CONFIRMATION (15 points max)
  // =========================================================================
  const c1m = closed1m.map((c) => c.close);
  const lastClosed1m = closed1m[closed1m.length - 1];
  const ema9_1m = lastNonNull(emaArray(c1m, 9)).value;
  const ema21_1m = lastNonNull(emaArray(c1m, 21)).value;
  const st1m = supertrendSeries(closed1m, 10, 3);
  const stDir1m = st1m.dir[st1m.dir.length - 1] ?? 0;
  const rsi1m = lastNonNull(rsiArray(c1m, 14)).value;
  const macd1m = macdSeries(c1m, 12, 26, 9);
  const dmi1m = dmiAdxSeries(closed1m, 14);
  const plusDI1m = lastNonNull(dmi1m.plusDI).value;
  const minusDI1m = lastNonNull(dmi1m.minusDI).value;
  const volInfo1m = getEffectiveVolumes(closed1m);
  const volMa1m = lastNonNull(smaArray(volInfo1m.volumes, 20)).value ?? 1;
  const volRatio1m = volInfo1m.volumes[volInfo1m.volumes.length - 1] / Math.max(1, volMa1m);

  const barRange1m = Math.max(0.01, lastClosed1m.high - lastClosed1m.low);
  const bodyRatio1m = Math.abs(lastClosed1m.close - lastClosed1m.open) / barRange1m;
  const upperWickRatio1m = (lastClosed1m.high - Math.max(lastClosed1m.open, lastClosed1m.close)) / barRange1m;
  const lowerWickRatio1m = (Math.min(lastClosed1m.open, lastClosed1m.close) - lastClosed1m.low) / barRange1m;
  const minBodyRatio1m = mode === 'SURE' ? 0.08 : 0.08;
  const closedBullCandle =
    lastClosed1m.close > lastClosed1m.open &&
    bodyRatio1m >= minBodyRatio1m &&
    (mode === 'ANALYSIS' || upperWickRatio1m <= 0.52);
  const closedBearCandle =
    lastClosed1m.close < lastClosed1m.open &&
    bodyRatio1m >= minBodyRatio1m &&
    (mode === 'ANALYSIS' || lowerWickRatio1m <= 0.52);

  const emaAligned1m =
    telemetryDir === 'BULLISH'
      ? ema9_1m != null && ema21_1m != null && lastClosed1m.close > ema9_1m && ema9_1m >= ema21_1m
      : telemetryDir === 'BEARISH'
      ? ema9_1m != null && ema21_1m != null && lastClosed1m.close < ema9_1m && ema9_1m <= ema21_1m
      : false;
  const priceClearedEmas1m =
    telemetryDir === 'BULLISH'
      ? ema9_1m != null && ema21_1m != null && lastClosed1m.close > ema9_1m && lastClosed1m.close > ema21_1m
      : telemetryDir === 'BEARISH'
      ? ema9_1m != null && ema21_1m != null && lastClosed1m.close < ema9_1m && lastClosed1m.close < ema21_1m
      : false;
  const emaPullbackAligned1m =
    telemetryDir === 'BULLISH'
      ? ema9_1m != null && ema21_1m != null && ema9_1m >= ema21_1m && lastClosed1m.close > ema21_1m
      : telemetryDir === 'BEARISH'
      ? ema9_1m != null && ema21_1m != null && ema9_1m <= ema21_1m && lastClosed1m.close < ema21_1m
      : false;
  const supertrendAligned1m =
    telemetryDir === 'BULLISH' ? stDir1m > 0 : telemetryDir === 'BEARISH' ? stDir1m < 0 : false;
  const rsiMomentumOk1m =
    telemetryDir === 'BULLISH'
      ? rsi1m != null && rsi1m >= 38 && rsi1m <= (mode === 'SURE' ? 78 : 80)
      : telemetryDir === 'BEARISH'
      ? rsi1m != null && rsi1m >= (mode === 'SURE' ? 22 : 20) && rsi1m <= 62
      : false;
  const macdMomentumOk1m =
    telemetryDir === 'BULLISH'
      ? macd1m.hist != null && (macd1m.hist > 0 || (macd1m.prevHist != null && macd1m.hist > macd1m.prevHist))
      : telemetryDir === 'BEARISH'
      ? macd1m.hist != null && (macd1m.hist < 0 || (macd1m.prevHist != null && macd1m.hist < macd1m.prevHist))
      : false;
  const dmiAligned1m =
    telemetryDir === 'BULLISH'
      ? plusDI1m != null && minusDI1m != null && plusDI1m > minusDI1m
      : telemetryDir === 'BEARISH'
      ? plusDI1m != null && minusDI1m != null && minusDI1m > plusDI1m
      : false;
  const volumeOk1m =
    lastClosed1m.volume === 0 || volInfo1m.volumeType === 'TICK_PROXY'
      ? barRange1m >= atr5mRaw * 0.1 || volRatio5m >= 0.65
      : mode === 'SURE'
      ? volRatio1m >= 0.55 || (volRatio1m >= 0.3 && volRatio5m >= 0.9)
      : volRatio1m >= 0.55 || volRatio5m >= 0.7;
  const candleDirMatches =
    (telemetryDir === 'BULLISH' && closedBullCandle) || (telemetryDir === 'BEARISH' && closedBearCandle);

  // If 1m candles come from delayed futures (GC=F), enforce strict directional Spot drift & verify fresh Spot 1m closed bars
  const spot1mClose = translateToSpot(datasets.tf1m, lastClosed1m.close);
  const isDelayedFutures1m = datasets.tf1m.candleSource.includes('GC=F');
  const gcf1mLagSec = Math.max(0, nowSec - lastClosed1m.time);
  const closedSpotHistory = datasets.spot1mHistory
    ? sliceClosedCandles(datasets.spot1mHistory, '1m', nowSec).closed
    : [];
  const lastSpotClosed1m =
    closedSpotHistory.length > 0 ? closedSpotHistory[closedSpotHistory.length - 1] : null;
  const hasFreshSpotClosedTail =
    lastSpotClosed1m != null && nowSec - lastSpotClosed1m.time <= 240;

  let futuresSpotDriftOk = true;
  let liveSpot1mConflictReason = '';
  if (mode === 'SURE' && isDelayedFutures1m) {
    const adverseDrift =
      telemetryDir === 'BEARISH'
        ? spotEntryProbe - spot1mClose
        : telemetryDir === 'BULLISH'
        ? spot1mClose - spotEntryProbe
        : 0;
    const favorableDrift =
      telemetryDir === 'BEARISH'
        ? spot1mClose - spotEntryProbe
        : telemetryDir === 'BULLISH'
        ? spotEntryProbe - spot1mClose
        : 0;
    const maxAdverseDrift = Math.min(2.75, atr5mRaw * 0.35);
    const maxFavorableChase = Math.min(6.0, atr5mRaw * 0.85);
    if (adverseDrift > maxAdverseDrift || favorableDrift > maxFavorableChase) {
      futuresSpotDriftOk = false;
      liveSpot1mConflictReason =
        adverseDrift > maxAdverseDrift
          ? `Spot reversed ${adverseDrift.toFixed(2)} vs 1M`
          : `Spot extended ${favorableDrift.toFixed(2)}`;
    } else if (gcf1mLagSec > 360 && !hasFreshSpotClosedTail) {
      futuresSpotDriftOk = false;
      liveSpot1mConflictReason = 'awaiting live Spot 1M tail';
    } else if (
      hasFreshSpotClosedTail &&
      lastSpotClosed1m != null &&
      lastSpotClosed1m.time > lastClosed1m.time
    ) {
      const spotRange = Math.max(0.01, lastSpotClosed1m.high - lastSpotClosed1m.low);
      const spotBody = lastSpotClosed1m.close - lastSpotClosed1m.open;
      if (
        telemetryDir === 'BEARISH' &&
        ((spotBody > 0 && spotBody >= Math.max(0.35, spotRange * 0.22)) ||
          spotEntryProbe > lastSpotClosed1m.high + 0.5)
      ) {
        futuresSpotDriftOk = false;
        liveSpot1mConflictReason = 'live Spot 1M bullish reversal';
      } else if (
        telemetryDir === 'BULLISH' &&
        ((spotBody < 0 && Math.abs(spotBody) >= Math.max(0.35, spotRange * 0.22)) ||
          spotEntryProbe < lastSpotClosed1m.low - 0.5)
      ) {
        futuresSpotDriftOk = false;
        liveSpot1mConflictReason = 'live Spot 1M bearish reversal';
      }
    }
  }

  const confirmed1m =
    telemetryDir !== 'NEUTRAL' &&
    candleDirMatches &&
    futuresSpotDriftOk &&
    (mode === 'ANALYSIS'
      ? (emaAligned1m || supertrendAligned1m) && dmiAligned1m && (rsiMomentumOk1m || macdMomentumOk1m)
      : (emaAligned1m || priceClearedEmas1m || (emaPullbackAligned1m && rsiMomentumOk1m && macdMomentumOk1m)) &&
        supertrendAligned1m &&
        dmiAligned1m &&
        (rsiMomentumOk1m || macdMomentumOk1m) &&
        volumeOk1m);

  let score1m = 0;
  if (candleDirMatches) score1m += 4;
  if (emaAligned1m && supertrendAligned1m) score1m += 4;
  else if (emaAligned1m || supertrendAligned1m) score1m += 3;
  if (rsiMomentumOk1m && macdMomentumOk1m) score1m += 4;
  else if (rsiMomentumOk1m || macdMomentumOk1m) score1m += 2;
  if (dmiAligned1m) score1m += 2;
  if (volumeOk1m) score1m += 1;

  const confirmedSideLabel = telemetryDir === 'BULLISH' ? 'BUY' : 'SELL';
  const confirmation1M: Confirmation1MSummary = {
    direction: confirmed1m ? confirmedSideLabel : 'WAIT',
    closedCandleTime: lastClosed1m.time * 1000,
    closedCandleBullish: lastClosed1m.close >= lastClosed1m.open,
    emaAligned: emaAligned1m,
    supertrendAligned: supertrendAligned1m,
    rsiMomentumOk: rsiMomentumOk1m,
    macdMomentumOk: macdMomentumOk1m,
    dmiAligned: dmiAligned1m,
    volumeOk: volumeOk1m,
    confirmed: confirmed1m,
    summary: confirmed1m
      ? `1M closed bar (${new Date(lastClosed1m.time * 1000).toISOString()}) confirmed ${confirmedSideLabel} with EMA/Supertrend, DMI, RSI/MACD & Volume.`
      : `1M closed bar waiting (${candleDirMatches ? 'candle OK' : 'closed candle direction unconfirmed'}, EMA:${emaAligned1m ? 'OK' : 'NO'}, ST:${supertrendAligned1m ? 'OK' : 'NO'}, DMI:${dmiAligned1m ? 'OK' : 'NO'}, Mom:${rsiMomentumOk1m && macdMomentumOk1m ? 'OK' : 'NO'}, Vol:${volumeOk1m ? 'OK' : 'NO'}, Drift:${futuresSpotDriftOk ? 'OK' : liveSpot1mConflictReason || 'NO'}).`,
  };

  // =========================================================================
  // 5. VOLUME/OBV (5 pts) + MOMENTUM (5 pts) + ALL 11 INDICATORS SNAPSHOT
  // =========================================================================
  const obv1m = obvSeries(closed1m, 20);
  const obvAligned1m =
    telemetryDir === 'BULLISH'
      ? obv1m.obv != null && obv1m.signal != null && obv1m.obv >= obv1m.signal
      : telemetryDir === 'BEARISH'
      ? obv1m.obv != null && obv1m.signal != null && obv1m.obv <= obv1m.signal
      : false;

  let scoreVolumeObv = 0;
  if (obvAligned5m && volumeConfirmed5m) scoreVolumeObv += 3;
  else if (obvAligned5m || volumeConfirmed5m) scoreVolumeObv += 1;
  if (obvAligned1m && volumeOk1m) scoreVolumeObv += 2;
  else if (obvAligned1m || volumeOk1m) scoreVolumeObv += 1;

  let scoreMomentum = 0;
  if (rsi15mOk && macd15mOk) scoreMomentum += 3;
  else if (rsi15mOk || macd15mOk) scoreMomentum += 1;
  if (rsiMomentumOk1m && macdMomentumOk1m) scoreMomentum += 2;
  else if (rsiMomentumOk1m || macdMomentumOk1m) scoreMomentum += 1;

  const { indicators: all11Indicators } = computeAll11IndicatorsSnapshot(
    closed5m,
    closed1m,
    indicatorConfigs,
    translateSnapshotLevel
  );

  // =========================================================================
  // 6. RISK MANAGEMENT & SINGLE TAKE PROFIT (ONE TP ONLY!)
  // =========================================================================
  const spotEntry = Number(quote.mid.toFixed(2));
  const candidateDirection: 'BUY' | 'SELL' | 'NONE' =
    effectiveBias1H === 'BULLISH' ? 'BUY' : effectiveBias1H === 'BEARISH' ? 'SELL' : 'NONE';

  const sessionBlockReasonOverall = mode === 'SURE' ? getSureSessionLiquidityBlockReason(nowMs) : null;
  let tradeLevels: TradeLevelsAnalysis | undefined;
  let riskGatePass = false;
  let riskGateDetail =
    sessionBlockReasonOverall ?? 'No clear directional bias for stop/target sizing.';

  if (candidateDirection !== 'NONE') {
    const maxStopDist =
      mode === 'SURE'
        ? Math.min(24.0, Math.max(15.2, Number((atr5mRaw * 2.8).toFixed(2)), Number((spotEntry * 0.0046).toFixed(2))))
        : Math.max(Math.max(0.8, Number((atr5mRaw * 0.85).toFixed(2))) + 1, Number((atr5mRaw * 3.9).toFixed(2)));
    const minStopDist = Math.max(
      0.8,
      mode === 'SURE'
        ? Math.min(Number((maxStopDist - 1.6).toFixed(2)), Number((atr5mRaw * 1.45).toFixed(2)))
        : Number((atr5mRaw * 0.85).toFixed(2))
    );
    const atrChopCeiling = Math.max(9.8, Number((spotEntry * 0.00275).toFixed(2)));
    const atrChopBlocked = mode === 'SURE' && atr5mRaw > atrChopCeiling;
    const sr15m = computeSupportResistance(closed15m);
    const sr1H = computeSupportResistance(closed1H);
    const liveProbe1HScale =
      datasets.tf1H.candleSource.includes('GC=F') && feedIntegrity.basisDiffUsd != null
        ? Number((spotEntry + feedIntegrity.basisDiffUsd).toFixed(2))
        : spotEntry;
    const unswept1HWalls = detectUnsweptMajorWalls1H(closed1H, liveProbe1HScale);
    const spotSupports5m = sr5m.supportLevels.map((s) => translateToSpot(datasets.tf5m, s)).sort((a, b) => b - a);
    const spotResistances5m = sr5m.resistanceLevels.map((r) => translateToSpot(datasets.tf5m, r)).sort((a, b) => a - b);
    const majorSupports = [
      ...sr15m.supportLevels.map((s) => translateToSpot(datasets.tf15m, s)),
      ...sr1H.supportLevels.map((s) => translateToSpot(datasets.tf1H, s)),
    ].sort((a, b) => b - a);
    const majorResistances = [
      ...sr15m.resistanceLevels.map((r) => translateToSpot(datasets.tf15m, r)),
      ...sr1H.resistanceLevels.map((r) => translateToSpot(datasets.tf1H, r)),
    ].sort((a, b) => a - b);
    const macroWallResistances = unswept1HWalls.highs
      .map((w) => ({ ...w, price: translateToSpot(datasets.tf1H, w.price) }))
      .sort((a, b) => a.price - b.price);
    const macroWallSupports = unswept1HWalls.lows
      .map((w) => ({ ...w, price: translateToSpot(datasets.tf1H, w.price) }))
      .sort((a, b) => b.price - a.price);

    const recent5mLows = detectSwings(closed5m.slice(-36), 2)
      .filter((s) => s.type === 'LOW')
      .map((s) => translateToSpot(datasets.tf5m, s.price))
      .sort((a, b) => b - a);
    const recent5mHighs = detectSwings(closed5m.slice(-36), 2)
      .filter((s) => s.type === 'HIGH')
      .map((s) => translateToSpot(datasets.tf5m, s.price))
      .sort((a, b) => a - b);
    const spotSweepLevel =
      sweepRetest5m.sweepLevel != null ? translateToSpot(datasets.tf5m, sweepRetest5m.sweepLevel) : null;

    const recent10Bars5m = closed5m.slice(-7);
    const recent10Floor5m =
      recent10Bars5m.length > 0
        ? Math.min(...recent10Bars5m.map((c) => translateToSpot(datasets.tf5m, c.low)))
        : null;
    const recent10Ceiling5m =
      recent10Bars5m.length > 0
        ? Math.max(...recent10Bars5m.map((c) => translateToSpot(datasets.tf5m, c.high)))
        : null;

    if (candidateDirection === 'BUY') {
      const sweepFloor =
        sweepMatchesDir &&
        spotSweepLevel != null &&
        spotSweepLevel < spotEntry - atr5mRaw * 0.4 &&
        spotSweepLevel >= spotEntry - atr5mRaw * 3.3
          ? spotSweepLevel
          : null;
      const demandFloor =
        setup5M.demandZone?.[0] != null &&
        setup5M.demandZone[0] < spotEntry - atr5mRaw * 0.6 &&
        setup5M.demandZone[0] >= spotEntry - atr5mRaw * 3.3
          ? setup5M.demandZone[0]
          : null;
      const structuralSupport =
        sweepFloor ??
        demandFloor ??
        spotSupports5m.find((s) => s < spotEntry - atr5mRaw * 0.6 && s >= spotEntry - atr5mRaw * 3.3) ??
        recent5mLows.find((s) => s < spotEntry - atr5mRaw * 0.6 && s >= spotEntry - atr5mRaw * 3.3) ??
        majorSupports.find((s) => s < spotEntry - atr5mRaw * 0.8 && s >= spotEntry - atr5mRaw * 3.6) ??
        null;
      const noiseFloorDist =
        mode === 'SURE'
          ? Math.max(minStopDist + 0.25, Math.min(13.8, maxStopDist - 1.0, atr5mRaw * 1.65))
          : atr5mRaw * 0.95;
      const fallbackStopDist =
        mode === 'SURE'
          ? Math.max(minStopDist + 0.5, Math.min(14.2, maxStopDist - 0.6, atr5mRaw * 2.0))
          : atr5mRaw * 1.6;
      const baseStop =
        structuralSupport != null
          ? Number(
              Math.min(
                structuralSupport - atr5mRaw * 0.35,
                spotEntry - noiseFloorDist
              ).toFixed(2)
            )
          : Number((spotEntry - fallbackStopDist).toFixed(2));
      const preCapRawStop =
        mode === 'SURE' && recent10Floor5m != null && recent10Floor5m < spotEntry
          ? Number(Math.min(baseStop, recent10Floor5m - atr5mRaw * 0.2).toFixed(2))
          : baseStop;
      const rawStop =
        mode === 'SURE'
          ? Number(
              Math.max(
                preCapRawStop,
                spotEntry - Math.min(maxStopDist, Math.max(minStopDist + 1.5, atr5mRaw * 2.2))
              ).toFixed(2)
            )
          : preCapRawStop;
      const stopDistance = Number((spotEntry - rawStop).toFixed(2));
      const validStop = stopDistance >= minStopDist && stopDistance <= maxStopDist;

      // Single Take Profit: SURE mode optimizes to 1.35R (1.30R floor) for higher TP completion rate; ANALYSIS keeps >= 1.50R
      const minRrFloor = mode === 'SURE' ? 1.3 : 1.5;
      const minTarget = spotEntry + stopDistance * (mode === 'SURE' ? (is15mLed ? 1.3 : 1.34) : 1.55);
      const maxTarget = spotEntry + stopDistance * (mode === 'SURE' ? 1.42 : 1.56);
      const targetPool = Array.from(new Set([...spotResistances5m, ...majorResistances])).sort((a, b) => a - b);
      const structuralTarget = targetPool.find((r) => r >= minTarget && r <= maxTarget);
      // Reject if an untouched major 1H resistance wall blocks clear upside
      const blockingWall = macroWallResistances.find((w) => {
        const wallClearanceR =
          mode === 'SURE' ? (w.isRecentClimax ? 1.22 : w.ageBars < 18 ? 1.22 : 1.18) : 1.15;
        return w.price > spotEntry + atr5mRaw * 0.85 && w.price < spotEntry + stopDistance * wallClearanceR;
      })?.price;
      const closeResLevel = spotResistances5m[0] ?? null;
      const closeResBlocked =
        mode === 'SURE' &&
        closeResLevel != null &&
        closeResLevel > spotEntry &&
        closeResLevel - spotEntry < stopDistance * 0.35;
      const defaultRrMult = mode === 'SURE' ? (is15mLed ? 1.33 : 1.35) : 1.54;
      const bufferedStructuralTarget =
        structuralTarget != null
          ? Math.max(spotEntry + stopDistance * minRrFloor, structuralTarget - atr5mRaw * 0.3)
          : null;
      const singleTp = Number((bufferedStructuralTarget ?? spotEntry + stopDistance * defaultRrMult).toFixed(2));
      const rrNum = stopDistance > 0 ? (singleTp - spotEntry) / stopDistance : 0;
      const rrValid = rrNum >= minRrFloor && blockingWall == null && !closeResBlocked;

      const sessionBlockReason = sessionBlockReasonOverall;
      riskGatePass =
        validStop && !atrChopBlocked && rrValid && feedIntegrity.spreadAcceptable && sessionBlockReason == null;
      riskGateDetail = sessionBlockReason
        ? sessionBlockReason
        : atrChopBlocked
        ? `Extreme 5M ATR chop ($${atr5mRaw.toFixed(2)} > $${atrChopCeiling.toFixed(2)} ceiling) — awaiting calmer SURE volatility.`
        : !validStop
        ? `Stop distance $${stopDistance.toFixed(2)} outside valid [$${minStopDist.toFixed(2)}–$${maxStopDist.toFixed(2)}] volatility corridor.`
        : closeResBlocked && closeResLevel != null
        ? `Nearby 5M resistance at $${closeResLevel.toFixed(2)} blocks clear upside runway (< 0.35R).`
        : blockingWall != null
        ? `Major 1H resistance at $${blockingWall.toFixed(2)} blocks 1:${minRrFloor.toFixed(1)} minimum R:R.`
        : `Entry $${spotEntry.toFixed(2)} · SL $${rawStop.toFixed(2)} · Single TP $${singleTp.toFixed(2)} (1:${rrNum.toFixed(2)} R:R, Spread $${feedIntegrity.spreadUsd?.toFixed(2)}).`;

      if (riskGatePass) {
        const rrText = `1 : ${rrNum.toFixed(2)}`;
        tradeLevels = {
          referencePrice: spotEntry,
          atrValue: Number(atr5mRaw.toFixed(2)),
          referenceTimeframe: '5m',
          stopLoss: rawStop,
          takeProfit1: singleTp,
          takeProfit2: singleTp,
          riskPoints: stopDistance,
          rewardRiskRatio1: rrText,
          rewardRiskRatio2: rrText,
          methodology: `Single TP anchored to ${
            structuralTarget ? `Spot resistance $${structuralTarget.toFixed(2)}` : `${defaultRrMult.toFixed(2)}R structural ATR projection`
          }; SL anchored below ${structuralSupport ? `sweep/support $${structuralSupport.toFixed(2)}` : '2.0×ATR(5m)'}.`,
        };
      }
    } else {
      const sweepCeiling =
        sweepMatchesDir &&
        spotSweepLevel != null &&
        spotSweepLevel > spotEntry + atr5mRaw * 0.4 &&
        spotSweepLevel <= spotEntry + atr5mRaw * 3.3
          ? spotSweepLevel
          : null;
      const supplyCeiling =
        setup5M.supplyZone?.[1] != null &&
        setup5M.supplyZone[1] > spotEntry + atr5mRaw * 0.6 &&
        setup5M.supplyZone[1] <= spotEntry + atr5mRaw * 3.3
          ? setup5M.supplyZone[1]
          : null;
      const structuralResistance =
        sweepCeiling ??
        supplyCeiling ??
        spotResistances5m.find((r) => r > spotEntry + atr5mRaw * 0.6 && r <= spotEntry + atr5mRaw * 3.3) ??
        recent5mHighs.find((r) => r > spotEntry + atr5mRaw * 0.6 && r <= spotEntry + atr5mRaw * 3.3) ??
        majorResistances.find((r) => r > spotEntry + atr5mRaw * 0.8 && r <= spotEntry + atr5mRaw * 3.6) ??
        null;
      const noiseFloorDist =
        mode === 'SURE'
          ? Math.max(minStopDist + 0.25, Math.min(13.8, maxStopDist - 1.0, atr5mRaw * 1.65))
          : atr5mRaw * 0.95;
      const fallbackStopDist =
        mode === 'SURE'
          ? Math.max(minStopDist + 0.5, Math.min(14.2, maxStopDist - 0.6, atr5mRaw * 2.0))
          : atr5mRaw * 1.6;
      const baseStop =
        structuralResistance != null
          ? Number(
              Math.max(
                structuralResistance + atr5mRaw * 0.35,
                spotEntry + noiseFloorDist
              ).toFixed(2)
            )
          : Number((spotEntry + fallbackStopDist).toFixed(2));
      const preCapRawStop =
        mode === 'SURE' && recent10Ceiling5m != null && recent10Ceiling5m > spotEntry
          ? Number(Math.max(baseStop, recent10Ceiling5m + atr5mRaw * 0.2).toFixed(2))
          : baseStop;
      const rawStop =
        mode === 'SURE'
          ? Number(
              Math.min(
                preCapRawStop,
                spotEntry + Math.min(maxStopDist, Math.max(minStopDist + 1.5, atr5mRaw * 2.2))
              ).toFixed(2)
            )
          : preCapRawStop;
      const stopDistance = Number((rawStop - spotEntry).toFixed(2));
      const validStop = stopDistance >= minStopDist && stopDistance <= maxStopDist;

      const minRrFloor = mode === 'SURE' ? 1.3 : 1.5;
      const minTarget = spotEntry - stopDistance * (mode === 'SURE' ? (is15mLed ? 1.3 : 1.34) : 1.55);
      const maxTarget = spotEntry - stopDistance * (mode === 'SURE' ? 1.42 : 1.56);
      const targetPool = Array.from(new Set([...spotSupports5m, ...majorSupports])).sort((a, b) => b - a);
      const structuralTarget = targetPool.find((s) => s <= minTarget && s >= maxTarget);
      const blockingWall = macroWallSupports.find((w) => {
        const wallClearanceR =
          mode === 'SURE' ? (w.isRecentClimax ? 1.22 : w.ageBars < 18 ? 1.22 : 1.18) : 1.15;
        return w.price < spotEntry - atr5mRaw * 0.85 && w.price > spotEntry - stopDistance * wallClearanceR;
      })?.price;
      const closeSupLevel = spotSupports5m[0] ?? null;
      const closeSupBlocked =
        mode === 'SURE' &&
        closeSupLevel != null &&
        closeSupLevel < spotEntry &&
        spotEntry - closeSupLevel < stopDistance * 0.35;
      const defaultRrMult = mode === 'SURE' ? (is15mLed ? 1.33 : 1.35) : 1.54;
      const bufferedStructuralTarget =
        structuralTarget != null
          ? Math.min(spotEntry - stopDistance * minRrFloor, structuralTarget + atr5mRaw * 0.3)
          : null;
      const singleTp = Number((bufferedStructuralTarget ?? spotEntry - stopDistance * defaultRrMult).toFixed(2));
      const rrNum = stopDistance > 0 ? (spotEntry - singleTp) / stopDistance : 0;
      const rrValid = rrNum >= minRrFloor && blockingWall == null && !closeSupBlocked;

      const sessionBlockReason = sessionBlockReasonOverall;
      riskGatePass =
        validStop && !atrChopBlocked && rrValid && feedIntegrity.spreadAcceptable && sessionBlockReason == null;
      riskGateDetail = sessionBlockReason
        ? sessionBlockReason
        : atrChopBlocked
        ? `Extreme 5M ATR chop ($${atr5mRaw.toFixed(2)} > $${atrChopCeiling.toFixed(2)} ceiling) — awaiting calmer SURE volatility.`
        : !validStop
        ? `Stop distance $${stopDistance.toFixed(2)} outside valid [$${minStopDist.toFixed(2)}–$${maxStopDist.toFixed(2)}] volatility corridor.`
        : closeSupBlocked && closeSupLevel != null
        ? `Nearby 5M support at $${closeSupLevel.toFixed(2)} blocks clear downside runway (< 0.35R).`
        : blockingWall != null
        ? `Major 1H support at $${blockingWall.toFixed(2)} blocks 1:${minRrFloor.toFixed(1)} minimum R:R.`
        : `Entry $${spotEntry.toFixed(2)} · SL $${rawStop.toFixed(2)} · Single TP $${singleTp.toFixed(2)} (1:${rrNum.toFixed(2)} R:R, Spread $${feedIntegrity.spreadUsd?.toFixed(2)}).`;

      if (riskGatePass) {
        const rrText = `1 : ${rrNum.toFixed(2)}`;
        tradeLevels = {
          referencePrice: spotEntry,
          atrValue: Number(atr5mRaw.toFixed(2)),
          referenceTimeframe: '5m',
          stopLoss: rawStop,
          takeProfit1: singleTp,
          takeProfit2: singleTp,
          riskPoints: stopDistance,
          rewardRiskRatio1: rrText,
          rewardRiskRatio2: rrText,
          methodology: `Single TP anchored to ${
            structuralTarget ? `Spot support $${structuralTarget.toFixed(2)}` : `${defaultRrMult.toFixed(2)}R structural ATR projection`
          }; SL anchored above ${structuralResistance ? `sweep/resistance $${structuralResistance.toFixed(2)}` : '2.0×ATR(5m)'}.`,
        };
      }
    }
  }

  // =========================================================================
  // 7. 100-POINT SCORING & MANDATORY STRICT GATES
  // =========================================================================
  const rsiExhausted1H =
    mode === 'SURE' &&
    rsi1H != null &&
    ((telemetryDir === 'BULLISH' && rsi1H > 67) || (telemetryDir === 'BEARISH' && rsi1H < 33));
  const stretchedPenalty1H =
    mode === 'SURE'
      ? (emaDist1HInAtr > 1.65 ? 5 : 0) +
        (rsi1H != null &&
        ((telemetryDir === 'BULLISH' && rsi1H > 62) || (telemetryDir === 'BEARISH' && rsi1H < 38))
          ? 4
          : 0)
      : 0;
  const rawTotalScore = Math.round(
    score1H + score15m + score5mSetup + scoreSweepRetest + score1m + scoreVolumeObv + scoreMomentum - stretchedPenalty1H
  );
  const totalScore = Math.min(effectiveBias1H === 'NEUTRAL' ? 74 : 100, Math.max(0, rawTotalScore));
  const scoreCategory = scoreCategoryFromScore(totalScore);
  const minScoreRequired = mode === 'SURE' ? 78 : 75;

  const volumeObvNonContradictory =
    telemetryDir !== 'NEUTRAL' &&
    (mode === 'ANALYSIS'
      ? obvAligned5m || obvAligned1m
      : (volumeConfirmed5m || volumeOk1m) &&
        ((obvAligned5m && obvAligned1m) ||
          ((obvAligned5m || (!is15mLed && obvAligned1m && (adxVal1H ?? 0) >= 20)) &&
            (volRatio1m >= 0.35 || volRatio5m >= 0.35))));
  const momentumGatePass =
    telemetryDir !== 'NEUTRAL' &&
    !climaxExhausted1H &&
    !rsiExhausted1H &&
    (mode === 'ANALYSIS'
      ? (rsi15mOk || macd15mOk) && (rsiMomentumOk1m || macdMomentumOk1m)
      : rsi15mOk && macd15mOk && (rsiMomentumOk1m || macdMomentumOk1m) && notChasing5m);

  const scoreBreakdown: ScoreBreakdownItem[] = [
    {
      category: '1H Trend Confirmation',
      score: score1H,
      maxScore: 15,
      detail: trend1H.summary,
      passed: effectiveBias1H !== 'NEUTRAL' && score1H >= 11,
    },
    {
      category: '15M Market Structure',
      score: score15m,
      maxScore: 20,
      detail: structure15M.summary,
      passed: agreesWith1H && !opposingChoch15m,
    },
    {
      category: '5M Entry Setup',
      score: score5mSetup,
      maxScore: 25,
      detail: setup5M.summary,
      passed:
        effectiveBias1H !== 'NEUTRAL' &&
        direction5m !== 'NEUTRAL' &&
        volatilityRegime5m === 'VALID' &&
        notChasing5m &&
        !opposing5mCandleBlocked &&
        !rejection15mBlocked,
    },
    {
      category: 'Liquidity Sweep & Retest',
      score: scoreSweepRetest,
      maxScore: 15,
      detail: `Sweep: ${sweepRetest5m.liquiditySweep} · Retest: ${sweepRetest5m.retestConfirmed ? 'Confirmed' : 'Pending'}`,
      passed: effectiveBias1H !== 'NEUTRAL' && (sweepMatchesDir || sweepRetest5m.retestConfirmed),
    },
    {
      category: '1M Entry Confirmation',
      score: score1m,
      maxScore: 15,
      detail: confirmation1M.summary,
      passed: confirmed1m,
    },
    {
      category: 'Volume & OBV Confirmation',
      score: scoreVolumeObv,
      maxScore: 5,
      detail: `5M Vol ${volRatio5m.toFixed(2)}× (OBV ${obvAligned5m ? 'aligned' : 'flat/opposing'}) · 1M Vol ${volRatio1m.toFixed(2)}×`,
      passed: volumeObvNonContradictory,
    },
    {
      category: 'Momentum Confirmation',
      score: scoreMomentum,
      maxScore: 5,
      detail: `15M RSI ${rsi15m?.toFixed(1) ?? 'N/A'} / MACD ${macd15m.hist?.toFixed(2) ?? 'N/A'} · 1M RSI ${rsi1m?.toFixed(1) ?? 'N/A'}`,
      passed: momentumGatePass,
    },
  ];

  const momentumBlockReasons: string[] = [];
  if (telemetryDir === 'NEUTRAL') {
    momentumBlockReasons.push('awaiting directional structure');
  } else {
    if (climaxExhausted1H) {
      momentumBlockReasons.push(`1H climax exhaustion (${emaDist1HInAtr.toFixed(2)}×ATR from 1H EMA21)`);
    }
    if (rsiExhausted1H && rsi1H != null) {
      momentumBlockReasons.push(
        `1H RSI ${telemetryDir === 'BULLISH' ? 'overbought' : 'oversold'} exhaustion (${rsi1H.toFixed(1)})`
      );
    }
    if (!obvAligned5m && !obvAligned1m) {
      momentumBlockReasons.push('5M/1M OBV opposing');
    } else if (mode === 'SURE' && !obvAligned5m && (is15mLed || (adxVal1H ?? 0) < 20)) {
      momentumBlockReasons.push(
        is15mLed ? '5M OBV opposing on 15M-led entry' : '5M OBV opposing under 1H ADX < 20'
      );
    }
    if (mode === 'SURE' && !volumeConfirmed5m && !volumeOk1m) {
      momentumBlockReasons.push(`low volume (5M ${volRatio5m.toFixed(2)}×, 1M ${volRatio1m.toFixed(2)}×)`);
    }
    if (!rsi15mOk) {
      momentumBlockReasons.push(`15M RSI ${rsi15m != null ? rsi15m.toFixed(1) : 'N/A'} outside range`);
    }
    if (!macd15mOk) {
      momentumBlockReasons.push(`15M MACD hist ${macd15m.hist != null ? macd15m.hist.toFixed(2) : 'N/A'} opposing`);
    }
    if (!rsiMomentumOk1m) {
      momentumBlockReasons.push(`1M RSI ${rsi1m != null ? rsi1m.toFixed(1) : 'N/A'} outside range`);
    }
    if (!macdMomentumOk1m) {
      momentumBlockReasons.push(`1M MACD hist ${macd1m.hist != null ? macd1m.hist.toFixed(2) : 'N/A'} opposing`);
    }
    if (mode === 'SURE' && !notChasing5m) {
      momentumBlockReasons.push(`5M extended (${emaDist5mInAtr.toFixed(2)}×ATR, RSI ${rsi5m != null ? rsi5m.toFixed(1) : 'N/A'})`);
    }
  }

  const dxyOpposing =
    mode === 'SURE' &&
    dxyContext?.available === true &&
    dxyContext.strongMove === true &&
    ((telemetryDir === 'BULLISH' && dxyContext.trend === 'BULLISH') ||
      (telemetryDir === 'BEARISH' && dxyContext.trend === 'BEARISH'));

  if (dxyOpposing && dxyContext) {
    momentumBlockReasons.push(
      `DXY opposing surge (${dxyContext.reason.replace(/\.$/, '')})`
    );
  }

  const dxyPassSuffix =
    mode === 'SURE' && dxyContext?.available
      ? ` · DXY ${dxyContext.trend.toLowerCase()} (${(dxyContext.change1hPct ?? 0) >= 0 ? '+' : ''}${(dxyContext.change1hPct ?? 0).toFixed(2)}% 1H)`
      : '';

  const mandatoryGates: SignalGateCheck[] = [
    {
      label: 'Market Data & Feed Integrity',
      passed: feedIntegrity.valid,
      detail: feedIntegrity.valid
        ? `Closed candles verified across 1H/15M/5M/1M; Spot spread $${feedIntegrity.spreadUsd?.toFixed(2)}.`
        : feedIntegrity.blockingReasons.join(' '),
    },
    {
      label: is15mLed
        ? '15M-Led Intraday Trend Validated (1H EMA9/21 Aligned)'
        : `1H Major Trend Established (ADX >= ${minAdx1H})`,
      passed: effectiveBias1H !== 'NEUTRAL',
      detail: trend1H.summary,
    },
    {
      label: mode === 'SURE' ? '15M Trend Structure & Non-Opposing Flow with 1H' : '15M Market Structure Agreement with 1H',
      passed: agreesWith1H && !opposingChoch15m,
      detail: structure15M.summary,
    },
    {
      label: mode === 'SURE' ? '5M Sweep / Retest & Anti-Chasing Setup' : '5M Entry Setup & Volatility Regime',
      passed: setupComplete,
      detail: notChasing5m
        ? setup5M.summary
        : telemetryDir === 'NEUTRAL'
        ? `Awaiting directional 5M setup alignment (RSI ${rsi5m?.toFixed(1) ?? 'N/A'}, %B ${Math.round(bbPos5m * 100)}%).`
        : emaDist5mInAtr > 1.75
        ? `Price extended ${emaDist5mInAtr.toFixed(2)}×ATR from 5m EMA21 (RSI ${rsi5m?.toFixed(1) ?? 'N/A'}) — awaiting pullback.`
        : `5M momentum/band outside safe entry window (RSI ${rsi5m?.toFixed(1) ?? 'N/A'}, %B ${Math.round(bbPos5m * 100)}%, EMA dist ${emaDist5mInAtr.toFixed(2)}×ATR) — awaiting alignment.`,
    },
    {
      label: '1M Closed-Candle Final Confirmation',
      passed: confirmed1m,
      detail: confirmation1M.summary,
    },
    {
      label: 'Volume/OBV & Momentum Non-Contradiction',
      passed: volumeObvNonContradictory && momentumGatePass && !dxyOpposing,
      detail:
        volumeObvNonContradictory && momentumGatePass && !dxyOpposing
          ? `Volume, OBV, RSI & MACD momentum support trade direction without exhaustion${dxyPassSuffix}.`
          : `Blocked: ${momentumBlockReasons.join(' · ') || 'Momentum/volume alignment pending'}.`,
    },
    {
      label: mode === 'SURE' ? 'Risk Management & Single TP (>= 1:1.3 R:R)' : 'Risk Management & Single TP (>= 1:1.5 R:R)',
      passed: riskGatePass,
      detail: riskGateDetail,
    },
    {
      label: `Setup Quality Score (>= ${minScoreRequired}/100)`,
      passed: totalScore >= minScoreRequired,
      detail: `Calculated score ${totalScore}/100 (${scoreCategory}) vs ${minScoreRequired}/100 ${mode} threshold${
        stretchedPenalty1H > 0 ? ` (-${stretchedPenalty1H} pts 1H extension penalty)` : ''
      }.`,
    },
  ];

  const allGatesPassed = mandatoryGates.every((g) => g.passed);
  const confirmations = mandatoryGates.filter((g) => g.passed).map((g) => `${g.label}: ${g.detail}`);
  const blockers = mandatoryGates.filter((g) => !g.passed).map((g) => `${g.label} — ${g.detail}`);

  let action: StrictSignalAction;
  let direction: 'BUY' | 'SELL' | 'NONE' = 'NONE';
  if (allGatesPassed && tradeLevels && candidateDirection !== 'NONE') {
    action = candidateDirection;
    direction = candidateDirection;
  } else if (totalScore >= 60 && effectiveBias1H !== 'NEUTRAL' && agreesWith1H) {
    action = 'WAIT';
  } else {
    action = 'NO TRADE';
  }

  return {
    evaluation: {
      mode,
      action,
      direction,
      totalScore,
      scoreCategory,
      scoreBreakdown,
      overallDirection: effectiveBias1H,
      trend1H,
      structure15M,
      setup5M,
      confirmation1M,
      all11Indicators,
      mandatoryGates,
      confirmations,
      blockers,
      generatedAt,
      validUntil,
      feedIntegrity,
    },
    tradeLevels: direction !== 'NONE' ? tradeLevels : undefined,
  };
}

/**
 * Evaluates live Spot tick against an ACTIVE SURE signal.
 */
export function evaluateTickOutcome(
  direction: 'BUY' | 'SELL',
  entryPrice: number,
  stopLoss: number,
  takeProfit: number,
  tickPrice: number
): { status: SureSignalStatus; closePrice: number; pnlPoints: number } | null {
  if (
    !Number.isFinite(tickPrice) ||
    !Number.isFinite(entryPrice) ||
    !Number.isFinite(stopLoss) ||
    !Number.isFinite(takeProfit) ||
    tickPrice <= 0 ||
    entryPrice <= 0
  ) {
    return null;
  }
  const rounded = Number(tickPrice.toFixed(2));

  if (direction === 'BUY') {
    if (tickPrice <= stopLoss) {
      return {
        status: 'SL_HIT',
        closePrice: rounded,
        pnlPoints: Number((rounded - entryPrice).toFixed(2)),
      };
    }
    if (tickPrice >= takeProfit) {
      return {
        status: 'TP_HIT',
        closePrice: rounded,
        pnlPoints: Number((rounded - entryPrice).toFixed(2)),
      };
    }
  } else {
    if (tickPrice >= stopLoss) {
      return {
        status: 'SL_HIT',
        closePrice: rounded,
        pnlPoints: Number((entryPrice - rounded).toFixed(2)),
      };
    }
    if (tickPrice <= takeProfit) {
      return {
        status: 'TP_HIT',
        closePrice: rounded,
        pnlPoints: Number((entryPrice - rounded).toFixed(2)),
      };
    }
  }
  return null;
}

/**
 * Evaluates closed OHLC candles against an ACTIVE SURE signal (used when recovering missed bars).
 * If both TP and SL are crossed inside the same candle without tick-level ordering, returns AMBIGUOUS.
 */
export function evaluateCandleOutcome(
  direction: 'BUY' | 'SELL',
  entryPrice: number,
  stopLoss: number,
  takeProfit: number,
  candles: Candle[]
): { status: SureSignalStatus; closePrice: number; pnlPoints: number; candleTime: number } | null {
  if (
    !Number.isFinite(entryPrice) ||
    !Number.isFinite(stopLoss) ||
    !Number.isFinite(takeProfit) ||
    entryPrice <= 0 ||
    !Array.isArray(candles)
  ) {
    return null;
  }
  for (const c of candles) {
    if (direction === 'BUY') {
      const hitSL = c.low <= stopLoss;
      const hitTP = c.high >= takeProfit;
      if (hitSL && hitTP) {
        return {
          status: 'AMBIGUOUS',
          closePrice: Number(c.close.toFixed(2)),
          pnlPoints: 0,
          candleTime: c.time,
        };
      }
      if (hitTP) {
        return {
          status: 'TP_HIT',
          closePrice: Number(takeProfit.toFixed(2)),
          pnlPoints: Number((takeProfit - entryPrice).toFixed(2)),
          candleTime: c.time,
        };
      }
      if (hitSL) {
        return {
          status: 'SL_HIT',
          closePrice: Number(stopLoss.toFixed(2)),
          pnlPoints: Number((stopLoss - entryPrice).toFixed(2)),
          candleTime: c.time,
        };
      }
    } else {
      const hitSL = c.high >= stopLoss;
      const hitTP = c.low <= takeProfit;
      if (hitSL && hitTP) {
        return {
          status: 'AMBIGUOUS',
          closePrice: Number(c.close.toFixed(2)),
          pnlPoints: 0,
          candleTime: c.time,
        };
      }
      if (hitTP) {
        return {
          status: 'TP_HIT',
          closePrice: Number(takeProfit.toFixed(2)),
          pnlPoints: Number((entryPrice - takeProfit).toFixed(2)),
          candleTime: c.time,
        };
      }
      if (hitSL) {
        return {
          status: 'SL_HIT',
          closePrice: Number(stopLoss.toFixed(2)),
          pnlPoints: Number((entryPrice - stopLoss).toFixed(2)),
          candleTime: c.time,
        };
      }
    }
  }
  return null;
}

// =========================================================================
// Shared 1.0R Partial Take Profit (50% book) + Breakeven SL Helpers
// =========================================================================

export function computePartialTpPrice(
  direction: 'BUY' | 'SELL',
  entryPrice: number,
  stopLoss: number
): number {
  const risk = Math.abs(entryPrice - stopLoss);
  const target = direction === 'BUY' ? entryPrice + risk : entryPrice - risk;
  return Number(target.toFixed(2));
}

export function resolvePartialTpPrice(
  signal: Pick<SureSignalEntry, 'direction' | 'tradeLevels' | 'partialTpPrice'>
): number | null {
  if (typeof signal.partialTpPrice === 'number' && Number.isFinite(signal.partialTpPrice) && signal.partialTpPrice > 0) {
    return signal.partialTpPrice;
  }
  const entry = signal.tradeLevels?.referencePrice;
  const sl = signal.tradeLevels?.stopLoss;
  if (!Number.isFinite(entry) || !Number.isFinite(sl) || entry <= 0 || Math.abs(entry - sl) <= 0) {
    return null;
  }
  return computePartialTpPrice(signal.direction, entry, sl);
}

export function hasPriceHitPartialTp(
  direction: 'BUY' | 'SELL',
  partialTpPrice: number,
  price: number
): boolean {
  if (!Number.isFinite(partialTpPrice) || !Number.isFinite(price) || price <= 0) return false;
  return direction === 'BUY' ? price >= partialTpPrice : price <= partialTpPrice;
}

export function hasCandleHitPartialTp(
  direction: 'BUY' | 'SELL',
  partialTpPrice: number,
  candle: Candle
): boolean {
  if (!Number.isFinite(partialTpPrice) || !candle) return false;
  return direction === 'BUY' ? candle.high >= partialTpPrice : candle.low <= partialTpPrice;
}

export function computeBlendedPartialTpPnl(
  direction: 'BUY' | 'SELL',
  entryPrice: number,
  closePrice: number,
  partialTpPnlPoints: number
): number {
  const remainingMove = direction === 'BUY' ? closePrice - entryPrice : entryPrice - closePrice;
  return Number((partialTpPnlPoints + 0.5 * remainingMove).toFixed(2));
}

export type PartialTpTickResult =
  | {
      type: 'PARTIAL_TP_HIT';
      patch: {
        partialTpPrice: number;
        partialTpHit: true;
        partialTpHitAt: string;
        partialTpPnlPoints: number;
        breakevenSlMoved: true;
        lastCheckedAt: string;
        lastCheckedPrice: number;
      };
    }
  | {
      type: 'CLOSED';
      status: SureSignalStatus;
      closePrice: number;
      pnlPoints: number;
      isBreakevenStop: boolean;
    };

/**
 * Evaluates a live tick against an ACTIVE SURE signal with 1.0R partial TP (50% lock) + breakeven SL.
 * Returns PARTIAL_TP_HIT when 1.0R is hit for the first time, or CLOSED when TP / SL / BE-SL is hit.
 */
export function evaluateSignalTickWithPartialTp(
  signal: SureSignalEntry,
  tickPrice: number,
  nowMs = Date.now()
): PartialTpTickResult | null {
  if (!Number.isFinite(tickPrice) || tickPrice <= 0 || !signal.tradeLevels) return null;
  const entry = signal.tradeLevels.referencePrice;
  const origSl = signal.tradeLevels.stopLoss;
  const tp = signal.tradeLevels.takeProfit1;
  if (!Number.isFinite(entry) || !Number.isFinite(origSl) || !Number.isFinite(tp) || entry <= 0) {
    return null;
  }

  const partialTp = resolvePartialTpPrice(signal);
  const rounded = Number(tickPrice.toFixed(2));
  const alreadyPartial = signal.partialTpHit === true;
  const riskPoints = Math.abs(entry - origSl);
  const lockedPnl =
    typeof signal.partialTpPnlPoints === 'number' && Number.isFinite(signal.partialTpPnlPoints)
      ? signal.partialTpPnlPoints
      : Number((0.5 * riskPoints).toFixed(2));

  if (!alreadyPartial) {
    // Check full TP first (gap jump over both 1.0R and full TP counts as full TP hit)
    const hitFullTp = signal.direction === 'BUY' ? tickPrice >= tp : tickPrice <= tp;
    if (hitFullTp) {
      const move = signal.direction === 'BUY' ? rounded - entry : entry - rounded;
      return {
        type: 'CLOSED',
        status: 'TP_HIT',
        closePrice: rounded,
        pnlPoints: Number(move.toFixed(2)),
        isBreakevenStop: false,
      };
    }

    // Check 1.0R partial TP lock
    if (partialTp != null && hasPriceHitPartialTp(signal.direction, partialTp, tickPrice)) {
      const nowIso = new Date(nowMs).toISOString();
      return {
        type: 'PARTIAL_TP_HIT',
        patch: {
          partialTpPrice: partialTp,
          partialTpHit: true,
          partialTpHitAt: nowIso,
          partialTpPnlPoints: Number((0.5 * riskPoints).toFixed(2)),
          breakevenSlMoved: true,
          lastCheckedAt: nowIso,
          lastCheckedPrice: rounded,
        },
      };
    }

    // Check original stop loss
    const hitOrigSl = signal.direction === 'BUY' ? tickPrice <= origSl : tickPrice >= origSl;
    if (hitOrigSl) {
      const move = signal.direction === 'BUY' ? rounded - entry : entry - rounded;
      return {
        type: 'CLOSED',
        status: 'SL_HIT',
        closePrice: rounded,
        pnlPoints: Number(move.toFixed(2)),
        isBreakevenStop: false,
      };
    }

    return null;
  }

  // Already booked 50% at 1.0R; effective SL is breakeven (entryPrice)
  const hitFullTp = signal.direction === 'BUY' ? tickPrice >= tp : tickPrice <= tp;
  if (hitFullTp) {
    return {
      type: 'CLOSED',
      status: 'TP_HIT',
      closePrice: rounded,
      pnlPoints: computeBlendedPartialTpPnl(signal.direction, entry, rounded, lockedPnl),
      isBreakevenStop: false,
    };
  }

  const hitBeSl = signal.direction === 'BUY' ? tickPrice <= entry : tickPrice >= entry;
  if (hitBeSl) {
    return {
      type: 'CLOSED',
      status: 'TP_HIT',
      closePrice: Number(entry.toFixed(2)),
      pnlPoints: lockedPnl,
      isBreakevenStop: true,
    };
  }

  return null;
}

export type PartialTpCandleResult =
  | {
      type: 'PARTIAL_TP_ONLY';
      partialTpPrice: number;
      partialTpHitAt: string;
      partialTpPnlPoints: number;
      candleTime: number;
      lastCheckedPrice: number;
    }
  | {
      type: 'CLOSED';
      status: SureSignalStatus;
      closePrice: number;
      pnlPoints: number;
      candleTime: number;
      partialTpHit: boolean;
      partialTpPrice?: number;
      partialTpHitAt?: string;
      partialTpPnlPoints?: number;
      breakevenSlMoved: boolean;
    };

export function hasRecoveryCandleGap(
  fine1m: Candle[],
  startSec: number,
  nowSec: number
): boolean {
  const closed1m = fine1m
    .filter((b) => b && Number.isFinite(b.time) && b.time >= startSec && b.time + 60 <= nowSec)
    .sort((a, b) => a.time - b.time);

  if (closed1m.length === 0) {
    return nowSec - startSec >= 300;
  }

  // Leading gap before earliest 1m candle
  if (closed1m[0].time > startSec + 300) {
    return true;
  }

  // Mid-window gaps between consecutive 1m bars (> 5m)
  for (let i = 1; i < closed1m.length; i++) {
    if (closed1m[i].time - closed1m[i - 1].time > 300) {
      return true;
    }
  }

  // Trailing gap after latest 1m candle
  if (closed1m[closed1m.length - 1].time + 60 < nowSec - 300) {
    return true;
  }

  return false;
}

function findUncoveredIntervals(
  bars: Candle[],
  barDurationMap: Map<number, number>,
  startSec: number,
  endSec: number,
  minGapSec: number
): Array<{ start: number; end: number }> {
  const intervals: Array<{ start: number; end: number }> = [];
  if (endSec - startSec < minGapSec) return intervals;

  if (bars.length === 0) {
    intervals.push({ start: startSec, end: endSec });
    return intervals;
  }

  if (bars[0].time - startSec >= minGapSec) {
    intervals.push({ start: startSec, end: bars[0].time });
  }

  for (let i = 1; i < bars.length; i++) {
    const prevEnd = bars[i - 1].time + (barDurationMap.get(bars[i - 1].time) ?? 60);
    if (bars[i].time - prevEnd >= minGapSec) {
      intervals.push({ start: prevEnd, end: bars[i].time });
    }
  }

  const last = bars[bars.length - 1];
  const lastEnd = last.time + (barDurationMap.get(last.time) ?? 60);
  if (endSec - lastEnd >= minGapSec) {
    intervals.push({ start: lastEnd, end: endSec });
  }

  return intervals;
}

/**
 * Merges 1m Spot recovery candles with strictly closed 5m and 15m Spot bars across leading,
 * mid-window, and trailing gaps. Never admits forming/unclosed candles.
 */
export function mergeRecoveryCandlesWithGapBackfill(params: {
  startSec: number;
  nowSec: number;
  fine1m: Candle[];
  candles5m?: Candle[];
  candles15m?: Candle[];
}): { candles: Candle[]; durationByTime: Map<number, number> } {
  const { startSec, nowSec, fine1m, candles5m = [], candles15m = [] } = params;
  const byTime = new Map<number, Candle>();
  const durationByTime = new Map<number, number>();

  for (const bar of fine1m) {
    if (bar && Number.isFinite(bar.time) && bar.time >= startSec && bar.time + 60 <= nowSec) {
      byTime.set(bar.time, bar);
      durationByTime.set(bar.time, 60);
    }
  }

  const sortMap = () => Array.from(byTime.values()).sort((a, b) => a.time - b.time);

  // Backfill any uncovered >= 5m gaps using strictly closed 5m bars
  if (candles5m.length > 0) {
    const gaps5m = findUncoveredIntervals(sortMap(), durationByTime, startSec, nowSec, 300);
    if (gaps5m.length > 0) {
      for (const bar of candles5m) {
        if (!bar || !Number.isFinite(bar.time) || bar.time + 300 > nowSec) continue;
        const fitsGap = gaps5m.some((g) => bar.time >= g.start && bar.time + 300 <= g.end);
        if (fitsGap && !byTime.has(bar.time)) {
          byTime.set(bar.time, bar);
          durationByTime.set(bar.time, 300);
        }
      }
    }
  }

  // Backfill any remaining >= 15m gaps using strictly closed 15m bars
  if (candles15m.length > 0) {
    const gaps15m = findUncoveredIntervals(sortMap(), durationByTime, startSec, nowSec, 900);
    if (gaps15m.length > 0) {
      for (const bar of candles15m) {
        if (!bar || !Number.isFinite(bar.time) || bar.time + 900 > nowSec) continue;
        const fitsGap = gaps15m.some((g) => bar.time >= g.start && bar.time + 900 <= g.end);
        if (fitsGap && !byTime.has(bar.time)) {
          byTime.set(bar.time, bar);
          durationByTime.set(bar.time, 900);
        }
      }
    }
  }

  return { candles: sortMap(), durationByTime };
}

/**
 * Evaluates closed OHLC candles sequentially against an ACTIVE SURE signal with 1.0R partial TP + BE SL.
 */
export function evaluateSignalCandlesWithPartialTp(
  signal: SureSignalEntry,
  candles: Candle[],
  durationByTime?: Map<number, number>
): PartialTpCandleResult | null {
  if (!signal.tradeLevels || !Array.isArray(candles) || candles.length === 0) return null;
  const entry = signal.tradeLevels.referencePrice;
  const origSl = signal.tradeLevels.stopLoss;
  const tp = signal.tradeLevels.takeProfit1;
  if (!Number.isFinite(entry) || !Number.isFinite(origSl) || !Number.isFinite(tp) || entry <= 0) {
    return null;
  }

  const partialTp = resolvePartialTpPrice(signal);
  const riskPoints = Math.abs(entry - origSl);
  let partialHit = signal.partialTpHit === true;
  let partialHitAt = signal.partialTpHitAt;
  let partialPnl =
    typeof signal.partialTpPnlPoints === 'number' && Number.isFinite(signal.partialTpPnlPoints)
      ? signal.partialTpPnlPoints
      : Number((0.5 * riskPoints).toFixed(2));
  let triggeredPartialOnRecovery = false;
  let partialCandleTime = 0;
  let lastPrice = signal.lastCheckedPrice ?? entry;

  for (const c of candles) {
    const barDurationSec = durationByTime?.get(c.time) ?? 60;
    lastPrice = Number(c.close.toFixed(2));
    const isBuy = signal.direction === 'BUY';
    const hitFullTp = isBuy ? c.high >= tp : c.low <= tp;

    if (!partialHit) {
      const hitOrigSl = isBuy ? c.low <= origSl : c.high >= origSl;
      if (hitOrigSl && hitFullTp) {
        return {
          type: 'CLOSED',
          status: 'AMBIGUOUS',
          closePrice: lastPrice,
          pnlPoints: 0,
          candleTime: c.time,
          partialTpHit: false,
          breakevenSlMoved: false,
        };
      }
      if (hitFullTp) {
        const move = isBuy ? tp - entry : entry - tp;
        return {
          type: 'CLOSED',
          status: 'TP_HIT',
          closePrice: Number(tp.toFixed(2)),
          pnlPoints: Number(move.toFixed(2)),
          candleTime: c.time,
          partialTpHit: false,
          breakevenSlMoved: false,
        };
      }
      const hitPartial = partialTp != null && hasCandleHitPartialTp(signal.direction, partialTp, c);
      if (hitOrigSl && hitPartial) {
        return {
          type: 'CLOSED',
          status: 'AMBIGUOUS',
          closePrice: lastPrice,
          pnlPoints: 0,
          candleTime: c.time,
          partialTpHit: false,
          breakevenSlMoved: false,
        };
      }
      if (hitOrigSl) {
        const move = isBuy ? origSl - entry : entry - origSl;
        return {
          type: 'CLOSED',
          status: 'SL_HIT',
          closePrice: Number(origSl.toFixed(2)),
          pnlPoints: Number(move.toFixed(2)),
          candleTime: c.time,
          partialTpHit: false,
          breakevenSlMoved: false,
        };
      }
      if (hitPartial && partialTp != null) {
        partialHit = true;
        partialPnl = Number((0.5 * riskPoints).toFixed(2));
        partialHitAt = new Date((c.time + barDurationSec) * 1000).toISOString();
        triggeredPartialOnRecovery = true;
        partialCandleTime = c.time;
        // Check BE stop on subsequent bars to avoid intra-bar ordering ambiguity
        continue;
      }
    } else {
      const hitBeSl = isBuy ? c.low <= entry : c.high >= entry;
      if (hitBeSl && hitFullTp) {
        return {
          type: 'CLOSED',
          status: 'AMBIGUOUS',
          closePrice: lastPrice,
          pnlPoints: partialPnl,
          candleTime: c.time,
          partialTpHit: true,
          partialTpPrice: partialTp ?? undefined,
          partialTpHitAt: partialHitAt,
          partialTpPnlPoints: partialPnl,
          breakevenSlMoved: true,
        };
      }
      if (hitFullTp) {
        return {
          type: 'CLOSED',
          status: 'TP_HIT',
          closePrice: Number(tp.toFixed(2)),
          pnlPoints: computeBlendedPartialTpPnl(signal.direction, entry, tp, partialPnl),
          candleTime: c.time,
          partialTpHit: true,
          partialTpPrice: partialTp ?? undefined,
          partialTpHitAt: partialHitAt,
          partialTpPnlPoints: partialPnl,
          breakevenSlMoved: true,
        };
      }
      if (hitBeSl) {
        return {
          type: 'CLOSED',
          status: 'TP_HIT',
          closePrice: Number(entry.toFixed(2)),
          pnlPoints: partialPnl,
          candleTime: c.time,
          partialTpHit: true,
          partialTpPrice: partialTp ?? undefined,
          partialTpHitAt: partialHitAt,
          partialTpPnlPoints: partialPnl,
          breakevenSlMoved: true,
        };
      }
    }
  }

  if (triggeredPartialOnRecovery && partialTp != null && partialHitAt) {
    return {
      type: 'PARTIAL_TP_ONLY',
      partialTpPrice: partialTp,
      partialTpHitAt: partialHitAt,
      partialTpPnlPoints: partialPnl,
      candleTime: partialCandleTime,
      lastCheckedPrice: lastPrice,
    };
  }

  return null;
}

