import type {
  Candle,
  CandleDataset,
  Confirmation1MSummary,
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
import { BTC_TIMEFRAME_SECONDS, validateBtcCandleSeriesIntegrity } from './btcMarketData.ts';

export interface BtcStrategyDatasetsInput {
  tf1H: CandleDataset;
  tf15m: CandleDataset;
  tf5m: CandleDataset;
  tf1m: CandleDataset;
  spot1mHistory?: Candle[];
}

export interface BtcStrategyEvaluationOptions {
  datasets: BtcStrategyDatasetsInput;
  quote: MarketQuote;
  indicatorConfigs?: SelectedIndicatorConfig[];
  mode: 'ANALYSIS' | 'SURE';
  nowMs?: number;
  maxSpotAgeMs?: number;
  maxSpotCandleLagSec?: number;
  maxSpreadUsd?: number;
  maxBasisDiffPct?: number;
}

interface SwingPoint {
  index: number;
  time: number;
  price: number;
  type: 'HIGH' | 'LOW';
}

const DEFAULT_MAX_SPOT_AGE_MS = 120_000;
const DEFAULT_MAX_SPOT_CANDLE_LAG_SEC = 240; // Spot BTC 1m/5m bars must stay within 4 minutes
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

export function sliceBtcClosedCandles(
  candles: Candle[],
  timeframe: Timeframe,
  nowSec = Math.floor(Date.now() / 1000)
): { closed: Candle[]; droppedUnfinished: boolean } {
  if (!candles || candles.length === 0) {
    return { closed: [], droppedUnfinished: false };
  }
  const tfSec = BTC_TIMEFRAME_SECONDS[timeframe];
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

  const refClose = win[win.length - 1]?.close ?? 85_000;
  const atr1H = getLatestAtrSafe(win, 14) ?? Math.max(150, refClose * 0.005);
  const recent24 = win.slice(-24);
  if (recent24.length >= 4) {
    const lastClosed1H = recent24[recent24.length - 1];
    const hasLiveProbe = typeof liveProbePrice === 'number' && Number.isFinite(liveProbePrice) && liveProbePrice > 0;
    const minLiveRejectUsd = Math.max(120, refClose * 0.0022);
    const minClosedRejectUsd = Math.max(35, refClose * 0.0006);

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
        livePeakPullback >= Math.max(minLiveRejectUsd, atr1H * 1.1) &&
        closedPeakPullback >= Math.max(minClosedRejectUsd, atr1H * 0.2));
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
        liveTroughBounce >= Math.max(minLiveRejectUsd, atr1H * 1.1) &&
        closedTroughBounce >= Math.max(minClosedRejectUsd, atr1H * 0.2));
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
      const lowBound = Number(Math.min(base.low, base.open, base.close).toFixed(2));
      const highBound = Number(Math.max(base.open, base.close).toFixed(2));
      let mitigated = false;
      for (let j = i + 2; j < candles.length; j++) {
        if (candles[j].close < lowBound) {
          mitigated = true;
          break;
        }
      }
      if (!mitigated) {
        demandZone = [lowBound, highBound];
      }
    }
    if (!supplyZone && -impulseBody >= atr * 1.15 && impulse.close < base.low && baseBody <= atr * 1.1) {
      const lowBound = Number(Math.min(base.open, base.close).toFixed(2));
      const highBound = Number(Math.max(base.high, base.open, base.close).toFixed(2));
      let mitigated = false;
      for (let j = i + 2; j < candles.length; j++) {
        if (candles[j].close > highBound) {
          mitigated = true;
          break;
        }
      }
      if (!mitigated) {
        supplyZone = [lowBound, highBound];
      }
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

  if (bosDetected === 'NONE' && brokeAboveSwingHigh && priorBearish && latestClose >= lastSwingHigh * 0.999) {
    chochDetected = 'BULLISH';
  } else if (bosDetected === 'NONE' && brokeBelowSwingLow && priorBullish && latestClose <= lastSwingLow * 1.001) {
    chochDetected = 'BEARISH';
  }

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

function validateBtcFeedIntegrity(params: {
  datasets: BtcStrategyDatasetsInput;
  closedSets: Record<'tf1H' | 'tf15m' | 'tf5m' | 'tf1m', Candle[]>;
  quote: MarketQuote;
  nowMs: number;
  maxSpotAgeMs: number;
  maxSpotCandleLagSec: number;
  maxSpreadUsd?: number;
  maxBasisDiffPct: number;
}): FeedIntegrityReport {
  const {
    datasets,
    closedSets,
    quote,
    nowMs,
    maxSpotAgeMs,
    maxSpotCandleLagSec,
    maxSpreadUsd,
    maxBasisDiffPct,
  } = params;
  const nowSec = Math.floor(nowMs / 1000);
  const staleFeeds: string[] = [];
  const ohlcErrors: string[] = [];
  const gapWarnings: string[] = [];
  const blockingReasons: string[] = [];

  const entries: Array<{ key: keyof BtcStrategyDatasetsInput; ds: CandleDataset; candles: Candle[] }> = [
    { key: 'tf1H', ds: datasets.tf1H, candles: closedSets.tf1H },
    { key: 'tf15m', ds: datasets.tf15m, candles: closedSets.tf15m },
    { key: 'tf5m', ds: datasets.tf5m, candles: closedSets.tf5m },
    { key: 'tf1m', ds: datasets.tf1m, candles: closedSets.tf1m },
  ];

  for (const item of entries) {
    const tfSec = BTC_TIMEFRAME_SECONDS[item.ds.timeframe];
    const maxDelaySec = Math.max(maxSpotCandleLagSec, tfSec * 3);

    if (item.candles.length < 30) {
      ohlcErrors.push(`${item.ds.timeframe}: Insufficient closed candles (${item.candles.length}, minimum 30 required)`);
    }

    const integrity = validateBtcCandleSeriesIntegrity(item.candles, item.ds.timeframe, nowSec, maxDelaySec);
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
        ? 'Live BTC/USD Spot BBO quote unavailable'
        : `BTC/USD Spot quote is ${quote.freshness} (${ageSec}s old)`
    );
  }

  const spreadUsd =
    Number.isFinite(quote.spread) && quote.spread >= 0
      ? Number(quote.spread.toFixed(2))
      : quote.ask > 0 && quote.bid > 0
      ? Number((quote.ask - quote.bid).toFixed(2))
      : null;

  const atr5m = closedSets.tf5m.length >= 16 ? getLatestAtrSafe(closedSets.tf5m, 14) : null;
  const effectiveMaxSpreadUsd =
    maxSpreadUsd ?? Math.max(35, Number((((quote.mid > 0 ? quote.mid : 85_000) * 0.0008)).toFixed(2)));
  const maxSpreadThreshold =
    atr5m != null ? Math.min(effectiveMaxSpreadUsd, Math.max(15, atr5m * 0.45)) : effectiveMaxSpreadUsd;
  const spreadAcceptable = spreadUsd != null && spreadUsd <= maxSpreadThreshold;

  if (spreadUsd != null && !spreadAcceptable) {
    blockingReasons.push(
      `Abnormal BTC Spot spread $${spreadUsd.toFixed(2)} exceeds $${maxSpreadThreshold.toFixed(2)} limit.`
    );
  }

  const spotPrice = spotQuoteValid ? Number(quote.mid.toFixed(2)) : null;
  if (spotPrice != null) {
    const finestSpotBar =
      closedSets.tf1m[closedSets.tf1m.length - 1] ??
      closedSets.tf5m[closedSets.tf5m.length - 1] ??
      closedSets.tf15m[closedSets.tf15m.length - 1];
    if (finestSpotBar && Number.isFinite(finestSpotBar.close) && finestSpotBar.close > 0) {
      const spotDiffUsd = Number((finestSpotBar.close - spotPrice).toFixed(2));
      const spotDiffPct = Number(((spotDiffUsd / spotPrice) * 100).toFixed(3));
      if (Math.abs(spotDiffPct) > maxBasisDiffPct) {
        blockingReasons.push(
          `Spot OHLC vs live BTC/USD anomaly (${spotDiffPct >= 0 ? '+' : ''}${spotDiffPct.toFixed(2)}% = $${spotDiffUsd.toFixed(2)}).`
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

  return {
    valid,
    spotSource: quote.source,
    candleSource: datasets.tf1m.candleSource,
    priceBasis: `24/7 Spot BTC/USD OHLC (${datasets.tf15m.candleSource}) · Execution/Monitoring: ${quote.source}`,
    spotPrice,
    futuresPrice: null,
    basisDiffUsd: null,
    basisDiffPct: null,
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
  configs?: SelectedIndicatorConfig[]
): {
  indicators: IndicatorResult[];
  trendClusterBias: SignalClassification;
  trendClusterScore: number;
} {
  const evalCandles = candles5m.length >= 205 ? candles5m : candles1m.length >= 60 ? candles1m : candles5m;
  const closes = evalCandles.map((c) => c.close);
  const price = closes[closes.length - 1];
  const roundLevel = (p: number) => Number(p.toFixed(2));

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
      primaryValue: ema21 != null ? `$${roundLevel(ema21).toFixed(2)}` : 'N/A',
      secondaryValues: {
        EMA9: ema9 != null ? roundLevel(ema9).toFixed(2) : 'N/A',
        EMA50: ema50 != null ? roundLevel(ema50).toFixed(2) : 'N/A',
        EMA200: ema200 != null ? roundLevel(ema200).toFixed(2) : 'Warmup',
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
      primaryValue: sma50 != null ? `$${roundLevel(sma50).toFixed(2)}` : 'N/A',
      secondaryValues: {
        SMA20: sma20 != null ? roundLevel(sma20).toFixed(2) : 'N/A',
        SMA200: sma200 != null ? roundLevel(sma200).toFixed(2) : 'Warmup',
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
      primaryValue: stLine != null ? `$${roundLevel(stLine).toFixed(2)} (${stDir > 0 ? 'Bull' : 'Bear'})` : 'N/A',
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
      primaryValue: bbM != null ? `Mid $${roundLevel(bbM).toFixed(2)} (%B ${Math.round(bbPctB * 100)}%)` : 'N/A',
      secondaryValues: {
        Upper: bbU != null ? roundLevel(bbU).toFixed(2) : 'N/A',
        Lower: bbL != null ? roundLevel(bbL).toFixed(2) : 'N/A',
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
        Pct: atrVal != null && price > 0 ? `${((atrVal / price) * 100).toFixed(3)}%` : 'N/A',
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

export function getBtcSureSessionBlockReason(nowMs = Date.now()): string | null {
  const d = new Date(nowMs);
  const utcHour = d.getUTCHours();
  if (utcHour < 7 || utcHour >= 20) {
    return 'Outside London & New York active sessions (07:00–20:00 UTC / 12:30 PM–01:30 AM IST) — fresh BTC/USD SURE entries paused.';
  }
  return null;
}

function scoreCategoryFromScore(score: number): SetupScoreCategory {
  if (score >= 82) return 'STRONG SIGNAL';
  if (score >= 75) return 'VALID SIGNAL';
  if (score >= 60) return 'WAIT';
  return 'NO TRADE';
}

export function evaluateBtcStrictMultiTimeframeStrategy(
  options: BtcStrategyEvaluationOptions
): { evaluation: StrictStrategyEvaluation; tradeLevels?: TradeLevelsAnalysis } {
  const {
    datasets,
    quote,
    indicatorConfigs,
    mode,
    nowMs = Date.now(),
    maxSpotAgeMs = DEFAULT_MAX_SPOT_AGE_MS,
    maxSpotCandleLagSec = DEFAULT_MAX_SPOT_CANDLE_LAG_SEC,
    maxSpreadUsd,
    maxBasisDiffPct = DEFAULT_MAX_BASIS_PCT,
  } = options;

  const nowSec = Math.floor(nowMs / 1000);
  const generatedAt = new Date(nowMs).toISOString();
  const validUntil = new Date(nowMs + (mode === 'SURE' ? 30 : 15) * 60_000).toISOString();

  const closed1H = sliceBtcClosedCandles(datasets.tf1H.candles, '1H', nowSec).closed;
  const closed15m = sliceBtcClosedCandles(datasets.tf15m.candles, '15m', nowSec).closed;
  const closed5m = sliceBtcClosedCandles(datasets.tf5m.candles, '5m', nowSec).closed;
  const closed1m = sliceBtcClosedCandles(datasets.tf1m.candles, '1m', nowSec).closed;

  const feedIntegrity = validateBtcFeedIntegrity({
    datasets,
    closedSets: { tf1H: closed1H, tf15m: closed15m, tf5m: closed5m, tf1m: closed1m },
    quote,
    nowMs,
    maxSpotAgeMs,
    maxSpotCandleLagSec,
    maxSpreadUsd,
    maxBasisDiffPct,
  });

  if (!feedIntegrity.valid) {
    const emptyIndicators =
      closed5m.length >= 30 && closed1m.length >= 20
        ? computeAll11IndicatorsSnapshot(closed5m, closed1m, indicatorConfigs).indicators
        : [];

    const primaryReason = feedIntegrity.blockingReasons[0] ?? 'BTC/USD market data integrity check failed';
    const blockers = [
      `DATA UNAVAILABLE: ${primaryReason}`,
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
      summary: '1H BTC/USD data unavailable or failed integrity validation.',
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
        mandatoryGates: [
          {
            label: 'Market Data & Feed Integrity',
            passed: false,
            detail: blockers.join(' '),
          },
        ],
        confirmations: [],
        blockers,
        generatedAt,
        validUntil,
        feedIntegrity,
      },
    };
  }

  // =========================================================================
  // 1. 1H — MAJOR MARKET TREND (15 points max)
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
  const climaxExhausted1H = mode === 'SURE' && emaDist1HInAtr > 2.0;
  const lastClosed1HForClimax = closed1H[closed1H.length - 1];
  const climaxCandle1H =
    mode === 'SURE' &&
    atr1H != null &&
    atr1H > 0 &&
    lastClosed1HForClimax != null &&
    Math.abs(lastClosed1HForClimax.close - lastClosed1HForClimax.open) >= atr1H * 1.15;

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

  const bullCluster1H =
    ((emaBull1H || smaBull1H || emaFastBull1H) && stDir1H > 0) ||
    (mode === 'ANALYSIS' ? (emaBull1H && smaBull1H) || maBreakoutBull1H : maBreakoutBull1H && stDir1H > 0);
  const bearCluster1H =
    ((emaBear1H || smaBear1H || emaFastBear1H) && stDir1H < 0) ||
    (mode === 'ANALYSIS' ? (emaBear1H && smaBear1H) || maBreakdownBear1H : maBreakdownBear1H && stDir1H < 0);
  const fullClusterBull1H = emaBull1H && smaBull1H && stDir1H > 0 && longTermBull1H;
  const fullClusterBear1H = emaBear1H && smaBear1H && stDir1H < 0 && longTermBear1H;

  const minAdx1H = mode === 'SURE' ? 19 : 18;
  const diSpreadBull = plusDI1H != null && minusDI1H != null ? plusDI1H - minusDI1H : -999;
  const diSpreadBear = plusDI1H != null && minusDI1H != null ? minusDI1H - plusDI1H : -999;
  const adxOkStandard1H = adxVal1H != null && adxVal1H >= minAdx1H;
  const adxOkReversal1H =
    adxVal1H != null &&
    ((maBreakoutBull1H &&
      diSpreadBull > 0 &&
      adxVal1H >=
        (diSpreadBull >= 10.0 && emaBull1H && stDir1H > 0
          ? 12.0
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
            ? 12.0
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
  const dmiBull1H =
    mode === 'SURE'
      ? (diSpreadBull > 1.5 && (stDir1H > 0 || diSpreadBull >= 6.0)) ||
        (diSpreadBull > 0 && emaBull1H && smaBull1H && stDir1H > 0)
      : diSpreadBull > 1.5 || (maBreakoutBull1H && diSpreadBull > 0);
  const dmiBear1H =
    mode === 'SURE'
      ? (diSpreadBear > 1.5 && (stDir1H < 0 || diSpreadBear >= 6.0)) ||
        (diSpreadBear > 0 && emaBear1H && smaBear1H && stDir1H < 0)
      : diSpreadBear > 1.5 || (maBreakdownBear1H && diSpreadBear > 0);

  let bias1H: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = 'NEUTRAL';
  if (bullCluster1H && dmiBull1H && adxOk1H) bias1H = 'BULLISH';
  else if (bearCluster1H && dmiBear1H && adxOk1H) bias1H = 'BEARISH';

  const struct15m = detectMarketStructure15m(closed15m);
  const lastClosed1HBar = closed1H[closed1H.length - 1];
  const lastClosed15mBar = closed15m[closed15m.length - 1];
  const atr15mFor1HGuard =
    getLatestAtrSafe(closed15m, 14) ?? (atr1H ? atr1H * 0.5 : Math.max(80, price1H * 0.0025));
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
    adx15m >= 20 &&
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
    adx15m >= 20 &&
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
      adx15m >= 22 &&
      ema9_1H != null &&
      price15m > ema9_1H;
    const strongCounter15Bear =
      bias1H === 'BULLISH' &&
      emaFlow15mBear &&
      struct15m.direction === 'BEARISH' &&
      adx15m != null &&
      adx15m >= 22 &&
      ema9_1H != null &&
      price15m < ema9_1H;

    if (
      strongCounter15Bull ||
      (bias1H === 'BEARISH' &&
        lastClosed15mBar.close > lastClosed1HBar.close + atr15mFor1HGuard * 0.45 &&
        lastClosed15mBar.close > lastClosed15mBar.open &&
        struct15m.direction !== 'BEARISH')
    ) {
      bias1H = 'NEUTRAL';
      bias1HLiveReversed = true;
    } else if (
      strongCounter15Bear ||
      (bias1H === 'BULLISH' &&
        lastClosed15mBar.close < lastClosed1HBar.close - atr15mFor1HGuard * 0.45 &&
        lastClosed15mBar.close < lastClosed15mBar.open &&
        struct15m.direction !== 'BULLISH')
    ) {
      bias1H = 'NEUTRAL';
      bias1HLiveReversed = true;
    }
  }

  // When 1H is mid-transition (NEUTRAL) with supportive fast 1H/Supertrend posture
  // and 15M printing strong trend flow + ADX >= 20, promote effectiveBias1H cleanly
  // while keeping trend1H.bias truthful.
  const minAdx1HLeadOk = adxVal1H != null && adxVal1H >= 15;
  const fast1HOkBull =
    emaFastBull1H ||
    (ema9_1H != null &&
      price15m > ema9_1H &&
      (ema9Prev_1H == null || ema9_1H > ema9Prev_1H || price15m > (ema21_1H ?? ema9_1H) || stDir1H > 0));
  const fast1HOkBear =
    emaFastBear1H ||
    (ema9_1H != null &&
      price15m < ema9_1H &&
      (ema9Prev_1H == null || ema9_1H < ema9Prev_1H || price15m < (ema21_1H ?? ema9_1H) || stDir1H < 0));
  const lead15mBull =
    mode === 'SURE' &&
    bias1H === 'NEUTRAL' &&
    minAdx1HLeadOk &&
    diSpreadBull >= 1.5 &&
    fast1HOkBull &&
    (struct15m.direction === 'BULLISH' || struct15m.direction === 'NEUTRAL') &&
    emaFlow15mBull &&
    adx15m != null &&
    adx15m >= 20;
  const lead15mBear =
    mode === 'SURE' &&
    bias1H === 'NEUTRAL' &&
    minAdx1HLeadOk &&
    diSpreadBear >= 1.5 &&
    fast1HOkBear &&
    (struct15m.direction === 'BEARISH' || struct15m.direction === 'NEUTRAL') &&
    emaFlow15mBear &&
    adx15m != null &&
    adx15m >= 20;
  const is15mLed = lead15mBull || lead15mBear;
  const effectiveBias1H: 'BULLISH' | 'BEARISH' | 'NEUTRAL' =
    bias1H !== 'NEUTRAL' ? bias1H : lead15mBull ? 'BULLISH' : lead15mBear ? 'BEARISH' : 'NEUTRAL';

  const telemetryDir: 'BULLISH' | 'BEARISH' | 'NEUTRAL' =
    effectiveBias1H !== 'NEUTRAL' ? effectiveBias1H : struct15m.direction;

  let score1H = 0;
  if (bias1H !== 'NEUTRAL') {
    const fullStack = bias1H === 'BULLISH' ? fullClusterBull1H : fullClusterBear1H;
    score1H += fullStack ? 8 : 6;
    score1H += adxVal1H != null && adxVal1H >= 25 ? 4 : 3;
    score1H += 3;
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
  const emaDist15mInAtr =
    ema21_15m != null && atr15mFor1HGuard > 0 ? Math.abs(price15m - ema21_15m) / atr15mFor1HGuard : 0;
  const climaxExhausted15m = mode === 'SURE' && emaDist15mInAtr > 2.5;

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
  const rsi15mMinBear = mode === 'SURE' ? 32 : 20;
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
          (macd15m.prevHist != null &&
            macd15m.hist > macd15m.prevHist &&
            (mode === 'ANALYSIS' || (rsi15mOk && macd15m.hist >= -atr15mFor1HGuard * 0.14))))
      : telemetryDir === 'BEARISH'
      ? macd15m.hist != null &&
        (macd15m.hist < 0 ||
          (macd15m.prevHist != null &&
            macd15m.hist < macd15m.prevHist &&
            (mode === 'ANALYSIS' || (rsi15mOk && macd15m.hist <= atr15mFor1HGuard * 0.14))))
      : false;
  const bbNotOverextended =
    bbWidth15mPct >= 0.12 &&
    (telemetryDir === 'BULLISH'
      ? bbPos15m <= (mode === 'SURE' ? 0.92 : 0.96)
      : telemetryDir === 'BEARISH'
      ? bbPos15m >= (mode === 'SURE' ? 0.08 : 0.04)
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
    lastSwingHigh: struct15m.lastSwingHigh,
    lastSwingLow: struct15m.lastSwingLow,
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
  const price5m = closed5m[closed5m.length - 1].close;
  const atr5mCandidate = getLatestAtrSafe(closed5m, 14);
  const atr5mRaw =
    atr5mCandidate != null && Number.isFinite(atr5mCandidate) && atr5mCandidate > 0
      ? atr5mCandidate
      : Number((price5m * 0.002).toFixed(2));
  const atr5mPct = price5m > 0 ? (atr5mRaw / price5m) * 100 : 0;
  const volatilityRegime5m: Setup5MSummary['volatilityRegime'] =
    atr5mPct < 0.05 ? 'TOO_LOW' : atr5mPct > 1.6 ? 'TOO_HIGH' : 'VALID';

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
  const volRatio5m = volInfo5m.volumes[volInfo5m.volumes.length - 1] / Math.max(0.0001, volMa5m);
  const obv5m = obvSeries(closed5m, 20);
  const obvBull5m = obv5m.obv != null && obv5m.signal != null && obv5m.obv >= obv5m.signal;
  const obvBear5m = obv5m.obv != null && obv5m.signal != null && obv5m.obv <= obv5m.signal;

  const volumeConfirmed5m = volRatio5m >= 0.65;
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
  const adx5mVal = lastNonNull(dmiAdxSeries(closed5m, 14).adx).value;

  const sweepMatchesTelemetry =
    (telemetryDir === 'BULLISH' && sweepRetest5m.liquiditySweep === 'BULLISH_SWEEP') ||
    (telemetryDir === 'BEARISH' && sweepRetest5m.liquiditySweep === 'BEARISH_SWEEP');
  const sweepMatchesDir = effectiveBias1H !== 'NEUTRAL' && sweepMatchesTelemetry;

  const spotEntryProbe = Number(quote.mid.toFixed(2));
  const range1HForStall = lastClosed1HBar ? Math.max(0.01, lastClosed1HBar.high - lastClosed1HBar.low) : 0;
  const stall1HRejected =
    mode === 'SURE' &&
    atr1H != null &&
    atr1H > 0 &&
    lastClosed1HBar != null &&
    range1HForStall >= atr1H * 0.7 &&
    ((telemetryDir === 'BULLISH' &&
      lastClosed1HBar.close < lastClosed1HBar.open &&
      (lastClosed1HBar.high - Math.max(lastClosed1HBar.open, lastClosed1HBar.close)) / range1HForStall >= 0.42 &&
      lastClosed1HBar.high - spotEntryProbe < atr1H * 1.15) ||
      (telemetryDir === 'BEARISH' &&
        lastClosed1HBar.close > lastClosed1HBar.open &&
        (Math.min(lastClosed1HBar.open, lastClosed1HBar.close) - lastClosed1HBar.low) / range1HForStall >= 0.42 &&
        spotEntryProbe - lastClosed1HBar.low < atr1H * 1.15));
  const emaDist5mInAtr =
    ema21_5m != null && atr5mRaw > 0
      ? telemetryDir === 'BULLISH'
        ? (spotEntryProbe - ema21_5m) / atr5mRaw
        : telemetryDir === 'BEARISH'
        ? (ema21_5m - spotEntryProbe) / atr5mRaw
        : 0
      : 0;
  const macd15mAcceleratingBull =
    macd15m.hist != null && macd15m.prevHist != null && macd15m.hist > macd15m.prevHist;
  const macd15mAcceleratingBear =
    macd15m.hist != null && macd15m.prevHist != null && macd15m.hist < macd15m.prevHist;
  const breakout5mBull = volRatio5m >= 1.5 && macd15mAcceleratingBull && emaDist5mInAtr <= 1.6;
  const breakout5mBear = volRatio5m >= 1.5 && macd15mAcceleratingBear && emaDist5mInAtr <= 1.6;
  const notChasing5m =
    mode === 'ANALYSIS' ||
    (emaDist5mInAtr <= 1.75 &&
      (telemetryDir === 'BULLISH'
        ? (rsi5m == null || (rsi5m >= 38 && rsi5m <= 76)) && bbPos5m <= (breakout5mBull ? 0.975 : 0.94)
        : telemetryDir === 'BEARISH'
        ? (rsi5m == null || (rsi5m >= 24 && rsi5m <= 62)) && bbPos5m >= (breakout5mBear ? 0.025 : 0.06)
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
  const flow5mOk =
    st5mMatchesDir &&
    ema9_5m != null &&
    ema21_5m != null &&
    (telemetryDir === 'BULLISH' ? ema9_5m > ema21_5m : ema9_5m < ema21_5m) &&
    emaDist5mInAtr >= -0.35 &&
    emaDist5mInAtr <= 1.5;
  const chop5mBlocked =
    mode === 'SURE' &&
    adx5mVal != null &&
    (adx5mVal < 15 ||
      (adx5mVal < 18 && !cleanContinuation5m && !(adx15m != null && adx15m >= 22 && volRatio5m >= 0.7)));
  const lastClosed5m = closed5m[closed5m.length - 1];
  const opposingBody5m =
    telemetryDir === 'BULLISH'
      ? lastClosed5m.open - lastClosed5m.close
      : telemetryDir === 'BEARISH'
      ? lastClosed5m.close - lastClosed5m.open
      : 0;
  const opposing5mCandleBlocked = mode === 'SURE' && opposingBody5m >= atr5mRaw * 0.55;
  const range5mWick = lastClosed5m ? Math.max(0.01, lastClosed5m.high - lastClosed5m.low) : 0;
  const oppWickRatio5m =
    lastClosed5m && range5mWick > 0.01
      ? telemetryDir === 'BULLISH'
        ? (lastClosed5m.high - Math.max(lastClosed5m.open, lastClosed5m.close)) / range5mWick
        : telemetryDir === 'BEARISH'
        ? (Math.min(lastClosed5m.open, lastClosed5m.close) - lastClosed5m.low) / range5mWick
        : 0
      : 0;
  const rejection5mBlocked =
    mode === 'SURE' &&
    lastClosed5m != null &&
    ((range5mWick >= atr5mRaw * 0.85 && oppWickRatio5m >= 0.68) ||
      (range5mWick >= atr5mRaw * 0.5 && oppWickRatio5m >= 0.82));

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
  const rejection15mBlocked =
    mode === 'SURE' &&
    lastClosed15mForWick != null &&
    range15mWick >= atr15mFor1HGuard * 0.4 &&
    oppWickRatio15m >= 0.68 &&
    (telemetryDir === 'BULLISH'
      ? spotEntryProbe <= lastClosed15mForWick.high
      : telemetryDir === 'BEARISH'
      ? spotEntryProbe >= lastClosed15mForWick.low
      : false);

  const setupComplete =
    telemetryDir !== 'NEUTRAL' &&
    direction5m !== 'NEUTRAL' &&
    volatilityRegime5m === 'VALID' &&
    !chop5mBlocked &&
    notChasing5m &&
    !opposing5mCandleBlocked &&
    !rejection5mBlocked &&
    !rejection15mBlocked &&
    (mode === 'SURE'
      ? sweepMatchesTelemetry || sweepRetest5m.retestConfirmed || cleanContinuation5m || flow5mOk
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
    nearestSupport: nearestSupportRaw != null ? Number(nearestSupportRaw.toFixed(2)) : null,
    nearestResistance: nearestResistanceRaw != null ? Number(nearestResistanceRaw.toFixed(2)) : null,
    demandZone: zones5m.demandZone,
    supplyZone: zones5m.supplyZone,
    volatilityRegime: volatilityRegime5m,
    atrValue: Number(atr5mRaw.toFixed(2)),
    volumeConfirmed: volumeConfirmed5m,
    obvAligned: obvAligned5m,
    setupComplete,
    summary: setupComplete
      ? `5M ${direction5m} setup validated (Sweep:${sweepRetest5m.liquiditySweep}, Retest:${sweepRetest5m.retestConfirmed ? 'YES' : 'NO'}, ATR $${atr5mRaw.toFixed(2)}).`
      : chop5mBlocked
      ? `Blocked: 5M ADX ${adx5mVal?.toFixed(1)} < 18.0 indicates low-momentum choppy range.`
      : rejection15mBlocked
      ? `Blocked: latest closed 15M bar printed ${Math.round(oppWickRatio15m * 100)}% opposing rejection wick without breakout.`
      : rejection5mBlocked
      ? `Blocked: latest closed 5M bar printed ${Math.round(oppWickRatio5m * 100)}% opposing rejection wick.`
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
  const volRatio1m = volInfo1m.volumes[volInfo1m.volumes.length - 1] / Math.max(0.0001, volMa1m);

  const barRange1m = Math.max(0.01, lastClosed1m.high - lastClosed1m.low);
  const bodyRatio1m = Math.abs(lastClosed1m.close - lastClosed1m.open) / barRange1m;
  const upperWickRatio1m = (lastClosed1m.high - Math.max(lastClosed1m.open, lastClosed1m.close)) / barRange1m;
  const lowerWickRatio1m = (Math.min(lastClosed1m.open, lastClosed1m.close) - lastClosed1m.low) / barRange1m;
  const minBodyRatio1m = mode === 'SURE' ? 0.1 : 0.08;
  const maxOppWick1m = 0.5;
  const closedBullCandle =
    lastClosed1m.close > lastClosed1m.open &&
    bodyRatio1m >= minBodyRatio1m &&
    (mode === 'ANALYSIS' || upperWickRatio1m <= maxOppWick1m);
  const closedBearCandle =
    lastClosed1m.close < lastClosed1m.open &&
    bodyRatio1m >= minBodyRatio1m &&
    (mode === 'ANALYSIS' || lowerWickRatio1m <= maxOppWick1m);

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
      ? volRatio1m >= 1.1 || (volRatio1m >= 0.55 && volRatio5m >= 0.45) || (volRatio1m >= 0.3 && volRatio5m >= 0.9)
      : volRatio1m >= 0.55 || volRatio5m >= 0.7;
  const candleDirMatches =
    (telemetryDir === 'BULLISH' && closedBullCandle) || (telemetryDir === 'BEARISH' && closedBearCandle);

  // Live Spot drift guard: ensure live Spot BBO hasn't reversed against the just-closed 1m candle
  let spotDriftOk = true;
  let spotConflictReason = '';
  if (mode === 'SURE') {
    const quoteLower = quote.source.toLowerCase();
    const candleLower = datasets.tf1m.candleSource.toLowerCase();
    const sameExchange =
      (quoteLower.includes('coinbase') && candleLower.includes('coinbase')) ||
      (quoteLower.includes('kraken') && candleLower.includes('kraken')) ||
      (quoteLower.includes('bitstamp') && candleLower.includes('bitstamp'));
    const crossExchangeDriftTol = sameExchange ? 0 : Math.min(spotEntryProbe * 0.0008, atr5mRaw * 0.55);
    const adverseDrift =
      telemetryDir === 'BEARISH'
        ? spotEntryProbe - lastClosed1m.close
        : telemetryDir === 'BULLISH'
        ? lastClosed1m.close - spotEntryProbe
        : 0;
    const favorableDrift =
      telemetryDir === 'BEARISH'
        ? lastClosed1m.close - spotEntryProbe
        : telemetryDir === 'BULLISH'
        ? spotEntryProbe - lastClosed1m.close
        : 0;
    const maxAdverseDrift = Math.max(25, atr5mRaw * 0.45) + crossExchangeDriftTol;
    const maxFavorableChase = Math.max(80, atr5mRaw * 1.15) + crossExchangeDriftTol;
    if (adverseDrift > maxAdverseDrift) {
      spotDriftOk = false;
      spotConflictReason = `Spot reversed $${adverseDrift.toFixed(2)} vs 1M`;
    } else if (favorableDrift > maxFavorableChase) {
      spotDriftOk = false;
      spotConflictReason = `Spot extended $${favorableDrift.toFixed(2)}`;
    }
  }

  const confirmed1m =
    telemetryDir !== 'NEUTRAL' &&
    candleDirMatches &&
    spotDriftOk &&
    (mode === 'ANALYSIS'
      ? (emaAligned1m || supertrendAligned1m) && dmiAligned1m && (rsiMomentumOk1m || macdMomentumOk1m)
      : (emaAligned1m || priceClearedEmas1m || (emaPullbackAligned1m && rsiMomentumOk1m && macdMomentumOk1m)) &&
        ((supertrendAligned1m && (dmiAligned1m || (emaAligned1m && macdMomentumOk1m))) ||
          (dmiAligned1m && emaAligned1m && macdMomentumOk1m && rsiMomentumOk1m)) &&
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
      : `1M closed bar waiting (${candleDirMatches ? 'candle OK' : 'closed candle direction unconfirmed'}, EMA:${emaAligned1m ? 'OK' : 'NO'}, ST:${supertrendAligned1m ? 'OK' : 'NO'}, DMI:${dmiAligned1m ? 'OK' : 'NO'}, Mom:${rsiMomentumOk1m && macdMomentumOk1m ? 'OK' : 'NO'}, Vol:${volumeOk1m ? 'OK' : 'NO'}, Drift:${spotDriftOk ? 'OK' : spotConflictReason || 'NO'}).`,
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
    indicatorConfigs
  );

  // =========================================================================
  // 6. RISK MANAGEMENT & SINGLE TAKE PROFIT (ONE TP ONLY, 24/7 SPOT BTC/USD)
  // =========================================================================
  const spotEntry = Number(quote.mid.toFixed(2));
  const candidateDirection: 'BUY' | 'SELL' | 'NONE' =
    effectiveBias1H === 'BULLISH' ? 'BUY' : effectiveBias1H === 'BEARISH' ? 'SELL' : 'NONE';

  const sessionBlockReasonOverall = mode === 'SURE' ? getBtcSureSessionBlockReason(nowMs) : null;
  let tradeLevels: TradeLevelsAnalysis | undefined;
  let riskGatePass = false;
  let riskGateDetail =
    sessionBlockReasonOverall ?? 'No clear directional bias for stop/target sizing.';

  if (candidateDirection !== 'NONE') {
    const extractExchangeTag = (src: string): string => {
      const lower = src.toLowerCase();
      if (lower.includes('coinbase')) return 'coinbase';
      if (lower.includes('kraken')) return 'kraken';
      if (lower.includes('bitstamp')) return 'bitstamp';
      return lower;
    };
    const quoteExchange = extractExchangeTag(quote.source);
    const ohlcExchange1m = extractExchangeTag(datasets.tf1m.candleSource);
    const crossExchangeDelta =
      quoteExchange !== ohlcExchange1m && lastClosed1m.close > 0
        ? Number((spotEntry - lastClosed1m.close).toFixed(2))
        : 0;
    const boundedBasisMargin =
      Math.abs(crossExchangeDelta) <= spotEntry * 0.005 ? Math.abs(crossExchangeDelta) : 0;
    // If live quote exchange trades worse than OHLC exchange (lower on BUY / higher on SELL), shift SL safety floor outward
    const buyAdverseBasisOffset = crossExchangeDelta < 0 ? Math.min(boundedBasisMargin, atr5mRaw * 1.2) : 0;
    const sellAdverseBasisOffset = crossExchangeDelta > 0 ? Math.min(boundedBasisMargin, atr5mRaw * 1.2) : 0;

    const atr15mRaw = getLatestAtrSafe(closed15m, 14);
    const atr15mSafe =
      atr15mRaw != null && Number.isFinite(atr15mRaw) && atr15mRaw > 0 ? atr15mRaw : atr5mRaw * 1.5;
    const atrBasedMinFloor = Math.max(atr5mRaw * 1.3, atr15mSafe * 0.8);

    const maxStopDist =
      mode === 'SURE'
        ? Math.max(
            Number((spotEntry * 0.0075).toFixed(2)),
            Math.min(Number((spotEntry * 0.0125).toFixed(2)), Number((atr5mRaw * 2.5).toFixed(2)))
          )
        : Math.max(
            Number((spotEntry * 0.0022).toFixed(2)),
            Number((atr5mRaw * 3.9).toFixed(2))
          );
    const minStopFloorPct = mode === 'SURE' ? (is15mLed ? 0.0045 : 0.0055) : 0.0028;
    const minStopDist = Math.max(
      Number((spotEntry * minStopFloorPct).toFixed(2)),
      mode === 'SURE'
        ? Math.min(Number((maxStopDist * 0.85).toFixed(2)), Number(atrBasedMinFloor.toFixed(2)))
        : Number((atr5mRaw * 0.95).toFixed(2))
    );
    const atrChopCeiling = Math.max(250, Number((spotEntry * 0.0075).toFixed(2)));
    const atrChopBlocked = mode === 'SURE' && atr5mRaw > atrChopCeiling;

    const sr15m = computeSupportResistance(closed15m);
    const sr1H = computeSupportResistance(closed1H);
    const unswept1HWalls = detectUnsweptMajorWalls1H(closed1H, spotEntry);
    const spotSupports5m = sr5m.supportLevels.map((s) => Number(s.toFixed(2))).sort((a, b) => b - a);
    const spotResistances5m = sr5m.resistanceLevels.map((r) => Number(r.toFixed(2))).sort((a, b) => a - b);
    const majorSupports = [...sr15m.supportLevels, ...sr1H.supportLevels]
      .map((s) => Number(s.toFixed(2)))
      .sort((a, b) => b - a);
    const majorResistances = [...sr15m.resistanceLevels, ...sr1H.resistanceLevels]
      .map((r) => Number(r.toFixed(2)))
      .sort((a, b) => a - b);
    const macroWallResistances = unswept1HWalls.highs
      .map((w) => ({ ...w, price: Number(w.price.toFixed(2)) }))
      .sort((a, b) => a.price - b.price);
    const macroWallSupports = unswept1HWalls.lows
      .map((w) => ({ ...w, price: Number(w.price.toFixed(2)) }))
      .sort((a, b) => b.price - a.price);

    const recent5mLows = detectSwings(closed5m.slice(-36), 2)
      .filter((s) => s.type === 'LOW')
      .map((s) => Number(s.price.toFixed(2)))
      .sort((a, b) => b - a);
    const recent5mHighs = detectSwings(closed5m.slice(-36), 2)
      .filter((s) => s.type === 'HIGH')
      .map((s) => Number(s.price.toFixed(2)))
      .sort((a, b) => a - b);
    const spotSweepLevel =
      sweepRetest5m.sweepLevel != null ? Number(sweepRetest5m.sweepLevel.toFixed(2)) : null;

    const recent10Bars5m = closed5m.slice(-3);
    const recent10Floor5m =
      recent10Bars5m.length > 0 ? Math.min(...recent10Bars5m.map((c) => Number(c.low.toFixed(2)))) : null;
    const recent10Ceiling5m =
      recent10Bars5m.length > 0 ? Math.max(...recent10Bars5m.map((c) => Number(c.high.toFixed(2)))) : null;

    const noiseFloorDist =
      mode === 'SURE'
        ? Math.max(
            minStopDist + spotEntry * 0.0004,
            Math.min(maxStopDist * 0.9, atrBasedMinFloor)
          )
        : atr5mRaw * 1.1;
    const fallbackStopDist =
      mode === 'SURE'
        ? Math.max(
            minStopDist + spotEntry * 0.0005,
            Math.min(
              maxStopDist * 0.94,
              Math.max(atr5mRaw * (is15mLed ? 2.0 : 2.25), atr15mSafe * (is15mLed ? 1.15 : 1.45))
            )
          )
        : atr5mRaw * 1.75;
    const structSearch5m = Math.max(atr5mRaw * 4.0, spotEntry * 0.0085);
    const structSearchMajor = Math.max(atr5mRaw * 4.2, spotEntry * 0.0085);

    if (candidateDirection === 'BUY') {
      const sweepFloor =
        sweepMatchesDir &&
        spotSweepLevel != null &&
        spotSweepLevel < spotEntry - atr5mRaw * 0.4 &&
        spotSweepLevel >= spotEntry - structSearch5m
          ? spotSweepLevel
          : null;
      const demandFloor =
        setup5M.demandZone?.[0] != null &&
        setup5M.demandZone[0] < spotEntry - atr5mRaw * 0.6 &&
        setup5M.demandZone[0] >= spotEntry - structSearch5m
          ? setup5M.demandZone[0]
          : null;
      const structuralSupport =
        sweepFloor ??
        demandFloor ??
        spotSupports5m.find((s) => s < spotEntry - atr5mRaw * 0.6 && s >= spotEntry - structSearch5m) ??
        recent5mLows.find((s) => s < spotEntry - atr5mRaw * 0.6 && s >= spotEntry - structSearch5m) ??
        majorSupports.find((s) => s < spotEntry - atr5mRaw * 0.8 && s >= spotEntry - structSearchMajor) ??
        null;

      const baseStop =
        structuralSupport != null
          ? Number(
              Math.min(
                structuralSupport - atr5mRaw * 0.55 - buyAdverseBasisOffset,
                spotEntry - noiseFloorDist
              ).toFixed(2)
            )
          : Number((spotEntry - fallbackStopDist).toFixed(2));
      const rawStop =
        mode === 'SURE' && recent10Floor5m != null && recent10Floor5m < spotEntry
          ? Number(
              Math.min(baseStop, recent10Floor5m - atr5mRaw * 0.35 - buyAdverseBasisOffset).toFixed(2)
            )
          : baseStop;
      const stopDistance = Number((spotEntry - rawStop).toFixed(2));
      const validStop = stopDistance >= minStopDist && stopDistance <= maxStopDist;

      const minTarget = spotEntry + stopDistance * (is15mLed ? 1.5 : 1.55);
      const maxTarget = spotEntry + stopDistance * (mode === 'SURE' ? 1.55 : 2.8);
      const targetPool = Array.from(new Set([...spotResistances5m, ...majorResistances])).sort((a, b) => a - b);
      const structuralTarget = targetPool.find((r) => r >= minTarget && r <= maxTarget);
      const opposingZoneBlocked =
        mode === 'SURE' &&
        setup5M.supplyZone?.[0] != null &&
        setup5M.supplyZone[0] > spotEntry &&
        setup5M.supplyZone[0] - spotEntry < stopDistance * 0.35 &&
        setup5M.supplyZone[1] - setup5M.supplyZone[0] >= atr5mRaw * 0.5;
      const blockingWall = macroWallResistances.find((w) => {
        const wallClearanceR = mode === 'SURE' ? (w.isRecentClimax ? 1.15 : 1.0) : 1.15;
        return w.price > spotEntry + atr5mRaw * 0.85 && w.price < spotEntry + stopDistance * wallClearanceR;
      })?.price;
      const defaultRrMult =
        mode === 'SURE'
          ? is15mLed
            ? 1.52
            : 1.53
          : stopDistance > Math.max(spotEntry * 0.0028, atr5mRaw * 1.9)
          ? 1.6
          : 1.8;
      const bufferedStructuralTarget =
        structuralTarget != null
          ? Math.max(spotEntry + stopDistance * 1.5, structuralTarget - atr5mRaw * 0.4)
          : null;
      const singleTpRaw = bufferedStructuralTarget ?? spotEntry + stopDistance * defaultRrMult;
      const singleTp =
        bufferedStructuralTarget != null
          ? Number((Math.ceil(singleTpRaw * 100) / 100).toFixed(2))
          : Number(singleTpRaw.toFixed(2));
      const rrNum = stopDistance > 0 ? (singleTp - spotEntry) / stopDistance : 0;
      const rrValid = rrNum >= 1.495 && blockingWall == null && !opposingZoneBlocked;

      riskGatePass =
        validStop &&
        !atrChopBlocked &&
        rrValid &&
        feedIntegrity.spreadAcceptable &&
        sessionBlockReasonOverall == null;
      riskGateDetail = sessionBlockReasonOverall
        ? sessionBlockReasonOverall
        : atrChopBlocked
        ? `Extreme 5M ATR chop ($${atr5mRaw.toFixed(2)} > $${atrChopCeiling.toFixed(2)} ceiling) — awaiting calmer SURE volatility.`
        : !validStop
        ? `Stop distance $${stopDistance.toFixed(2)} outside valid [$${minStopDist.toFixed(2)}–$${maxStopDist.toFixed(2)}] volatility corridor.`
        : opposingZoneBlocked
        ? `Overhead 5M supply zone at $${setup5M.supplyZone?.[0]?.toFixed(2)} sits inside clear upside runway.`
        : blockingWall != null
        ? `Major 1H resistance at $${blockingWall.toFixed(2)} blocks 1:1.5 minimum R:R.`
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
          }; SL anchored below ${structuralSupport ? `sweep/support $${structuralSupport.toFixed(2)}` : '15M/5M ATR floor'}.`,
        };
      }
    } else {
      const sweepCeiling =
        sweepMatchesDir &&
        spotSweepLevel != null &&
        spotSweepLevel > spotEntry + atr5mRaw * 0.4 &&
        spotSweepLevel <= spotEntry + structSearch5m
          ? spotSweepLevel
          : null;
      const supplyCeiling =
        setup5M.supplyZone?.[1] != null &&
        setup5M.supplyZone[1] > spotEntry + atr5mRaw * 0.6 &&
        setup5M.supplyZone[1] <= spotEntry + structSearch5m
          ? setup5M.supplyZone[1]
          : null;
      const structuralResistance =
        sweepCeiling ??
        supplyCeiling ??
        spotResistances5m.find((r) => r > spotEntry + atr5mRaw * 0.6 && r <= spotEntry + structSearch5m) ??
        recent5mHighs.find((r) => r > spotEntry + atr5mRaw * 0.6 && r <= spotEntry + structSearch5m) ??
        majorResistances.find((r) => r > spotEntry + atr5mRaw * 0.8 && r <= spotEntry + structSearchMajor) ??
        null;

      const baseStop =
        structuralResistance != null
          ? Number(
              Math.max(
                structuralResistance + atr5mRaw * 0.55 + sellAdverseBasisOffset,
                spotEntry + noiseFloorDist
              ).toFixed(2)
            )
          : Number((spotEntry + fallbackStopDist).toFixed(2));
      const rawStop =
        mode === 'SURE' && recent10Ceiling5m != null && recent10Ceiling5m > spotEntry
          ? Number(
              Math.max(baseStop, recent10Ceiling5m + atr5mRaw * 0.35 + sellAdverseBasisOffset).toFixed(2)
            )
          : baseStop;
      const stopDistance = Number((rawStop - spotEntry).toFixed(2));
      const validStop = stopDistance >= minStopDist && stopDistance <= maxStopDist;

      const minTarget = spotEntry - stopDistance * (is15mLed ? 1.5 : 1.55);
      const maxTarget = spotEntry - stopDistance * (mode === 'SURE' ? 1.55 : 2.8);
      const targetPool = Array.from(new Set([...spotSupports5m, ...majorSupports])).sort((a, b) => b - a);
      const structuralTarget = targetPool.find((s) => s <= minTarget && s >= maxTarget);
      const opposingZoneBlocked =
        mode === 'SURE' &&
        setup5M.demandZone?.[1] != null &&
        setup5M.demandZone[1] < spotEntry &&
        spotEntry - setup5M.demandZone[1] < stopDistance * 0.35 &&
        setup5M.demandZone[1] - setup5M.demandZone[0] >= atr5mRaw * 0.5;
      const blockingWall = macroWallSupports.find((w) => {
        const wallClearanceR = mode === 'SURE' ? (w.isRecentClimax ? 1.15 : 1.0) : 1.15;
        return w.price < spotEntry - atr5mRaw * 0.85 && w.price > spotEntry - stopDistance * wallClearanceR;
      })?.price;
      const defaultRrMult =
        mode === 'SURE'
          ? is15mLed
            ? 1.52
            : 1.53
          : stopDistance > Math.max(spotEntry * 0.0028, atr5mRaw * 1.9)
          ? 1.6
          : 1.8;
      const bufferedStructuralTarget =
        structuralTarget != null
          ? Math.min(spotEntry - stopDistance * 1.5, structuralTarget + atr5mRaw * 0.4)
          : null;
      const singleTpRaw = bufferedStructuralTarget ?? spotEntry - stopDistance * defaultRrMult;
      const singleTp =
        bufferedStructuralTarget != null
          ? Number((Math.floor(singleTpRaw * 100) / 100).toFixed(2))
          : Number(singleTpRaw.toFixed(2));
      const rrNum = stopDistance > 0 ? (spotEntry - singleTp) / stopDistance : 0;
      const rrValid = rrNum >= 1.495 && blockingWall == null && !opposingZoneBlocked;

      riskGatePass =
        validStop &&
        !atrChopBlocked &&
        rrValid &&
        feedIntegrity.spreadAcceptable &&
        sessionBlockReasonOverall == null;
      riskGateDetail = sessionBlockReasonOverall
        ? sessionBlockReasonOverall
        : atrChopBlocked
        ? `Extreme 5M ATR chop ($${atr5mRaw.toFixed(2)} > $${atrChopCeiling.toFixed(2)} ceiling) — awaiting calmer SURE volatility.`
        : !validStop
        ? `Stop distance $${stopDistance.toFixed(2)} outside valid [$${minStopDist.toFixed(2)}–$${maxStopDist.toFixed(2)}] volatility corridor.`
        : opposingZoneBlocked
        ? `Nearby 5M demand zone at $${setup5M.demandZone?.[1]?.toFixed(2)} blocks clear downside runway.`
        : blockingWall != null
        ? `Major 1H support at $${blockingWall.toFixed(2)} blocks 1:1.5 minimum R:R.`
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
          }; SL anchored above ${structuralResistance ? `sweep/resistance $${structuralResistance.toFixed(2)}` : '15M/5M ATR ceiling'}.`,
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
    ((telemetryDir === 'BULLISH' && rsi1H > 66) || (telemetryDir === 'BEARISH' && rsi1H < 34));
  const stretchedPenalty1H =
    mode === 'SURE'
      ? (emaDist1HInAtr > 1.55 ? 5 : 0) +
        (rsi1H != null &&
        ((telemetryDir === 'BULLISH' && rsi1H > 61) || (telemetryDir === 'BEARISH' && rsi1H < 39))
          ? 4
          : 0)
      : 0;
  const rawTotalScore = Math.round(
    score1H + score15m + score5mSetup + scoreSweepRetest + score1m + scoreVolumeObv + scoreMomentum - stretchedPenalty1H
  );
  const totalScore = Math.min(effectiveBias1H === 'NEUTRAL' ? 74 : 100, Math.max(0, rawTotalScore));
  const scoreCategory = scoreCategoryFromScore(totalScore);
  const minScoreRequired = mode === 'SURE' ? 79 : 75;

  const volumeObvNonContradictory =
    telemetryDir !== 'NEUTRAL' &&
    (mode === 'ANALYSIS'
      ? obvAligned5m || obvAligned1m
      : (obvAligned5m || (!is15mLed && obvAligned1m && (adxVal1H ?? 0) >= 21)) && (volumeConfirmed5m || volumeOk1m));
  const momentumGatePass =
    telemetryDir !== 'NEUTRAL' &&
    !climaxExhausted1H &&
    !rsiExhausted1H &&
    !climaxCandle1H &&
    !stall1HRejected &&
    !climaxExhausted15m &&
    (mode === 'ANALYSIS'
      ? (rsi15mOk || macd15mOk) && (rsiMomentumOk1m || macdMomentumOk1m)
      : rsi15mOk && macd15mOk && bbNotOverextended && (rsiMomentumOk1m || macdMomentumOk1m) && notChasing5m);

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
        !chop5mBlocked &&
        notChasing5m &&
        !opposing5mCandleBlocked &&
        !rejection5mBlocked &&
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
    if (climaxCandle1H) {
      momentumBlockReasons.push('1H overextended impulse climax candle');
    }
    if (stall1HRejected) {
      momentumBlockReasons.push('1H reversal rejection candle near ceiling/floor');
    }
    if (climaxExhausted15m) {
      momentumBlockReasons.push(`15M extended (${emaDist15mInAtr.toFixed(2)}×ATR from 15M EMA21)`);
    }
    if (!obvAligned5m && !obvAligned1m) {
      momentumBlockReasons.push('5M/1M OBV opposing');
    } else if (mode === 'SURE' && !obvAligned5m && (is15mLed || (adxVal1H ?? 0) < 21)) {
      momentumBlockReasons.push(
        is15mLed ? '5M OBV opposing on 15M-led entry' : '5M OBV opposing under 1H ADX < 21'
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
    if (mode === 'SURE' && !bbNotOverextended) {
      momentumBlockReasons.push(
        bbWidth15mPct < 0.12
          ? '15M tight Bollinger squeeze'
          : `15M Bollinger %B extended (${Math.round(bbPos15m * 100)}%)`
      );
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

  const mandatoryGates: SignalGateCheck[] = [
    {
      label: 'Market Data & Feed Integrity',
      passed: feedIntegrity.valid,
      detail: feedIntegrity.valid
        ? `Closed 24/7 Spot BTC/USD candles verified across 1H/15M/5M/1M; spread $${feedIntegrity.spreadUsd?.toFixed(2)}.`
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
      passed: volumeObvNonContradictory && momentumGatePass,
      detail:
        volumeObvNonContradictory && momentumGatePass
          ? 'Volume, OBV, RSI & MACD momentum support trade direction without exhaustion.'
          : `Blocked: ${momentumBlockReasons.join(' · ') || 'Momentum/volume alignment pending'}.`,
    },
    {
      label: 'Risk Management & Single TP (>= 1:1.5 R:R)',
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

export function evaluateBtcTickOutcome(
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

export function evaluateBtcCandleOutcome(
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
