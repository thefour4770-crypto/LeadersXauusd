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
    let delta =
      mode === 'TREND' && tfSeconds >= 3600
        ? i % 2 === 1
          ? step * 5.0
          : -step * 3.0
        : step + wave * 0.35;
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

test('fetchBtcCandles prioritizes live Coinbase 1m feed with Kraken/Bitstamp fallback and rejects 5m-stale candle feeds', async () => {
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

  const makeCoinbaseRows = (endSec: number) =>
    Array.from({ length: 40 }, (_, i) => {
      const t = endSec - (39 - i) * 60;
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
    // Case 1: Coinbase & Kraken are stale (6m old) while Bitstamp is fresh -> skips stale feeds, returns live Bitstamp
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('coinbase.com')) {
        return new Response(JSON.stringify(makeCoinbaseRows(currentMinSec - 360)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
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
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    const dsBitstamp = await fetchBtcCandles('1m');
    assert.equal(dsBitstamp.candleSource, 'Bitstamp Spot (BTC/USD)');
    assert.equal(dsBitstamp.freshness, 'LIVE');
    const integrity1 = validateBtcCandleSeriesIntegrity(dsBitstamp.candles, '1m', nowSec, 240);
    assert.equal(integrity1.valid, true, integrity1.staleReason ?? '');

    // Case 2: Fresh reset -> Coinbase live wins on first request (aligned with Coinbase Spot BBO)
    __resetBtcMarketDataCachesForTest();
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('coinbase.com')) {
        return new Response(JSON.stringify(makeCoinbaseRows(currentMinSec)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    const dsCoinbase = await fetchBtcCandles('1m');
    assert.equal(dsCoinbase.candleSource, 'Coinbase Exchange Spot (BTC-USD)');
    assert.equal(dsCoinbase.freshness, 'LIVE');
    const integrity2 = validateBtcCandleSeriesIntegrity(dsCoinbase.candles, '1m', nowSec, 240);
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
      open: Number((c.close - 950).toFixed(2)),
      low: Number((c.close - 980).toFixed(2)),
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

test('BTC SURE enforces >=0.32% SL floor, discovers support up to 0.85% on low 5M ATR, and blocks dead <0.45x 5M volume', () => {
  const indicators = createAutoPerfectIndicators();

  // 1. Aligned BTC 5M dataset (5M ATR ~0.10%) enforces >= 0.32% SL distance floor so quiet sweeps don't stop out valid entries.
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
    resSlFloor.tradeLevels.riskPoints >= Number((spot * 0.0055).toFixed(2)) - 0.05,
    `Expected riskPoints >= 0.55% (${(spot * 0.0055).toFixed(2)}), got ${resSlFloor.tradeLevels.riskPoints}`
  );

  // 2. Dead 5M volume (< 0.45x 20-bar average) blocks SURE entry when 1M bar has modest <1.1x volume,
  //    while a genuine >= 1.1x 1M volume surge passes Gate 5 even if prior closed 5M volume lagged.
  const deadVolBase = makeAlignedBtcDatasets(true);
  const c5mDeadVol = deadVolBase.tf5m.candles.map((c, idx, arr) =>
    idx === arr.length - 1 ? { ...c, volume: 4 } : { ...c, volume: 80 }
  );
  const c1mModestVol = deadVolBase.tf1m.candles.map((c, idx, arr) =>
    idx === arr.length - 1 ? { ...c, volume: 30 } : { ...c, volume: 40 }
  );
  const resDeadVol = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: {
      ...deadVolBase,
      tf5m: makeBtcDataset('5m', c5mDeadVol),
      tf1m: makeBtcDataset('1m', c1mModestVol),
    },
    quote: makeBtcQuote(deadVolBase.spotMid),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.notEqual(resDeadVol.evaluation.action, 'BUY');
  assert.equal(resDeadVol.evaluation.mandatoryGates[4].passed, false);

  const resSurge1m = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: {
      ...deadVolBase,
      tf5m: makeBtcDataset('5m', c5mDeadVol),
    },
    quote: makeBtcQuote(deadVolBase.spotMid),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.equal(resSurge1m.evaluation.mandatoryGates[4].passed, true);

  // 3. Full 1H MA + Supertrend alignment with fresh +DI > -DI crossover (0 < spread <= 1.5) unlocks Gate 2
  const diCrossBase = makeAlignedBtcDatasets(true);
  const c1HCross = diCrossBase.tf1H.candles.map((c, idx, arr) => {
    if (idx < arr.length - 18 || idx >= arr.length - 6) return c;
    // Brief mid-window pullback cools +DI/-DI spread to ~0.2-1.2 before resuming above EMA/SMA/Supertrend
    const dip = (idx - (arr.length - 19)) * 75;
    const close = Number((c.close - dip).toFixed(2));
    return { ...c, open: Number((close + 40).toFixed(2)), high: Number((close + 60).toFixed(2)), low: Number((close - 80).toFixed(2)), close };
  });
  const resDiCross = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: { ...diCrossBase, tf1H: makeBtcDataset('1H', c1HCross) },
    quote: makeBtcQuote(diCrossBase.spotMid),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.equal(resDiCross.evaluation.trend1H.bias, 'BULLISH');
  assert.equal(resDiCross.evaluation.mandatoryGates[1].passed, true);
});

test('BTC SURE supports 15M-led intraday entries when 1H EMA9/21 aligns, blocks when 1H opposes, and accepts 15M EMA flow fallback', () => {
  const indicators = createAutoPerfectIndicators();
  const base = makeAlignedBtcDatasets(true);
  const shiftBars = (arr: Candle[], delta: number) =>
    arr.map((c) => ({
      ...c,
      open: Number((c.open + delta).toFixed(2)),
      high: Number((c.high + delta).toFixed(2)),
      low: Number((c.low + delta).toFixed(2)),
      close: Number((c.close + delta).toFixed(2)),
    }));

  // 1. 1H is NEUTRAL (flat ADX < 18, price below EMA50) while fast 1H EMA (price > EMA9 > EMA21) supports BULLISH,
  //    and 15M prints strong bullish trend + ADX >= 22 -> unlocks 15M-led SURE BUY with >= 0.45% SL and >= 1.5R TP.
  const c1HLead: Candle[] = base.tf1H.candles.map((c, idx, arr) => {
    const t = c.time;
    const basePx = 90_000;
    let close = basePx;
    if (idx < arr.length - 40) {
      close = basePx + 2_200; // keeps EMA50/SMA50 above current price so full bullCluster1H stays false
    } else if (idx < arr.length - 12) {
      close = basePx - 350 + (idx % 2 === 0 ? 45 : -45);
    } else {
      const stepIdx = idx - (arr.length - 12);
      close = basePx - 280 + stepIdx * 28;
    }
    const open = Number((close - 18).toFixed(2));
    return {
      time: t,
      open,
      high: Number((Math.max(open, close) + 35).toFixed(2)),
      low: Number((Math.min(open, close) - 35).toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: 42,
    };
  });
  const end1HLead = c1HLead[c1HLead.length - 1].close;
  const delta15mLead = end1HLead - base.tf15m.candles[base.tf15m.candles.length - 1].close;
  const c15mStrong = shiftBars(base.tf15m.candles, delta15mLead).map((c, idx, arr) => {
    if (idx < arr.length - 22) return c;
    const steps = idx - (arr.length - 23);
    const boost = steps * 2.4;
    const close = Number((c.close + boost).toFixed(2));
    const open = Number((c.open + boost - 3).toFixed(2));
    return {
      ...c,
      open,
      close,
      high: Number((Math.max(open, close) + 28).toFixed(2)),
      low: Number((Math.min(open, close) - 18).toFixed(2)),
    };
  });
  const spotLead = c15mStrong[c15mStrong.length - 1].close;
  const delta5mLead = spotLead - base.tf5m.candles[base.tf5m.candles.length - 1].close;
  const delta1mLead = spotLead - base.tf1m.candles[base.tf1m.candles.length - 1].close;

  const res15mLed = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: {
      tf1H: makeBtcDataset('1H', c1HLead),
      tf15m: makeBtcDataset('15m', c15mStrong),
      tf5m: makeBtcDataset('5m', shiftBars(base.tf5m.candles, delta5mLead)),
      tf1m: makeBtcDataset('1m', shiftBars(base.tf1m.candles, delta1mLead)),
    },
    quote: makeBtcQuote(Number((spotLead + 4).toFixed(2)), SATURDAY_UTC_MS),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.equal(res15mLed.evaluation.trend1H.bias, 'NEUTRAL');
  assert.equal(res15mLed.evaluation.overallDirection, 'BULLISH');
  assert.equal(res15mLed.evaluation.action, 'BUY', res15mLed.evaluation.blockers.join(' | '));
  assert.ok(res15mLed.tradeLevels != null);
  assert.ok(
    res15mLed.tradeLevels.riskPoints >= Number((spotLead * 0.0045).toFixed(2)) - 0.05,
    `Expected >= 0.45% SL, got ${res15mLed.tradeLevels.riskPoints}`
  );
  const rr15m =
    (res15mLed.tradeLevels.takeProfit1 - res15mLed.tradeLevels.referencePrice) /
    res15mLed.tradeLevels.riskPoints;
  assert.ok(rr15m >= 1.5, `Expected R:R >= 1.5, got ${rr15m}`);

  // 2. When 1H is NEUTRAL with opposing fast EMA (price < EMA9 < EMA21), 15M-led BUY must stay blocked.
  const c1HOpposing = base.tf1H.candles.map((c, idx, arr) => {
    const t = c.time;
    const basePx = 90_000;
    let close = basePx;
    if (idx < arr.length - 40) {
      close = basePx - 1_500;
    } else if (idx < arr.length - 5) {
      close = basePx + (idx % 2 === 0 ? 30 : -30);
    } else {
      close = basePx - (idx - (arr.length - 6)) * 24;
    }
    const open = Number((close + 12).toFixed(2));
    return {
      time: t,
      open,
      high: Number((Math.max(open, close) + 28).toFixed(2)),
      low: Number((Math.min(open, close) - 28).toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: 42,
    };
  });
  const end1HOpp = c1HOpposing[c1HOpposing.length - 1].close;
  const delta15Opp = end1HOpp - c15mStrong[c15mStrong.length - 1].close;
  const c15mOppAligned = shiftBars(c15mStrong, delta15Opp);
  const spotOpp = c15mOppAligned[c15mOppAligned.length - 1].close;
  const resOpp = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: {
      tf1H: makeBtcDataset('1H', c1HOpposing),
      tf15m: makeBtcDataset('15m', c15mOppAligned),
      tf5m: makeBtcDataset('5m', shiftBars(base.tf5m.candles, spotOpp - base.tf5m.candles[base.tf5m.candles.length - 1].close)),
      tf1m: makeBtcDataset('1m', shiftBars(base.tf1m.candles, spotOpp - base.tf1m.candles[base.tf1m.candles.length - 1].close)),
    },
    quote: makeBtcQuote(Number((spotOpp + 4).toFixed(2)), SATURDAY_UTC_MS),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.notEqual(resOpp.evaluation.action, 'BUY');
  assert.equal(resOpp.evaluation.mandatoryGates[1].passed, false);

  // 3. When 1H is BULLISH and 15M swing structure is NEUTRAL while 15M EMA9>21>=50 + ST=+1 + ADX>=20 align,
  //    structure15M.agreesWith1H passes via EMA/Supertrend flow fallback.
  const c15mNeutralStruct = base.tf15m.candles.map((c) => ({ ...c }));
  const n = c15mNeutralStruct.length;
  const lastPrice = c15mNeutralStruct[n - 1].close;
  const setBar = (idx: number, open: number, close: number, high: number, low: number) => {
    const hi = Number(Math.max(open, close, high).toFixed(2));
    const lo = Number(Math.min(open, close, low).toFixed(2));
    c15mNeutralStruct[idx] = {
      ...c15mNeutralStruct[idx],
      open: Number(open.toFixed(2)),
      close: Number(close.toFixed(2)),
      high: hi,
      low: lo,
    };
  };
  // Fill n-16..n-1 explicitly so detectSwings finds exact descending highs (+130 -> +95) and descending lows (-75 -> -95)
  // while keeping posInSwingRange ~= 0.50, EMA9>21>=50, ST=+1, ADX>=20, and no recent bull reversal CHoCH.
  for (let i = n - 16; i <= n - 1; i++) {
    setBar(i, lastPrice - 15, lastPrice - 10, lastPrice + 12, lastPrice - 25);
  }
  setBar(n - 13, lastPrice - 15, lastPrice - 10, lastPrice + 130, lastPrice - 25);
  setBar(n - 10, lastPrice - 25, lastPrice - 30, lastPrice + 5, lastPrice - 75);
  setBar(n - 7, lastPrice - 15, lastPrice - 10, lastPrice + 95, lastPrice - 25);
  setBar(n - 4, lastPrice - 25, lastPrice - 30, lastPrice + 5, lastPrice - 95);
  setBar(n - 3, lastPrice - 25, lastPrice - 18, lastPrice - 5, lastPrice - 35);
  setBar(n - 2, lastPrice - 18, lastPrice - 10, lastPrice + 8, lastPrice - 25);
  setBar(n - 1, lastPrice - 10, lastPrice, lastPrice + 6, lastPrice - 15);
  const resNeutralFlow = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: {
      ...base,
      tf15m: makeBtcDataset('15m', c15mNeutralStruct),
    },
    quote: makeBtcQuote(base.spotMid, SATURDAY_UTC_MS),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.equal(resNeutralFlow.evaluation.trend1H.bias, 'BULLISH', resNeutralFlow.evaluation.blockers.join(' | '));
  assert.equal(resNeutralFlow.evaluation.structure15M.direction, 'NEUTRAL');
  assert.equal(resNeutralFlow.evaluation.structure15M.agreesWith1H, true);
  assert.equal(resNeutralFlow.evaluation.mandatoryGates[2].passed, true);
});

test('BTC SURE enforces 2.2x ATR 1H climax protection and allows >=0.65x 5M volume continuation setups', () => {
  const indicators = createAutoPerfectIndicators();
  const base = makeAlignedBtcDatasets(true);

  // 1. Clean 5M continuation with >= 0.65x average 5M volume (and >= 0.55x 1M volume) passes Gate 5 & Gate 6
  const c5mModestVol = base.tf5m.candles.map((c, idx, arr) =>
    idx === arr.length - 1 ? { ...c, volume: 68 } : { ...c, volume: 100 }
  );
  const c1mModestVol = base.tf1m.candles.map((c, idx, arr) =>
    idx === arr.length - 1 ? { ...c, volume: 58 } : { ...c, volume: 100 }
  );
  const resCont = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: {
      ...base,
      tf5m: makeBtcDataset('5m', c5mModestVol),
      tf1m: makeBtcDataset('1m', c1mModestVol),
    },
    quote: makeBtcQuote(base.spotMid),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.equal(resCont.evaluation.action, 'BUY', resCont.evaluation.blockers.join(' | '));
  assert.equal(resCont.evaluation.mandatoryGates[4].passed, true);
  assert.equal(resCont.evaluation.mandatoryGates[5].passed, true);

  // 2. 1H climax stretch (> 2.2x ATR from 1H EMA21) blocks SURE chase while feed stays synchronized
  const c1HClimax = base.tf1H.candles.map((c, idx, arr) => {
    if (idx < arr.length - 4) {
      const p = Number((base.spotMid - 460 + (idx % 2 === 0 ? 12 : -12)).toFixed(2));
      return { ...c, open: p - 8, close: p, high: p + 18, low: p - 18 };
    }
    const step = (idx - (arr.length - 5)) * 115;
    const close = Number((base.spotMid - 460 + step).toFixed(2));
    return { ...c, open: Number((close - 95).toFixed(2)), high: Number((close + 15).toFixed(2)), low: Number((close - 105).toFixed(2)), close };
  });
  const climaxSpot = c1HClimax[c1HClimax.length - 1].close;
  const shiftToClimax = (arr: Candle[]) => {
    const d = climaxSpot - arr[arr.length - 1].close;
    return arr.map((c) => ({
      ...c,
      open: Number((c.open + d).toFixed(2)),
      high: Number((c.high + d).toFixed(2)),
      low: Number((c.low + d).toFixed(2)),
      close: Number((c.close + d).toFixed(2)),
    }));
  };
  const resClimax = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: {
      tf1H: makeBtcDataset('1H', c1HClimax),
      tf15m: makeBtcDataset('15m', shiftToClimax(base.tf15m.candles)),
      tf5m: makeBtcDataset('5m', shiftToClimax(base.tf5m.candles)),
      tf1m: makeBtcDataset('1m', shiftToClimax(base.tf1m.candles)),
    },
    quote: makeBtcQuote(climaxSpot),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.notEqual(resClimax.evaluation.action, 'BUY');
  assert.ok(resClimax.evaluation.mandatoryGates.length >= 6, resClimax.evaluation.blockers.join(' | '));
  assert.equal(resClimax.evaluation.mandatoryGates[5].passed, false);
  assert.ok(resClimax.evaluation.mandatoryGates[5].detail.includes('climax exhaustion'));
});

test('BTC SURE enforces London & NY active sessions (07:00-20:00 UTC) and blocks bare 5M Supertrend-only entries without sweep/retest/EMA continuation', () => {
  const indicators = createAutoPerfectIndicators();

  // 1. Sleep-hour off-session timestamp (21:30 UTC Saturday = 03:00 AM IST) blocks fresh BTC SURE entry cleanly
  const sleepSec = Math.floor(Date.UTC(2025, 9, 11, 21, 30, 0) / 1000);
  const sleepMs = sleepSec * 1000;
  const makeSleepCandles = (tfSeconds: number, startPrice: number, step: number, mode: 'TREND' | 'STRUCTURE_15M' | 'SETUP_5M' | 'CONFIRM_1M') =>
    makeBtcCandles({ count: 220, tfSeconds, startPrice, step, endSec: sleepSec - tfSeconds, mode, bullish: true });
  const c1mSleep = makeSleepCandles(60, 89_880, 3.0, 'CONFIRM_1M');
  const sleepSpot = c1mSleep[c1mSleep.length - 1].close + 4;
  const resSleep = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: {
      tf1H: makeBtcDataset('1H', makeSleepCandles(3600, 87_200, 20, 'TREND')),
      tf15m: makeBtcDataset('15m', makeSleepCandles(900, 88_600, 12, 'STRUCTURE_15M')),
      tf5m: makeBtcDataset('5m', makeSleepCandles(300, 89_200, 6.5, 'SETUP_5M')),
      tf1m: makeBtcDataset('1m', c1mSleep),
    },
    quote: makeBtcQuote(sleepSpot, sleepMs),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: sleepMs,
  });
  assert.notEqual(resSleep.evaluation.action, 'BUY');
  assert.equal(resSleep.evaluation.mandatoryGates[6].passed, false);
  assert.ok(
    resSleep.evaluation.mandatoryGates[6].detail.includes('London & New York'),
    `Expected London & New York pause detail, got ${resSleep.evaluation.mandatoryGates[6].detail}`
  );

  // 2. London & NY active session (14:00 UTC) still passes Gate 7 on clean aligned datasets
  const activeRes = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: makeAlignedBtcDatasets(true),
    quote: makeBtcQuote(makeAlignedBtcDatasets(true).spotMid, SATURDAY_UTC_MS),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.equal(activeRes.evaluation.mandatoryGates[6].passed, true);
  assert.equal(activeRes.evaluation.action, 'BUY');
});

test('BTC SURE blocks overbought 15M RSI > 68 BUY chases and aligns scoreBreakdown[2].passed with 5M blocks', () => {
  const indicators = createAutoPerfectIndicators();
  const base = makeAlignedBtcDatasets(true);

  // 1. Overbought 15M RSI (> 68) must be blocked in SURE mode
  const c15mOverbought = base.tf15m.candles.map((c, idx, arr) => {
    if (idx < arr.length - 10) return c;
    const gain = (idx - (arr.length - 11)) * 45;
    const close = Number((c.close + gain).toFixed(2));
    const open = Number((close - 35).toFixed(2));
    return {
      ...c,
      open,
      close,
      high: Number((close + 15).toFixed(2)),
      low: Number((open - 15).toFixed(2)),
    };
  });
  const resOverbought = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: { ...base, tf15m: makeBtcDataset('15m', c15mOverbought) },
    quote: makeBtcQuote(base.spotMid, SATURDAY_UTC_MS),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.ok(
    (resOverbought.evaluation.structure15M.rsiValue ?? 50) > 68,
    `Expected overbought 15M RSI > 68, got ${resOverbought.evaluation.structure15M.rsiValue}`
  );
  assert.notEqual(resOverbought.evaluation.action, 'BUY');
  assert.equal(resOverbought.evaluation.mandatoryGates[5].passed, false);

  // 2. Opposing 5M candle block must set scoreBreakdown[2].passed = false
  const c5mOpp = base.tf5m.candles.map((c) => ({ ...c }));
  const last5m = c5mOpp[c5mOpp.length - 1];
  const oppOpen = Number((last5m.close + 260).toFixed(2));
  c5mOpp[c5mOpp.length - 1] = {
    ...last5m,
    open: oppOpen,
    high: Number((oppOpen + 25).toFixed(2)),
    low: Number((last5m.close - 15).toFixed(2)),
  };
  const resOpp = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: { ...base, tf5m: makeBtcDataset('5m', c5mOpp) },
    quote: makeBtcQuote(base.spotMid, SATURDAY_UTC_MS),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.equal(resOpp.evaluation.mandatoryGates[3].passed, false);
  assert.ok(resOpp.evaluation.scoreBreakdown[2].detail.startsWith('Blocked:'));
  assert.equal(resOpp.evaluation.scoreBreakdown[2].passed, false);
});

test('BTC SURE enforces 2.5x 5M ATR SL corridor cap on volatile regimes to avoid bloated stops', () => {
  const indicators = createAutoPerfectIndicators();
  const base = makeAlignedBtcDatasets(true);
  // Boost 5m ATR above 0.16% so the 2.5x ATR cap governs (> 0.40% floor) and place recent 5m low > 3.2x ATR below entry
  const c5mWide = base.tf5m.candles.map((c, idx, arr) => {
    const pad = idx >= arr.length - 30 ? 90 : 0;
    const dip = idx === arr.length - 2 ? -640 : 0;
    return {
      ...c,
      high: Number((c.high + pad).toFixed(2)),
      low: Number((c.low - pad + dip).toFixed(2)),
    };
  });
  const resWide = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: { ...base, tf5m: makeBtcDataset('5m', c5mWide) },
    quote: makeBtcQuote(base.spotMid, SATURDAY_UTC_MS),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.notEqual(resWide.evaluation.action, 'BUY');
  assert.equal(resWide.evaluation.mandatoryGates[6].passed, false);
  assert.ok(
    resWide.evaluation.mandatoryGates[6].detail.includes('outside valid'),
    `Expected SL corridor block, got ${resWide.evaluation.mandatoryGates[6].detail}`
  );
});

test('BTC SURE blocks fresh 1H pin-bar rejection ceiling within 1.15R clearance', () => {
  const indicators = createAutoPerfectIndicators();
  const base = makeAlignedBtcDatasets(true);
  const baseRes = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: base,
    quote: makeBtcQuote(base.spotMid, SATURDAY_UTC_MS),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.equal(baseRes.evaluation.action, 'BUY', baseRes.evaluation.blockers.join(' | '));
  assert.ok(baseRes.tradeLevels);

  // Inject a fresh 1H pin-bar rejection ceiling (~1.05x ATR range, ~58% upper wick) at ~1.08R above entry
  // This specifically verifies the upgraded 1.15R climax/pin-bar clearance rule on BTC
  const c1HPin = base.tf1H.candles.map((c) => ({ ...c }));
  const lastIdx = c1HPin.length - 1;
  const lastBar = c1HPin[lastIdx];
  const recentRanges = c1HPin.slice(-15, -1).map((c) => c.high - c.low);
  const approxAtr1H = recentRanges.reduce((s, v) => s + v, 0) / Math.max(1, recentRanges.length);
  const riskPts = baseRes.tradeLevels.riskPoints;
  const pinHigh = Number((base.spotMid + Math.max(approxAtr1H * 0.62, riskPts * 1.08)).toFixed(2));
  const pinRange = Math.max(approxAtr1H * 1.1, (pinHigh - lastBar.close) / 0.56);
  c1HPin[lastIdx] = {
    ...lastBar,
    open: Number((lastBar.close - 80).toFixed(2)),
    high: pinHigh,
    low: Number((pinHigh - pinRange).toFixed(2)),
  };

  const resPin = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: { ...base, tf1H: makeBtcDataset('1H', c1HPin) },
    quote: makeBtcQuote(base.spotMid, SATURDAY_UTC_MS),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.notEqual(resPin.evaluation.action, 'BUY');
  assert.equal(resPin.evaluation.mandatoryGates[6].passed, false);
  assert.ok(
    resPin.evaluation.mandatoryGates[6].detail.includes('Major 1H resistance'),
    `Expected Major 1H resistance block on BTC pin-bar ceiling, got: ${resPin.evaluation.mandatoryGates[6].detail}`
  );
});

test('BTC SURE blocks 1H RSI overbought (>66) BUY and oversold (<34) SELL exhaustion chases', () => {
  const indicators = createAutoPerfectIndicators();

  // Overbought 1H RSI BUY (monotonic climb pushes RSI well > 66)
  const bull = makeAlignedBtcDatasets(true);
  const startBull = bull.tf1H.candles[0].close;
  const ob1H = bull.tf1H.candles.map((c, idx) => {
    const close = Number((startBull + idx * 65).toFixed(2));
    return {
      ...c,
      open: Number((close - 45).toFixed(2)),
      high: Number((close + 25).toFixed(2)),
      low: Number((close - 55).toFixed(2)),
      close,
    };
  });
  const resOb = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: { ...bull, tf1H: makeBtcDataset('1H', ob1H) },
    quote: makeBtcQuote(bull.spotMid, SATURDAY_UTC_MS),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.notEqual(resOb.evaluation.action, 'BUY');
  assert.equal(resOb.evaluation.mandatoryGates[5].passed, false);
  assert.ok(resOb.evaluation.mandatoryGates[5].detail.includes('1H RSI overbought exhaustion'));

  // Oversold 1H RSI SELL (monotonic drop pushes RSI well < 34)
  const bear = makeAlignedBtcDatasets(false);
  const startBear = bear.tf1H.candles[0].close;
  const os1H = bear.tf1H.candles.map((c, idx) => {
    const close = Number((startBear - idx * 65).toFixed(2));
    return {
      ...c,
      open: Number((close + 45).toFixed(2)),
      high: Number((close + 55).toFixed(2)),
      low: Number((close - 25).toFixed(2)),
      close,
    };
  });
  const resOs = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: { ...bear, tf1H: makeBtcDataset('1H', os1H) },
    quote: makeBtcQuote(bear.spotMid, SATURDAY_UTC_MS),
    indicatorConfigs: indicators,
    mode: 'SURE',
    nowMs: SATURDAY_UTC_MS,
  });
  assert.notEqual(resOs.evaluation.action, 'SELL');
  assert.equal(resOs.evaluation.mandatoryGates[5].passed, false);
  assert.ok(resOs.evaluation.mandatoryGates[5].detail.includes('1H RSI oversold exhaustion'));
});
