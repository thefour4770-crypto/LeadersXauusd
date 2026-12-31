import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAutoPerfectIndicators } from '../src/constants/indicators.ts';
import type {
  AnalysisReport,
  Candle,
  CandleDataset,
  MarketQuote,
  SureSignalEntry,
  SureSignalScanStatus,
  SureSignalStatus,
  Timeframe,
} from '../src/types/market.ts';
import { reconcileSureStatusTransitions } from '../src/utils/phoneNotifications.ts';
import { computeSignalConfidence } from '../src/utils/signalConfidence.ts';
import {
  atrArray,
  bollingerArrays,
  dmiAdxSeries,
  emaArray,
  macdSeries,
  obvSeries,
  rsiArray,
  smaArray,
  supertrendSeries,
} from '../server/indicators.ts';
import { isFreshSpotDataset } from '../server/analyzer.ts';
import { stitchFuturesContractRollovers, validateCandleSeriesIntegrity } from '../server/marketData.ts';
import {
  listReports,
  saveReport,
  setReportsStoreFile,
} from '../server/reportsStore.ts';
import { evaluateDxySnapshotFromCandles } from '../server/dxyFeed.ts';
import {
  computeBlendedPartialTpPnl,
  computePartialTpPrice,
  evaluateCandleOutcome,
  evaluateSignalCandlesWithPartialTp,
  evaluateSignalTickWithPartialTp,
  evaluateStrictMultiTimeframeStrategy,
  evaluateTickOutcome,
  getSureSessionLiquidityBlockReason,
  hasRecoveryCandleGap,
  mergeRecoveryCandlesWithGapBackfill,
  sliceClosedCandles,
} from '../server/strategyEngine.ts';
import {
  computeSureHistoryStats,
  listSureSignals,
  saveSureSignal,
  setSureSignalsStoreFile,
  updateSureSignal,
} from '../server/sureSignalsStore.ts';
import {
  getNextUtcMinuteScanMs,
  isSureStatusStaleForMinute,
} from '../server/sureScanner.ts';

const NOW_SEC = 1_760_000_000;
const NOW_MS = NOW_SEC * 1000;

function makeTrendCandles(params: {
  count: number;
  tfSeconds: number;
  startPrice: number;
  step: number;
  endSec?: number;
  mode?: 'TREND' | 'STRUCTURE_15M' | 'SETUP_5M' | 'CONFIRM_1M';
  bullish?: boolean;
}): Candle[] {
  const {
    count,
    tfSeconds,
    startPrice,
    step,
    endSec = NOW_SEC - tfSeconds,
    mode = 'TREND',
    bullish = true,
  } = params;
  const startTime = endSec - (count - 1) * tfSeconds;
  const candles: Candle[] = [];
  let price = startPrice;
  const sign = bullish ? 1 : -1;

  for (let i = 0; i < count; i++) {
    const t = startTime + i * tfSeconds;
    const wave = Math.sin(i * 0.45) * 1.4;
    let delta =
      mode === 'TREND' && tfSeconds >= 3600
        ? i % 2 === 1
          ? step * 5.0
          : -step * 3.0
        : step + wave * 0.35;
    let vol = 1_500 + (i % 7) * 200;

    if (mode === 'STRUCTURE_15M') {
      // Deterministic 14-bar HH/HL (or LL/LH) structure cycle + pullback + BOS breakout (RSI ~67.4)
      if (i >= count - 13 && i <= count - 9) {
        delta = sign * -0.72;
      } else if (i > count - 9) {
        delta = sign * 0.56;
        vol = 3_100;
      } else {
        delta = sign * (i % 14 < 9 ? 0.55 : -0.48);
      }
    } else if (mode === 'SETUP_5M') {
      if (i === count - 20) {
        // Quiet base candle preceding demand/supply impulse
        delta = sign * 0.08;
      } else if (i === count - 19) {
        // Impulse candle creating Demand/Supply zone (body >= 1.15 * ATR)
        delta = sign * 5.2;
        vol = 3_900;
      } else if (i >= count - 12 && i <= count - 7) {
        // Controlled pullback into the zone
        delta = sign * -0.7;
      } else if (i > count - 7 && i < count - 1) {
        // Reclaim and continuation
        delta = sign * 1.05;
        vol = 2_800;
      }
    } else if (mode === 'CONFIRM_1M') {
      if (i >= count - 16 && i <= count - 8) {
        // Shallow reset so RSI stays ~55-65 and MACD accelerates upward cleanly on entry
        delta = sign * -0.14;
      } else if (i > count - 8 && i < count - 1) {
        delta = sign * 0.24;
        vol = 3_100;
      }
    }

    const open = Number(price.toFixed(2));
    const close = Number((price + delta).toFixed(2));
    let high = Number((Math.max(open, close) + 0.95).toFixed(2));
    let low = Number((Math.min(open, close) - 0.95).toFixed(2));

    if (mode === 'SETUP_5M' && i === count - 6) {
      // Liquidity sweep of the local pullback low/high & strong close reclaim
      if (bullish) {
        const localMin = Math.min(...candles.slice(-20).map((c) => c.low));
        low = Number((localMin - 1.8).toFixed(2));
      } else {
        const localMax = Math.max(...candles.slice(-20).map((c) => c.high));
        high = Number((localMax + 1.8).toFixed(2));
      }
      vol = 4_200;
    }

    if ((mode === 'SETUP_5M' || mode === 'CONFIRM_1M') && i === count - 1) {
      // Clean closed confirmation candle in momentum range without blowing RSI overbought
      const bodyMove = sign * (mode === 'CONFIRM_1M' ? 0.65 : 1.45);
      const confirmedClose = Number((open + bodyMove).toFixed(2));
      const confirmedLow = Number((Math.min(open, confirmedClose) - 0.35).toFixed(2));
      const confirmedHigh = Number((Math.max(open, confirmedClose) + 0.35).toFixed(2));
      candles.push({
        time: t,
        open,
        high: confirmedHigh,
        low: confirmedLow,
        close: confirmedClose,
        volume: 5_200,
      });
      price = confirmedClose;
      continue;
    }

    candles.push({
      time: t,
      open,
      high: Math.max(high, open, close),
      low: Math.min(low, open, close),
      close,
      volume: vol,
    });
    price = close;
  }

  return candles;
}

function makeDataset(timeframe: Timeframe, candles: Candle[], source = 'Swissquote Spot XAU/USD BBO Stream'): CandleDataset {
  const latest = candles[candles.length - 1]?.time ?? NOW_SEC;
  return {
    symbol: 'XAU/USD',
    candleSource: source,
    timeframe,
    candles,
    latestTimestamp: latest * 1000,
    freshness: 'LIVE',
    hasExchangeVolume: true,
    nonZeroVolumeRatio: 1,
    volumeNote: 'Verified test stream',
  };
}

function makeQuote(mid: number, spread = 0.6, freshness: MarketQuote['freshness'] = 'LIVE'): MarketQuote {
  return {
    symbol: 'XAU/USD',
    bid: Number((mid - spread / 2).toFixed(3)),
    ask: Number((mid + spread / 2).toFixed(3)),
    mid: Number(mid.toFixed(3)),
    spread,
    timestamp: NOW_MS - 1_500,
    freshness,
    source: 'Swissquote Spot XAU/USD BBO',
  };
}

function buildBullishDatasets(spotPrice = 3780) {
  const c1H = makeTrendCandles({ count: 220, tfSeconds: 3600, startPrice: spotPrice - 92, step: 0.42, mode: 'TREND', bullish: true });
  const c15m = makeTrendCandles({ count: 220, tfSeconds: 900, startPrice: spotPrice - 46, step: 0.24, mode: 'STRUCTURE_15M', bullish: true });
  const c5m = makeTrendCandles({ count: 220, tfSeconds: 300, startPrice: spotPrice - 28, step: 0.12, mode: 'SETUP_5M', bullish: true });
  const c1m = makeTrendCandles({ count: 220, tfSeconds: 60, startPrice: spotPrice - 12, step: 0.05, mode: 'CONFIRM_1M', bullish: true });
  const lastClose = c1m[c1m.length - 1].close;
  return {
    datasets: {
      tf1H: makeDataset('1H', c1H),
      tf15m: makeDataset('15m', c15m),
      tf5m: makeDataset('5m', c5m),
      tf1m: makeDataset('1m', c1m),
    },
    quote: makeQuote(lastClose + 0.15),
  };
}

function buildBearishDatasets(spotPrice = 3780) {
  const c1H = makeTrendCandles({ count: 220, tfSeconds: 3600, startPrice: spotPrice + 92, step: -0.42, mode: 'TREND', bullish: false });
  const c15m = makeTrendCandles({ count: 220, tfSeconds: 900, startPrice: spotPrice + 46, step: -0.24, mode: 'STRUCTURE_15M', bullish: false });
  const c5m = makeTrendCandles({ count: 220, tfSeconds: 300, startPrice: spotPrice + 28, step: -0.12, mode: 'SETUP_5M', bullish: false });
  const c1m = makeTrendCandles({ count: 220, tfSeconds: 60, startPrice: spotPrice + 12, step: -0.05, mode: 'CONFIRM_1M', bullish: false });
  const lastClose = c1m[c1m.length - 1].close;
  return {
    datasets: {
      tf1H: makeDataset('1H', c1H),
      tf15m: makeDataset('15m', c15m),
      tf5m: makeDataset('5m', c5m),
      tf1m: makeDataset('1m', c1m),
    },
    quote: makeQuote(lastClose - 0.15),
  };
}

test('1. All 11 technical indicators calculate accurately on 220 bars', () => {
  const candles = makeTrendCandles({ count: 220, tfSeconds: 300, startPrice: 3720, step: 0.25, bullish: true });
  const closes = candles.map((c) => c.close);

  assert.ok(emaArray(closes, 200)[219] !== null, 'EMA(200) must be populated');
  assert.ok(smaArray(closes, 200)[219] !== null, 'SMA(200) must be populated');
  assert.ok(atrArray(candles, 14)[219]! > 0, 'ATR(14) must be positive');
  const st = supertrendSeries(candles, 10, 3);
  assert.equal(st.dir[219], 1, 'Supertrend direction should reflect uptrend');
  const dmi = dmiAdxSeries(candles, 14);
  assert.ok(dmi.adx[219]! > 15 && dmi.plusDI[219]! > dmi.minusDI[219]!, 'ADX & DMI must align');
  const rsi = rsiArray(closes, 14);
  assert.ok(rsi[219]! > 50, 'RSI(14) should be bullish');
  const macd = macdSeries(closes, 12, 26, 9);
  assert.ok(macd.macd !== null && macd.signal !== null, 'MACD should be computed');
  const bb = bollingerArrays(closes, 20, 2);
  assert.ok(bb.upper[219]! > bb.mid[219]! && bb.mid[219]! > bb.lower[219]!, 'Bollinger upper > mid > lower');
  const obv = obvSeries(candles, 20);
  assert.ok(obv.obv !== null && obv.signal !== null, 'OBV cumulative series should be computed');
});

test('2. Anti-duplicate confirmation: EMA, SMA, and Supertrend collapse into 1 Trend Cluster vote', () => {
  const conf = computeSignalConfidence({
    classification: 'BUY',
    timeframeAnalyses: [
      {
        timeframe: '1H',
        classification: 'BUY',
        candleCount: 220,
        latestClose: 3780,
        latestTimestamp: NOW_MS,
        freshness: 'LIVE',
        candleSource: 'Spot',
        volumeNote: 'ok',
        combinedScore: 0.8,
        trendScore: 0.9,
        momentumScore: 0.7,
        volatilityState: '$2.50',
        volumeState: '1.2x',
        supportLevels: [3760],
        resistanceLevels: [3800],
        indicatorResults: [
          { id: 'ema', name: 'EMA', category: 'TREND', bias: 'BUY', primaryValue: '3775', explanation: '', score: 1 },
          { id: 'sma', name: 'SMA', category: 'TREND', bias: 'BUY', primaryValue: '3772', explanation: '', score: 1 },
          { id: 'supertrend', name: 'ST', category: 'TREND', bias: 'BUY', primaryValue: '3770', explanation: '', score: 1 },
          { id: 'rsi', name: 'RSI', category: 'MOMENTUM', bias: 'BUY', primaryValue: '61', explanation: '', score: 0.7 },
        ],
        agreements: [],
        conflicts: [],
        summary: '',
      },
    ],
  });

  // EMA+SMA+ST collapse into 1 trend vote + RSI = 2 total votes (NOT 4!)
  assert.equal(conf.totalVotes, 2);
  assert.equal(conf.buyVotes, 2);
});

test('3. Valid strict BUY & SELL signals generate single TP with >= 1:1.5 R:R and all 11 indicators', () => {
  const indicators = createAutoPerfectIndicators();

  const bull = buildBullishDatasets(3780);
  const resBull = evaluateStrictMultiTimeframeStrategy({
    datasets: bull.datasets,
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'ANALYSIS',
    nowMs: NOW_MS,
  });

  assert.equal(resBull.evaluation.all11Indicators.length, 11);
  assert.equal(resBull.evaluation.trend1H.bias, 'BULLISH');
  assert.equal(resBull.evaluation.structure15M.agreesWith1H, true);
  assert.ok(resBull.evaluation.totalScore >= 75, `Expected score >= 75, got ${resBull.evaluation.totalScore}`);
  assert.equal(resBull.evaluation.action, 'BUY');
  assert.ok(resBull.tradeLevels, 'Trade levels must be generated for BUY');
  assert.equal(resBull.tradeLevels!.takeProfit1, resBull.tradeLevels!.takeProfit2, 'Single TP only');
  assert.ok(resBull.tradeLevels!.takeProfit1 > resBull.tradeLevels!.referencePrice);
  assert.ok(resBull.tradeLevels!.stopLoss < resBull.tradeLevels!.referencePrice);

  const bear = buildBearishDatasets(3780);
  const resBear = evaluateStrictMultiTimeframeStrategy({
    datasets: bear.datasets,
    quote: bear.quote,
    indicatorConfigs: indicators,
    mode: 'ANALYSIS',
    nowMs: NOW_MS,
  });

  assert.equal(resBear.evaluation.trend1H.bias, 'BEARISH');
  assert.equal(resBear.evaluation.action, 'SELL');
  assert.ok(resBear.tradeLevels);
  assert.equal(resBear.tradeLevels!.takeProfit1, resBear.tradeLevels!.takeProfit2, 'Single TP only');
  assert.ok(resBear.tradeLevels!.takeProfit1 < resBear.tradeLevels!.referencePrice);
  assert.ok(resBear.tradeLevels!.stopLoss > resBear.tradeLevels!.referencePrice);
});

test('4. Timeframe disagreement (1H Bullish vs 15m Bearish) strictly blocks BUY/SELL', () => {
  const bull = buildBullishDatasets(3780);
  const bear15m = makeTrendCandles({
    count: 220,
    tfSeconds: 900,
    startPrice: 3820,
    step: -0.25,
    mode: 'STRUCTURE_15M',
    bullish: false,
  });
  bull.datasets.tf15m = makeDataset('15m', bear15m);

  const res = evaluateStrictMultiTimeframeStrategy({
    datasets: bull.datasets,
    quote: bull.quote,
    mode: 'ANALYSIS',
    nowMs: NOW_MS,
  });

  assert.equal(res.evaluation.trend1H.bias, 'BULLISH');
  assert.equal(res.evaluation.structure15M.agreesWith1H, false);
  assert.notEqual(res.evaluation.action, 'BUY');
  assert.notEqual(res.evaluation.action, 'SELL');
  assert.equal(res.tradeLevels, undefined);
});

test('5. Unfinished trailing 1m candle is excluded and never confirms entry', () => {
  const bull = buildBullishDatasets(3780);
  // Make the last CLOSED 1m candle bearish (fails 1m confirmation),
  // then append an UNFINISHED bullish forming candle at NOW_SEC - 10
  const closedSet = bull.datasets.tf1m.candles;
  const lastClosed = closedSet[closedSet.length - 1];
  lastClosed.close = Number((lastClosed.open - 2.2).toFixed(2));
  lastClosed.low = Math.min(lastClosed.low, lastClosed.close - 0.3);

  const formingUnfinished: Candle = {
    time: NOW_SEC - 10, // time + 60 > NOW_SEC -> unfinished!
    open: lastClosed.close,
    high: lastClosed.close + 5,
    low: lastClosed.close - 0.2,
    close: lastClosed.close + 4.5,
    volume: 99_000,
  };
  bull.datasets.tf1m.candles = [...closedSet, formingUnfinished];

  const sliced = sliceClosedCandles(bull.datasets.tf1m.candles, '1m', NOW_SEC);
  assert.equal(sliced.droppedUnfinished, true);
  assert.equal(sliced.closed[sliced.closed.length - 1].time, lastClosed.time);

  const res = evaluateStrictMultiTimeframeStrategy({
    datasets: bull.datasets,
    quote: bull.quote,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  assert.equal(res.evaluation.confirmation1M.confirmed, false);
  assert.notEqual(res.evaluation.action, 'BUY');
});

test('6. Feed integrity rejects stale candles, OHLC corruption, abnormal spread & futures/spot basis divergence', () => {
  const bull = buildBullishDatasets(3780);

  // Stale quote
  const staleRes = evaluateStrictMultiTimeframeStrategy({
    datasets: bull.datasets,
    quote: makeQuote(3780, 0.6, 'DELAYED'),
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(staleRes.evaluation.feedIntegrity.valid, false);
  assert.equal(staleRes.evaluation.action, 'NO TRADE');
  assert.ok(staleRes.evaluation.blockers[0].startsWith('DATA UNAVAILABLE'));

  // Corrupted OHLC candle (high < low)
  const badOhlc = buildBullishDatasets(3780);
  badOhlc.datasets.tf5m.candles[100].high = badOhlc.datasets.tf5m.candles[100].low - 1;
  const ohlcRes = evaluateStrictMultiTimeframeStrategy({
    datasets: badOhlc.datasets,
    quote: badOhlc.quote,
    mode: 'ANALYSIS',
    nowMs: NOW_MS,
  });
  assert.equal(ohlcRes.evaluation.feedIntegrity.valid, false);
  assert.equal(ohlcRes.evaluation.action, 'NO TRADE');

  // Abnormal spread ($5.00 > $2.50 threshold)
  const wideSpreadRes = evaluateStrictMultiTimeframeStrategy({
    datasets: bull.datasets,
    quote: makeQuote(bull.quote.mid, 5.0, 'LIVE'),
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(wideSpreadRes.evaluation.feedIntegrity.spreadAcceptable, false);
  assert.equal(wideSpreadRes.evaluation.action, 'NO TRADE');

  // Futures/Spot basis divergence > 1.5%
  const basisDiv = buildBullishDatasets(3780);
  basisDiv.datasets.tf1m.candleSource = 'Yahoo Finance COMEX Gold (GC=F)';
  basisDiv.quote = makeQuote(3600, 0.6, 'LIVE'); // ~5% basis gap!
  const basisRes = evaluateStrictMultiTimeframeStrategy({
    datasets: basisDiv.datasets,
    quote: basisDiv.quote,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(basisRes.evaluation.feedIntegrity.valid, false);
  assert.equal(basisRes.evaluation.action, 'NO TRADE');
});

test('7. Tick and Candle TP/SL outcome detection including AMBIGUOUS same-candle hits', () => {
  // BUY tick hits
  assert.equal(evaluateTickOutcome('BUY', 3780, 3770, 3798, 3798)?.status, 'TP_HIT');
  assert.equal(evaluateTickOutcome('BUY', 3780, 3770, 3798, 3770)?.status, 'SL_HIT');
  assert.equal(evaluateTickOutcome('BUY', 3780, 3770, 3798, 3785), null);

  // SELL tick hits
  assert.equal(evaluateTickOutcome('SELL', 3780, 3790, 3762, 3762)?.status, 'TP_HIT');
  assert.equal(evaluateTickOutcome('SELL', 3780, 3790, 3762, 3790)?.status, 'SL_HIT');

  // OHLC single-candle AMBIGUOUS when both TP & SL crossed in same candle
  const ambiguousBar: Candle = {
    time: NOW_SEC,
    open: 3780,
    high: 3802,
    low: 3760,
    close: 3782,
    volume: 1000,
  };
  assert.equal(
    evaluateCandleOutcome('BUY', 3780, 3770, 3798, [ambiguousBar])?.status,
    'AMBIGUOUS'
  );
  assert.equal(
    evaluateCandleOutcome('SELL', 3780, 3790, 3762, [ambiguousBar])?.status,
    'AMBIGUOUS'
  );
});

test('8. SURE persistent one-active-signal lock, immutability & history stats (excluding ACTIVE & AMBIGUOUS)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'leaders-sure-test-'));
  const storePath = path.join(tmpDir, 'sure-signals.json');
  setSureSignalsStoreFile(storePath);

  try {
    const baseLevels = {
      referencePrice: 3780,
      atrValue: 2.5,
      referenceTimeframe: '5m' as const,
      stopLoss: 3770,
      takeProfit1: 3798,
      takeProfit2: 3798,
      riskPoints: 10,
      rewardRiskRatio1: '1 : 1.80',
      rewardRiskRatio2: '1 : 1.80',
      methodology: 'test',
    };

    const sig1: SureSignalEntry = {
      id: 'sig-1',
      createdAt: new Date(NOW_MS - 600_000).toISOString(),
      direction: 'BUY',
      spotPrice: 3780,
      confidencePct: 92,
      combinedScore: 0.92,
      setupScore: 92,
      scoreCategory: 'STRONG SIGNAL',
      adxValue: 29,
      timeframes: ['1m', '5m', '15m', '1H'],
      tradeLevels: baseLevels,
      riskRewardRatio: '1 : 1.80',
      summary: 'test 1',
      checks: [],
      status: 'ACTIVE',
    };

    const sig2Duplicate: SureSignalEntry = {
      ...sig1,
      id: 'sig-2-dup',
      createdAt: new Date(NOW_MS - 500_000).toISOString(),
    };

    // Race two concurrent saves: only ONE ACTIVE trade must be permitted!
    const [r1, r2] = await Promise.all([saveSureSignal(sig1), saveSureSignal(sig2Duplicate)]);
    assert.ok(r1.saved !== r2.saved, 'Exactly one concurrent ACTIVE save should succeed');
    const activeId = r1.saved ? sig1.id : sig2Duplicate.id;

    // Close active signal to TP_HIT
    const closed = await updateSureSignal(activeId, {
      status: 'TP_HIT',
      closedAt: new Date(NOW_MS - 400_000).toISOString(),
      closePrice: 3798,
      pnlPoints: 18,
      durationMs: 200_000,
    });
    assert.equal(closed?.status, 'TP_HIT');

    // Attempt silent modification of completed signal -> must remain immutable TP_HIT!
    const overwriteAttempt = await updateSureSignal(activeId, { status: 'SL_HIT', pnlPoints: -10 });
    assert.equal(overwriteAttempt?.status, 'TP_HIT');
    assert.equal(overwriteAttempt?.pnlPoints, 18);

    // Save SL_HIT, AMBIGUOUS, and ACTIVE records to test statistics accuracy
    await saveSureSignal({
      ...sig1,
      id: 'sig-sl',
      createdAt: new Date(NOW_MS - 300_000).toISOString(),
      status: 'SL_HIT',
      closedAt: new Date(NOW_MS - 200_000).toISOString(),
      closePrice: 3770,
      pnlPoints: -10,
      durationMs: 100_000,
    });
    await saveSureSignal({
      ...sig1,
      id: 'sig-amb',
      createdAt: new Date(NOW_MS - 150_000).toISOString(),
      status: 'AMBIGUOUS',
      closedAt: new Date(NOW_MS - 100_000).toISOString(),
      closePrice: 3781,
      pnlPoints: 0,
      durationMs: 50_000,
    });
    await saveSureSignal({
      ...sig1,
      id: 'sig-active',
      createdAt: new Date(NOW_MS - 30_000).toISOString(),
      status: 'ACTIVE',
    });

    const loaded = await listSureSignals();
    assert.equal(loaded.length, 4);

    const stats = computeSureHistoryStats(loaded);
    assert.equal(stats.totalSignals, 3, 'Completed count excludes ACTIVE');
    assert.equal(stats.tpHits, 1);
    assert.equal(stats.slHits, 1);
    assert.equal(stats.ambiguousOutcomes, 1);
    assert.equal(stats.activeSignals, 1);
    assert.equal(stats.winRatePct, 50, 'Win rate 1/(1+1) = 50% excluding ACTIVE and AMBIGUOUS');
    assert.equal(stats.avgRiskReward, 1.8);
    assert.equal(stats.avgDurationMs, Math.round((200_000 + 100_000 + 50_000) / 3));
  } finally {
    setSureSignalsStoreFile(null);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('9. SURE Auto Scanner enforces stricter >= 82/100 threshold & rejects weaker ANALYSIS setups', () => {
  const indicators = createAutoPerfectIndicators();
  const bull = buildBullishDatasets(3780);

  const surePass = evaluateStrictMultiTimeframeStrategy({
    datasets: bull.datasets,
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  assert.ok(surePass.evaluation.totalScore >= 82, `Expected SURE score >= 82, got ${surePass.evaluation.totalScore}`);
  assert.equal(surePass.evaluation.action, 'BUY');
  assert.equal(surePass.evaluation.scoreCategory, 'STRONG SIGNAL');
  assert.ok(surePass.tradeLevels);
  assert.equal(surePass.tradeLevels!.takeProfit1, surePass.tradeLevels!.takeProfit2);

  // Degrade setup with weak 1m/5m volume + missing 5m sweep -> ANALYSIS (>= 75) can pass,
  // but SURE must strictly block it!
  const noSweep5m = makeTrendCandles({
    count: 220,
    tfSeconds: 300,
    startPrice: 3752,
    step: 0.12,
    mode: 'TREND',
    bullish: true,
  }).map((c) => ({ ...c, volume: 1500 }));
  noSweep5m[noSweep5m.length - 1] = { ...noSweep5m[noSweep5m.length - 1], volume: 1125 }; // volRatio5m ~0.75 (>=0.70 ANALYSIS, <0.90 SURE)
  const weakBull = buildBullishDatasets(3780);
  weakBull.datasets.tf5m = makeDataset('5m', noSweep5m);
  const weak1m = weakBull.datasets.tf1m.candles.map((c, idx, arr) =>
    idx === arr.length - 1 ? { ...c, volume: 400 } : { ...c, volume: 1600 }
  );
  weakBull.datasets.tf1m = makeDataset('1m', weak1m);

  const analysisAllowed = evaluateStrictMultiTimeframeStrategy({
    datasets: weakBull.datasets,
    quote: weakBull.quote,
    indicatorConfigs: indicators,
    mode: 'ANALYSIS',
    nowMs: NOW_MS,
  });
  assert.equal(analysisAllowed.evaluation.action, 'BUY');

  const sureBlocked = evaluateStrictMultiTimeframeStrategy({
    datasets: weakBull.datasets,
    quote: weakBull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  assert.notEqual(sureBlocked.evaluation.action, 'BUY');
  assert.equal(sureBlocked.tradeLevels, undefined);
});

test('10. Notification reconciler detects NEW signals, TP/SL/AMBIGUOUS transitions & reconnect catch-up without old-history spam', () => {
  const baseLevels = {
    referencePrice: 3780,
    atrValue: 2.5,
    referenceTimeframe: '5m' as const,
    stopLoss: 3770,
    takeProfit1: 3798,
    takeProfit2: 3798,
    riskPoints: 10,
    rewardRiskRatio1: '1 : 1.80',
    rewardRiskRatio2: '1 : 1.80',
    methodology: 'test',
  };

  const makeEntry = (
    id: string,
    status: SureSignalStatus,
    createdOffsetMs: number,
    closedOffsetMs?: number
  ): SureSignalEntry => ({
    id,
    createdAt: new Date(NOW_MS - createdOffsetMs).toISOString(),
    direction: 'BUY',
    spotPrice: 3780,
    confidencePct: 93,
    combinedScore: 0.93,
    setupScore: 93,
    scoreCategory: 'STRONG SIGNAL',
    adxValue: 28,
    timeframes: ['1m', '5m', '15m', '1H'],
    tradeLevels: baseLevels,
    riskRewardRatio: '1 : 1.80',
    summary: 'test',
    checks: [],
    status,
    closedAt: closedOffsetMs != null ? new Date(NOW_MS - closedOffsetMs).toISOString() : undefined,
    closePrice: status === 'TP_HIT' ? 3798 : status === 'SL_HIT' ? 3770 : status === 'AMBIGUOUS' ? 3782 : undefined,
    pnlPoints: status === 'TP_HIT' ? 18 : status === 'SL_HIT' ? -10 : 0,
  });

  const makeStatus = (activeSignal: SureSignalEntry | null, history: SureSignalEntry[]): SureSignalScanStatus => ({
    scanning: false,
    tradeLocked: Boolean(activeSignal && activeSignal.status === 'ACTIVE'),
    lastScannedAt: new Date(NOW_MS).toISOString(),
    nextScanAt: new Date(NOW_MS + 60_000).toISOString(),
    scanIntervalMs: 60_000,
    monitoringMode: 'REALTIME_SPOT_BBO',
    marketState: activeSignal?.status === 'ACTIVE' ? 'SURE_BUY' : 'NO_SURE_SIGNAL',
    latestPrice: 3780,
    latestConfidencePct: 93,
    latestScore: 0.93,
    latestSetupScore: 93,
    latestAdx: 28,
    reason: 'test',
    checks: [],
    activeSignal,
    history,
    stats: computeSureHistoryStats(history),
  });

  // 1. Cold boot with old 2-hour-closed trade -> must NOT spam old completed history
  const oldClosed = makeEntry('old-1', 'TP_HIT', 7_200_000, 6_000_000);
  const seen = new Set<string>();
  const r1 = reconcileSureStatusTransitions({
    nextStatus: makeStatus(oldClosed, [oldClosed]),
    prevStatuses: new Map(),
    hasHydratedBaseline: false,
    persistedSeenKeys: seen,
    nowMs: NOW_MS,
  });
  assert.equal(r1.events.length, 0);

  // 2. Live scan emits new ACTIVE signal (discovered even without explicitNewSignal via sure_status / poll)
  const activeSig = makeEntry('sig-live-1', 'ACTIVE', 5_000);
  const r2 = reconcileSureStatusTransitions({
    nextStatus: makeStatus(activeSig, [activeSig, oldClosed]),
    prevStatuses: r1.nextStatuses,
    hasHydratedBaseline: true,
    persistedSeenKeys: seen,
    nowMs: NOW_MS,
  });
  assert.equal(r2.events.length, 1);
  assert.equal(r2.events[0].kind, 'NEW');
  assert.equal(r2.events[0].entry.id, 'sig-live-1');
  r2.newlySeenKeys.forEach((k) => seen.add(k));

  // 3. Same ACTIVE signal polled again -> deduplicated, zero repeat events
  const r3 = reconcileSureStatusTransitions({
    nextStatus: makeStatus(activeSig, [activeSig, oldClosed]),
    prevStatuses: r2.nextStatuses,
    hasHydratedBaseline: true,
    persistedSeenKeys: seen,
    nowMs: NOW_MS + 10_000,
  });
  assert.equal(r3.events.length, 0);

  // 4. First signal hits SL AND a new ACTIVE signal replaces activeSignal spotlight before next poll!
  const closedSl = makeEntry('sig-live-1', 'SL_HIT', 120_000, 15_000);
  const activeSig2 = makeEntry('sig-live-2', 'ACTIVE', 2_000);
  const r4 = reconcileSureStatusTransitions({
    nextStatus: makeStatus(activeSig2, [activeSig2, closedSl, oldClosed]),
    prevStatuses: r3.nextStatuses,
    hasHydratedBaseline: true,
    persistedSeenKeys: seen,
    nowMs: NOW_MS + 120_000,
  });
  assert.equal(r4.events.length, 2);
  assert.ok(r4.events.some((e) => e.kind === 'SL_HIT' && e.entry.id === 'sig-live-1'));
  assert.ok(r4.events.some((e) => e.kind === 'NEW' && e.entry.id === 'sig-live-2'));
});

test('11. SURE blocks overextended/exhausted chasing entries & anchors SL past 5m sweep structure', () => {
  const indicators = createAutoPerfectIndicators();

  // Baseline valid SURE BUY signal must anchor SL below swept 5m low with >= 1.15x ATR cushion
  const bull = buildBullishDatasets(3780);
  const validSure = evaluateStrictMultiTimeframeStrategy({
    datasets: bull.datasets,
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(validSure.evaluation.action, 'BUY');
  assert.ok(validSure.tradeLevels);
  assert.ok(
    validSure.tradeLevels!.riskPoints >= validSure.tradeLevels!.atrValue * 1.15,
    `Expected SURE SL distance >= 1.15x ATR, got risk=${validSure.tradeLevels!.riskPoints} vs atr=${validSure.tradeLevels!.atrValue}`
  );

  // Extended chasing scenario: live Spot price spikes far away (>2.5x ATR above 5m EMA21) after the sweep
  const chasedBull = buildBullishDatasets(3780);
  const atr5mApprox = validSure.tradeLevels!.atrValue;
  const chasedSpot = Number((chasedBull.quote.mid + atr5mApprox * 3.2).toFixed(2));
  const blockedChase = evaluateStrictMultiTimeframeStrategy({
    datasets: chasedBull.datasets,
    quote: makeQuote(chasedSpot, 0.6, 'LIVE'),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  assert.notEqual(blockedChase.evaluation.action, 'BUY', 'SURE must reject chasing extended price > 1.65x ATR from 5m EMA21');
  assert.equal(blockedChase.tradeLevels, undefined);

  // Oversold chasing scenario on BEARISH setup: 15m/5m pushed too deep (RSI exhaustion bounce risk)
  const bear = buildBearishDatasets(3780);
  const exhaustedSpot = Number((bear.quote.mid - atr5mApprox * 3.0).toFixed(2));
  const blockedBearChase = evaluateStrictMultiTimeframeStrategy({
    datasets: bear.datasets,
    quote: makeQuote(exhaustedSpot, 0.6, 'LIVE'),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  assert.notEqual(blockedBearChase.evaluation.action, 'SELL', 'SURE must reject oversold SELL chasing into bounce zone');
  assert.equal(blockedBearChase.tradeLevels, undefined);
});

test('12. Mixed Spot (1m/5m) + GC=F Futures (15m/1H) translates 15m/1H levels accurately to Spot scale', () => {
  const indicators = createAutoPerfectIndicators();
  const bull = buildBullishDatasets(3780);
  const BASIS_OFFSET = 25;

  const shiftCandles = (candles: Candle[], offset: number): Candle[] =>
    candles.map((c) => ({
      ...c,
      open: Number((c.open + offset).toFixed(2)),
      high: Number((c.high + offset).toFixed(2)),
      low: Number((c.low + offset).toFixed(2)),
      close: Number((c.close + offset).toFixed(2)),
    }));

  bull.datasets.tf1H = makeDataset(
    '1H',
    shiftCandles(bull.datasets.tf1H.candles, BASIS_OFFSET),
    'Yahoo Finance COMEX Gold (GC=F)'
  );
  bull.datasets.tf15m = makeDataset(
    '15m',
    shiftCandles(bull.datasets.tf15m.candles, BASIS_OFFSET),
    'Yahoo Finance COMEX Gold (GC=F)'
  );

  const unshiftedRes = evaluateStrictMultiTimeframeStrategy({
    datasets: buildBullishDatasets(3780).datasets,
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  const mixedRes = evaluateStrictMultiTimeframeStrategy({
    datasets: bull.datasets,
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  assert.equal(mixedRes.evaluation.feedIntegrity.valid, true);
  assert.ok(
    mixedRes.evaluation.feedIntegrity.basisDiffUsd != null &&
      mixedRes.evaluation.feedIntegrity.basisDiffUsd >= 15 &&
      mixedRes.evaluation.feedIntegrity.basisDiffUsd <= 30,
    `Expected positive futures basis near +$${BASIS_OFFSET} (never ~0), got ${mixedRes.evaluation.feedIntegrity.basisDiffUsd}`
  );
  assert.equal(mixedRes.evaluation.action, 'BUY');
  assert.ok(mixedRes.evaluation.structure15M.lastSwingLow != null);
  assert.ok(unshiftedRes.evaluation.structure15M.lastSwingLow != null);
  assert.ok(
    Math.abs(mixedRes.evaluation.structure15M.lastSwingLow! - unshiftedRes.evaluation.structure15M.lastSwingLow!) < 8,
    `Expected translated 15m swing low (${mixedRes.evaluation.structure15M.lastSwingLow}) to match Spot swing low (${unshiftedRes.evaluation.structure15M.lastSwingLow}) instead of staying +$${BASIS_OFFSET} higher`
  );
});

test('13. 1H fast EMA (9>21) + Supertrend reversal unlocks Gate 2 while slow EMA50/SMA50 still lag after a drop', () => {
  const indicators = createAutoPerfectIndicators();
  const bull = buildBullishDatasets(3617);

  // Simulate prior multi-day drop (bars 0..175 falling from ~3750 -> ~3540) followed by
  // strong bullish recovery (bars 176..219 climbing to ~3617) so EMA9 > EMA21 & ST=+1
  // while EMA21 and SMA20 still sit below slow EMA50/SMA50.
  const reversal1H: Candle[] = [];
  const startTime = NOW_SEC - 220 * 3600;
  let price = 3745;
  for (let i = 0; i < 220; i++) {
    const t = startTime + i * 3600;
    const delta = i < 170 ? -0.45 : i < 205 ? -4.2 : 3.1;
    const open = Number(price.toFixed(2));
    const close = Number((price + delta).toFixed(2));
    const high = Number((Math.max(open, close) + 1.1).toFixed(2));
    const low = Number((Math.min(open, close) - 1.1).toFixed(2));
    reversal1H.push({ time: t, open, high, low, close, volume: 2_500 });
    price = close;
  }

  const resReversal = evaluateStrictMultiTimeframeStrategy({
    datasets: {
      ...bull.datasets,
      tf1H: makeDataset('1H', reversal1H),
    },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  assert.equal(resReversal.evaluation.trend1H.bias, 'BULLISH');
  assert.equal(resReversal.evaluation.trend1H.supertrendDir, 'BULLISH');
  assert.equal(resReversal.evaluation.mandatoryGates[1].passed, true);
  assert.equal(resReversal.evaluation.trend1H.emaAlignment, 'Price > EMA9 > EMA21 (Bullish)');

  // Counter-check: if 1H pulls back below EMA9 while slow EMA50 still sits above EMA21, Gate 2 must stay NEUTRAL
  const broken1H = reversal1H.map((c) => ({ ...c }));
  for (let i = 217; i < broken1H.length; i++) {
    const prevClose = broken1H[i - 1].close;
    const close = Number((prevClose - 6.0).toFixed(2));
    broken1H[i] = {
      time: broken1H[i].time,
      open: prevClose,
      high: Number((prevClose + 0.5).toFixed(2)),
      low: Number((close - 0.8).toFixed(2)),
      close,
      volume: 3_000,
    };
  }
  const resNeutral = evaluateStrictMultiTimeframeStrategy({
    datasets: {
      ...bull.datasets,
      tf1H: makeDataset('1H', broken1H),
    },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(resNeutral.evaluation.trend1H.bias, 'NEUTRAL');
  assert.equal(resNeutral.evaluation.mandatoryGates[1].passed, false);
});

test('14. SURE blocks Friday pre-weekend (>= 18:30 UTC) and rollover illiquidity while ANALYSIS stays available', () => {
  const indicators = createAutoPerfectIndicators();

  // Friday 2025-10-10T19:00:00Z -> pre-weekend gap risk window
  const fridayLateSec = Math.floor(Date.UTC(2025, 9, 10, 19, 0, 0) / 1000);
  const fridayLateMs = fridayLateSec * 1000;

  const makeAtNow = (tfSec: number, start: number, step: number, mode: 'TREND' | 'STRUCTURE_15M' | 'SETUP_5M' | 'CONFIRM_1M') =>
    makeTrendCandles({ count: 220, tfSeconds: tfSec, startPrice: start, step, endSec: fridayLateSec - tfSec, mode, bullish: true });

  const c1H = makeAtNow(3600, 3688, 0.42, 'TREND');
  const c15m = makeAtNow(900, 3734, 0.24, 'STRUCTURE_15M');
  const c5m = makeAtNow(300, 3752, 0.12, 'SETUP_5M');
  const c1m = makeAtNow(60, 3768, 0.05, 'CONFIRM_1M');
  const quoteFriday: MarketQuote = {
    symbol: 'XAU/USD',
    bid: Number((c1m[c1m.length - 1].close - 0.15).toFixed(3)),
    ask: Number((c1m[c1m.length - 1].close + 0.45).toFixed(3)),
    mid: Number((c1m[c1m.length - 1].close + 0.15).toFixed(3)),
    spread: 0.6,
    timestamp: fridayLateMs - 1_500,
    freshness: 'LIVE',
    source: 'Swissquote Spot XAU/USD BBO',
  };
  const datasets = {
    tf1H: makeDataset('1H', c1H),
    tf15m: makeDataset('15m', c15m),
    tf5m: makeDataset('5m', c5m),
    tf1m: makeDataset('1m', c1m),
  };

  const sureBlocked = evaluateStrictMultiTimeframeStrategy({
    datasets,
    quote: quoteFriday,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: fridayLateMs,
  });
  assert.notEqual(sureBlocked.evaluation.action, 'BUY');
  assert.equal(sureBlocked.tradeLevels, undefined);
  assert.equal(sureBlocked.evaluation.mandatoryGates[6].passed, false);
  assert.ok(sureBlocked.evaluation.mandatoryGates[6].detail.includes('Pre-weekend risk window'));

  // ANALYSIS mode remains unblocked for chart review
  const analysisAllowed = evaluateStrictMultiTimeframeStrategy({
    datasets,
    quote: quoteFriday,
    indicatorConfigs: indicators,
    mode: 'ANALYSIS',
    nowMs: fridayLateMs,
  });
  assert.equal(analysisAllowed.evaluation.action, 'BUY');
});

test('15. SURE rejects 1H climax exhaustion (>3.8x ATR from EMA21) and opposing 1m rejection wicks', () => {
  const indicators = createAutoPerfectIndicators();

  // Case A: 1H climax exhaustion (price rockets far >3.8x ATR above 1H EMA21)
  const bull = buildBullishDatasets(3780);
  const climax1H = bull.datasets.tf1H.candles.map((c, idx) => {
    if (idx < 214) return c;
    const prev = idx === 214 ? bull.datasets.tf1H.candles[213].close : bull.datasets.tf1H.candles[213].close + (idx - 213) * 18;
    const close = Number((prev + 18).toFixed(2));
    return { ...c, open: prev, high: Number((close + 0.5).toFixed(2)), low: Number((prev - 0.5).toFixed(2)), close };
  });
  // Ensure monotonically contiguous close sequence
  for (let i = 214; i < climax1H.length; i++) {
    const p = climax1H[i - 1].close;
    const c = Number((p + 18).toFixed(2));
    climax1H[i] = { ...climax1H[i], open: p, high: c + 0.5, low: p - 0.3, close: c };
  }
  const resClimax = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf1H: makeDataset('1H', climax1H) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.notEqual(resClimax.evaluation.action, 'BUY');
  assert.equal(resClimax.evaluation.mandatoryGates[5].passed, false);
  assert.ok(resClimax.evaluation.mandatoryGates[5].detail.includes('climax exhaustion'));

  // Case B: Last closed 1m candle has a massive upper rejection wick (>50% of bar) -> Gate 5 blocks BUY
  const wickedBull = buildBullishDatasets(3780);
  const last1m = wickedBull.datasets.tf1m.candles[wickedBull.datasets.tf1m.candles.length - 1];
  last1m.high = Number((last1m.close + (last1m.close - last1m.open) * 2.5).toFixed(2));
  const resWick = evaluateStrictMultiTimeframeStrategy({
    datasets: wickedBull.datasets,
    quote: wickedBull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(resWick.evaluation.confirmation1M.confirmed, false);
  assert.notEqual(resWick.evaluation.action, 'BUY');
});

test('16. 15M structure never emits contradictory BOS:BULLISH + CHoCH:BEARISH or false BEARISH BOS after strong rebound above swing low', () => {
  const indicators = createAutoPerfectIndicators();
  const bull = buildBullishDatasets(3780);
  const c15m = bull.datasets.tf15m.candles.map((c) => ({ ...c }));
  const n = c15m.length;

  // Create two swing lows where the second dipped $0.50 below the first ~20 bars ago,
  // then a swing high and a lower high followed by strong bullish rebound near upper range
  // (mimicking today's 3599.9 < 3600.29 dip followed by +22pt recovery above EMA20>EMA50)
  const baseClose = c15m[n - 35].close;
  // Earlier swing high
  for (let i = n - 34; i <= n - 28; i++) {
    const step = i <= n - 31 ? (i - (n - 34)) * 3.0 : (n - 28 - i) * 3.0;
    const p = Number((baseClose + step).toFixed(2));
    c15m[i] = { ...c15m[i], open: p - 0.5, high: p + 1.2, low: p - 1.0, close: p };
  }
  // Prev swing low around baseClose - 12
  for (let i = n - 27; i <= n - 21; i++) {
    const dip = i === n - 24 ? 12.0 : Math.max(2, 12.0 - Math.abs(i - (n - 24)) * 2.5);
    const p = Number((baseClose - dip).toFixed(2));
    c15m[i] = { ...c15m[i], open: p + 0.5, high: p + 1.0, low: i === n - 24 ? p - 0.5 : p - 0.2, close: p };
  }
  // Minor high then second swing low slightly deeper (-12.8)
  for (let i = n - 20; i <= n - 12; i++) {
    const dip = i === n - 15 ? 12.8 : i < n - 15 ? (i - (n - 20)) * 2.0 : 12.8 - (i - (n - 15)) * 4.0;
    const p = Number((baseClose - dip).toFixed(2));
    c15m[i] = { ...c15m[i], open: p + 0.3, high: p + 1.0, low: i === n - 15 ? p - 0.8 : p - 0.2, close: p };
  }
  // Strong rebound back into upper range (EMA20 > EMA50, well above lastSwingLow)
  for (let i = n - 11; i < n; i++) {
    const prev = c15m[i - 1].close;
    const close = Number((prev + 1.6).toFixed(2));
    c15m[i] = { ...c15m[i], open: prev, high: Number((close + 0.6).toFixed(2)), low: Number((prev - 0.4).toFixed(2)), close };
  }

  const res = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf15m: makeDataset('15m', c15m) },
    quote: {
      ...bull.quote,
      bid: Number((c15m[n - 1].close - 0.2).toFixed(3)),
      ask: Number((c15m[n - 1].close + 0.4).toFixed(3)),
      mid: Number((c15m[n - 1].close + 0.1).toFixed(3)),
    },
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  assert.equal(res.evaluation.structure15M.direction, 'BULLISH');
  assert.notEqual(res.evaluation.structure15M.chochDetected, 'BEARISH');
  assert.equal(res.evaluation.structure15M.agreesWith1H, true);
  assert.equal(res.evaluation.mandatoryGates[2].passed, true);
});

test('17. Live 11-indicator price levels translate GC=F futures basis to Spot scale and Gate 6 reports exact failure details', () => {
  const indicators = createAutoPerfectIndicators();
  const bull = buildBullishDatasets(3780);
  const basisShift = 20; // COMEX GC=F trades +$20 over Spot XAU/USD

  const shiftCandles = (arr: Candle[]): Candle[] =>
    arr.map((c) => ({
      ...c,
      open: Number((c.open + basisShift).toFixed(2)),
      high: Number((c.high + basisShift).toFixed(2)),
      low: Number((c.low + basisShift).toFixed(2)),
      close: Number((c.close + basisShift).toFixed(2)),
    }));

  // Force low volume on 5M/1M futures bars so Gate 6 fails specifically on volume
  const c5mFutures = shiftCandles(bull.datasets.tf5m.candles);
  c5mFutures[c5mFutures.length - 1].volume = 50;
  const c1mFutures = shiftCandles(bull.datasets.tf1m.candles);
  c1mFutures[c1mFutures.length - 1].volume = 50;

  const res = evaluateStrictMultiTimeframeStrategy({
    datasets: {
      tf1H: makeDataset('1H', shiftCandles(bull.datasets.tf1H.candles), 'Yahoo Finance COMEX Gold (GC=F)'),
      tf15m: makeDataset('15m', shiftCandles(bull.datasets.tf15m.candles), 'Yahoo Finance COMEX Gold (GC=F)'),
      tf5m: makeDataset('5m', c5mFutures, 'Yahoo Finance COMEX Gold (GC=F)'),
      tf1m: makeDataset('1m', c1mFutures, 'Yahoo Finance COMEX Gold (GC=F)'),
    },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  const emaInd = res.evaluation.all11Indicators.find((i) => i.id === 'ema');
  assert.ok(emaInd, 'EMA indicator must be present');
  const ema21Spot = Number(emaInd.primaryValue.replace(/[^0-9.-]/g, ''));
  assert.ok(
    Math.abs(ema21Spot - bull.quote.mid) < 12,
    `EMA21 ($${ema21Spot}) should be translated to Spot scale near $${bull.quote.mid}, not futures scale (+$${basisShift})`
  );

  const gate6 = res.evaluation.mandatoryGates[5];
  assert.equal(gate6.passed, false);
  assert.ok(gate6.detail.includes('low volume'), `Gate 6 detail should name specific volume block, got: ${gate6.detail}`);
});

test('18. Gate 7 ignores minor 15M / swept 1H wicks while still blocking genuine untouched 1H macro walls', () => {
  const indicators = createAutoPerfectIndicators();
  const bull = buildBullishDatasets(3780);
  const price = bull.quote.mid;

  // Inject an old minor 15M fractal high ~$4 above entry (would falsely trip old 15M blockingWall),
  // plus a swept 1H pivot (~$5 above) that was later exceeded -> Gate 7 must still allow BUY!
  const c15m = bull.datasets.tf15m.candles.map((c) => ({ ...c }));
  const m = c15m.length;
  c15m[m - 12] = { ...c15m[m - 12], high: Number((price + 4.2).toFixed(2)) };

  const resAllowed = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf15m: makeDataset('15m', c15m) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(resAllowed.evaluation.action, 'BUY', `Minor 15M wick must not block A+ BUY; blockers: ${resAllowed.evaluation.blockers.join(' | ')}`);
  assert.equal(resAllowed.evaluation.mandatoryGates[6].passed, true);
  assert.ok(
    resAllowed.tradeLevels!.riskPoints >= resAllowed.tradeLevels!.atrValue * 1.44,
    'SURE stop distance must respect 1.45x ATR minimum noise buffer'
  );

  // Now place an untouched major 1H macro swing ceiling (leftRight=3) just ~$4 above current entry
  const c1H = bull.datasets.tf1H.candles.map((c) => ({ ...c }));
  const hLen = c1H.length;
  const macroWall = Number((price + 4.5).toFixed(2));
  for (let i = hLen - 8; i <= hLen - 2; i++) {
    const dist = Math.abs(i - (hLen - 5));
    const barHigh = dist === 0 ? macroWall : Number((price + 2.0 - dist * 0.4).toFixed(2));
    c1H[i] = {
      ...c1H[i],
      high: Math.max(barHigh, c1H[i].open, c1H[i].close),
    };
  }
  c1H[hLen - 1] = {
    ...c1H[hLen - 1],
    high: Math.max(Number((price + 2.2).toFixed(2)), c1H[hLen - 1].open, c1H[hLen - 1].close),
  };

  const resBlocked = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf1H: makeDataset('1H', c1H), tf15m: makeDataset('15m', c15m) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(resBlocked.evaluation.mandatoryGates[0].passed, true, 'Feed integrity must remain valid');
  assert.equal(resBlocked.evaluation.mandatoryGates[6].passed, false);
  assert.ok(resBlocked.evaluation.mandatoryGates[6].detail.includes('Major 1H resistance'));
  assert.notEqual(resBlocked.evaluation.action, 'BUY');
});

test('19. Recent 1H shooting-star blow-off high blocks late BUY chase within 1.40R even before leftRight=3 pivot forms', () => {
  const indicators = createAutoPerfectIndicators();
  const bull = buildBullishDatasets(3780);
  const price = bull.quote.mid;

  // Turn the latest closed 1H bar (idx = length - 1) into a high-range shooting-star blow-off rejection
  // whose upper wick is > 0.75x ATR(1H) and sits < 1.40R above current BUY entry (~$6 above Spot while 1.4R is ~$12+)
  const c1H = bull.datasets.tf1H.candles.map((c) => ({ ...c }));
  const lastIdx = c1H.length - 1;
  const lastBar = c1H[lastIdx];
  c1H[lastIdx] = {
    ...lastBar,
    low: Number(Math.min(lastBar.low, lastBar.open - 1.5).toFixed(2)),
    high: Number((price + 5.8).toFixed(2)),
  };

  // Scale 5m bar volatility slightly so stop distance exceeds $8 and 1.40R clearance is > $5.8
  const c5m = bull.datasets.tf5m.candles.map((c, idx) => {
    if (idx < bull.datasets.tf5m.candles.length - 20) return c;
    return {
      ...c,
      high: Number((c.high + 2.4).toFixed(2)),
      low: Number((c.low - 2.4).toFixed(2)),
    };
  });

  const resBlocked = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf1H: makeDataset('1H', c1H), tf5m: makeDataset('5m', c5m) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  assert.equal(resBlocked.evaluation.mandatoryGates[0].passed, true, 'Feed integrity must remain valid');
  assert.equal(resBlocked.evaluation.mandatoryGates[6].passed, false);
  assert.ok(
    resBlocked.evaluation.mandatoryGates[6].detail.includes('Major 1H resistance'),
    `Expected fresh 1H shooting-star high to trigger Major 1H resistance block, got: ${resBlocked.evaluation.mandatoryGates[6].detail}`
  );
  assert.notEqual(resBlocked.evaluation.action, 'BUY');
  assert.equal(resBlocked.tradeLevels, undefined);

  // When the blow-off peak is far enough overhead (> 1.30R away) and stopDistance > $8, SURE TP targets ~1.35R
  const c1HClean = bull.datasets.tf1H.candles.map((c) => ({ ...c }));
  const resWideAllowed = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf1H: makeDataset('1H', c1HClean), tf5m: makeDataset('5m', c5m) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(resWideAllowed.evaluation.action, 'BUY', `Clean trend with wide stop should BUY; blockers: ${resWideAllowed.evaluation.blockers.join(' | ')}`);
  assert.ok(resWideAllowed.tradeLevels!.riskPoints > 8, 'Expected wide stop > $8');
  const rrActual =
    (resWideAllowed.tradeLevels!.takeProfit1 - resWideAllowed.tradeLevels!.referencePrice) /
    resWideAllowed.tradeLevels!.riskPoints;
  assert.ok(rrActual >= 1.30 && rrActual <= 1.45, `Expected compact ~1.35R TP on wide stop, got ${rrActual.toFixed(2)}R`);
});

test('20. 1H Multi-MA breakdown flips Gate 2 BEARISH despite lagging Supertrend ATR band while SURE rejects oversized chased stops', () => {
  const indicators = createAutoPerfectIndicators();
  const bear = buildBearishDatasets(3630);

  // Build a 1H series that rallies sharply (widening Supertrend band far below) and then reverses down
  // below EMA9 (falling), EMA21, EMA50, and SMA20 with -DI > +DI while Supertrend(10,3) still lags BULLISH
  const rev1H: Candle[] = [];
  const startTime = NOW_SEC - 220 * 3600;
  let price = 3580;
  for (let i = 0; i < 220; i++) {
    const t = startTime + i * 3600;
    let delta = 0.2;
    let wick = 1.1;
    if (i >= 195 && i < 204) {
      delta = 10.5; // Sharp rally spikes ATR(10) and leaves a deep Supertrend floor
      wick = 14.0;
    } else if (i >= 204) {
      delta = -4.2; // Steady sell-off breaking below EMA9/21/50 & SMA20 with -DI > +DI while ST floor sits lower
      wick = 1.2;
    }
    const open = Number(price.toFixed(2));
    const close = Number((price + delta).toFixed(2));
    const high = Number((Math.max(open, close) + wick).toFixed(2));
    const low = Number((Math.min(open, close) - wick).toFixed(2));
    rev1H.push({ time: t, open, high, low, close, volume: 3_500 });
    price = close;
  }

  const resBearRev = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bear.datasets, tf1H: makeDataset('1H', rev1H) },
    quote: bear.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  assert.equal(resBearRev.evaluation.trend1H.bias, 'BEARISH', `Expected 1H Multi-MA breakdown to flip BEARISH, got ${resBearRev.evaluation.trend1H.summary}`);
  assert.equal(resBearRev.evaluation.mandatoryGates[1].passed, true);

  // Counter-check: chased entry > 1.75x ATR above 5M EMA21 must be rejected in SURE mode
  const wideStopBull = buildBullishDatasets(3626);
  const atrChased = getLatestAtrSafeForTest(wideStopBull.datasets.tf5m.candles);
  const resTooWide = evaluateStrictMultiTimeframeStrategy({
    datasets: wideStopBull.datasets,
    quote: makeQuote(Number((wideStopBull.quote.mid + atrChased * 2.4).toFixed(2))),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.notEqual(resTooWide.evaluation.action, 'BUY', 'SURE must reject chased entry extending >1.75x ATR from 5M EMA21');
});

function getLatestAtrSafeForTest(candles: Candle[]): number {
  const vals = atrArray(candles, 14).filter((v): v is number => v != null);
  return vals[vals.length - 1] ?? 2.5;
}

test('21. Gate 7 keeps 2-bar-old 1H climax wall active at 1.40R while allowing >=18h aged pivots with >=1.20R room', () => {
  const indicators = createAutoPerfectIndicators();
  const bull = buildBullishDatasets(3780);
  const price = bull.quote.mid;

  // Widen 5m volatility slightly so riskPoints > $8 (1.40R ~ $12, 1.20R ~ $10)
  const c5m = bull.datasets.tf5m.candles.map((c, idx) =>
    idx >= bull.datasets.tf5m.candles.length - 20
      ? { ...c, high: Number((c.high + 2.4).toFixed(2)), low: Number((c.low - 2.4).toFixed(2)) }
      : c
  );

  // Case A: Shooting-star climax high 2 bars before latest closed 1H bar (maxIdx = len - 3) with lower-high inside bars
  const c1HClimaxOld = bull.datasets.tf1H.candles.map((c) => ({ ...c }));
  const hLen = c1HClimaxOld.length;
  const bar3 = c1HClimaxOld[hLen - 3];
  c1HClimaxOld[hLen - 3] = {
    ...bar3,
    low: Number((bar3.open - 1.5).toFixed(2)),
    high: Number((price + 8.5).toFixed(2)), // range > 1.35x ATR, upper wick > 0.75x ATR
  };
  const resClimaxBlocked = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf1H: makeDataset('1H', c1HClimaxOld), tf5m: makeDataset('5m', c5m) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(resClimaxBlocked.evaluation.mandatoryGates[6].passed, false);
  assert.ok(resClimaxBlocked.evaluation.mandatoryGates[6].detail.includes('Major 1H resistance'));

  // Case B: Aged >= 18h leftRight=3 pivot sitting ~1.28R overhead (> 1.20R, < 1.40R) must NOT falsely suffocate BUY
  const baseline = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf5m: makeDataset('5m', c5m) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.ok(baseline.tradeLevels, 'Expected baseline BUY tradeLevels');
  const risk = baseline.tradeLevels!.riskPoints;
  const agedWallPrice = Number((price + risk * 1.28).toFixed(2));
  const c1HAged = bull.datasets.tf1H.candles.map((c, idx) => {
    const pivotIdx = hLen - 25;
    if (idx === pivotIdx) {
      return { ...c, high: agedWallPrice };
    }
    if (idx >= pivotIdx - 3 && idx <= pivotIdx + 3) {
      return { ...c, high: Math.min(c.high, Number((agedWallPrice - 2.0).toFixed(2))) };
    }
    if (idx > pivotIdx + 3) {
      return { ...c, high: Math.min(c.high, Number((agedWallPrice - 1.0).toFixed(2))) };
    }
    return c;
  });
  const resAgedAllowed = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf1H: makeDataset('1H', c1HAged), tf5m: makeDataset('5m', c5m) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(resAgedAllowed.evaluation.mandatoryGates[6].passed, true, `Aged >=18h pivot at 1.28R should not block: ${resAgedAllowed.evaluation.mandatoryGates[6].detail}`);
  assert.equal(resAgedAllowed.evaluation.action, 'BUY');
});

test('22. Transitional 1H NEUTRAL reflects real sub-timeframe setup readiness (35-74) instead of collapsing to 11/100 while blocking SURE entry', () => {
  const indicators = createAutoPerfectIndicators();
  const bull = buildBullishDatasets(3630);

  // Craft a flat/choppy 1H series with ADX < 18 (NEUTRAL) so Gate 2 fails while 15M/5M/1M align BULLISH
  const chop1H: Candle[] = [];
  const startTime = NOW_SEC - 220 * 3600;
  let price = 3630;
  for (let i = 0; i < 220; i++) {
    const t = startTime + i * 3600;
    const step = i % 2 === 0 ? 1.8 : -1.7;
    const open = Number(price.toFixed(2));
    const close = Number((price + step).toFixed(2));
    chop1H.push({
      time: t,
      open,
      high: Number((Math.max(open, close) + 1.5).toFixed(2)),
      low: Number((Math.min(open, close) - 1.5).toFixed(2)),
      close,
      volume: 3_000,
    });
    price = close;
  }

  const res = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf1H: makeDataset('1H', chop1H) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  assert.equal(res.evaluation.trend1H.bias, 'NEUTRAL');
  assert.equal(res.evaluation.mandatoryGates[1].passed, false);
  assert.ok(res.evaluation.action === 'NO TRADE' || res.evaluation.action === 'WAIT');
  assert.ok(
    res.evaluation.totalScore >= 35 && res.evaluation.totalScore <= 74,
    `Expected transitional readiness score between 35 and 74, got ${res.evaluation.totalScore}`
  );
});

test('23. 15M structure direction switches immediately to BEARISH on BEARISH CHoCH/BOS even if prior swings had HH/HL', () => {
  const indicators = createAutoPerfectIndicators();
  const bull = buildBullishDatasets(3650);
  const c15m = bull.datasets.tf15m.candles.map((c) => ({ ...c }));
  const n = c15m.length;
  const base = c15m[n - 35].close;

  // Build explicit HH + HL swings then dump below lastSwingLow at the tail
  for (let i = n - 34; i <= n - 26; i++) {
    const step = i <= n - 30 ? -(i - (n - 34)) * 2.5 : -10 + (i - (n - 30)) * 2.5;
    const p = Number((base + step).toFixed(2));
    c15m[i] = { ...c15m[i], open: p, high: p + 0.8, low: p - 0.8, close: p };
  }
  for (let i = n - 25; i <= n - 17; i++) {
    const step = i <= n - 21 ? (i - (n - 25)) * 3.0 : 12 - (i - (n - 21)) * 2.5;
    const p = Number((base + step).toFixed(2));
    c15m[i] = { ...c15m[i], open: p, high: p + 0.8, low: p - 0.8, close: p };
  }
  for (let i = n - 16; i <= n - 10; i++) {
    const step = i <= n - 13 ? -(i - (n - 16)) * 2.0 : -6 + (i - (n - 13)) * 5.0; // HL > -10
    const p = Number((base + step).toFixed(2));
    c15m[i] = { ...c15m[i], open: p, high: p + 0.8, low: p - 0.8, close: p };
  }
  for (let i = n - 9; i <= n - 5; i++) {
    const p = Number((base + 16 - Math.abs(i - (n - 7)) * 2.5).toFixed(2)); // HH > +12
    c15m[i] = { ...c15m[i], open: p, high: p + 0.8, low: p - 0.8, close: p };
  }
  // Now break sharply below HL (-6)
  for (let i = n - 4; i < n; i++) {
    const p = Number((base - 4 - (i - (n - 4)) * 4.5).toFixed(2));
    c15m[i] = { ...c15m[i], open: p + 2, high: p + 2.5, low: p - 0.5, close: p };
  }

  const res = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf15m: makeDataset('15m', c15m) },
    quote: {
      ...bull.quote,
      bid: Number((c15m[n - 1].close - 0.2).toFixed(3)),
      ask: Number((c15m[n - 1].close + 0.4).toFixed(3)),
      mid: Number((c15m[n - 1].close + 0.1).toFixed(3)),
    },
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  assert.equal(res.evaluation.structure15M.direction, 'BEARISH');
});

test('24. Bearish 5M setup allows healthy downtrend RSI (e.g. 32-37) symmetric with bullish window instead of rejecting below 38', () => {
  const indicators = createAutoPerfectIndicators();
  const bear = buildBearishDatasets(3780);
  const c5m = bear.datasets.tf5m.candles.map((c) => ({ ...c }));
  // Nudge last 12 5m bars cleanly downward so 5m RSI sits ~33-36 without extreme oversold (<26)
  for (let i = c5m.length - 12; i < c5m.length - 2; i++) {
    const drop = (i - (c5m.length - 13)) * 0.45;
    c5m[i] = {
      ...c5m[i],
      open: Number((c5m[i].open - drop * 0.6).toFixed(2)),
      high: Number((c5m[i].high - drop * 0.5).toFixed(2)),
      low: Number((c5m[i].low - drop).toFixed(2)),
      close: Number((c5m[i].close - drop).toFixed(2)),
    };
  }
  const rsiSeries = rsiArray(
    c5m.map((c) => c.close),
    14
  );
  const latestRsi = rsiSeries[rsiSeries.length - 1]!;
  assert.ok(latestRsi >= 26 && latestRsi < 38, `Expected 5M RSI in [26, 38), got ${latestRsi.toFixed(1)}`);

  const res = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bear.datasets, tf5m: makeDataset('5m', c5m) },
    quote: makeQuote(c5m[c5m.length - 1].close - 0.1),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  const gate4 = res.evaluation.mandatoryGates[3];
  assert.equal(gate4.passed, true, `Gate 4 should pass at bearish 5M RSI ${latestRsi.toFixed(1)}, got: ${gate4.detail}`);
});

test('25. Full-cluster 1H breakdown with strong DMI spread (>=8) and ADX>=15.5 unlocks Gate 2 despite Wilder ADX lag', () => {
  const indicators = createAutoPerfectIndicators();
  const base = buildBearishDatasets(3650);
  // Build a 1H series with chop followed by a 2-bar impulsive breakdown so Wilder ADX lags in [15.5, 17.5)
  // while ST=-1, EMA9<21<=50, Price<SMA20, and (-DI - +DI) >= 8.
  const c1H = base.datasets.tf1H.candles.map((c, idx, arr) => {
    if (idx < arr.length - 2) {
      const wave = Math.sin(idx * 0.75) * 8;
      const p = Number((3630 + wave).toFixed(2));
      return { ...c, open: p, high: p + 7, low: p - 7, close: p };
    }
    const stepDown = (idx - (arr.length - 3)) * 28;
    const p = Number((3620 - stepDown).toFixed(2));
    return { ...c, open: p + 12, high: p + 13, low: p - 2, close: p };
  });

  const res = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...base.datasets, tf1H: makeDataset('1H', c1H) },
    quote: base.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  assert.ok(
    (res.evaluation.trend1H.adxValue ?? 0) >= 15.5 && (res.evaluation.trend1H.adxValue ?? 99) < 17.5,
    `Expected lagged ADX in [15.5, 17.5), got ${res.evaluation.trend1H.adxValue}`
  );
  assert.equal(res.evaluation.trend1H.bias, 'BEARISH');
  assert.equal(res.evaluation.mandatoryGates[1].passed, true);
});

test('26. Gates 4, 5, and 6 report true 5M/1M/Momentum readiness independently when 1H is NEUTRAL while still blocking entry', () => {
  const indicators = createAutoPerfectIndicators();
  const bull = buildBullishDatasets(3780);
  // Flatten 1H into sideways chop so bias1H = NEUTRAL while 15M/5M/1M remain cleanly BULLISH
  const chop1H = bull.datasets.tf1H.candles.map((c, idx) => {
    const wave = (idx % 2 === 0 ? 1 : -1) * 2.5;
    const p = Number((3780 + wave).toFixed(2));
    return { ...c, open: p, high: p + 3, low: p - 3, close: p };
  });

  const res = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf1H: makeDataset('1H', chop1H) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  assert.equal(res.evaluation.trend1H.bias, 'NEUTRAL');
  assert.equal(res.evaluation.mandatoryGates[1].passed, false, 'Gate 2 (1H) must fail');
  assert.equal(res.evaluation.mandatoryGates[2].passed, false, 'Gate 3 (15M agrees 1H) must fail');
  assert.equal(res.evaluation.mandatoryGates[3].passed, true, 'Gate 4 (5M) should reflect ready 5M setup');
  assert.equal(res.evaluation.mandatoryGates[4].passed, true, 'Gate 5 (1M) should reflect ready 1M closed bar');
  assert.equal(res.evaluation.mandatoryGates[5].passed, true, 'Gate 6 (Vol/Mom) should reflect aligned momentum');
  assert.equal(res.evaluation.action, 'NO TRADE');
});

test('27. SURE Gate 5 requires aligned 1M Supertrend and rejects weak 1M+5M volume even when EMA9 > EMA21', () => {
  const indicators = createAutoPerfectIndicators();

  // Subcase A: Weak combined volume (1M volRatio < 0.55 and 5M volRatio ~0.75 < 0.9) must fail SURE Gate 5
  const bullWeakVol = buildBullishDatasets(3780);
  const c1mWeak = bullWeakVol.datasets.tf1m.candles.map((c, idx, arr) =>
    idx === arr.length - 1 ? { ...c, volume: 650 } : { ...c, volume: 2200 }
  );
  const c5mWeak = bullWeakVol.datasets.tf5m.candles.map((c, idx, arr) =>
    idx === arr.length - 1 ? { ...c, volume: 1500 } : { ...c, volume: 2000 }
  );
  const resWeakVol = evaluateStrictMultiTimeframeStrategy({
    datasets: {
      ...bullWeakVol.datasets,
      tf1m: makeDataset('1m', c1mWeak),
      tf5m: makeDataset('5m', c5mWeak),
    },
    quote: bullWeakVol.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  assert.equal(resWeakVol.evaluation.confirmation1M.emaAligned, true);
  assert.equal(resWeakVol.evaluation.confirmation1M.supertrendAligned, true);
  assert.equal(resWeakVol.evaluation.confirmation1M.volumeOk, false);
  assert.equal(resWeakVol.evaluation.confirmation1M.confirmed, false);
  assert.notEqual(resWeakVol.evaluation.action, 'BUY');

  // Subcase B: Opposing 1M Supertrend (ST=-1 while EMA9>EMA21) must fail SURE Gate 5
  const bullOpposingSt = buildBullishDatasets(3780);
  const c1mStOppose = bullOpposingSt.datasets.tf1m.candles.map((c) => ({ ...c }));
  const n1m = c1mStOppose.length;
  // Create a sharp temporary spike 6 bars ago then dip slightly below ST upper band, while slow EMA21 lags below EMA9
  for (let i = n1m - 12; i < n1m - 5; i++) {
    c1mStOppose[i] = {
      ...c1mStOppose[i],
      open: c1mStOppose[i].open + 1.8,
      high: c1mStOppose[i].high + 2.4,
      low: c1mStOppose[i].low + 1.5,
      close: c1mStOppose[i].close + 2.1,
    };
  }
  const peakHigh = c1mStOppose[n1m - 6].high;
  for (let i = n1m - 5; i < n1m - 2; i++) {
    const dropClose = Number((peakHigh - 4.8).toFixed(2));
    c1mStOppose[i] = {
      ...c1mStOppose[i],
      open: dropClose + 0.4,
      high: dropClose + 0.6,
      low: dropClose - 0.5,
      close: dropClose,
    };
  }
  // Tiny bounce on last 2 bars stays under upper ST band so stDir1m = -1 while ema9 >= ema21 or fast cross occurs
  const stSeries = supertrendSeries(c1mStOppose, 10, 3);
  if (stSeries.dir[n1m - 1] > 0) {
    // Force final bar close just below lower/mid threshold only if needed; check dir is -1
    const upperBand = stSeries.line[n1m - 1] ?? c1mStOppose[n1m - 1].close;
    c1mStOppose[n1m - 1] = {
      ...c1mStOppose[n1m - 1],
      open: Number((upperBand - 1.2).toFixed(2)),
      close: Number((upperBand - 0.4).toFixed(2)),
      high: Number((upperBand - 0.1).toFixed(2)),
      low: Number((upperBand - 1.5).toFixed(2)),
    };
  }
  const resOpposeSt = evaluateStrictMultiTimeframeStrategy({
    datasets: {
      ...bullOpposingSt.datasets,
      tf1m: makeDataset('1m', c1mStOppose),
    },
    quote: makeQuote(c1mStOppose[n1m - 1].close + 0.1),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  assert.equal(resOpposeSt.evaluation.confirmation1M.supertrendAligned, false);
  assert.equal(resOpposeSt.evaluation.confirmation1M.confirmed, false);
  assert.notEqual(resOpposeSt.evaluation.action, 'BUY');
});

test('28. SURE Gate 6 anchors SL within [1.45x, 2.20x] ATR structural corridor without over-widening to extreme macro floors and blocks chased entries', () => {
  const indicators = createAutoPerfectIndicators();

  // Case A: Deep 5M tail bar (-7.5 below spotEntry) respects structural support up to 2.2x ATR without slicing inside the sweep
  const bullProtected = buildBullishDatasets(3780);
  const c5mA = bullProtected.datasets.tf5m.candles.map((c) => ({ ...c }));
  const spikeFloor = Number((bullProtected.quote.mid - 7.5).toFixed(2));
  c5mA[c5mA.length - 7] = {
    ...c5mA[c5mA.length - 7],
    low: spikeFloor,
  };
  const resProtected = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bullProtected.datasets, tf5m: makeDataset('5m', c5mA) },
    quote: bullProtected.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  assert.equal(resProtected.evaluation.action, 'BUY', `Expected BUY, got blockers: ${resProtected.evaluation.blockers.join(' | ')}`);
  assert.ok(resProtected.tradeLevels != null);
  assert.ok(
    resProtected.tradeLevels!.riskPoints >= resProtected.tradeLevels!.atrValue * 1.44 &&
      resProtected.tradeLevels!.riskPoints <= Math.max(resProtected.tradeLevels!.atrValue * 2.25, 6.5),
    `Expected SURE SL riskPoints within 1.45-2.20x ATR structural corridor, got ${resProtected.tradeLevels!.riskPoints} vs ATR ${resProtected.tradeLevels!.atrValue}`
  );

  // Case B: Chased BUY extending far beyond 5M EMA21 (> 1.75x ATR) must be blocked by SURE
  const bullChased = buildBullishDatasets(3780);
  const atrChased = resProtected.tradeLevels!.atrValue;
  const resChased = evaluateStrictMultiTimeframeStrategy({
    datasets: bullChased.datasets,
    quote: makeQuote(Number((bullChased.quote.mid + atrChased * 2.5).toFixed(2))),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  assert.notEqual(resChased.evaluation.action, 'BUY', 'SURE must reject chased entry extending beyond 1.75x ATR from 5M EMA21');
  assert.equal(resChased.tradeLevels, undefined);
});

test('29. isFreshSpotDataset and validateCandleSeriesIntegrity reject fragmented intraday Spot gaps while passing contiguous streams', () => {
  const bull = buildBullishDatasets(3780);
  const contiguous1m = bull.datasets.tf1m;
  assert.equal(isFreshSpotDataset(contiguous1m, '1m', 240, NOW_SEC, 60), true);

  // Inject server-sleep holes into recent Spot 1m tail (missing 30m+ blocks)
  const gappedCandles = contiguous1m.candles.map((c, idx, arr) => {
    if (idx < arr.length - 10) return { ...c, time: c.time - 3600 };
    if (idx < arr.length - 5) return { ...c, time: c.time - 1800 };
    return c;
  });
  const gappedDs = makeDataset('1m', gappedCandles);
  assert.equal(
    isFreshSpotDataset(gappedDs, '1m', 240, NOW_SEC, 60),
    false,
    'Fragmented live-spot-1m history must fall back to continuous GC=F'
  );

  // validateCandleSeriesIntegrity must flag >= 4h non-weekend intraday gaps across recent 24 bars
  const multiHourGapped: Candle[] = [];
  let t = NOW_SEC - 200 * 60;
  for (let i = 0; i < 40; i++) {
    if (i === 25 || i === 30 || i === 35) {
      t += 5 * 3600; // 3 distinct 5-hour intraday outages
    } else {
      t += 60;
    }
    multiHourGapped.push({ time: t, open: 3780, high: 3781, low: 3779, close: 3780.5, volume: 100 });
  }
  const integrity = validateCandleSeriesIntegrity(multiHourGapped, '1m', t + 30, 600);
  assert.ok(integrity.gapWarnings.length > 0, 'Expected non-weekend multi-hour intraday gaps to produce a gapWarning');
});

test('30. validateFeedIntegrity matches timestamp-aligned prior 15m/1m bars for futures basis even if latest Spot bar is delayed', () => {
  const indicators = createAutoPerfectIndicators();
  const bull = buildBullishDatasets(3780);
  const OFFSET = 24.5;

  const shifted1H = bull.datasets.tf1H.candles.map((c) => ({
    ...c,
    open: Number((c.open + OFFSET).toFixed(2)),
    high: Number((c.high + OFFSET).toFixed(2)),
    low: Number((c.low + OFFSET).toFixed(2)),
    close: Number((c.close + OFFSET).toFixed(2)),
  }));
  const shifted15m = bull.datasets.tf15m.candles.map((c) => ({
    ...c,
    open: Number((c.open + OFFSET).toFixed(2)),
    high: Number((c.high + OFFSET).toFixed(2)),
    low: Number((c.low + OFFSET).toFixed(2)),
    close: Number((c.close + OFFSET).toFixed(2)),
  }));

  // Drop the last 12 minutes of Spot 1m bars so finestFuturesEntry's latest bar falls outside Spot 1m,
  // forcing backward lookup onto the previous 15m bar for basis alignment (still fresh within maxAge? test direct gap between latest 15m close and spot tail)
  const truncatedSpot1m = bull.datasets.tf1m.candles.slice(0, -12);
  const res = evaluateStrictMultiTimeframeStrategy({
    datasets: {
      ...bull.datasets,
      tf1H: makeDataset('1H', shifted1H, 'Yahoo Finance COMEX Gold (GC=F)'),
      tf15m: makeDataset('15m', shifted15m, 'Yahoo Finance COMEX Gold (GC=F)'),
      tf1m: makeDataset('1m', truncatedSpot1m),
    },
    quote: makeQuote(bull.quote.mid + 6.0), // Even if live quote moved differently from truncated 1m tail
    indicatorConfigs: indicators,
    mode: 'ANALYSIS',
    nowMs: NOW_MS,
  });

  assert.ok(
    res.evaluation.feedIntegrity.basisDiffUsd != null &&
      res.evaluation.feedIntegrity.basisDiffUsd >= 15 &&
      res.evaluation.feedIntegrity.basisDiffUsd <= 30,
    `Expected backward bar-aligned basis near +$${OFFSET}, got ${res.evaluation.feedIntegrity.basisDiffUsd}`
  );
});

test('31. ANALYSIS mode never scores lower than SURE mode on identical datasets across 1M RSI edge cases', () => {
  const indicators = createAutoPerfectIndicators();

  for (const scenario of ['BULL', 'BEAR'] as const) {
    const built = scenario === 'BULL' ? buildBullishDatasets(3780) : buildBearishDatasets(3780);
    // Construct 1m pullback tail where 1M RSI sits inside SURE boundary edge (bull ~42.5-43.8, bear ~56.2-57.8)
    const tweaked1m = built.datasets.tf1m.candles.map((c, idx, arr) => {
      if (idx < arr.length - 18) return c;
      const offset = scenario === 'BULL' ? -0.35 : +0.35;
      const step = (idx - (arr.length - 18)) * offset;
      const open = Number((c.open + step).toFixed(2));
      const close = Number((c.close + step).toFixed(2));
      return {
        ...c,
        open,
        close,
        high: Number((Math.max(open, close) + 0.6).toFixed(2)),
        low: Number((Math.min(open, close) - 0.6).toFixed(2)),
      };
    });
    const lastPrice = tweaked1m[tweaked1m.length - 1].close;
    const ds = {
      ...built.datasets,
      tf1m: makeDataset('1m', tweaked1m),
    };
    const quote = makeQuote(lastPrice);

    const sureRes = evaluateStrictMultiTimeframeStrategy({
      datasets: ds,
      quote,
      indicatorConfigs: indicators,
      mode: 'SURE',
      nowMs: NOW_MS,
    });
    const analysisRes = evaluateStrictMultiTimeframeStrategy({
      datasets: ds,
      quote,
      indicatorConfigs: indicators,
      mode: 'ANALYSIS',
      nowMs: NOW_MS,
    });

    assert.ok(
      analysisRes.evaluation.totalScore >= sureRes.evaluation.totalScore,
      `${scenario}: ANALYSIS score (${analysisRes.evaluation.totalScore}) must never drop below SURE score (${sureRes.evaluation.totalScore})`
    );
  }
});

test('32. SURE scanner UTC minute alignment and staleness detection sync Chrome and App scans', () => {
  const baseMinMs = Math.floor(NOW_MS / 60_000) * 60_000;

  // Before :02s in current minute -> schedules current minute :03s
  assert.equal(getNextUtcMinuteScanMs(baseMinMs + 500), baseMinMs + 3_000);
  // Past :03s -> schedules next minute :03s
  assert.equal(getNextUtcMinuteScanMs(baseMinMs + 12_000), baseMinMs + 63_000);

  // Scan from previous minute becomes stale once current minute reaches :03s
  const prevMinScanIso = new Date(baseMinMs - 57_000).toISOString();
  assert.equal(
    isSureStatusStaleForMinute({ tradeLocked: false, lastScannedAt: prevMinScanIso }, baseMinMs + 1_500),
    false
  );
  assert.equal(
    isSureStatusStaleForMinute({ tradeLocked: false, lastScannedAt: prevMinScanIso }, baseMinMs + 3_500),
    true
  );

  // Active trade lock never forces redundant re-scan
  assert.equal(
    isSureStatusStaleForMinute({ tradeLocked: true, lastScannedAt: prevMinScanIso }, baseMinMs + 45_000),
    false
  );
});

test('33. stitchFuturesContractRollovers back-adjusts 1m step-gaps and 5m/1H hybrid contract transitions without inflating ATR or volume', () => {
  const shiftUsd = 32.4;

  // Build 30 1m bars where bar index 24 jumps +$32.40 with huge rollover volume
  const bars1m: Candle[] = Array.from({ length: 30 }, (_, idx) => {
    const t = NOW_SEC - (30 - idx) * 60;
    const base = idx < 24 ? 3529 + idx * 0.05 : 3529 + idx * 0.05 + shiftUsd;
    const isRoll = idx === 24;
    return {
      time: t,
      open: Number(base.toFixed(2)),
      high: Number((base + 0.6).toFixed(2)),
      low: Number((base - 0.5).toFixed(2)),
      close: Number((base + 0.1).toFixed(2)),
      volume: isRoll ? 18_400 : 40,
    };
  });

  const res1m = stitchFuturesContractRollovers(bars1m, '1m');
  assert.equal(res1m.rollovers.length, 1);
  assert.ok(Math.abs(res1m.rollovers[0].shiftUsd - shiftUsd) < 0.5);
  // Bar 23 (pre-rollover) should be shifted up cleanly to match bar 24
  assert.ok(
    Math.abs(res1m.candles[24].open - res1m.candles[23].close) < 1.0,
    `Expected stitched 1m step gap near 0, got ${res1m.candles[24].open - res1m.candles[23].close}`
  );
  assert.ok(res1m.candles[24].volume < 100, `Rollover bar volume must be normalized, got ${res1m.candles[24].volume}`);

  // Now simulate 5m hybrid transition bar containing a mid-bar 1m rollover anchor
  const bars5m: Candle[] = Array.from({ length: 28 }, (_, idx) => {
    const t = NOW_SEC - (28 - idx) * 300;
    if (idx < 22) {
      const p = 3529 + idx * 0.1;
      return { time: t, open: p, high: p + 0.8, low: p - 0.7, close: p + 0.1, volume: 130 };
    }
    if (idx === 22) {
      // Hybrid bar opens on old contract (3531.2) and closes on new contract (3563.7)
      return {
        time: t,
        open: 3531.2,
        high: 3564.5,
        low: 3530.5,
        close: 3563.7,
        volume: 18_800,
      };
    }
    const p = 3563.7 + (idx - 22) * 0.1;
    return { time: t, open: p, high: p + 0.8, low: p - 0.7, close: p + 0.1, volume: 140 };
  });

  const anchorTime5m = bars5m[22].time + 60; // mid-bar rollover matching 1m detection
  const res5m = stitchFuturesContractRollovers(bars5m, '5m', {
    externalAnchors: [{ timeSec: anchorTime5m, shiftUsd }],
  });
  assert.equal(res5m.rollovers.length, 1);
  // Pre-rollover candle shifted by +32.4 and hybrid bar low/open back-adjusted cleanly
  assert.ok(res5m.candles[21].close > 3560, `Expected prior 5m bar shifted onto new contract, got ${res5m.candles[21].close}`);
  assert.ok(
    res5m.candles[22].high - res5m.candles[22].low < 5,
    `Expected repaired 5m hybrid bar range < $5, got ${res5m.candles[22].high - res5m.candles[22].low}`
  );
  assert.ok(res5m.candles[22].volume < 500, `Expected capped 5m rollover volume, got ${res5m.candles[22].volume}`);
});

test('34. stitchFuturesContractRollovers preserves weekend gaps and genuine high-volatility news spikes', () => {
  // 1) Genuine news spike where Spot and Futures move together (+$20 with high volume, zero basis jump)
  const newsFutures: Candle[] = [];
  const spot1m: Candle[] = [];
  for (let idx = 0; idx < 26; idx++) {
    const t = NOW_SEC - (26 - idx) * 300;
    const spikeOffset = idx >= 20 ? 18 : 0;
    const fBase = 3560 + spikeOffset;
    const sBase = 3535 + spikeOffset;
    newsFutures.push({
      time: t,
      open: idx === 20 ? 3560 : fBase,
      high: fBase + 2.5,
      low: (idx === 20 ? 3560 : fBase) - 0.8,
      close: fBase + 1.5,
      volume: idx === 20 ? 1_600 : 180,
    });
    for (let m = 0; m < 5; m++) {
      spot1m.push({
        time: t + m * 60,
        open: sBase,
        high: sBase + 1.5,
        low: sBase - 1.0,
        close: sBase + 1.0,
        volume: 20,
      });
    }
  }

  const newsRes = stitchFuturesContractRollovers(newsFutures, '5m', { spot1mCandles: spot1m });
  assert.equal(newsRes.rollovers.length, 0, 'Genuine news spike where Spot moves with Futures must NOT be stitched');
  assert.equal(newsRes.candles[19].close, newsFutures[19].close);

  // 2) Weekend gap (>= 6 hours between bars) must NOT be treated as a rollover
  const weekendBars: Candle[] = Array.from({ length: 24 }, (_, idx) => {
    const t = idx < 18 ? NOW_SEC - 100_000 + idx * 300 : NOW_SEC - (24 - idx) * 300;
    const p = idx < 18 ? 3520 : 3555;
    return { time: t, open: p, high: p + 1, low: p - 1, close: p + 0.2, volume: idx === 18 ? 1_200 : 120 };
  });
  const weekendRes = stitchFuturesContractRollovers(weekendBars, '5m');
  assert.equal(weekendRes.rollovers.length, 0, 'Weekend opening gap must never be altered');
});

test('35. validateFeedIntegrity aligns GC=F 1m futures against contemporaneous spot1mHistory even if live quote drifted', () => {
  const indicators = createAutoPerfectIndicators();
  const bull = buildBullishDatasets(3780);
  const BASIS = 26.5;

  const shiftSet = (bars: Candle[]) =>
    bars.map((c) => ({
      ...c,
      open: Number((c.open + BASIS).toFixed(2)),
      high: Number((c.high + BASIS).toFixed(2)),
      low: Number((c.low + BASIS).toFixed(2)),
      close: Number((c.close + BASIS).toFixed(2)),
    }));

  const spotHistory = bull.datasets.tf1m.candles;
  const gcf1m = shiftSet(spotHistory).slice(0, -10); // Delayed GC=F 1m ending 10 mins earlier
  const gcf5m = shiftSet(bull.datasets.tf5m.candles);
  const gcf15m = shiftSet(bull.datasets.tf15m.candles);
  const gcf1H = shiftSet(bull.datasets.tf1H.candles);

  // Live quote jumped +12 above the delayed spot tail, which would widen basis artificially if unaligned
  const res = evaluateStrictMultiTimeframeStrategy({
    datasets: {
      tf1H: makeDataset('1H', gcf1H, 'Yahoo Finance COMEX Gold (GC=F)'),
      tf15m: makeDataset('15m', gcf15m, 'Yahoo Finance COMEX Gold (GC=F)'),
      tf5m: makeDataset('5m', gcf5m, 'Yahoo Finance COMEX Gold (GC=F)'),
      tf1m: makeDataset('1m', gcf1m, 'Yahoo Finance COMEX Gold (GC=F)'),
      spot1mHistory: spotHistory,
    },
    quote: makeQuote(bull.quote.mid + 12.0),
    indicatorConfigs: indicators,
    mode: 'ANALYSIS',
    nowMs: NOW_MS,
  });

  assert.equal(res.evaluation.feedIntegrity.valid, true);
  assert.ok(
    res.evaluation.feedIntegrity.basisDiffUsd != null &&
      Math.abs(res.evaluation.feedIntegrity.basisDiffUsd - BASIS) < 1.5,
    `Expected contemporaneous spot1mHistory basis ~+$${BASIS}, got ${res.evaluation.feedIntegrity.basisDiffUsd}`
  );
});

test('36. reportsStore serializes concurrent writes and filters corrupt records from disk', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'leaders-reports-'));
  const storePath = path.join(tmpDir, 'reports.json');
  setReportsStoreFile(storePath);

  try {
    // Seed file with one corrupt record and one valid record
    await fs.writeFile(
      storePath,
      JSON.stringify([
        { id: 'broken-no-tf', createdAt: new Date(NOW_MS).toISOString() },
        {
          id: 'valid-seed',
          createdAt: new Date(NOW_MS - 10_000).toISOString(),
          classification: 'HOLD',
          spotPrice: 3780,
          timeframeAnalyses: [{ timeframe: '1H' }],
        },
      ]),
      'utf8'
    );

    const makeReport = (idx: number): AnalysisReport => ({
      id: `rep-${idx}`,
      createdAt: new Date(NOW_MS + idx * 1_000).toISOString(),
      marketDataTimestamp: NOW_MS,
      freshness: 'LIVE',
      spotPrice: 3780 + idx,
      spotBid: 3779.7 + idx,
      spotAsk: 3780.3 + idx,
      spotSource: 'Test',
      candleSource: 'Test',
      selectedTimeframes: [idx % 2 === 0 ? '1m' : '5m', '15m'],
      selectedIndicators: createAutoPerfectIndicators()
        .slice(0, idx + 1)
        .map((ind) => ({
          id: ind.id,
          name: ind.id.toUpperCase(),
          category: 'TREND' as const,
          params: ind.params,
        })),
      timeframeAnalyses: [
        {
          timeframe: '15m',
          classification: 'HOLD',
          candleCount: 100,
          latestClose: 3780,
          latestTimestamp: NOW_MS,
          freshness: 'LIVE',
          candleSource: 'Test',
          volumeNote: 'ok',
          combinedScore: 0,
          trendScore: 0,
          momentumScore: 0,
          volatilityState: '$1.50',
          volumeState: '1.0x',
          supportLevels: [],
          resistanceLevels: [],
          indicatorResults: [],
          agreements: [],
          conflicts: [],
          summary: 'ok',
        },
      ],
      classification: idx % 2 === 0 ? 'BUY' : 'SELL',
      combinedScore: 0,
      signalConfidence: {
        scorePct: 50,
        tier: 'MODERATE',
        agreeingVotes: 1,
        opposingVotes: 0,
        neutralVotes: 0,
        totalVotes: 1,
        buyVotes: 1,
        sellVotes: 0,
        holdVotes: 0,
        alignedTimeframes: 1,
        totalTimeframes: 1,
        summary: 'ok',
      },
      reasons: [],
      agreements: [],
      conflicts: [],
      supportLevels: [],
      resistanceLevels: [],
      combinedMethodology: 'ok',
      shortVsLongComparison: 'ok',
      uncertaintyExplanation: 'ok',
    });

    await Promise.all([saveReport(makeReport(1)), saveReport(makeReport(2)), saveReport(makeReport(3))]);

    const loaded = await listReports();
    assert.equal(loaded.length, 4, `Expected 3 concurrent saves + 1 valid seed, got ${loaded.length}`);
    assert.ok(!loaded.some((r) => r.id === 'broken-no-tf'), 'Corrupt entry must be filtered out');
  } finally {
    setReportsStoreFile(null);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('37. sureSignalsStore filters corrupt disk entries and ignores invalid records safely', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'leaders-sure-corrupt-'));
  const storePath = path.join(tmpDir, 'sure-signals.json');
  setSureSignalsStoreFile(storePath);

  try {
    await fs.writeFile(
      storePath,
      JSON.stringify([
        { id: '', status: 'ACTIVE' },
        { id: 'missing-levels', direction: 'BUY', status: 'TP_HIT', spotPrice: 3780 },
        {
          id: 'valid-closed',
          createdAt: new Date(NOW_MS - 60_000).toISOString(),
          closedAt: new Date(NOW_MS - 10_000).toISOString(),
          status: 'TP_HIT',
          direction: 'BUY',
          spotPrice: 3780,
          closePrice: 3792,
          pnlPoints: 12,
          setupScore: 92,
          scoreCategory: 'HIGH CONFIDENCE TRADE',
          confidencePct: 92,
          riskRewardRatio: '1 : 2.00',
          adxValue: 26,
          timeframes: ['1H', '15m', '5m', '1m'],
          summary: 'ok',
          tradeLevels: {
            referenceTimeframe: '15m',
            referencePrice: 3780,
            atrValue: 3.5,
            stopLoss: 3774,
            takeProfit1: 3792,
            takeProfit2: 3792,
            riskPoints: 6,
            rewardRiskRatio1: '1 : 2.00',
            rewardRiskRatio2: '1 : 2.00',
            methodology: 'ok',
          },
          checks: [],
        },
      ]),
      'utf8'
    );

    const list = await listSureSignals();
    assert.equal(list.length, 1);
    assert.equal(list[0].id, 'valid-closed');
    const stats = computeSureHistoryStats(list);
    assert.equal(stats.tpHits, 1);
    assert.equal(stats.winRatePct, 100);
  } finally {
    setSureSignalsStoreFile(null);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('38. SURE blocks false SELL after 15m higher-low V-reversal, delayed GC=F upward Spot bounce, live Spot 1m bullish candle, and bloated ATR chop SL', () => {
  const indicators = createAutoPerfectIndicators();

  // Case A: Bearish 1H/15m history ends with 4 consecutive 15m higher lows + strong rebound off bottom
  const bear = buildBearishDatasets(3500);
  const c15m = bear.datasets.tf15m.candles.map((c) => ({ ...c }));
  const n15 = c15m.length;
  // Flush trough at n15 - 6, then 5 higher-low green candles surging upward
  const troughBase = Number((c15m[n15 - 7].close - 18).toFixed(2));
  c15m[n15 - 6] = {
    ...c15m[n15 - 6],
    open: Number((troughBase + 12).toFixed(2)),
    high: Number((troughBase + 13).toFixed(2)),
    low: troughBase,
    close: Number((troughBase + 4).toFixed(2)),
  };
  for (let k = 5; k >= 1; k--) {
    const step = 6 - k;
    const prevC = c15m[n15 - k - 1].close;
    const low = Number((troughBase + step * 3.0).toFixed(2));
    const close = Number((prevC + 4.8).toFixed(2));
    c15m[n15 - k] = {
      ...c15m[n15 - k],
      open: prevC,
      high: Number((close + 2.2).toFixed(2)),
      low,
      close,
    };
  }

  const resReversal = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bear.datasets, tf15m: makeDataset('15m', c15m) },
    quote: bear.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.notEqual(resReversal.evaluation.structure15M.bosDetected, 'BEARISH', '15m higher-low reversal must never emit BOS:BEARISH');
  assert.notEqual(resReversal.evaluation.action, 'SELL', 'SURE must block SELL during 15m higher-low rebound');

  // Case B: Delayed GC=F 1m shows bearish close 8m ago, while live Spot already bounced +$6.50 against SELL
  const bearDelayed = buildBearishDatasets(3500);
  const BASIS = 26.5;
  const shiftSet = (bars: Candle[]) =>
    bars.map((c) => ({
      ...c,
      open: Number((c.open + BASIS).toFixed(2)),
      high: Number((c.high + BASIS).toFixed(2)),
      low: Number((c.low + BASIS).toFixed(2)),
      close: Number((c.close + BASIS).toFixed(2)),
    }));
  const spot1mTail = bearDelayed.datasets.tf1m.candles.map((c) => ({ ...c }));
  // Last 2 real-time Spot 1m closed bars turned bullish (+$5 bounce above delayed GC=F 1m close)
  const f1mDelayed = shiftSet(spot1mTail.slice(0, -8));
  const lastIdx = spot1mTail.length - 1;
  spot1mTail[lastIdx] = {
    ...spot1mTail[lastIdx],
    open: Number((spot1mTail[lastIdx - 8].close + 1.5).toFixed(2)),
    high: Number((spot1mTail[lastIdx - 8].close + 6.5).toFixed(2)),
    low: Number((spot1mTail[lastIdx - 8].close + 1.0).toFixed(2)),
    close: Number((spot1mTail[lastIdx - 8].close + 6.0).toFixed(2)),
  };
  const bouncedQuote = makeQuote(spot1mTail[lastIdx].close + 0.5);

  const resDelayedBounce = evaluateStrictMultiTimeframeStrategy({
    datasets: {
      tf1H: makeDataset('1H', shiftSet(bearDelayed.datasets.tf1H.candles), 'Yahoo Finance COMEX Gold (GC=F)'),
      tf15m: makeDataset('15m', shiftSet(bearDelayed.datasets.tf15m.candles), 'Yahoo Finance COMEX Gold (GC=F)'),
      tf5m: makeDataset('5m', shiftSet(bearDelayed.datasets.tf5m.candles), 'Yahoo Finance COMEX Gold (GC=F)'),
      tf1m: makeDataset('1m', f1mDelayed, 'Yahoo Finance COMEX Gold (GC=F)'),
      spot1mHistory: spot1mTail,
    },
    quote: bouncedQuote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(resDelayedBounce.evaluation.confirmation1M.confirmed, false, 'SURE 1M must reject delayed GC=F SELL after live Spot reversal');
  assert.notEqual(resDelayedBounce.evaluation.action, 'SELL');

  // Case C: Extreme 5M chop (ATR5m ~$10.2 producing >$16 SL) must be rejected by SURE volatility-capped stop ceiling ($14.80)
  const bearChop = buildBearishDatasets(3500);
  const c5mChop = bearChop.datasets.tf5m.candles.map((c, idx, arr) => {
    if (idx < arr.length - 18) return c;
    const mid = (c.high + c.low) / 2;
    return {
      ...c,
      high: Number((mid + 5.8).toFixed(2)),
      low: Number((mid - 5.8).toFixed(2)),
    };
  });
  const resChop = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bearChop.datasets, tf5m: makeDataset('5m', c5mChop) },
    quote: bearChop.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.notEqual(resChop.evaluation.action, 'SELL', 'SURE must reject oversized SL > $14.80 in extreme ATR chop');
});

test('39. Symmetric BUY protection: blocks 15m lower-high selloff BOS:BULLISH and delayed GC=F BUY when live Spot dumps', () => {
  const indicators = createAutoPerfectIndicators();

  // Case A: Bullish history ends with 4 consecutive lower highs + falling closes
  const bull = buildBullishDatasets(3780);
  const c15m = bull.datasets.tf15m.candles.map((c) => ({ ...c }));
  const n15 = c15m.length;
  const peakBase = Number((c15m[n15 - 7].close + 18).toFixed(2));
  c15m[n15 - 6] = {
    ...c15m[n15 - 6],
    open: Number((peakBase - 12).toFixed(2)),
    high: peakBase,
    low: Number((peakBase - 13).toFixed(2)),
    close: Number((peakBase - 4).toFixed(2)),
  };
  for (let k = 5; k >= 1; k--) {
    const step = 6 - k;
    const prevC = c15m[n15 - k - 1].close;
    const high = Number((peakBase - step * 3.0).toFixed(2));
    const close = Number((prevC - 4.8).toFixed(2));
    c15m[n15 - k] = {
      ...c15m[n15 - k],
      open: prevC,
      high,
      low: Number((close - 2.2).toFixed(2)),
      close,
    };
  }

  const resDump = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf15m: makeDataset('15m', c15m) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.notEqual(resDump.evaluation.structure15M.bosDetected, 'BULLISH');
  assert.notEqual(resDump.evaluation.action, 'BUY');

  // Case B: Delayed GC=F 1m BUY invalidated when live Spot dumps -$5.50 below delayed 1m close
  const bullDelayed = buildBullishDatasets(3780);
  const BASIS = 26.5;
  const shiftSet = (bars: Candle[]) =>
    bars.map((c) => ({
      ...c,
      open: Number((c.open + BASIS).toFixed(2)),
      high: Number((c.high + BASIS).toFixed(2)),
      low: Number((c.low + BASIS).toFixed(2)),
      close: Number((c.close + BASIS).toFixed(2)),
    }));
  const spot1mTail = bullDelayed.datasets.tf1m.candles.map((c) => ({ ...c }));
  const f1mDelayed = shiftSet(spot1mTail.slice(0, -8));
  const lastIdx = spot1mTail.length - 1;
  spot1mTail[lastIdx] = {
    ...spot1mTail[lastIdx],
    open: Number((spot1mTail[lastIdx - 8].close - 1.0).toFixed(2)),
    high: Number((spot1mTail[lastIdx - 8].close - 0.5).toFixed(2)),
    low: Number((spot1mTail[lastIdx - 8].close - 5.8).toFixed(2)),
    close: Number((spot1mTail[lastIdx - 8].close - 5.2).toFixed(2)),
  };

  const resDelayedDump = evaluateStrictMultiTimeframeStrategy({
    datasets: {
      tf1H: makeDataset('1H', shiftSet(bullDelayed.datasets.tf1H.candles), 'Yahoo Finance COMEX Gold (GC=F)'),
      tf15m: makeDataset('15m', shiftSet(bullDelayed.datasets.tf15m.candles), 'Yahoo Finance COMEX Gold (GC=F)'),
      tf5m: makeDataset('5m', shiftSet(bullDelayed.datasets.tf5m.candles), 'Yahoo Finance COMEX Gold (GC=F)'),
      tf1m: makeDataset('1m', f1mDelayed, 'Yahoo Finance COMEX Gold (GC=F)'),
      spot1mHistory: spot1mTail,
    },
    quote: makeQuote(spot1mTail[lastIdx].close - 0.4),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(resDelayedDump.evaluation.confirmation1M.confirmed, false);
  assert.notEqual(resDelayedDump.evaluation.action, 'BUY');
});

test('40. validateFeedIntegrity approves synchronized OANDA Spot OHLC and blocks divergent Spot OHLC vs Swissquote BBO', () => {
  const indicators = createAutoPerfectIndicators();
  const bull = buildBullishDatasets(3562);
  const oandaDatasets = {
    tf1H: makeDataset('1H', bull.datasets.tf1H.candles, 'OANDA:XAUUSD Spot OHLC Stream'),
    tf15m: makeDataset('15m', bull.datasets.tf15m.candles, 'OANDA:XAUUSD Spot OHLC Stream'),
    tf5m: makeDataset('5m', bull.datasets.tf5m.candles, 'OANDA:XAUUSD Spot OHLC Stream'),
    tf1m: makeDataset('1m', bull.datasets.tf1m.candles, 'OANDA:XAUUSD Spot OHLC Stream'),
  };

  const synced = evaluateStrictMultiTimeframeStrategy({
    datasets: oandaDatasets,
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(synced.evaluation.feedIntegrity.valid, true);
  assert.ok(synced.evaluation.feedIntegrity.priceBasis.includes('OANDA Spot XAU/USD'));

  const divergentQuote = makeQuote(bull.quote.mid + 95); // >2.5% discrepancy
  const divergent = evaluateStrictMultiTimeframeStrategy({
    datasets: oandaDatasets,
    quote: divergentQuote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(divergent.evaluation.feedIntegrity.valid, false);
  assert.ok(
    divergent.evaluation.feedIntegrity.blockingReasons.some((r) => r.includes('Spot OHLC vs live Swissquote'))
  );
});

test('41. SURE Gate 7 avoids deadlock at $3690 Gold normal session ATR (~$9.30) while still blocking extreme ATR chop', () => {
  const indicators = createAutoPerfectIndicators();

  // Normal elevated session volatility at ~$3690: ATR(5m) ~$9.30 with realistic ~$10.60 structural floor (<$14.80 SL corridor)
  const bull = buildBullishDatasets(3690);
  const anchor = bull.quote.mid;
  const n5 = bull.datasets.tf5m.candles.length;
  const c5mNormalVol = bull.datasets.tf5m.candles.map((c, idx) => {
    const open = idx === n5 - 19 ? Number((c.close - 11.2).toFixed(2)) : c.open;
    const high = Number(Math.max(c.high, open, c.close).toFixed(2));
    const rawLow =
      idx === n5 - 19
        ? Number((open - 0.35).toFixed(2))
        : idx === n5 - 6
        ? Number((anchor - 10.6).toFixed(2))
        : idx >= n5 - 15
        ? Number(Math.max(anchor - 9.8, high - 9.6).toFixed(2))
        : Number((high - 9.6).toFixed(2));
    const low = Number(Math.min(rawLow, open, c.close).toFixed(2));
    return {
      ...c,
      open,
      high,
      low,
    };
  });

  const resNormalVol = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf5m: makeDataset('5m', c5mNormalVol) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  const riskGate = resNormalVol.evaluation.mandatoryGates.find((g) => g.label.includes('Risk Management'));
  assert.equal(riskGate?.passed, true, `Expected Gate 7 to pass at ~$9.30 normal session ATR: ${riskGate?.detail}`);
  assert.equal(resNormalVol.evaluation.action, 'BUY', `Expected full SURE BUY signal, blockers: ${resNormalVol.evaluation.blockers.join('; ')}`);
  assert.ok(
    resNormalVol.tradeLevels && resNormalVol.tradeLevels.atrValue >= 9.0,
    `Expected atrValue >= 9.0, got ${resNormalVol.tradeLevels?.atrValue}`
  );
  assert.ok(
    resNormalVol.tradeLevels &&
      resNormalVol.tradeLevels.riskPoints <= Math.min(24.0, Number((resNormalVol.tradeLevels.atrValue * 2.25).toFixed(2))),
    `Expected riskPoints within 2.2x ATR structural corridor, got ${resNormalVol.tradeLevels?.riskPoints}`
  );
  assert.ok(resNormalVol.tradeLevels && resNormalVol.tradeLevels.riskPoints >= 13.0);

  // Extreme 5M chop at ~$3690: ATR(5m) > $10.15 ceiling must remain blocked in SURE mode
  const c5mExtremeChop = bull.datasets.tf5m.candles.map((c, idx, arr) => {
    if (idx < arr.length - 36) return c;
    const mid = (c.high + c.low) / 2;
    return {
      ...c,
      high: Number(Math.max(c.high, c.open, c.close, mid + 6.4).toFixed(2)),
      low: Number(Math.min(c.low, c.open, c.close, mid - 6.4).toFixed(2)),
    };
  });

  const resExtremeChop = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf5m: makeDataset('5m', c5mExtremeChop) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  const chopGate = resExtremeChop.evaluation.mandatoryGates.find((g) => g.label.includes('Risk Management'));
  assert.equal(chopGate?.passed, false);
  assert.notEqual(resExtremeChop.evaluation.action, 'BUY');
});

test('42. Gate 1 approves first post-break market open hour while 1m is live and first 1H/15m bar is still forming', () => {
  const indicators = createAutoPerfectIndicators();
  // Simulate 23:25 UTC right after a 3-hour/weekend market break:
  // Last closed 1H bar is from 19:00 UTC (pre-close) shifted back 3h before 23:00 open,
  // while 1m opened cleanly at 23:00 UTC (25 live 1m bars including a fresh closed bar at 23:24 UTC).
  const openSec = Math.floor(NOW_SEC / 3600) * 3600; // top of hour
  const scanSec = openSec + 25 * 60; // 25 minutes into open session
  const scanMs = scanSec * 1000;

  const bull = buildBullishDatasets(3780);
  const preBreakShift = 4 * 3600; // 4h gap before market open

  const tf1HPreOpen = bull.datasets.tf1H.candles.map((c, idx, arr) => ({
    ...c,
    time: openSec - preBreakShift - (arr.length - idx) * 3600,
  }));
  const tf15mPreOpen = bull.datasets.tf15m.candles.map((c, idx, arr) => ({
    ...c,
    time: openSec - preBreakShift - (arr.length - idx) * 900,
  }));
  // Add one newly closed 15m bar from the open hour (at openSec) while current 23:15 bar is forming
  tf15mPreOpen.push({ ...tf15mPreOpen[tf15mPreOpen.length - 1], time: openSec });

  const tf5mLive = bull.datasets.tf5m.candles.map((c, idx, arr) => {
    const postBars = 4; // 00, 05, 10, 15m after open + 20m forming
    const fromEnd = arr.length - 1 - idx;
    const t =
      fromEnd < postBars
        ? openSec + (postBars - 1 - fromEnd) * 300
        : openSec - preBreakShift - (fromEnd - postBars + 1) * 300;
    return { ...c, time: t };
  });

  const tf1mLive = bull.datasets.tf1m.candles.map((c, idx, arr) => {
    const postBars = 25;
    const fromEnd = arr.length - 1 - idx;
    const t =
      fromEnd < postBars
        ? openSec + (postBars - 1 - fromEnd) * 60
        : openSec - preBreakShift - (fromEnd - postBars + 1) * 60;
    return { ...c, time: t };
  });

  const res = evaluateStrictMultiTimeframeStrategy({
    datasets: {
      tf1H: makeDataset('1H', tf1HPreOpen),
      tf15m: makeDataset('15m', tf15mPreOpen),
      tf5m: makeDataset('5m', tf5mLive),
      tf1m: makeDataset('1m', tf1mLive),
    },
    quote: {
      ...bull.quote,
      timestamp: scanMs,
      freshness: 'LIVE',
    },
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: scanMs,
  });

  assert.equal(
    res.evaluation.feedIntegrity.valid,
    true,
    `Expected post-break open hour feed to be valid while 1H bar forms; reasons: ${res.evaluation.feedIntegrity.blockingReasons.join('; ')}`
  );
  assert.equal(res.evaluation.mandatoryGates[0].passed, true);
});

test('43. SURE Gate 4 blocks BUY/SELL entries immediately after 15M >=68% rejection wick or 5M >=0.55xATR opposing candle', () => {
  const indicators = createAutoPerfectIndicators();

  // Case A: Latest closed 15M candle printed an 85% upper shooting-star wick above entry
  const bull15mWick = buildBullishDatasets(3780);
  const c15m = bull15mWick.datasets.tf15m.candles.map((c) => ({ ...c }));
  const last15 = c15m[c15m.length - 1];
  const wickPeak = Math.max(last15.close, bull15mWick.quote.mid) + 6.5;
  c15m[c15m.length - 1] = {
    ...last15,
    open: Number((last15.close - 0.35).toFixed(2)),
    low: Number((last15.close - 0.45).toFixed(2)),
    high: Number(wickPeak.toFixed(2)), // >= 85% upper rejection wick above entry
  };
  const res15mWickBlocked = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull15mWick.datasets, tf15m: makeDataset('15m', c15m) },
    quote: bull15mWick.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.notEqual(res15mWickBlocked.evaluation.action, 'BUY');
  assert.equal(res15mWickBlocked.evaluation.mandatoryGates[3].passed, false);
  assert.ok(res15mWickBlocked.evaluation.mandatoryGates[3].detail.includes('opposing rejection wick'));

  // Case B: Latest closed 5M candle moved strongly bearish (>= 0.55x ATR5m) right before BUY probe
  const bull5mBear = buildBullishDatasets(3780);
  const c5m = bull5mBear.datasets.tf5m.candles.map((c) => ({ ...c }));
  const last5 = c5m[c5m.length - 1];
  c5m[c5m.length - 1] = {
    ...last5,
    open: Number((last5.close + 3.2).toFixed(2)),
    high: Number(Math.max(last5.high, last5.close + 3.4).toFixed(2)),
  };
  const res5mBearBlocked = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull5mBear.datasets, tf5m: makeDataset('5m', c5m) },
    quote: bull5mBear.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.notEqual(res5mBearBlocked.evaluation.action, 'BUY');
  assert.equal(res5mBearBlocked.evaluation.mandatoryGates[3].passed, false);
  assert.ok(res5mBearBlocked.evaluation.mandatoryGates[3].detail.includes('moved strongly against BULLISH'));
});

test('44. Full 5-MA 1H breakout unlocks Gate 2 at ADX>=17.5 with DMI spread>=4.0 and front-runs structural TP by 0.30xATR', () => {
  const indicators = createAutoPerfectIndicators();
  const bull = buildBullishDatasets(3665);

  // Part A: Prior range/chop followed by a steady staircase rally aligning price > EMA9 > EMA21 >= EMA50 & SMA20/50
  // with ADX in [17.5, 19.0) and (+DI - -DI) in [4.0, 6.0)
  const raw1H = bull.datasets.tf1H.candles;
  const c1H: typeof raw1H = [];
  for (let idx = 0; idx < raw1H.length; idx++) {
    const c = raw1H[idx];
    if (idx < raw1H.length - 24) {
      const phaseIdx = idx - (raw1H.length - 120);
      const p = Number((3620 + Math.sin(phaseIdx * 0.8) * 6).toFixed(2));
      c1H.push({ ...c, open: p, high: p + 5, low: p - 5, close: p });
    } else {
      const k = idx - (raw1H.length - 24);
      const delta = k % 3 === 1 ? -4 : 2.75;
      const prev = c1H[c1H.length - 1].close;
      const close = Number((prev + delta).toFixed(2));
      c1H.push({
        ...c,
        open: prev,
        high: Number((Math.max(prev, close) + 2).toFixed(2)),
        low: Number((Math.min(prev, close) - 2).toFixed(2)),
        close,
      });
    }
  }

  const resGate2 = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf1H: makeDataset('1H', c1H) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });

  assert.ok(
    (resGate2.evaluation.trend1H.adxValue ?? 0) >= 17.5 && (resGate2.evaluation.trend1H.adxValue ?? 99) < 19.0,
    `Expected lagged 1H ADX in [17.5, 19.0), got ${resGate2.evaluation.trend1H.adxValue}`
  );
  const plusDI = resGate2.evaluation.trend1H.plusDI ?? 0;
  const minusDI = resGate2.evaluation.trend1H.minusDI ?? 0;
  assert.ok(
    plusDI - minusDI >= 4.0 && plusDI - minusDI < 6.0,
    `Expected (+DI - -DI) in [4.0, 6.0), got ${(plusDI - minusDI).toFixed(2)}`
  );
  assert.equal(resGate2.evaluation.trend1H.bias, 'BULLISH');
  assert.equal(resGate2.evaluation.mandatoryGates[1].passed, true);

  // Part B: Spot resistance wall inside [1.34R, 1.42R] gets front-run by ~0.30x ATR(5m) while keeping >= 1:1.30 R:R
  const c1HWall = bull.datasets.tf1H.candles.map((c) => ({ ...c }));
  const wallIdx = c1HWall.length - 18;
  const resistanceWall = Number((bull.quote.mid + 18.5).toFixed(2));
  c1HWall[wallIdx] = {
    ...c1HWall[wallIdx],
    high: resistanceWall,
    close: Number(Math.min(c1HWall[wallIdx].close, resistanceWall - 3).toFixed(2)),
  };
  const resTpBuffer = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf1H: makeDataset('1H', c1HWall) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(resTpBuffer.evaluation.action, 'BUY');
  assert.ok(resTpBuffer.tradeLevels != null);
  assert.ok(
    resTpBuffer.tradeLevels!.takeProfit1 < resistanceWall,
    `Expected buffered TP (${resTpBuffer.tradeLevels!.takeProfit1}) below exact resistance (${resistanceWall})`
  );
  const actualRr =
    (resTpBuffer.tradeLevels!.takeProfit1 - resTpBuffer.tradeLevels!.referencePrice) /
    resTpBuffer.tradeLevels!.riskPoints;
  assert.ok(actualRr >= 1.3, `Expected R:R >= 1.30 after front-run buffer, got ${actualRr.toFixed(2)}`);
});

test('45. SURE approves clean upper-band breakout (%B<=0.985) and $3785 mid-ATR stop while blocking <1.18R macro resistance walls', () => {
  const indicators = createAutoPerfectIndicators();

  // Case A: Mid-ATR ~$6.40 at $3785 Gold with ~$16.30 swing floor fits updated $17.41 corridor cleanly
  const bull = buildBullishDatasets(3785);
  const anchor = bull.quote.mid;
  const n5 = bull.datasets.tf5m.candles.length;
  const c5mMidAtr = bull.datasets.tf5m.candles.map((c, idx) => {
    const high = Number(Math.max(c.high, c.open, c.close).toFixed(2));
    const expanded =
      idx >= n5 - 24
        ? {
            ...c,
            high,
            low: Number(Math.min(c.low, high - 6.4).toFixed(2)),
          }
        : c;
    if (idx === n5 - 6) {
      return { ...expanded, low: Number((anchor - 15.0).toFixed(2)) };
    }
    return expanded;
  });

  const resMidAtr = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf5m: makeDataset('5m', c5mMidAtr) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(
    resMidAtr.evaluation.action,
    'BUY',
    `Expected mid-ATR $3785 BUY to pass updated corridor; blockers: ${resMidAtr.evaluation.blockers.join(' | ')}`
  );
  assert.ok(
    resMidAtr.tradeLevels &&
      resMidAtr.tradeLevels.riskPoints >= resMidAtr.tradeLevels.atrValue * 1.44 &&
      resMidAtr.tradeLevels.riskPoints <= 15.2,
    `Expected compact mid-ATR SL near 1.5x ATR, got ${resMidAtr.tradeLevels?.riskPoints}`
  );

  // Case B: Aged >=18h 1H resistance sitting at 1.15R (< 1.18R clearance) blocks BUY chase into ceiling
  const bullWall = buildBullishDatasets(3780);
  const baseline = evaluateStrictMultiTimeframeStrategy({
    datasets: bullWall.datasets,
    quote: bullWall.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.ok(baseline.tradeLevels);
  const wallPrice = Number((bullWall.quote.mid + baseline.tradeLevels!.riskPoints * 1.15).toFixed(2));
  const c1HWall = bullWall.datasets.tf1H.candles.map((c, idx, arr) => {
    const pIdx = arr.length - 25;
    if (idx === pIdx) return { ...c, high: wallPrice };
    if (idx >= pIdx - 3 && idx <= pIdx + 3) return { ...c, high: Math.min(c.high, Number((wallPrice - 2).toFixed(2))) };
    if (idx > pIdx + 3) return { ...c, high: Math.min(c.high, Number((wallPrice - 1).toFixed(2))) };
    return c;
  });
  const resWallBlocked = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bullWall.datasets, tf1H: makeDataset('1H', c1HWall) },
    quote: bullWall.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(resWallBlocked.evaluation.mandatoryGates[6].passed, false);
  assert.notEqual(resWallBlocked.evaluation.action, 'BUY');
});

test('46. SURE unlocks Gate 2 on strong DI>=10 + EMA/Supertrend breakout despite lagging SMA20/50 and blocks 15M MACD<=0 & RSI>75', () => {
  const indicators = createAutoPerfectIndicators();

  // 1. 1H breakout with ADX in [13.0, 14.5), DI spread >= 10, EMA 9>21>=50, Supertrend=+1 while SMA20 < SMA50
  const bull = buildBullishDatasets(3783);
  const raw1H = bull.datasets.tf1H.candles;
  const lag1H: Candle[] = [];
  let p = 3765;
  for (let i = 0; i < raw1H.length; i++) {
    const t = raw1H[i].time;
    const baseLevel = i < 194 ? 3765 : i < 213 ? 3752 : p + 3.5;
    const close = Number((i < 213 ? baseLevel + Math.sin(i * 1.4) * 7 : baseLevel).toFixed(2));
    const open = p;
    const wick = i < 213 ? 3.5 : 1.0;
    lag1H.push({
      time: t,
      open,
      high: Number((Math.max(open, close) + wick).toFixed(2)),
      low: Number((Math.min(open, close) - wick).toFixed(2)),
      close,
      volume: 2_500,
    });
    p = close;
  }
  const lagRes = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf1H: makeDataset('1H', lag1H) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.ok(
    (lagRes.evaluation.trend1H.adxValue ?? 0) >= 13.0 && (lagRes.evaluation.trend1H.adxValue ?? 99) < 14.5,
    `Expected ADX in [13.0, 14.5), got ${lagRes.evaluation.trend1H.adxValue}`
  );
  assert.equal(lagRes.evaluation.trend1H.smaAlignment, 'Mixed/Flat');
  assert.equal(lagRes.evaluation.trend1H.bias, 'BULLISH');
  assert.equal(lagRes.evaluation.mandatoryGates[1].passed, true);

  // 2. Overheated 15M RSI (> 75) blocked in SURE mode
  const hotBull = buildBullishDatasets(3780);
  const c15mHot = hotBull.datasets.tf15m.candles.map((c, idx, arr) => {
    if (idx < arr.length - 5) return c;
    const k = idx - (arr.length - 5);
    const prev = arr[arr.length - 6].close + k * 7.5;
    const close = Number((prev + 7.5).toFixed(2));
    return { ...c, open: prev, high: Number((close + 0.8).toFixed(2)), low: Number((prev - 0.5).toFixed(2)), close };
  });
  const resRsiHot = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...hotBull.datasets, tf15m: makeDataset('15m', c15mHot) },
    quote: hotBull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.ok((resRsiHot.evaluation.structure15M.rsiValue ?? 0) > 75);
  assert.notEqual(resRsiHot.evaluation.action, 'BUY');
  assert.equal(resRsiHot.evaluation.mandatoryGates[5].passed, false);

  // 3. Negative 15M MACD histogram (< 0 on BULLISH) blocked in SURE mode even if rising toward zero
  const macdBull = buildBullishDatasets(3780);
  const c15mNegMacd = macdBull.datasets.tf15m.candles.map((c, idx, arr) => {
    if (idx < arr.length - 14) return c;
    if (idx < arr.length - 2) {
      const drop = (idx - (arr.length - 15)) * 4.5;
      const close = Number((c.close - drop).toFixed(2));
      return { ...c, open: close + 0.8, high: close + 1.2, low: close - 0.6, close };
    }
    const baseClose = arr[arr.length - 3].close - 12 * 4.5;
    const close = Number((baseClose + (idx === arr.length - 2 ? 4.0 : 8.5)).toFixed(2));
    return { ...c, open: baseClose, high: close + 0.8, low: baseClose - 0.4, close };
  });
  const resNegMacd = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...macdBull.datasets, tf15m: makeDataset('15m', c15mNegMacd) },
    quote: macdBull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.ok((resNegMacd.evaluation.structure15M.macdHist ?? 1) <= 0);
  assert.notEqual(resNegMacd.evaluation.action, 'BUY');
  assert.equal(resNegMacd.evaluation.mandatoryGates[5].passed, false);
});

test('47. XAU SURE unlocks 15M-led intraday entry with 1H EMA9 alignment, overrides stale opposing 1H, and pauses weekday Asian thin-liquidity hours', () => {
  const indicators = createAutoPerfectIndicators();
  const bull = buildBullishDatasets(3780);

  // 1. 15M-led intraday entry: 1H stays NEUTRAL (EMA50/SMA50 still above after prior drop) with ADX >= 15 & price1H > EMA9_1H,
  //    while 15M prints aligned trend + ADX >= 19.
  const c1HLead = bull.datasets.tf1H.candles.map((c, idx, arr) => {
    const t = c.time;
    const basePx = 3780;
    let close = basePx;
    if (idx < arr.length - 36) {
      close = basePx + 42;
    } else if (idx < arr.length - 10) {
      close = basePx - 8 + (idx % 2 === 0 ? 1.4 : -1.4);
    } else {
      close = basePx - 6 + (idx - (arr.length - 10)) * 0.65;
    }
    const open = Number((close - 0.35).toFixed(2));
    return {
      time: t,
      open,
      high: Number((Math.max(open, close) + 1.1).toFixed(2)),
      low: Number((Math.min(open, close) - 1.1).toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: 2_200,
    };
  });
  const res15mLed = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf1H: makeDataset('1H', c1HLead) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(res15mLed.evaluation.trend1H.bias, 'NEUTRAL');
  assert.equal(res15mLed.evaluation.overallDirection, 'BULLISH');
  assert.equal(res15mLed.evaluation.action, 'BUY', res15mLed.evaluation.blockers.join(' | '));
  assert.ok(res15mLed.tradeLevels != null);
  const rrLead =
    (res15mLed.tradeLevels.takeProfit1 - res15mLed.tradeLevels.referencePrice) / res15mLed.tradeLevels.riskPoints;
  assert.ok(rrLead >= 1.3, `Expected R:R >= 1.30 on 15M-led entry, got ${rrLead.toFixed(2)}`);

  // 2. Weekday Asian thin-liquidity window (03:30 UTC Wednesday) pauses SURE entry cleanly
  const asiaSec = Math.floor(Date.UTC(2025, 9, 15, 3, 30, 0) / 1000);
  const asiaMs = asiaSec * 1000;
  const makeAsiaAt = (tfSec: number, start: number, step: number, mode: 'TREND' | 'STRUCTURE_15M' | 'SETUP_5M' | 'CONFIRM_1M') =>
    makeTrendCandles({ count: 220, tfSeconds: tfSec, startPrice: start, step, endSec: asiaSec - tfSec, mode, bullish: true });
  const c1mAsia = makeAsiaAt(60, 3768, 0.05, 'CONFIRM_1M');
  const asiaQuote: MarketQuote = {
    symbol: 'XAU/USD',
    bid: Number((c1mAsia[c1mAsia.length - 1].close - 0.15).toFixed(3)),
    ask: Number((c1mAsia[c1mAsia.length - 1].close + 0.45).toFixed(3)),
    mid: Number((c1mAsia[c1mAsia.length - 1].close + 0.15).toFixed(3)),
    spread: 0.6,
    timestamp: asiaMs - 1_500,
    freshness: 'LIVE',
    source: 'Swissquote Spot XAU/USD BBO',
  };
  const resAsiaBlocked = evaluateStrictMultiTimeframeStrategy({
    datasets: {
      tf1H: makeDataset('1H', makeAsiaAt(3600, 3688, 0.42, 'TREND')),
      tf15m: makeDataset('15m', makeAsiaAt(900, 3734, 0.24, 'STRUCTURE_15M')),
      tf5m: makeDataset('5m', makeAsiaAt(300, 3752, 0.12, 'SETUP_5M')),
      tf1m: makeDataset('1m', c1mAsia),
    },
    quote: asiaQuote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: asiaMs,
  });
  assert.notEqual(resAsiaBlocked.evaluation.action, 'BUY');
  assert.equal(resAsiaBlocked.evaluation.mandatoryGates[6].passed, false);
  assert.ok(
    resAsiaBlocked.evaluation.mandatoryGates[6].detail.includes('Asian session pause'),
    `Expected Asian session pause detail, got ${resAsiaBlocked.evaluation.mandatoryGates[6].detail}`
  );

  // 3. Stale opposing 1H BEARISH bias is paused (NEUTRAL) when counter 15M prints ADX >= 20 + aligned structure above 1H EMA9
  const c1HStaleBear = bull.datasets.tf1H.candles.map((c, idx, arr) => {
    const t = c.time;
    const basePx = 3780;
    const close = idx < arr.length - 12 ? basePx + 35 - idx * 0.1 : basePx - 16 - (idx - (arr.length - 12)) * 1.1;
    const open = Number((close + 0.6).toFixed(2));
    return {
      time: t,
      open,
      high: Number((open + 1.0).toFixed(2)),
      low: Number((close - 1.0).toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: 2_200,
    };
  });
  const resStaleOverride = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf1H: makeDataset('1H', c1HStaleBear) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(resStaleOverride.evaluation.trend1H.bias, 'NEUTRAL');
});

test('48. XAU SURE enforces London & New York active sessions (07:00-20:00 UTC) and blocks nearby 5M resistance (<0.35R)', () => {
  const indicators = createAutoPerfectIndicators();

  // 1. Late-night sleep hours (21:00 UTC Mon-Thu = 02:30 AM IST) pause fresh XAU SURE entries cleanly
  const sleepSec = Math.floor(Date.UTC(2025, 9, 15, 21, 0, 0) / 1000);
  const sleepMs = sleepSec * 1000;
  const makeSleepAt = (tfSec: number, start: number, step: number, mode: 'TREND' | 'STRUCTURE_15M' | 'SETUP_5M' | 'CONFIRM_1M') =>
    makeTrendCandles({ count: 220, tfSeconds: tfSec, startPrice: start, step, endSec: sleepSec - tfSec, mode, bullish: true });
  const c1mSleep = makeSleepAt(60, 3768, 0.05, 'CONFIRM_1M');
  const sleepQuote: MarketQuote = {
    symbol: 'XAU/USD',
    bid: Number((c1mSleep[c1mSleep.length - 1].close - 0.15).toFixed(3)),
    ask: Number((c1mSleep[c1mSleep.length - 1].close + 0.45).toFixed(3)),
    mid: Number((c1mSleep[c1mSleep.length - 1].close + 0.15).toFixed(3)),
    spread: 0.6,
    timestamp: sleepMs - 1_500,
    freshness: 'LIVE',
    source: 'Swissquote Spot XAU/USD BBO',
  };
  const resSleepBlocked = evaluateStrictMultiTimeframeStrategy({
    datasets: {
      tf1H: makeDataset('1H', makeSleepAt(3600, 3688, 0.42, 'TREND')),
      tf15m: makeDataset('15m', makeSleepAt(900, 3734, 0.24, 'STRUCTURE_15M')),
      tf5m: makeDataset('5m', makeSleepAt(300, 3752, 0.12, 'SETUP_5M')),
      tf1m: makeDataset('1m', c1mSleep),
    },
    quote: sleepQuote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: sleepMs,
  });
  assert.notEqual(resSleepBlocked.evaluation.action, 'BUY');
  assert.equal(resSleepBlocked.evaluation.mandatoryGates[6].passed, false);
  assert.ok(
    resSleepBlocked.evaluation.mandatoryGates[6].detail.includes('London & New York'),
    `Expected London & New York session pause detail, got ${resSleepBlocked.evaluation.mandatoryGates[6].detail}`
  );

  // 2. Nearby 5M swing resistance sitting < 0.35R above entry blocks BUY chase into immediate ceiling
  const bullResWall = buildBullishDatasets(3780);
  const last5mClose = bullResWall.datasets.tf5m.candles[bullResWall.datasets.tf5m.candles.length - 1].close;
  const c1mDelta = last5mClose - bullResWall.datasets.tf1m.candles[bullResWall.datasets.tf1m.candles.length - 1].close;
  const c1mAligned = bullResWall.datasets.tf1m.candles.map((c) => ({
    ...c,
    open: Number((c.open + c1mDelta).toFixed(2)),
    high: Number((c.high + c1mDelta).toFixed(2)),
    low: Number((c.low + c1mDelta).toFixed(2)),
    close: Number((c.close + c1mDelta).toFixed(2)),
  }));
  const wallQuote = makeQuote(Number((last5mClose + 0.15).toFixed(2)));
  const c5mWall = bullResWall.datasets.tf5m.candles.map((c) => ({ ...c }));
  const wallPivotIdx = c5mWall.length - 30;
  const nearCeil = Number((wallQuote.mid + 1.8).toFixed(2));
  c5mWall[wallPivotIdx] = {
    ...c5mWall[wallPivotIdx],
    high: nearCeil,
  };
  const resBlocked5mWall = evaluateStrictMultiTimeframeStrategy({
    datasets: {
      ...bullResWall.datasets,
      tf5m: makeDataset('5m', c5mWall),
      tf1m: makeDataset('1m', c1mAligned),
    },
    quote: wallQuote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.notEqual(resBlocked5mWall.evaluation.action, 'BUY');
  assert.equal(resBlocked5mWall.evaluation.mandatoryGates[6].passed, false);
  assert.ok(
    resBlocked5mWall.evaluation.mandatoryGates[6].detail.includes('Nearby 5M resistance'),
    `Expected nearby 5M resistance block (<0.35R), got ${resBlocked5mWall.evaluation.mandatoryGates[6].detail}`
  );
});

test('49. XAU SURE blocks oversold 15M RSI < 34 SELL chases and aligns scoreBreakdown[2].passed with 5M blocks', () => {
  const indicators = createAutoPerfectIndicators();

  // 1. Oversold 15M RSI (< 34) on bearish setup must be blocked in SURE mode
  const bear = buildBearishDatasets(3630);
  const c15mOversold = bear.datasets.tf15m.candles.map((c, idx, arr) => {
    if (idx < arr.length - 10) return c;
    const drop = (idx - (arr.length - 11)) * 3.8;
    const close = Number((c.close - drop).toFixed(2));
    const open = Number((close + 2.8).toFixed(2));
    return {
      ...c,
      open,
      close,
      high: Number((open + 0.6).toFixed(2)),
      low: Number((close - 0.6).toFixed(2)),
    };
  });
  const resOversold = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bear.datasets, tf15m: makeDataset('15m', c15mOversold) },
    quote: bear.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.ok(
    (resOversold.evaluation.structure15M.rsiValue ?? 50) < 34,
    `Expected oversold 15M RSI < 34, got ${resOversold.evaluation.structure15M.rsiValue}`
  );
  assert.notEqual(resOversold.evaluation.action, 'SELL');
  assert.equal(resOversold.evaluation.mandatoryGates[5].passed, false);

  // 2. Opposing 5M candle block must set scoreBreakdown[2].passed = false
  const bull = buildBullishDatasets(3780);
  const c5mOpp = bull.datasets.tf5m.candles.map((c) => ({ ...c }));
  const last5m = c5mOpp[c5mOpp.length - 1];
  const atr5m = getLatestAtrSafeForTest(c5mOpp);
  const oppOpen = Number((last5m.close + atr5m * 0.95).toFixed(2));
  c5mOpp[c5mOpp.length - 1] = {
    ...last5m,
    open: oppOpen,
    high: Number((oppOpen + 0.4).toFixed(2)),
    low: Number((last5m.close - 0.2).toFixed(2)),
  };
  const resOpp = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf5m: makeDataset('5m', c5mOpp) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(resOpp.evaluation.mandatoryGates[3].passed, false);
  assert.ok(resOpp.evaluation.scoreBreakdown[2].detail.startsWith('Blocked:'));
  assert.equal(resOpp.evaluation.scoreBreakdown[2].passed, false);
});

test('50. XAU SURE blocks fresh 1H pin-bar rejection ceiling and pauses year-end holiday thin liquidity', () => {
  const indicators = createAutoPerfectIndicators();
  const bull = buildBullishDatasets(3654);
  const base = evaluateStrictMultiTimeframeStrategy({
    datasets: bull.datasets,
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.equal(base.evaluation.action, 'BUY');
  assert.ok(base.tradeLevels);

  // Inject a fresh 1H pin-bar rejection candle (range ~1.10x ATR, upper wick ~57% of range)
  const c1HPin = bull.datasets.tf1H.candles.map((c) => ({ ...c }));
  const atr1H = getLatestAtrSafeForTest(c1HPin);
  const lastIdx = c1HPin.length - 1;
  const lastBar = c1HPin[lastIdx];
  const pinHigh = Number((lastBar.close + Math.max(atr1H * 0.63, base.tradeLevels!.riskPoints * 0.94)).toFixed(2));
  const pinLow = Number((pinHigh - Math.max(atr1H * 1.1, (pinHigh - lastBar.close) / 0.57)).toFixed(2));
  c1HPin[lastIdx] = {
    ...lastBar,
    open: Number((lastBar.close - 1.5).toFixed(2)),
    high: pinHigh,
    low: pinLow,
  };

  const resPin = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf1H: makeDataset('1H', c1HPin) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.notEqual(resPin.evaluation.action, 'BUY');
  assert.equal(resPin.evaluation.mandatoryGates[6].passed, false);
  assert.ok(
    resPin.evaluation.mandatoryGates[6].detail.includes('Major 1H resistance'),
    `Expected Major 1H resistance block on 1H pin-bar ceiling, got: ${resPin.evaluation.mandatoryGates[6].detail}`
  );

  // Year-end thin-liquidity holiday guard
  assert.ok(getSureSessionLiquidityBlockReason(Date.parse('2026-12-24T12:00:00Z')));
  assert.ok(getSureSessionLiquidityBlockReason(Date.parse('2026-12-25T10:00:00Z')));
  assert.ok(getSureSessionLiquidityBlockReason(Date.parse('2026-12-26T10:00:00Z')));
  assert.ok(getSureSessionLiquidityBlockReason(Date.parse('2026-12-31T12:00:00Z')));
  assert.ok(getSureSessionLiquidityBlockReason(Date.parse('2027-01-01T10:00:00Z')));
  assert.equal(getSureSessionLiquidityBlockReason(Date.parse('2026-12-22T10:00:00Z')), null);
});

test('51. XAU SURE DXY opposing-trend confirmation blocks surging USD on BUY / plunging USD on SELL and safely bypasses stale or neutral feeds', () => {
  const nowSec = Math.floor(NOW_MS / 1000);
  const makeDxySeries = (start: number, step: number, finalJump: number, staleOffsetSec = 0): Candle[] => {
    const out: Candle[] = [];
    let p = start;
    for (let i = 0; i < 30; i++) {
      const t = nowSec - (30 - i) * 900 - staleOffsetSec;
      const move = i >= 26 ? finalJump : step;
      const open = Number(p.toFixed(3));
      const close = Number((p + move).toFixed(3));
      out.push({ time: t, open, high: Math.max(open, close) + 0.02, low: Math.min(open, close) - 0.02, close, volume: 100 });
      p = close;
    }
    return out;
  };

  // Surging bullish DXY (> +0.15% in 1H)
  const bullDxy = evaluateDxySnapshotFromCandles(makeDxySeries(105.0, 0.01, 0.08), NOW_MS);
  assert.equal(bullDxy.available, true);
  assert.equal(bullDxy.trend, 'BULLISH');
  assert.equal(bullDxy.strongMove, true);

  // Plunging bearish DXY (< -0.15% in 1H)
  const bearDxy = evaluateDxySnapshotFromCandles(makeDxySeries(106.5, -0.01, -0.08), NOW_MS);
  assert.equal(bearDxy.available, true);
  assert.equal(bearDxy.trend, 'BEARISH');
  assert.equal(bearDxy.strongMove, true);

  // Calm / small move (< 0.15% in 1H) must not set strongMove
  const calmDxy = evaluateDxySnapshotFromCandles(makeDxySeries(105.5, 0.005, 0.01), NOW_MS);
  assert.equal(calmDxy.available, true);
  assert.equal(calmDxy.strongMove, false);

  // Stale feed (> 35m) bypasses safely
  const staleDxy = evaluateDxySnapshotFromCandles(makeDxySeries(105.0, 0.01, 0.1, 45 * 60), NOW_MS);
  assert.equal(staleDxy.available, false);
  assert.equal(staleDxy.strongMove, false);

  const indicators = createAutoPerfectIndicators();
  const bull = buildBullishDatasets(3654);

  // Surging bullish DXY must block XAU/USD SURE BUY
  const blockedBuy = evaluateStrictMultiTimeframeStrategy({
    datasets: bull.datasets,
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
    dxyContext: bullDxy,
  });
  assert.notEqual(blockedBuy.evaluation.action, 'BUY');
  assert.equal(blockedBuy.evaluation.mandatoryGates[5].passed, false);
  assert.ok(blockedBuy.evaluation.mandatoryGates[5].detail.includes('DXY opposing surge'));

  // Calm or unavailable DXY must NOT block valid XAU/USD SURE BUY
  const allowedCalm = evaluateStrictMultiTimeframeStrategy({
    datasets: bull.datasets,
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
    dxyContext: calmDxy,
  });
  assert.equal(allowedCalm.evaluation.action, 'BUY');
  assert.ok(allowedCalm.evaluation.mandatoryGates[5].detail.includes('DXY'));

  const allowedStale = evaluateStrictMultiTimeframeStrategy({
    datasets: bull.datasets,
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
    dxyContext: staleDxy,
  });
  assert.equal(allowedStale.evaluation.action, 'BUY');

  // Plunging bearish DXY must block XAU/USD SURE SELL
  const bear = buildBearishDatasets(3630);
  const blockedSell = evaluateStrictMultiTimeframeStrategy({
    datasets: bear.datasets,
    quote: bear.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
    dxyContext: bearDxy,
  });
  assert.notEqual(blockedSell.evaluation.action, 'SELL');
  assert.equal(blockedSell.evaluation.mandatoryGates[5].passed, false);
  assert.ok(blockedSell.evaluation.mandatoryGates[5].detail.includes('DXY opposing surge'));
});

test('52. 1.0R partial TP books 50%, moves SL to breakeven, and settles blended PnL accurately on both BE stop and full TP', () => {
  const entry = 3650;
  const sl = 3640; // risk = 10
  const tp = 3665; // reward = 15 (1.5R)
  const partialTp = computePartialTpPrice('BUY', entry, sl);
  assert.equal(partialTp, 3660);

  const baseSignal: SureSignalEntry = {
    id: 'sig-ptp-1',
    createdAt: new Date(NOW_MS).toISOString(),
    direction: 'BUY',
    spotPrice: entry,
    confidencePct: 84,
    combinedScore: 0.84,
    setupScore: 84,
    scoreCategory: 'STRONG SIGNAL',
    adxValue: 26,
    timeframes: ['1H', '15m', '5m', '1m'],
    tradeLevels: {
      referencePrice: entry,
      atrValue: 4,
      referenceTimeframe: '5m',
      stopLoss: sl,
      takeProfit1: tp,
      takeProfit2: tp,
      riskPoints: 10,
      rewardRiskRatio1: '1:1.50',
      rewardRiskRatio2: '1:1.50',
      methodology: 'Test partial TP fixture',
    },
    riskRewardRatio: '1:1.50',
    partialTpPrice: partialTp,
    summary: 'test partial tp',
    checks: [],
    status: 'ACTIVE',
  };

  // 1. Tick hits 1.0R -> books 50% (+5 pts) and flags breakeven SL
  const partialTick = evaluateSignalTickWithPartialTp(baseSignal, 3660.2, NOW_MS + 60_000);
  assert.ok(partialTick && partialTick.type === 'PARTIAL_TP_HIT');
  assert.equal(partialTick.patch.partialTpPnlPoints, 5);
  assert.equal(partialTick.patch.breakevenSlMoved, true);

  const armedSignal: SureSignalEntry = { ...baseSignal, ...partialTick.patch };

  // 2. Pullback to entry closes risk-free at BE with +5 pts (+0.5R) locked
  const beClose = evaluateSignalTickWithPartialTp(armedSignal, 3649.8, NOW_MS + 120_000);
  assert.ok(beClose && beClose.type === 'CLOSED');
  assert.equal(beClose.status, 'TP_HIT');
  assert.equal(beClose.isBreakevenStop, true);
  assert.equal(beClose.closePrice, entry);
  assert.equal(beClose.pnlPoints, 5);

  // 3. Full TP after partial hit yields blended PnL: 0.5*10 + 0.5*15 = +12.50 pts (+1.25R)
  const fullTpClose = evaluateSignalTickWithPartialTp(armedSignal, 3665, NOW_MS + 120_000);
  assert.ok(fullTpClose && fullTpClose.type === 'CLOSED');
  assert.equal(fullTpClose.status, 'TP_HIT');
  assert.equal(fullTpClose.isBreakevenStop, false);
  assert.equal(fullTpClose.pnlPoints, 12.5);
  assert.equal(computeBlendedPartialTpPnl('BUY', entry, tp, 5), 12.5);

  // 4. Candle recovery: bar 1 crosses 1.0R, bar 2 retraces to entry -> closes TP_HIT with +5 pts
  const baseSec = Math.floor(NOW_MS / 1000);
  const recovery = evaluateSignalCandlesWithPartialTp(baseSignal, [
    { time: baseSec, open: 3652, high: 3661, low: 3651, close: 3658, volume: 10 },
    { time: baseSec + 60, open: 3658, high: 3659, low: 3649.5, close: 3651, volume: 12 },
  ]);
  assert.ok(recovery && recovery.type === 'CLOSED');
  assert.equal(recovery.status, 'TP_HIT');
  assert.equal(recovery.partialTpHit, true);
  assert.equal(recovery.breakevenSlMoved, true);
  assert.equal(recovery.pnlPoints, 5);

  // 5. Candle recovery with only 1.0R hit so far returns PARTIAL_TP_ONLY
  const partialOnly = evaluateSignalCandlesWithPartialTp(baseSignal, [
    { time: baseSec, open: 3652, high: 3661, low: 3651, close: 3658, volume: 10 },
  ]);
  assert.ok(partialOnly && partialOnly.type === 'PARTIAL_TP_ONLY');
  assert.equal(partialOnly.partialTpPnlPoints, 5);
});

test('53. XAU SURE blocks 1H RSI overbought (>67) BUY and oversold (<33) SELL exhaustion chases', () => {
  const indicators = createAutoPerfectIndicators();

  const bull = buildBullishDatasets(3780);
  const startBull = bull.datasets.tf1H.candles[0].close;
  const ob1H = bull.datasets.tf1H.candles.map((c, idx) => {
    const close = Number((startBull + idx * 0.42).toFixed(2));
    return {
      ...c,
      open: Number((close - 0.3).toFixed(2)),
      high: Number((close + 0.25).toFixed(2)),
      low: Number((close - 0.35).toFixed(2)),
      close,
    };
  });
  const resOb = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bull.datasets, tf1H: makeDataset('1H', ob1H) },
    quote: bull.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.notEqual(resOb.evaluation.action, 'BUY');
  assert.equal(resOb.evaluation.mandatoryGates[5].passed, false);
  assert.ok(resOb.evaluation.mandatoryGates[5].detail.includes('1H RSI overbought exhaustion'));

  const bear = buildBearishDatasets(3780);
  const startBear = bear.datasets.tf1H.candles[0].close;
  const os1H = bear.datasets.tf1H.candles.map((c, idx) => {
    const close = Number((startBear - idx * 0.42).toFixed(2));
    return {
      ...c,
      open: Number((close + 0.3).toFixed(2)),
      high: Number((close + 0.35).toFixed(2)),
      low: Number((close - 0.25).toFixed(2)),
      close,
    };
  });
  const resOs = evaluateStrictMultiTimeframeStrategy({
    datasets: { ...bear.datasets, tf1H: makeDataset('1H', os1H) },
    quote: bear.quote,
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: NOW_MS,
  });
  assert.notEqual(resOs.evaluation.action, 'SELL');
  assert.equal(resOs.evaluation.mandatoryGates[5].passed, false);
  assert.ok(resOs.evaluation.mandatoryGates[5].detail.includes('1H RSI oversold exhaustion'));
});

test('54. Recovery gap-backfill never admits unclosed 5m/15m bars, fills mid-window gaps, and timestamps 5m partial TP accurately', () => {
  const startSec = 1_700_000_100;
  const nowSec = startSec + 3_600; // +60m

  const makeBar = (time: number, high: number, low: number, close = (high + low) / 2): Candle => ({
    time,
    open: close,
    high,
    low,
    close,
    volume: 100,
  });

  // 1. Empty fine1m must NEVER admit forming 5m or 15m bars whose close > nowSec
  assert.equal(hasRecoveryCandleGap([], startSec, nowSec), true);
  const emptyMerged = mergeRecoveryCandlesWithGapBackfill({
    startSec,
    nowSec,
    fine1m: [],
    candles5m: [
      makeBar(startSec + 300, 3655, 3648), // closed
      makeBar(nowSec - 120, 3699, 3600), // forming! (ends at nowSec + 180)
    ],
    candles15m: [
      makeBar(nowSec - 600, 3705, 3590), // forming! (ends at nowSec + 300)
    ],
  });
  assert.equal(emptyMerged.candles.length, 1);
  assert.equal(emptyMerged.candles[0].time, startSec + 300);
  assert.equal(emptyMerged.durationByTime.get(startSec + 300), 300);

  // 2. Mid-window gap between two 1m bars (> 5m) gets backfilled with closed 5m bars
  const early1m = makeBar(startSec, 3652, 3649, 3650);
  const late1m = makeBar(nowSec - 120, 3655, 3652, 3654);
  assert.equal(hasRecoveryCandleGap([early1m, late1m], startSec, nowSec), true);
  const mid5m = makeBar(startSec + 600, 3661, 3651, 3658); // hits 1.0R partial TP (3660)
  const midMerged = mergeRecoveryCandlesWithGapBackfill({
    startSec,
    nowSec,
    fine1m: [early1m, late1m],
    candles5m: [mid5m],
  });
  assert.equal(midMerged.candles.length, 3);
  assert.equal(midMerged.candles[1].time, startSec + 600);
  assert.equal(midMerged.durationByTime.get(startSec + 600), 300);

  // 3. evaluateSignalCandlesWithPartialTp uses 300s bar duration for the backfilled 5m partial TP timestamp
  const activeSignal: SureSignalEntry = {
    id: 'gap-partial-1',
    createdAt: new Date(startSec * 1000).toISOString(),
    direction: 'BUY',
    spotPrice: 3650,
    confidencePct: 85,
    combinedScore: 0.85,
    setupScore: 85,
    scoreCategory: 'STRONG SIGNAL',
    adxValue: 26,
    timeframes: ['1m', '5m', '15m', '1H'],
    tradeLevels: {
      referencePrice: 3650,
      atrValue: 4,
      referenceTimeframe: '5m',
      stopLoss: 3640,
      takeProfit1: 3665,
      takeProfit2: 3665,
      riskPoints: 10,
      rewardRiskRatio1: '1 : 1.50',
      rewardRiskRatio2: '1 : 1.50',
      methodology: 'test',
    },
    riskRewardRatio: '1 : 1.50',
    partialTpPrice: 3660,
    summary: 'test',
    checks: [],
    status: 'ACTIVE',
  };
  const outcome = evaluateSignalCandlesWithPartialTp(
    activeSignal,
    midMerged.candles,
    midMerged.durationByTime
  );
  assert.ok(outcome && outcome.type === 'PARTIAL_TP_ONLY');
  assert.equal(outcome.partialTpHitAt, new Date((startSec + 600 + 300) * 1000).toISOString());
});
