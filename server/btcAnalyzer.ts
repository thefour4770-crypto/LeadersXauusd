import crypto from 'node:crypto';
import { INDICATOR_CATALOG } from '../src/constants/indicators.ts';
import type {
  AnalysisReport,
  Candle,
  CandleDataset,
  IndicatorResult,
  MarketQuote,
  NewsProtectionState,
  SelectedIndicatorConfig,
  SignalClassification,
  SignalConfidenceBreakdown,
  Timeframe,
  TimeframeAnalysis,
} from '../src/types/market.ts';
import { computeSignalConfidence } from '../src/utils/signalConfidence.ts';
import { calculateIndicator, computeSupportResistance } from './indicators.ts';
import {
  fetchBtcCandles,
  fetchLiveBtcUsdQuote,
  getRecordedBtcSpot1mCandlesSince,
} from './btcMarketData.ts';
import { evaluateCurrentNewsProtection } from './newsCalendar.ts';
import { saveBtcReport } from './btcReportsStore.ts';
import {
  evaluateBtcStrictMultiTimeframeStrategy,
  sliceBtcClosedCandles,
  type BtcStrategyDatasetsInput,
} from './btcStrategyEngine.ts';

const INDICATOR_MAP = new Map(INDICATOR_CATALOG.map((def) => [def.id, def]));

const TIMEFRAME_ORDER: Record<Timeframe, number> = {
  '1m': 1,
  '5m': 2,
  '15m': 3,
  '30m': 4,
  '1H': 5,
  '4H': 6,
  '1D': 7,
  '1W': 8,
};

const TIMEFRAME_WEIGHT: Record<Timeframe, number> = {
  '1m': 0.85,
  '5m': 0.95,
  '15m': 1.05,
  '30m': 1.15,
  '1H': 1.25,
  '4H': 1.35,
  '1D': 1.45,
  '1W': 1.55,
};

export class BtcDataUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BtcDataUnavailableError';
  }
}

export class BtcNewsBlockedError extends Error {
  protection: NewsProtectionState;
  constructor(protection: NewsProtectionState) {
    super(
      protection.safeFallbackActive
        ? `NEWS DATA UNVERIFIED — ${protection.subtext}`
        : `HIGH IMPACT NEWS — TRADING PAUSED. ${protection.subtext}`
    );
    this.name = 'BtcNewsBlockedError';
    this.protection = protection;
  }
}

export function normalizeQuoteForNewsStability(quote: MarketQuote | null): MarketQuote | null {
  if (!quote || quote.mid <= 0) return quote;
  // News calendar stability checks use XAUUSD $2.50 reference spread scale; translate BTC spread proportionally
  const scaledSpread = Number(((quote.spread / quote.mid) * 3_500).toFixed(3));
  return {
    ...quote,
    spread: scaledSpread,
  };
}

export function normalizeCandlesForNewsStability(
  candles: Candle[] | null | undefined,
  quote: MarketQuote | null
): Candle[] | null {
  if (!candles || candles.length === 0) return null;
  const refMid = quote && quote.mid > 0 ? quote.mid : candles[candles.length - 1]?.close ?? 0;
  if (!Number.isFinite(refMid) || refMid <= 0) return null;
  const scale = 3_500 / refMid;
  return candles.map((c) => ({
    ...c,
    open: Number((c.open * scale).toFixed(3)),
    high: Number((c.high * scale).toFixed(3)),
    low: Number((c.low * scale).toFixed(3)),
    close: Number((c.close * scale).toFixed(3)),
  }));
}

function classifyScore(score: number): SignalClassification {
  if (score >= 0.14) return 'BUY';
  if (score <= -0.14) return 'SELL';
  return 'HOLD';
}

const CONSOLIDATION_CLUSTER_IDS = new Set(['ema', 'sma', 'supertrend']);

function computeClusteredScore(results: IndicatorResult[]): {
  combinedScore: number;
  trendScore: number;
  momentumScore: number;
} {
  let trendWeighted = 0;
  let trendWeights = 0;
  let clusterSum = 0;
  let clusterCount = 0;
  let momSum = 0;
  let momCount = 0;

  for (const r of results) {
    if (r.category === 'TREND') {
      if (CONSOLIDATION_CLUSTER_IDS.has(r.id)) {
        clusterSum += r.score;
        clusterCount += 1;
      } else {
        trendWeighted += r.score;
        trendWeights += 1;
      }
    } else if (r.category === 'MOMENTUM') {
      momSum += r.score;
      momCount += 1;
    } else if (r.category === 'VOLATILITY') {
      momSum += r.score * 0.5;
      momCount += 0.5;
    } else if (r.category === 'VOLUME') {
      trendWeighted += r.score * 0.85;
      trendWeights += 0.85;
    }
  }

  if (clusterCount > 0) {
    trendWeighted += (clusterSum / clusterCount) * 1.4;
    trendWeights += 1.4;
  }

  const trendScore = trendWeights > 0 ? trendWeighted / trendWeights : 0;
  const momentumScore = momCount > 0 ? momSum / momCount : 0;
  const combined = trendScore * 0.55 + momentumScore * 0.45;
  return {
    combinedScore: Number(Math.max(-1, Math.min(1, combined)).toFixed(3)),
    trendScore: Number(trendScore.toFixed(3)),
    momentumScore: Number(momentumScore.toFixed(3)),
  };
}

function analyzeSingleTimeframe(
  dataset: CandleDataset,
  indicatorConfigs: SelectedIndicatorConfig[]
): TimeframeAnalysis {
  const closed = sliceBtcClosedCandles(dataset.candles, dataset.timeframe).closed;
  const evalCandles = closed.length >= 30 ? closed : dataset.candles;

  const indicatorResults = indicatorConfigs
    .filter((cfg) => cfg.enabled && INDICATOR_MAP.has(cfg.id))
    .map((cfg) => calculateIndicator(evalCandles, cfg));

  const { combinedScore, trendScore, momentumScore } = computeClusteredScore(indicatorResults);
  const classification = classifyScore(combinedScore);

  const agreements = indicatorResults
    .filter((r) => r.bias === classification && r.bias !== 'HOLD')
    .slice(0, 6)
    .map((r) => `${r.name}: ${r.primaryValue} (${r.bias})`);

  const conflicts = indicatorResults
    .filter((r) => r.bias !== 'HOLD' && r.bias !== classification)
    .slice(0, 6)
    .map((r) => `${r.name}: ${r.primaryValue} signals ${r.bias}`);

  const { supportLevels, resistanceLevels } = computeSupportResistance(evalCandles);
  const latestClose = evalCandles[evalCandles.length - 1]?.close ?? 0;
  const atrRes = indicatorResults.find((r) => r.id === 'atr');
  const volRes = indicatorResults.find((r) => r.id === 'volume');
  const buyVotes = indicatorResults.filter((r) => r.bias === 'BUY').length;
  const sellVotes = indicatorResults.filter((r) => r.bias === 'SELL').length;
  const holdVotes = indicatorResults.filter((r) => r.bias === 'HOLD').length;
  const totalVotes = indicatorResults.length;
  const agreeCount =
    classification === 'BUY' ? buyVotes : classification === 'SELL' ? sellVotes : holdVotes;
  const confidencePct = totalVotes > 0 ? Math.round((agreeCount / totalVotes) * 100) : 0;

  return {
    timeframe: dataset.timeframe,
    classification,
    confidencePct,
    candleCount: evalCandles.length,
    latestClose: Number(latestClose.toFixed(2)),
    latestTimestamp: dataset.latestTimestamp,
    freshness: dataset.freshness === 'LIVE' ? 'LIVE' : 'DELAYED',
    candleSource: dataset.candleSource,
    volumeNote: dataset.volumeNote,
    combinedScore,
    trendScore,
    momentumScore,
    volatilityState: atrRes ? `ATR ${atrRes.primaryValue}` : 'Measured via High-Low Range',
    volumeState: volRes ? `${volRes.primaryValue} (${volRes.explanation})` : dataset.volumeNote,
    supportLevels,
    resistanceLevels,
    indicatorResults,
    agreements,
    conflicts,
    summary: `${dataset.timeframe} ${classification} (${confidencePct}% votes · score ${combinedScore.toFixed(
      2
    )}): ${agreements[0] ?? 'Balanced indicators'}.`,
  };
}

export async function fetchBtcStrategyDatasets(): Promise<BtcStrategyDatasetsInput> {
  const [tf1H, tf15m, tf5m, tf1m, spot1mHistory] = await Promise.all([
    fetchBtcCandles('1H'),
    fetchBtcCandles('15m'),
    fetchBtcCandles('5m'),
    fetchBtcCandles('1m'),
    getRecordedBtcSpot1mCandlesSince(Math.floor(Date.now() / 1000) - 4 * 3600).catch(
      () => [] as Candle[]
    ),
  ]);
  return { tf1H, tf15m, tf5m, tf1m, spot1mHistory };
}

export async function runFullBtcAnalysis(
  selectedTimeframes: Timeframe[],
  indicatorConfigs: SelectedIndicatorConfig[]
): Promise<AnalysisReport> {
  const uniqueTimeframes = Array.from(new Set(selectedTimeframes)).sort(
    (a, b) => TIMEFRAME_ORDER[a] - TIMEFRAME_ORDER[b]
  );
  if (uniqueTimeframes.length === 0) {
    throw new BtcDataUnavailableError('At least one timeframe is required.');
  }

  const enabledConfigs = indicatorConfigs.filter((c) => c.enabled && INDICATOR_MAP.has(c.id));
  if (enabledConfigs.length === 0) {
    throw new BtcDataUnavailableError('At least one technical indicator must be enabled.');
  }

  const [quote, strategyDatasets, extraDatasets] = await Promise.all([
    fetchLiveBtcUsdQuote(),
    fetchBtcStrategyDatasets(),
    Promise.all(
      uniqueTimeframes
        .filter((tf) => tf !== '1H' && tf !== '15m' && tf !== '5m' && tf !== '1m')
        .map((tf) => fetchBtcCandles(tf))
    ),
  ]);

  if (quote.freshness === 'UNAVAILABLE' || quote.mid <= 0) {
    throw new BtcDataUnavailableError('Live BTC/USD Spot quote unavailable from Coinbase, Kraken, and Bitstamp.');
  }

  const newsProtection = await evaluateCurrentNewsProtection({
    quote: normalizeQuoteForNewsStability(quote),
    candles5m: normalizeCandlesForNewsStability(strategyDatasets.tf5m.candles, quote),
    candles1m: normalizeCandlesForNewsStability(strategyDatasets.tf1m.candles, quote),
  });

  if (newsProtection.blocked) {
    throw new BtcNewsBlockedError(newsProtection);
  }

  const datasetMap = new Map<Timeframe, CandleDataset>([
    ['1H', strategyDatasets.tf1H],
    ['15m', strategyDatasets.tf15m],
    ['5m', strategyDatasets.tf5m],
    ['1m', strategyDatasets.tf1m],
  ]);
  for (const ds of extraDatasets) {
    datasetMap.set(ds.timeframe, ds);
  }

  const displayDatasets = uniqueTimeframes.map((tf) => datasetMap.get(tf)!);
  if (displayDatasets.some((d) => !d || d.freshness === 'UNAVAILABLE' || d.candles.length < 20)) {
    throw new BtcDataUnavailableError(
      'BTC/USD market candle feed returned stale or unavailable data. Analysis aborted.'
    );
  }

  const timeframeAnalyses = displayDatasets.map((ds) => analyzeSingleTimeframe(ds, enabledConfigs));

  const { evaluation, tradeLevels } = evaluateBtcStrictMultiTimeframeStrategy({
    datasets: strategyDatasets,
    quote,
    indicatorConfigs: enabledConfigs,
    mode: 'ANALYSIS',
  });

  let weightedScoreSum = 0;
  let weightTotal = 0;
  for (const tfAnalysis of timeframeAnalyses) {
    const w = TIMEFRAME_WEIGHT[tfAnalysis.timeframe] ?? 1;
    weightedScoreSum += tfAnalysis.combinedScore * w;
    weightTotal += w;
  }
  const combinedScore = Number(
    (weightTotal > 0 ? weightedScoreSum / weightTotal : 0).toFixed(3)
  );

  const strictClassification: SignalClassification =
    evaluation.action === 'BUY'
      ? 'BUY'
      : evaluation.action === 'SELL'
      ? 'SELL'
      : 'HOLD';

  const baseConfidence = computeSignalConfidence({
    classification: strictClassification,
    timeframeAnalyses,
    signalQualityChecks: evaluation.mandatoryGates,
  });
  const signalConfidence: SignalConfidenceBreakdown = {
    ...baseConfidence,
    scorePct: evaluation.totalScore,
    tier:
      evaluation.totalScore >= 82
        ? 'HIGH'
        : evaluation.totalScore >= 65
        ? 'MODERATE'
        : 'LOW',
    summary: `Strict BTC/USD 4-TF setup score: ${evaluation.totalScore}/100 (${evaluation.scoreCategory}). ${baseConfidence.summary}`,
  };

  const tf5mLevels = computeSupportResistance(strategyDatasets.tf5m.candles);
  const tf15mLevels = computeSupportResistance(strategyDatasets.tf15m.candles);
  const tf1HLevels = computeSupportResistance(strategyDatasets.tf1H.candles);

  const supportLevels = Array.from(
    new Set([...tf5mLevels.supportLevels, ...tf15mLevels.supportLevels, ...tf1HLevels.supportLevels])
  )
    .sort((a, b) => b - a)
    .slice(0, 5);
  const resistanceLevels = Array.from(
    new Set([
      ...tf5mLevels.resistanceLevels,
      ...tf15mLevels.resistanceLevels,
      ...tf1HLevels.resistanceLevels,
    ])
  )
    .sort((a, b) => a - b)
    .slice(0, 5);

  const shortTfs = timeframeAnalyses.filter((t) => t.timeframe === '1m' || t.timeframe === '5m');
  const longTfs = timeframeAnalyses.filter(
    (t) => t.timeframe === '1H' || t.timeframe === '4H' || t.timeframe === '1D' || t.timeframe === '1W'
  );
  const shortAvg =
    shortTfs.length > 0 ? shortTfs.reduce((s, t) => s + t.combinedScore, 0) / shortTfs.length : combinedScore;
  const longAvg =
    longTfs.length > 0 ? longTfs.reduce((s, t) => s + t.combinedScore, 0) / longTfs.length : combinedScore;
  const shortVsLongComparison = `Short-term (${shortTfs.map((t) => t.timeframe).join('/') || '5m'}): ${classifyScore(
    shortAvg
  )} (${shortAvg.toFixed(2)}) vs Higher-timeframe (${
    longTfs.map((t) => t.timeframe).join('/') || '1H'
  }): ${classifyScore(longAvg)} (${longAvg.toFixed(2)}).`;

  const reasons = [
    ...evaluation.confirmations.slice(0, 4),
    ...evaluation.blockers.slice(0, 4),
  ];

  const report: AnalysisReport = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    marketDataTimestamp: quote.timestamp,
    freshness: quote.freshness === 'LIVE' ? 'LIVE' : 'DELAYED',
    spotPrice: quote.mid,
    spotBid: quote.bid,
    spotAsk: quote.ask,
    spotSource: quote.source,
    candleSource: strategyDatasets.tf5m.candleSource,
    classification: strictClassification,
    combinedScore,
    signalConfidence,
    selectedTimeframes: uniqueTimeframes,
    selectedIndicators: enabledConfigs.map((c) => {
      const def = INDICATOR_MAP.get(c.id)!;
      return {
        id: c.id,
        name: def.name,
        category: def.category,
        params: c.params,
      };
    }),
    timeframeAnalyses,
    combinedMethodology:
      'Strict 4-Timeframe Top-Down BTC/USD Institutional Engine: 1H Trend -> 15M BOS/CHoCH Structure -> 5M Liquidity Sweep & Retest -> 1M Closed-Candle Trigger, 100-Point Non-Redundant Scoring, Single Take Profit (>= 1:1.5 R:R).',
    reasons,
    agreements: evaluation.confirmations,
    conflicts: evaluation.blockers,
    supportLevels,
    resistanceLevels,
    shortVsLongComparison,
    uncertaintyExplanation:
      evaluation.blockers[0] ?? 'All strict 4-timeframe BTC/USD structural and risk gates cleared.',
    tradeLevels,
    signalQualityChecks: evaluation.mandatoryGates,
    strategyEvaluation: {
      ...evaluation,
      newsProtection,
    },
    newsProtection,
  };

  await saveBtcReport(report);
  return report;
}
