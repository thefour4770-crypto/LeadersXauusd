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
  Timeframe,
} from '../src/types/market.ts';
import {
  listBtcReports,
  saveBtcReport,
  setBtcReportsStoreFile,
} from '../server/btcReportsStore.ts';
import {
  evaluateBtcCandleOutcome,
  evaluateBtcStrictMultiTimeframeStrategy,
  evaluateBtcTickOutcome,
  sliceBtcClosedCandles,
} from '../server/btcStrategyEngine.ts';
import {
  computeBtcSureHistoryStats,
  deleteBtcSureSignalById,
  listBtcSureSignals,
  saveBtcSureSignal,
  setBtcSureSignalsStoreFile,
  updateBtcSureSignal,
} from '../server/btcSureSignalsStore.ts';
import {
  __resetBtcMarketDataCachesForTest,
  fetchBtcCandles,
  fetchLiveBtcUsdQuote,
  validateBtcCandleSeriesIntegrity,
} from '../server/btcMarketData.ts';
import {
  normalizeCandlesForNewsStability,
  normalizeQuoteForNewsStability,
} from '../server/btcAnalyzer.ts';
import {
  checkAndCloseActiveBtcSignalAtPrice,
  getNextBtcUtcMinuteScanMs,
  isBtcSureStatusStaleForMinute,
} from '../server/btcSureScanner.ts';

// Saturday, Oct 11, 2025 14:00:00 UTC — proves 24/7 BTC/USD strategy operates on weekends
const SATURDAY_UTC_SEC = 1_760_191_200;
const SATURDAY_UTC_MS = SATURDAY_UTC_SEC * 1000;

function makeBtcCandles(params: {
  count: number;
  tfSeconds: number;
  startPrice: number;
  step: number;
  endSec?: number;
  mode?: 'TREND' | 'STRUCTURE_15M' | 'SETUP_5M' | 'CONFIRM_1M' | 'CHOP';
  bullish?: boolean;
}): Candle[] {
  const {
    count,
    tfSeconds,
    startPrice,
    step,
    endSec = SATURDAY_UTC_SEC - tfSeconds,
    mode = 'TREND',
    bullish = true,
  } = params;
  const startTime = endSec - (count - 1) * tfSeconds;
  const candles: Candle[] = [];
  let price = startPrice;
  const sign = bullish ? 1 : -1;

  for (let i = 0; i < count; i++) {
    const t = startTime + i * tfSeconds;
    const wave = Math.sin(i * 0.45) * (tfSeconds >= 3600 ? 110 : 28);
    let delta = step + wave * 0.35;
    let vol = 28 + (i % 7) * 4;
    let wickPad = tfSeconds >= 3600 ? 165 : tfSeconds >= 900 ? 60 : 32;

    if (mode === 'CHOP') {
      delta = (i % 2 === 0 ? 1 : -1) * 42;
      const open = Number(price.toFixed(2));
      const close = Number((price + delta).toFixed(2));
      candles.push({
        time: t,
        open,
        high: Number((Math.max(open, close) + 55).toFixed(2)),
        low: Number((Math.min(open, close) - 55).toFixed(2)),
        close,
        volume: vol,
      });
      price = close;
      continue;
    }

    if (mode === 'STRUCTURE_15M') {
      if (i >= count - 12 && i <= count - 9) {
        delta = sign * -16;
      } else if (i > count - 9) {
        delta = sign * (i >= count - 4 ? (i === count - 2 ? -18 : 6) : 20);
        vol = 58;
      } else {
        delta = sign * (i % 14 < 9 ? 18 : -15);
      }
    } else if (mode === 'SETUP_5M') {
      if (i === count - 20) {
        delta = sign * 4;
      } else if (i === count - 19) {
        delta = sign * 125;
        vol = 75;
      } else if (i >= count - 13 && i <= count - 4) {
        delta = sign * -22;
      } else if (i > count - 4 && i < count - 1) {
        delta = sign * 28;
        vol = 52;
      }
      wickPad = 42;
    } else if (mode === 'CONFIRM_1M') {
      if (i >= count - 16 && i <= count - 8) {
        delta = sign * -5;
      } else if (i > count - 8 && i < count - 1) {
        delta = sign * 9;
        vol = 56;
      }
    }

    const open = Number(price.toFixed(2));
    const close = Number((price + delta).toFixed(2));
    let high = Number((Math.max(open, close) + wickPad).toFixed(2));
    let low = Number((Math.min(open, close) - wickPad).toFixed(2));

    if (mode === 'SETUP_5M' && i === count - 6) {
      if (bullish) {
        const localMin = Math.min(...candles.slice(-20).map((c) => c.low));
        low = Number((localMin - 18).toFixed(2));
      } else {
        const localMax = Math.max(...candles.slice(-20).map((c) => c.high));
        high = Number((localMax + 18).toFixed(2));
      }
      vol = 82;
    }

    if ((mode === 'SETUP_5M' || mode === 'CONFIRM_1M') && i === count - 1) {
      const bodyMove = sign * (mode === 'CONFIRM_1M' ? 18 : 34);
      const confirmedClose = Number((open + bodyMove).toFixed(2));
      candles.push({
        time: t,
        open,
        high: Number((Math.max(open, confirmedClose) + 12).toFixed(2)),
        low: Number((Math.min(open, confirmedClose) - 12).toFixed(2)),
        close: confirmedClose,
        volume: 95,
      });
      price = confirmedClose;
      continue;
    }

    candles.push({
      time: t,
      open,
      high,
      low,
      close,
      volume: vol,
    });
    price = close;
  }

  return candles;
}

function makeBtcDataset(timeframe: Timeframe, candles: Candle[]): CandleDataset {
  const last = candles[candles.length - 1];
  return {
    symbol: 'BTC/USD',
    timeframe,
    candles,
    freshness: 'LIVE',
    latestTimestamp: last.time * 1000,
    candleSource: 'Coinbase Exchange Spot BTC-USD',
    hasExchangeVolume: true,
    nonZeroVolumeRatio: 1,
    volumeNote: 'Real Coinbase Spot Exchange Volume',
  };
}

function makeBtcQuote(mid: number, nowMs = SATURDAY_UTC_MS): MarketQuote {
  const spread = 12;
  return {
    symbol: 'BTC/USD',
    bid: Number((mid - spread / 2).toFixed(2)),
    ask: Number((mid + spread / 2).toFixed(2)),
    mid: Number(mid.toFixed(2)),
    spread,
    timestamp: nowMs,
    freshness: 'LIVE',
    source: 'Coinbase Exchange BTC-USD Orderbook (BBO)',
  };
}

function makeAlignedBtcDatasets(bullish: boolean): {
  tf1H: CandleDataset;
  tf15m: CandleDataset;
  tf5m: CandleDataset;
  tf1m: CandleDataset;
  spotMid: number;
} {
  const c1H = makeBtcCandles({
    count: 220,
    tfSeconds: 3600,
    startPrice: bullish ? 76_000 : 102_000,
    step: bullish ? 65 : -65,
    mode: 'TREND',
    bullish,
  });
  const end1H = c1H[c1H.length - 1].close;

  const raw15m = makeBtcCandles({
    count: 140,
    tfSeconds: 900,
    startPrice: bullish ? end1H - 950 : end1H + 950,
    step: bullish ? 10 : -10,
    mode: 'STRUCTURE_15M',
    bullish,
  });
  const shift15m = end1H - raw15m[raw15m.length - 1].close;
  const c15m = raw15m.map((c) => ({
    ...c,
    open: Number((c.open + shift15m).toFixed(2)),
    high: Number((c.high + shift15m).toFixed(2)),
    low: Number((c.low + shift15m).toFixed(2)),
    close: Number((c.close + shift15m).toFixed(2)),
  }));

  const raw5m = makeBtcCandles({
    count: 160,
    tfSeconds: 300,
    startPrice: bullish ? end1H - 650 : end1H + 650,
    step: bullish ? 6 : -6,
    mode: 'SETUP_5M',
    bullish,
  });
  const shift5m = end1H - raw5m[raw5m.length - 1].close;
  const c5m = raw5m.map((c) => ({
    ...c,
    open: Number((c.open + shift5m).toFixed(2)),
    high: Number((c.high + shift5m).toFixed(2)),
    low: Number((c.low + shift5m).toFixed(2)),
    close: Number((c.close + shift5m).toFixed(2)),
  }));

  const raw1m = makeBtcCandles({
    count: 160,
    tfSeconds: 60,
    startPrice: bullish ? end1H - 350 : end1H + 350,
    step: bullish ? 3 : -3,
    mode: 'CONFIRM_1M',
    bullish,
  });
  const shift1m = end1H - raw1m[raw1m.length - 1].close;
  const c1m = raw1m.map((c) => ({
    ...c,
    open: Number((c.open + shift1m).toFixed(2)),
    high: Number((c.high + shift1m).toFixed(2)),
    low: Number((c.low + shift1m).toFixed(2)),
    close: Number((c.close + shift1m).toFixed(2)),
  }));

  return {
    tf1H: makeBtcDataset('1H', c1H),
    tf15m: makeBtcDataset('15m', c15m),
    tf5m: makeBtcDataset('5m', c5m),
    tf1m: makeBtcDataset('1m', c1m),
    spotMid: Number((end1H + (bullish ? 6 : -6)).toFixed(2)),
  };
}

test('sliceBtcClosedCandles drops unfinished live bar across timeframes', () => {
  const nowSec = SATURDAY_UTC_SEC + 25;
  const bars1m = [
    { time: SATURDAY_UTC_SEC - 120, open: 90000, high: 90040, low: 89980, close: 90020, volume: 12 },
    { time: SATURDAY_UTC_SEC - 60, open: 90020, high: 90060, low: 90000, close: 90050, volume: 14 },
    { time: SATURDAY_UTC_SEC, open: 90050, high: 90080, low: 90040, close: 90070, volume: 3 },
  ];
  const res = sliceBtcClosedCandles(bars1m, '1m', nowSec);
  assert.equal(res.droppedUnfinished, true);
  assert.equal(res.closed.length, 2);
  assert.equal(res.closed[res.closed.length - 1].time, SATURDAY_UTC_SEC - 60);
});

test('evaluateBtcStrictMultiTimeframeStrategy emits strict BUY on Saturday UTC (24/7 operation)', () => {
  const { tf1H, tf15m, tf5m, tf1m, spotMid } = makeAlignedBtcDatasets(true);
  const quote = makeBtcQuote(spotMid, SATURDAY_UTC_MS);

  const { evaluation, tradeLevels } = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: { tf1H, tf15m, tf5m, tf1m },
    quote,
    indicatorConfigs: createAutoPerfectIndicators(),
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });

  assert.equal(evaluation.feedIntegrity.valid, true, evaluation.blockers.join(' | '));
  assert.equal(evaluation.action, 'BUY', evaluation.blockers.join(' | '));
  assert.equal(evaluation.direction, 'BUY');
  assert.ok(evaluation.totalScore >= 82, `expected >= 82 score, got ${evaluation.totalScore}`);
  assert.equal(evaluation.all11Indicators.length, 11);
  assert.ok(tradeLevels);
  assert.equal(tradeLevels.takeProfit1, tradeLevels.takeProfit2);
  assert.ok(tradeLevels.stopLoss < tradeLevels.referencePrice);
  assert.ok(tradeLevels.takeProfit1 > tradeLevels.referencePrice);
  const rr =
    (tradeLevels.takeProfit1 - tradeLevels.referencePrice) /
    (tradeLevels.referencePrice - tradeLevels.stopLoss);
  assert.ok(rr >= 1.5, `expected R:R >= 1.5, got ${rr}`);
});

test('evaluateBtcStrictMultiTimeframeStrategy emits strict SELL on Saturday UTC (24/7 operation)', () => {
  const { tf1H, tf15m, tf5m, tf1m, spotMid } = makeAlignedBtcDatasets(false);
  const quote = makeBtcQuote(spotMid, SATURDAY_UTC_MS);

  const { evaluation, tradeLevels } = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: { tf1H, tf15m, tf5m, tf1m },
    quote,
    indicatorConfigs: createAutoPerfectIndicators(),
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });

  assert.equal(evaluation.feedIntegrity.valid, true, evaluation.blockers.join(' | '));
  assert.equal(evaluation.action, 'SELL', evaluation.blockers.join(' | '));
  assert.equal(evaluation.direction, 'SELL');
  assert.ok(evaluation.totalScore >= 82, `expected >= 82 score, got ${evaluation.totalScore}`);
  assert.ok(tradeLevels);
  assert.equal(tradeLevels.takeProfit1, tradeLevels.takeProfit2);
  assert.ok(tradeLevels.stopLoss > tradeLevels.referencePrice);
  assert.ok(tradeLevels.takeProfit1 < tradeLevels.referencePrice);
  const rr =
    (tradeLevels.referencePrice - tradeLevels.takeProfit1) /
    (tradeLevels.stopLoss - tradeLevels.referencePrice);
  assert.ok(rr >= 1.5, `expected R:R >= 1.5, got ${rr}`);
});

test('evaluateBtcStrictMultiTimeframeStrategy blocks low-ADX choppy BTC consolidation', () => {
  const tf1H = makeBtcDataset(
    '1H',
    makeBtcCandles({
      count: 220,
      tfSeconds: 3600,
      startPrice: 90_000,
      step: 0,
      mode: 'CHOP',
    })
  );
  const tf15m = makeBtcDataset(
    '15m',
    makeBtcCandles({
      count: 140,
      tfSeconds: 900,
      startPrice: 90_000,
      step: 0,
      mode: 'CHOP',
    })
  );
  const tf5m = makeBtcDataset(
    '5m',
    makeBtcCandles({
      count: 160,
      tfSeconds: 300,
      startPrice: 90_000,
      step: 0,
      mode: 'CHOP',
    })
  );
  const tf1m = makeBtcDataset(
    '1m',
    makeBtcCandles({
      count: 160,
      tfSeconds: 60,
      startPrice: 90_000,
      step: 0,
      mode: 'CHOP',
    })
  );

  const { evaluation, tradeLevels } = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: { tf1H, tf15m, tf5m, tf1m },
    quote: makeBtcQuote(90_000, SATURDAY_UTC_MS),
    indicatorConfigs: createAutoPerfectIndicators(),
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });

  assert.notEqual(evaluation.action, 'BUY');
  assert.notEqual(evaluation.action, 'SELL');
  assert.equal(evaluation.direction, 'NONE');
  assert.equal(tradeLevels, undefined);
});

test('evaluateBtcTickOutcome & evaluateBtcCandleOutcome resolve TP_HIT, SL_HIT, and AMBIGUOUS accurately', () => {
  const buyTp = evaluateBtcTickOutcome('BUY', 90_000, 89_500, 90_900, 90_920);
  assert.deepEqual(buyTp, { status: 'TP_HIT', closePrice: 90_920, pnlPoints: 920 });

  const buySl = evaluateBtcTickOutcome('BUY', 90_000, 89_500, 90_900, 89_480);
  assert.deepEqual(buySl, { status: 'SL_HIT', closePrice: 89_480, pnlPoints: -520 });

  const sellTp = evaluateBtcTickOutcome('SELL', 90_000, 90_500, 89_100, 89_090);
  assert.deepEqual(sellTp, { status: 'TP_HIT', closePrice: 89_090, pnlPoints: 910 });

  const sellSl = evaluateBtcTickOutcome('SELL', 90_000, 90_500, 89_100, 90_520);
  assert.deepEqual(sellSl, { status: 'SL_HIT', closePrice: 90_520, pnlPoints: -520 });

  assert.equal(evaluateBtcTickOutcome('BUY', 90_000, 89_500, 90_900, 90_100), null);

  const ambiguous = evaluateBtcCandleOutcome('BUY', 90_000, 89_500, 90_900, [
    { time: 1_760_191_020, open: 90_000, high: 90_950, low: 89_450, close: 90_100, volume: 10 },
  ]);
  assert.equal(ambiguous?.status, 'AMBIGUOUS');

  const candleWin = evaluateBtcCandleOutcome('SELL', 90_000, 90_500, 89_100, [
    { time: 1_760_191_020, open: 90_000, high: 90_200, low: 89_900, close: 89_950, volume: 10 },
    { time: 1_760_191_080, open: 89_950, high: 90_050, low: 89_050, close: 89_120, volume: 12 },
  ]);
  assert.deepEqual(candleWin, {
    status: 'TP_HIT',
    closePrice: 89_100,
    pnlPoints: 900,
    candleTime: 1_760_191_080,
  });
});

test('btcSureSignalsStore enforces 1-active lock and btcReportsStore persists atomically', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'leaders-btc-test-'));
  const sureFile = path.join(tmpDir, 'btc-sure.json');
  const reportsFile = path.join(tmpDir, 'btc-reports.json');
  setBtcSureSignalsStoreFile(sureFile);
  setBtcReportsStoreFile(reportsFile);

  try {
    const baseSignal: SureSignalEntry = {
      id: 'btc-sig-1',
      createdAt: new Date(SATURDAY_UTC_MS).toISOString(),
      direction: 'BUY',
      spotPrice: 90_000,
      confidencePct: 88,
      combinedScore: 0.88,
      setupScore: 88,
      scoreCategory: 'STRONG SIGNAL',
      adxValue: 26.5,
      timeframes: ['1m', '5m', '15m', '1H'],
      tradeLevels: {
        referencePrice: 90_000,
        atrValue: 180,
        referenceTimeframe: '5m',
        stopLoss: 89_500,
        takeProfit1: 90_900,
        takeProfit2: 90_900,
        riskPoints: 500,
        rewardRiskRatio1: '1 : 1.80',
        rewardRiskRatio2: '1 : 1.80',
        methodology: 'BTC Test',
      },
      riskRewardRatio: '1 : 1.80',
      summary: 'BTC BUY test signal',
      checks: [],
      status: 'ACTIVE',
    };

    const firstSave = await saveBtcSureSignal(baseSignal);
    assert.equal(firstSave.saved, true);

    const conflictSave = await saveBtcSureSignal({
      ...baseSignal,
      id: 'btc-sig-2',
      direction: 'SELL',
    });
    assert.equal(conflictSave.saved, false);
    assert.equal(conflictSave.activeConflict?.id, 'btc-sig-1');

    const updated = await updateBtcSureSignal('btc-sig-1', {
      status: 'TP_HIT',
      closedAt: new Date(SATURDAY_UTC_MS + 600_000).toISOString(),
      closePrice: 90_900,
      pnlPoints: 900,
      durationMs: 600_000,
    });
    assert.equal(updated?.status, 'TP_HIT');

    const list = await listBtcSureSignals();
    const stats = computeBtcSureHistoryStats(list);
    assert.equal(stats.totalSignals, 1);
    assert.equal(stats.tpHits, 1);
    assert.equal(stats.winRatePct, 100);
    assert.equal(stats.netPnlPoints, 900);

    const deleted = await deleteBtcSureSignalById('btc-sig-1');
    assert.equal(deleted, true);

    const mockReport: AnalysisReport = {
      id: 'btc-rep-1',
      createdAt: new Date(SATURDAY_UTC_MS).toISOString(),
      marketDataTimestamp: SATURDAY_UTC_MS,
      freshness: 'LIVE',
      spotPrice: 90_000,
      spotBid: 89_994,
      spotAsk: 90_006,
      spotSource: 'Coinbase Exchange BTC-USD Orderbook (BBO)',
      candleSource: 'Coinbase Exchange Spot BTC-USD',
      classification: 'BUY',
      combinedScore: 0.72,
      signalConfidence: {
        scorePct: 88,
        tier: 'HIGH',
        agreeingVotes: 9,
        opposingVotes: 0,
        neutralVotes: 2,
        totalVotes: 11,
        buyVotes: 9,
        sellVotes: 0,
        holdVotes: 2,
        alignedTimeframes: 4,
        totalTimeframes: 4,
        summary: '4/4 aligned',
      },
      selectedTimeframes: ['1m', '5m', '15m', '1H'],
      selectedIndicators: [],
      timeframeAnalyses: [],
      combinedMethodology: 'Strict 4-TF BTC/USD Engine',
      reasons: [],
      agreements: [],
      conflicts: [],
      supportLevels: [89_500],
      resistanceLevels: [90_900],
      shortVsLongComparison: 'Aligned BUY',
      uncertaintyExplanation: 'Clear',
    };
    await saveBtcReport(mockReport);
    const reports = await listBtcReports();
    assert.equal(reports.length, 1);
    assert.equal(reports[0].id, 'btc-rep-1');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('BTC UTC minute scan alignment helpers handle minute boundaries accurately', () => {
  const baseMinMs = Math.floor(SATURDAY_UTC_MS / 60_000) * 60_000;
  assert.equal(getNextBtcUtcMinuteScanMs(baseMinMs + 500), baseMinMs + 3_000);
  assert.equal(getNextBtcUtcMinuteScanMs(baseMinMs + 4_000), baseMinMs + 63_000);

  assert.equal(
    isBtcSureStatusStaleForMinute(
      { tradeLocked: false, lastScannedAt: new Date(baseMinMs - 56_000).toISOString() },
      baseMinMs + 5_000
    ),
    true
  );
  assert.equal(
    isBtcSureStatusStaleForMinute(
      { tradeLocked: true, lastScannedAt: new Date(baseMinMs - 500_000).toISOString() },
      baseMinMs + 5_000
    ),
    false
  );
});

test('fetchBtcCandles prioritizes live Kraken/Bitstamp 1m feeds and rejects 5m-stale candle feeds', async () => {
  __resetBtcMarketDataCachesForTest();
  const originalFetch = globalThis.fetch;
  const nowSec = Math.floor(Date.now() / 1000);
  const currentMinSec = Math.floor(nowSec / 60) * 60;

  const makeKrakenRows = (endSec: number) =>
    Array.from({ length: 40 }, (_, i) => {
      const t = endSec - (39 - i) * 60;
      const p = 46_000 + i * 2;
      return [t, String(p), String(p + 15), String(p - 15), String(p + 5), String(p), '12.5', 40];
    });

  const makeCoinbaseStaleRows = () =>
    Array.from({ length: 40 }, (_, i) => {
      const t = currentMinSec - 360 - (39 - i) * 60; // 6m stale
      const p = 46_000 + i * 2;
      return [t, p - 15, p + 15, p, p + 5, 10.5];
    });

  const makeBitstampLiveRows = () =>
    Array.from({ length: 40 }, (_, i) => {
      const t = currentMinSec - (39 - i) * 60;
      const p = 46_010 + i * 2;
      return {
        timestamp: String(t),
        open: String(p),
        high: String(p + 12),
        low: String(p - 12),
        close: String(p + 4),
        volume: '8.2',
      };
    });

  try {
    // Case 1: Kraken is stale (5m old) and Bitstamp is fresh -> skips stale Kraken, returns live Bitstamp
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.kraken.com')) {
        return new Response(
          JSON.stringify({ error: [], result: { XXBTZUSD: makeKrakenRows(currentMinSec - 360), last: 1 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('bitstamp.net')) {
        return new Response(
          JSON.stringify({ data: { ohlc: makeBitstampLiveRows() } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify(makeCoinbaseStaleRows()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const dsBitstamp = await fetchBtcCandles('1m');
    assert.equal(dsBitstamp.candleSource, 'Bitstamp Spot (BTC/USD)');
    assert.equal(dsBitstamp.freshness, 'LIVE');
    const integrity1 = validateBtcCandleSeriesIntegrity(dsBitstamp.candles, '1m', nowSec, 240);
    assert.equal(integrity1.valid, true, integrity1.staleReason ?? '');

    // Case 2: Fresh reset -> Kraken live should win on first request
    __resetBtcMarketDataCachesForTest();
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.kraken.com')) {
        return new Response(
          JSON.stringify({ error: [], result: { XXBTZUSD: makeKrakenRows(currentMinSec), last: 1 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    const dsKraken = await fetchBtcCandles('1m');
    assert.equal(dsKraken.candleSource, 'Kraken Spot (XBT/USD)');
    assert.equal(dsKraken.freshness, 'LIVE');
    const integrity2 = validateBtcCandleSeriesIntegrity(dsKraken.candles, '1m', nowSec, 240);
    assert.equal(integrity2.valid, true, integrity2.staleReason ?? '');
  } finally {
    globalThis.fetch = originalFetch;
    __resetBtcMarketDataCachesForTest();
  }
});

test('BTC news stability normalization scales quote spread and candles proportionally', () => {
  const quote = makeBtcQuote(70_000, SATURDAY_UTC_MS); // spread $12 => 0.0171% => $0.60 at $3500 scale
  const normQuote = normalizeQuoteForNewsStability(quote);
  assert.ok(normQuote);
  assert.equal(normQuote.spread, 0.6);

  const rawCandles: Candle[] = [
    { time: SATURDAY_UTC_SEC - 60, open: 70_000, high: 70_140, low: 69_930, close: 70_070, volume: 10 },
  ];
  const normCandles = normalizeCandlesForNewsStability(rawCandles, quote);
  assert.ok(normCandles && normCandles.length === 1);
  assert.equal(normCandles[0].open, 3500);
  assert.equal(normCandles[0].high, 3507);
  assert.equal(normCandles[0].low, 3496.5);
  assert.equal(normCandles[0].close, 3503.5);
});

test('btcSureSignalsStore enforces closed-signal immutability and excludes ACTIVE trades from completed stats', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'leaders-btc-immutable-'));
  const sureFile = path.join(tmpDir, 'btc-sure.json');
  setBtcSureSignalsStoreFile(sureFile);

  try {
    const activeSig: SureSignalEntry = {
      id: 'btc-active-1',
      createdAt: new Date(SATURDAY_UTC_MS).toISOString(),
      direction: 'BUY',
      spotPrice: 90_000,
      confidencePct: 88,
      combinedScore: 0.88,
      setupScore: 88,
      scoreCategory: 'STRONG SIGNAL',
      adxValue: 26,
      timeframes: ['1m', '5m', '15m', '1H'],
      tradeLevels: {
        referencePrice: 90_000,
        atrValue: 180,
        referenceTimeframe: '5m',
        stopLoss: 89_500,
        takeProfit1: 90_900,
        takeProfit2: 90_900,
        riskPoints: 500,
        rewardRiskRatio1: '1 : 1.80',
        rewardRiskRatio2: '1 : 1.80',
        methodology: 'BTC Test',
      },
      riskRewardRatio: '1 : 1.80',
      summary: 'BTC BUY test signal',
      checks: [],
      status: 'ACTIVE',
    };

    const closedSig: SureSignalEntry = {
      ...activeSig,
      id: 'btc-closed-1',
      createdAt: new Date(SATURDAY_UTC_MS - 3_600_000).toISOString(),
      status: 'TP_HIT',
      closedAt: new Date(SATURDAY_UTC_MS - 3_000_000).toISOString(),
      closePrice: 90_900,
      pnlPoints: 900,
      durationMs: 600_000,
    };

    await saveBtcSureSignal(closedSig);
    await saveBtcSureSignal(activeSig);

    // Attempt to overwrite already-closed TP_HIT signal -> must preserve TP_HIT immutably
    const overwriteAttempt = await updateBtcSureSignal('btc-closed-1', {
      status: 'SL_HIT',
      pnlPoints: -500,
    });
    assert.equal(overwriteAttempt?.status, 'TP_HIT');
    assert.equal(overwriteAttempt?.pnlPoints, 900);

    const list = await listBtcSureSignals();
    const stats = computeBtcSureHistoryStats(list);
    assert.equal(stats.activeSignals, 1);
    assert.equal(stats.totalSignals, 1); // excludes ACTIVE trade from Completed count
    assert.equal(stats.tpHits, 1);
    assert.equal(stats.winRatePct, 100);
    assert.equal(stats.avgDurationMs, 600_000);
    assert.equal(stats.netPnlPoints, 900);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('BTC SURE engine blocks 5M opposing rejection wicks and widens SL on adverse cross-exchange basis', () => {
  const sameExchange = makeAlignedBtcDatasets(true);
  const sameQuote = makeBtcQuote(sameExchange.spotMid, SATURDAY_UTC_MS);
  const resSame = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: sameExchange,
    quote: sameQuote,
    indicatorConfigs: createAutoPerfectIndicators(),
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.equal(resSame.evaluation.action, 'BUY');
  assert.ok(resSame.tradeLevels);
  assert.ok(resSame.tradeLevels.riskPoints >= sameQuote.mid * 0.0028);

  // Simulate Kraken 1m/5m OHLC priced $45 higher than Coinbase live quote (adverse BUY basis)
  const krakenShift = 45;
  const shiftBars = (bars: Candle[]) =>
    bars.map((b) => ({
      ...b,
      open: Number((b.open + krakenShift).toFixed(2)),
      high: Number((b.high + krakenShift).toFixed(2)),
      low: Number((b.low + krakenShift).toFixed(2)),
      close: Number((b.close + krakenShift).toFixed(2)),
    }));
  const krakenDs = (ds: CandleDataset): CandleDataset => ({
    ...ds,
    candleSource: 'Kraken Spot (XBT/USD)',
    candles: shiftBars(ds.candles),
  });
  const crossExchange = {
    tf1H: krakenDs(sameExchange.tf1H),
    tf15m: krakenDs(sameExchange.tf15m),
    tf5m: krakenDs(sameExchange.tf5m),
    tf1m: krakenDs(sameExchange.tf1m),
  };
  const resCross = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: crossExchange,
    quote: sameQuote,
    indicatorConfigs: createAutoPerfectIndicators(),
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.equal(resCross.evaluation.action, 'BUY', resCross.evaluation.blockers.join(' | '));
  assert.ok(resCross.tradeLevels);
  // Stop-loss should never sit tighter when OHLC exchange differs adversely from execution quote exchange
  assert.ok(resCross.tradeLevels.stopLoss <= resSame.tradeLevels.stopLoss);

  // Inject strong opposing upper rejection wick (>= 62% of bar range) on latest closed 5m bar -> must block SURE BUY
  const wicked5mBars = [...sameExchange.tf5m.candles];
  const last5m = wicked5mBars[wicked5mBars.length - 1];
  wicked5mBars[wicked5mBars.length - 1] = {
    ...last5m,
    high: Number((last5m.close + 260).toFixed(2)),
    low: Number((last5m.open - 5).toFixed(2)),
  };
  const resWick = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: {
      ...sameExchange,
      tf5m: makeBtcDataset('5m', wicked5mBars),
    },
    quote: sameQuote,
    indicatorConfigs: createAutoPerfectIndicators(),
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.notEqual(resWick.evaluation.action, 'BUY');
  assert.equal(resWick.evaluation.setup5M.setupComplete, false);
});

test('fetchLiveBtcUsdQuote rejects single-exchange outlier spike on fallback and checkAndCloseActiveBtcSignalAtPrice requires 2 consecutive ticks for SL_HIT', async () => {
  __resetBtcMarketDataCachesForTest();
  const originalFetch = globalThis.fetch;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'leaders-btc-sl-guard-'));
  const sureFile = path.join(tmpDir, 'btc-sure.json');
  setBtcSureSignalsStoreFile(sureFile);

  try {
    // 1. Seed fresh Coinbase quote at $90,000, then fail Coinbase while Kraken spikes +2% ($91,800) and Bitstamp stays $90,010
    let mode: 'coinbase_ok' | 'coinbase_down' = 'coinbase_ok';
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('coinbase.com')) {
        if (mode === 'coinbase_down') {
          return new Response('unavailable', { status: 503 });
        }
        return new Response(
          JSON.stringify({ bid: '89995', ask: '90005', price: '90000', time: new Date().toISOString() }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('api.kraken.com')) {
        return new Response(
          JSON.stringify({ error: [], result: { XXBTZUSD: { b: ['91790'], a: ['91810'], c: ['91800'], o: '90000' } } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ bid: '90005', ask: '90015', last: '90010', open: '90000', timestamp: String(Math.floor(Date.now() / 1000)) }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const first = await fetchLiveBtcUsdQuote({ bypassFreshCache: true });
    assert.equal(first.mid, 90_000);

    mode = 'coinbase_down';
    const second = await fetchLiveBtcUsdQuote({ bypassFreshCache: true });
    assert.equal(second.source, 'Bitstamp Spot (BTC/USD BBO)');
    assert.equal(second.mid, 90_010);

    // 2. Verify 2-tick live SL confirmation guard on active BTC SURE signal
    const createdMs = Date.parse('2026-11-19T09:00:00.000Z');
    await saveBtcSureSignal({
      id: 'btc-sl-guard-1',
      createdAt: new Date(createdMs).toISOString(),
      direction: 'BUY',
      spotPrice: 90_000,
      confidencePct: 88,
      combinedScore: 0.88,
      setupScore: 88,
      scoreCategory: 'STRONG SIGNAL',
      adxValue: 26,
      timeframes: ['1m', '5m', '15m', '1H'],
      tradeLevels: {
        referencePrice: 90_000,
        atrValue: 200,
        referenceTimeframe: '5m',
        stopLoss: 89_400,
        takeProfit1: 91_000,
        takeProfit2: 91_000,
        riskPoints: 600,
        rewardRiskRatio1: '1 : 1.67',
        rewardRiskRatio2: '1 : 1.67',
        methodology: 'BTC SL Guard Test',
      },
      riskRewardRatio: '1 : 1.67',
      summary: 'BTC BUY guard test',
      checks: [],
      status: 'ACTIVE',
    });

    // Single isolated SL tick must NOT immediately kill trade
    const firstBreach = await checkAndCloseActiveBtcSignalAtPrice(89_380, createdMs + 10_000);
    assert.equal(firstBreach, false);

    // Rebounding back inside SL clears pending confirmation
    const recoveredTick = await checkAndCloseActiveBtcSignalAtPrice(89_450, createdMs + 12_000);
    assert.equal(recoveredTick, false);

    // Two consecutive SL ticks confirm SL_HIT cleanly
    assert.equal(await checkAndCloseActiveBtcSignalAtPrice(89_390, createdMs + 14_000), false);
    assert.equal(await checkAndCloseActiveBtcSignalAtPrice(89_385, createdMs + 16_000), true);

    const history = await listBtcSureSignals();
    assert.equal(history[0].status, 'SL_HIT');
  } finally {
    globalThis.fetch = originalFetch;
    __resetBtcMarketDataCachesForTest();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('BTC SURE blocks 5M low-ADX chop, 1H impulse climax candles, and overhead opposing 5M supply zones', () => {
  const indicators = createAutoPerfectIndicators();

  // 1. 1H impulse climax candle (>= 1.15x ATR1H body) blocked by Gate 6
  const climaxBase = makeAlignedBtcDatasets(true);
  const c1HClimax = climaxBase.tf1H.candles.map((c, idx, arr) => {
    if (idx !== arr.length - 1) return c;
    return {
      ...c,
      open: Number((c.close - 520).toFixed(2)),
      low: Number((c.close - 540).toFixed(2)),
      high: Number((c.close + 40).toFixed(2)),
    };
  });
  const resClimax = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: { ...climaxBase, tf1H: makeBtcDataset('1H', c1HClimax) },
    quote: makeBtcQuote(climaxBase.spotMid),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.notEqual(resClimax.evaluation.action, 'BUY');
  assert.ok(resClimax.evaluation.mandatoryGates[5].detail.includes('climax'));

  // 2. Overhead opposing 5M supply zone (< 0.55R ahead) blocked by Gate 7
  const zoneBase = makeAlignedBtcDatasets(true);
  const c5mZone = zoneBase.tf5m.candles.map((c) => ({ ...c }));
  const zIdx = c5mZone.length - 12;
  c5mZone[zIdx] = {
    ...c5mZone[zIdx],
    open: Number((zoneBase.spotMid + 65).toFixed(2)),
    close: Number((zoneBase.spotMid + 135).toFixed(2)),
    high: Number((zoneBase.spotMid + 145).toFixed(2)),
    low: Number((zoneBase.spotMid + 55).toFixed(2)),
  };
  c5mZone[zIdx + 1] = {
    ...c5mZone[zIdx + 1],
    open: Number((zoneBase.spotMid + 135).toFixed(2)),
    close: Number((zoneBase.spotMid - 120).toFixed(2)),
    high: Number((zoneBase.spotMid + 140).toFixed(2)),
    low: Number((zoneBase.spotMid - 130).toFixed(2)),
  };
  const resZone = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: { ...zoneBase, tf5m: makeBtcDataset('5m', c5mZone) },
    quote: makeBtcQuote(zoneBase.spotMid),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.notEqual(resZone.evaluation.action, 'BUY');
  assert.equal(resZone.tradeLevels, undefined);

  // 3. Dead 5M ADX chop (< 18) blocked by Gate 4
  const chopBase = makeAlignedBtcDatasets(true);
  const c5mChop = chopBase.tf5m.candles.map((c, idx, arr) => {
    if (idx < arr.length - 65) return c;
    const even = idx % 2 === 0;
    const alt = even ? 32 : -32;
    const base = chopBase.spotMid - 15;
    const close = Number((base + (idx === arr.length - 1 ? 12 : alt)).toFixed(2));
    return {
      ...c,
      open: Number((base - alt * 0.5).toFixed(2)),
      close,
      high: Number((base + (even ? 68 : 42)).toFixed(2)),
      low: Number((base - (even ? 42 : 68)).toFixed(2)),
    };
  });
  const resChop = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: { ...chopBase, tf5m: makeBtcDataset('5m', c5mChop) },
    quote: makeBtcQuote(chopBase.spotMid),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.notEqual(resChop.evaluation.action, 'BUY');
  assert.equal(resChop.evaluation.setup5M.setupComplete, false);
});

test('BTC SURE ignores mitigated 5M supply zones once a subsequent closed bar breaks above the zone', () => {
  const indicators = createAutoPerfectIndicators();
  const base = makeAlignedBtcDatasets(true);
  const c5m = base.tf5m.candles.map((c) => ({ ...c }));
  const zIdx = c5m.length - 14;
  c5m[zIdx] = {
    ...c5m[zIdx],
    open: Number((base.spotMid - 40).toFixed(2)),
    close: Number((base.spotMid + 10).toFixed(2)),
    high: Number((base.spotMid + 20).toFixed(2)),
    low: Number((base.spotMid - 50).toFixed(2)),
  };
  c5m[zIdx + 1] = {
    ...c5m[zIdx + 1],
    open: Number((base.spotMid + 10).toFixed(2)),
    close: Number((base.spotMid - 180).toFixed(2)),
    high: Number((base.spotMid + 15).toFixed(2)),
    low: Number((base.spotMid - 190).toFixed(2)),
  };
  // Subsequent closed 5m candle closes decisively above zone upper bound (+20), mitigating it
  c5m[zIdx + 2] = {
    ...c5m[zIdx + 2],
    open: Number((base.spotMid - 170).toFixed(2)),
    close: Number((base.spotMid + 45).toFixed(2)),
    high: Number((base.spotMid + 55).toFixed(2)),
    low: Number((base.spotMid - 175).toFixed(2)),
  };

  const res = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: { ...base, tf5m: makeBtcDataset('5m', c5m) },
    quote: makeBtcQuote(base.spotMid),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });

  assert.equal(res.evaluation.setup5M.supplyZone, null);
  assert.equal(res.evaluation.action, 'BUY');
  assert.ok(res.tradeLevels != null);
});

test('BTC SURE unlocks Gate 2 on strong DI>=10 + EMA/Supertrend breakout despite lagging SMA20/50, and rejects 15M MACD deceleration & RSI>75', () => {
  const indicators = createAutoPerfectIndicators();
  const base = makeAlignedBtcDatasets(true);

  // 1. 1H breakout with DI spread >= 10, EMA 9>21>=50, Supertrend=+1, ADX in [12.0, 14.5) while SMA20 < SMA50
  const raw1H = base.tf1H.candles;
  const lag1H: Candle[] = [];
  let price = 90_000;
  for (let i = 0; i < raw1H.length; i++) {
    const t = raw1H[i].time;
    const baseLevel = i < 194 ? 90_000 : i < 213 ? 89_740 : price + 70;
    const close = Number((i < 213 ? baseLevel + Math.sin(i * 1.4) * 140 : baseLevel).toFixed(2));
    const open = price;
    const wick = i < 213 ? 70 : 20;
    lag1H.push({
      time: t,
      open,
      high: Number((Math.max(open, close) + wick).toFixed(2)),
      low: Number((Math.min(open, close) - wick).toFixed(2)),
      close,
      volume: 45,
    });
    price = close;
  }
  const endLag = lag1H[lag1H.length - 1].close;
  const shiftFromBase = endLag - base.tf1H.candles[base.tf1H.candles.length - 1].close;
  const shiftBars = (arr: Candle[]) =>
    arr.map((c) => ({
      ...c,
      open: Number((c.open + shiftFromBase).toFixed(2)),
      high: Number((c.high + shiftFromBase).toFixed(2)),
      low: Number((c.low + shiftFromBase).toFixed(2)),
      close: Number((c.close + shiftFromBase).toFixed(2)),
    }));
  const lagRes = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: {
      tf1H: makeBtcDataset('1H', lag1H),
      tf15m: makeBtcDataset('15m', shiftBars(base.tf15m.candles)),
      tf5m: makeBtcDataset('5m', shiftBars(base.tf5m.candles)),
      tf1m: makeBtcDataset('1m', shiftBars(base.tf1m.candles)),
    },
    quote: makeBtcQuote(Number((base.spotMid + shiftFromBase).toFixed(2)), SATURDAY_UTC_MS),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.ok(
    (lagRes.evaluation.trend1H.adxValue ?? 0) >= 12.0 && (lagRes.evaluation.trend1H.adxValue ?? 99) < 14.5,
    `Expected ADX in [12.0, 14.5), got ${lagRes.evaluation.trend1H.adxValue}`
  );
  assert.equal(lagRes.evaluation.trend1H.smaAlignment, 'Mixed/Flat');
  assert.equal(lagRes.evaluation.trend1H.bias, 'BULLISH');
  assert.equal(lagRes.evaluation.mandatoryGates[1].passed, true);

  // 2. Overheated 15M RSI (> 75) must be blocked by SURE Gate 6
  const rsiOverBase = makeAlignedBtcDatasets(true);
  const c15mHot = rsiOverBase.tf15m.candles.map((c, idx, arr) => {
    if (idx < arr.length - 5) return c;
    const prev = idx === arr.length - 5 ? arr[idx - 1].close : arr[idx - 1].close + (idx - (arr.length - 5)) * 180;
    const close = Number((prev + 180).toFixed(2));
    return { ...c, open: prev, high: close + 20, low: prev - 15, close };
  });
  const resRsiHot = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: { ...rsiOverBase, tf15m: makeBtcDataset('15m', c15mHot) },
    quote: makeBtcQuote(rsiOverBase.spotMid, SATURDAY_UTC_MS),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.ok((resRsiHot.evaluation.structure15M.rsiValue ?? 0) > 75);
  assert.notEqual(resRsiHot.evaluation.action, 'BUY');
  assert.equal(resRsiHot.evaluation.mandatoryGates[5].passed, false);

  // 3. Negative 15M MACD histogram (< 0 on BULLISH even if rising) must be blocked by SURE Gate 6
  const macdBase = makeAlignedBtcDatasets(true);
  const c15mNegMacd = macdBase.tf15m.candles.map((c, idx, arr) => {
    if (idx < arr.length - 14) return c;
    if (idx < arr.length - 2) {
      const drop = (idx - (arr.length - 15)) * 95;
      const close = Number((c.close - drop).toFixed(2));
      return { ...c, open: close + 20, high: close + 35, low: close - 20, close };
    }
    const prevClose = arr[arr.length - 3].close - 12 * 95;
    const close = Number((prevClose + (idx === arr.length - 2 ? 120 : 250)).toFixed(2));
    return { ...c, open: prevClose, high: close + 25, low: prevClose - 15, close };
  });
  const resNegMacd = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: { ...macdBase, tf15m: makeBtcDataset('15m', c15mNegMacd) },
    quote: makeBtcQuote(macdBase.spotMid, SATURDAY_UTC_MS),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.ok((resNegMacd.evaluation.structure15M.macdHist ?? 1) <= 0);
  assert.notEqual(resNegMacd.evaluation.action, 'BUY');
  assert.equal(resNegMacd.evaluation.mandatoryGates[5].passed, false);
});

test('BTC SURE blocks 15M Bollinger extreme (%B < 0.08 SELL) while allowing moderate 5M pullback wicks (< 0.85xATR)', () => {
  const indicators = createAutoPerfectIndicators();

  // 1. 15M extreme lower-band breakdown (%B < 0.08) must be blocked on SURE SELL
  const sellBase = makeAlignedBtcDatasets(false);
  const c15mOverextended = sellBase.tf15m.candles.map((c, idx, arr) => {
    if (idx < arr.length - 4) return c;
    const prevClose = idx === arr.length - 4 ? arr[idx - 1].close : arr[idx - 1].close - (idx - (arr.length - 4)) * 180;
    const close = Number((prevClose - 180).toFixed(2));
    return { ...c, open: prevClose, high: prevClose + 10, low: close - 15, close };
  });
  const resBbExt = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: { ...sellBase, tf15m: makeBtcDataset('15m', c15mOverextended) },
    quote: makeBtcQuote(sellBase.spotMid),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.notEqual(resBbExt.evaluation.action, 'SELL');
  assert.equal(resBbExt.evaluation.mandatoryGates[5].passed, false);
  assert.ok(resBbExt.evaluation.mandatoryGates[5].detail.includes('Bollinger'));

  // 2. Moderate-range 5M bar (< 0.85x ATR) with 65% wick must NOT trigger false 5M wick rejection block
  const buyBase = makeAlignedBtcDatasets(true);
  const c5mModWick = [...buyBase.tf5m.candles];
  const last5 = c5mModWick[c5mModWick.length - 1];
  const bodyTop = Math.max(last5.open, last5.close);
  const bodyBot = Math.min(last5.open, last5.close);
  // Construct small-range bar (below 0.85x ATR) with ~66% upper wick (below 82% pinbar floor)
  c5mModWick[c5mModWick.length - 1] = {
    ...last5,
    high: Number((bodyTop + (bodyTop - bodyBot) * 1.9).toFixed(2)),
    low: Number((bodyBot - 1).toFixed(2)),
  };
  const resModWick = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: { ...buyBase, tf5m: makeBtcDataset('5m', c5mModWick) },
    quote: makeBtcQuote(buyBase.spotMid),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.equal(resModWick.evaluation.action, 'BUY', resModWick.evaluation.blockers.join(' | '));
});

test('BTC SURE enforces >=0.62% SL floor, discovers support up to 0.85% on low 5M ATR, and blocks dead <0.45x 5M volume', () => {
  const indicators = createAutoPerfectIndicators();

  // 1. Aligned BTC 5M dataset (5M ATR ~0.10%, where old 0.38% floor / 3.4*ATR would allow ~$320 SL)
  //    must now enforce >= 0.62% SL distance floor so quiet sweeps don't stop out valid entries.
  const base = makeAlignedBtcDatasets(true);
  const spot = base.spotMid;
  const resSlFloor = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: base,
    quote: makeBtcQuote(spot),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.equal(resSlFloor.evaluation.action, 'BUY', resSlFloor.evaluation.blockers.join(' | '));
  assert.ok(resSlFloor.tradeLevels != null);
  assert.ok(
    (resSlFloor.evaluation.setup5M.atrValue ?? 9999) < spot * 0.002,
    `Expected low 5M ATR (<0.2% of spot), got ${resSlFloor.evaluation.setup5M.atrValue}`
  );
  assert.ok(
    resSlFloor.tradeLevels.riskPoints >= Number((spot * 0.0062).toFixed(2)) - 0.05,
    `Expected riskPoints >= 0.62% (${(spot * 0.0062).toFixed(2)}), got ${resSlFloor.tradeLevels.riskPoints}`
  );

  // 2. Dead 5M volume (< 0.45x 20-bar average) must block SURE entry even if 1M bar prints >= 0.55x volume
  const deadVolBase = makeAlignedBtcDatasets(true);
  const c5mDeadVol = deadVolBase.tf5m.candles.map((c, idx, arr) =>
    idx === arr.length - 1 ? { ...c, volume: 4 } : { ...c, volume: 80 }
  );
  const resDeadVol = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: { ...deadVolBase, tf5m: makeBtcDataset('5m', c5mDeadVol) },
    quote: makeBtcQuote(deadVolBase.spotMid),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.notEqual(resDeadVol.evaluation.action, 'BUY');
  assert.equal(resDeadVol.evaluation.mandatoryGates[4].passed, false);
});



