import { memo } from 'react';
import { Activity, AlertCircle, Clock, Minus, TrendingDown, TrendingUp } from 'lucide-react';
import type { MarketSentiment24h } from '../types/market.ts';
import { safeFixed, safeNumber } from '../utils/format.ts';
import { isMarketClosedStatus } from '../utils/marketHours.ts';

interface MarketSentimentWidgetProps {
  sentiment: MarketSentiment24h | null;
  loading: boolean;
  error: string | null;
}

export const MarketSentimentWidget = memo(function MarketSentimentWidget({
  sentiment,
  loading,
  error,
}: MarketSentimentWidgetProps) {
  if (loading && !sentiment) {
    return (
      <section className="royal-card rounded-2xl p-4 space-y-3 animate-pulse">
        <div className="h-4 w-44 bg-white/10 rounded" />
        <div className="h-8 w-52 bg-white/10 rounded" />
        <div className="h-3 w-full bg-white/8 rounded-full" />
        <div className="h-12 w-full bg-white/5 rounded-xl" />
      </section>
    );
  }

  if (!sentiment || error) {
    return (
      <section className="royal-card rounded-2xl p-4 flex items-center justify-between gap-3">
        <div className="space-y-0.5">
          <h2 className="text-sm font-display font-semibold text-zinc-100">
            Market Sentiment (24H Hourly Volatility)
          </h2>
          <p className="text-xs text-rose-400 inline-flex items-center gap-1.5">
            <AlertCircle className="w-3.5 h-3.5" />
            <span>{error || 'DATA UNAVAILABLE'}</span>
          </p>
        </div>
      </section>
    );
  }

  const isBull = sentiment.direction === 'BULLISH';
  const isBear = sentiment.direction === 'BEARISH';
  const accentColor = isBull
    ? 'text-[#39f374]'
    : isBear
    ? 'text-rose-400'
    : 'text-[#FFE28A]';
  const DirIcon = isBull ? TrendingUp : isBear ? TrendingDown : Minus;

  const bullPct = Math.max(0, Math.min(100, safeNumber(sentiment.bullishSharePct)));
  const bearPct = Math.max(0, Math.min(100, safeNumber(sentiment.bearishSharePct)));
  const dominantLabel =
    bullPct >= bearPct ? `${bullPct}% Bullish` : `${bearPct}% Bearish`;
  const marketClosed = isMarketClosedStatus(sentiment.freshness, sentiment.latestTimestamp);

  return (
    <section className="royal-card rounded-2xl p-4 space-y-3">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Activity className="w-4 h-4 text-[#D4AF37] shrink-0" />
          <h2 className="text-xs sm:text-sm font-display font-semibold text-zinc-100 truncate">
            Market Sentiment (24H Hourly Volatility)
          </h2>
        </div>

        <span
          className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[10.5px] font-mono font-semibold whitespace-nowrap ${
            marketClosed
              ? 'border-red-500/35 bg-red-500/12 text-red-300'
              : sentiment.freshness === 'LIVE'
              ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-300'
              : 'border-amber-400/35 bg-amber-500/12 text-amber-300'
          }`}
        >
          {!marketClosed && sentiment.freshness === 'LIVE' && (
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
          )}
          {marketClosed ? 'CLOSED' : sentiment.freshness}
        </span>
      </div>

      {/* Headline Trend */}
      <div className="flex flex-wrap items-baseline justify-between gap-2 font-mono tabular-nums">
        <div className="flex items-baseline gap-2">
          <span className={`inline-flex items-center gap-1 text-xl sm:text-2xl font-bold ${accentColor}`}>
            <DirIcon className="w-4 h-4 shrink-0" />
            <span>
              {safeNumber(sentiment.directionalTrendPct) >= 0 ? '+' : ''}
              {safeFixed(sentiment.directionalTrendPct, 1, '0.0')}%
            </span>
          </span>
          <span className="text-xs text-zinc-300 font-semibold">
            {dominantLabel}
          </span>
        </div>
        <span className="text-[11px] text-zinc-400">
          {sentiment.upHours} Up · {sentiment.downHours} Down ({sentiment.hoursAnalyzed}h)
        </span>
      </div>

      {/* Directional Pressure Bar */}
      <div className="space-y-1">
        <div className="h-2.5 w-full rounded-full overflow-hidden flex bg-[#050c1a] border border-[#D4AF37]/20">
          <div
            className="h-full bg-emerald-500 transition-[width] duration-300"
            style={{ width: `${bullPct}%` }}
          />
          <div
            className="h-full bg-red-500 transition-[width] duration-300"
            style={{ width: `${bearPct}%` }}
          />
        </div>
        <div className="flex items-center justify-between text-[11px] font-mono tabular-nums">
          <span className="text-emerald-400 font-medium">Bullish Pressure {bullPct}%</span>
          <span className="text-red-400 font-medium">Bearish Pressure {bearPct}%</span>
        </div>
      </div>

      {/* 3-Column Metrics Strip */}
      <div className="grid grid-cols-3 gap-2 font-mono tabular-nums text-xs">
        <div className="rounded-xl bg-[#050c1a] border border-[#D4AF37]/20 px-2.5 py-2 space-y-0.5">
          <div className="text-[10px] text-zinc-400 truncate">24H Net Move</div>
          <div
            className={`font-bold ${
              safeNumber(sentiment.priceChange24hPct) >= 0 ? 'text-emerald-400' : 'text-red-400'
            }`}
          >
            {safeNumber(sentiment.priceChange24hPct) >= 0 ? '+' : ''}
            {safeFixed(sentiment.priceChange24hPct, 2, '0.00')}%
          </div>
        </div>

        <div className="rounded-xl bg-[#050c1a] border border-[#D4AF37]/20 px-2.5 py-2 space-y-0.5">
          <div className="text-[10px] text-zinc-400 truncate">1H ATR / Avg</div>
          <div className="font-bold text-zinc-100">
            ${safeFixed(sentiment.latestHourlyAtrUsd)}
            <span className="ml-1 text-[10px] text-[#F5D061] uppercase">
              {sentiment.volatilityRegime}
            </span>
          </div>
        </div>

        <div className="rounded-xl bg-[#050c1a] border border-[#D4AF37]/20 px-2.5 py-2 space-y-0.5">
          <div className="flex items-center gap-1 text-[10px] text-zinc-400 truncate">
            <Clock className="w-3 h-3 text-[#D4AF37] shrink-0" />
            <span>Up / Down Hrs</span>
          </div>
          <div className="font-bold text-zinc-100">
            {sentiment.upHours} / {sentiment.downHours}
          </div>
        </div>
      </div>
    </section>
  );
});
