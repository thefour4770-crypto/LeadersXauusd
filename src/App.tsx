import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Bell,
  CandlestickChart,
  Check,
  ChevronDown,
  FileText,
  Newspaper,
  User,
  X,
} from 'lucide-react';
import type {
  AnalysisReport,
  EconomicCalendarPayload,
  MarketAsset,
  MarketQuote,
  NewsProtectionState,
  SureSignalEntry,
  SureSignalScanStatus,
  SureSignalStatus,
} from './types/market.ts';
import {
  createAdaptivePollState,
  evaluateAdaptivePollInterval,
  STANDARD_POLL_INTERVAL_MS,
  type AdaptivePollState,
} from './utils/adaptivePolling.ts';
import {
  getPersistedBannerSeenIds,
  isPhoneAlertsEnabled,
  markBannerSeenIds,
  notifyNewSureSignalOnPhone,
  notifySureSignalOutcomeOnPhone,
  playSureSignalAlertFeedback,
  reconcileSureStatusTransitions,
  subscribeInAppAlertPreview,
  subscribeNotificationPermissionSync,
  syncWebPushSubscriptionIfEnabled,
  unlockAlertAudio,
} from './utils/phoneNotifications.ts';
import {
  getBtcPersistedBannerSeenIds,
  markBtcBannerSeenIds,
  notifyBtcSureSignalOutcomeOnPhone,
  notifyNewBtcSureSignalOnPhone,
} from './utils/btcPhoneNotifications.ts';
import {
  computeClientSureStats,
  filterSignalsAfterResetCutoff,
  mergeSureSignalHistories,
} from './utils/historyMerge.ts';
import { publishLiveQuote, useLiveQuoteState } from './contexts/LiveQuoteContext.tsx';
import { publishBtcLiveQuote, useBtcLiveQuoteState } from './contexts/BtcLiveQuoteContext.tsx';
import { NewsCalendarView } from './components/NewsCalendarView.tsx';
import { ProfileView } from './components/ProfileView.tsx';
import { SignalsView } from './components/SignalsView.tsx';
import { SmoothedPriceText } from './components/SmoothedPriceText.tsx';
import { SureIconBadge } from './components/SureIconBadge.tsx';
import { SureSignalsView } from './components/SureSignalsView.tsx';
import { TradeView } from './components/TradeView.tsx';
import { BtcSignalsView } from './components/btc/BtcSignalsView.tsx';
import { BtcSmoothedPriceText } from './components/btc/BtcSmoothedPriceText.tsx';
import { BtcSureSignalsView } from './components/btc/BtcSureSignalsView.tsx';
import { BtcTradeView } from './components/btc/BtcTradeView.tsx';
import { useOnlineStatus } from './hooks/usePWAInstall.ts';
import { fetchWithTimeout, safeFixed, safeNumber } from './utils/format.ts';

const ACTIVE_MARKET_STORAGE_KEY = 'leaders_active_market_v1';
const LOCAL_SURE_HISTORY_KEY = 'leaders_sure_history_v1';
const LOCAL_DELETED_ACTIVE_KEY = 'leaders_deleted_active_sure_ids_v1';
const BTC_LOCAL_SURE_HISTORY_KEY = 'leaders_btc_sure_history_v1';
const BTC_LOCAL_DELETED_ACTIVE_KEY = 'leaders_btc_deleted_active_sure_ids_v1';

function readInitialActiveMarket(): MarketAsset {
  if (typeof window === 'undefined') return 'XAUUSD';
  const param = new URLSearchParams(window.location.search).get('market');
  if (param === 'BTCUSD' || param === 'XAUUSD') {
    return param;
  }
  try {
    const stored = window.localStorage.getItem(ACTIVE_MARKET_STORAGE_KEY);
    if (stored === 'BTCUSD' || stored === 'XAUUSD') {
      return stored;
    }
  } catch {
    // Ignore storage access errors
  }
  return 'XAUUSD';
}

function persistActiveMarket(market: MarketAsset): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(ACTIVE_MARKET_STORAGE_KEY, market);
  } catch {
    // Ignore storage quota errors
  }
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('market', market);
    window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // Ignore history API issues in restricted frames
  }
}

function isValidLocalSureEntry(raw: unknown): raw is SureSignalEntry {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  const tl = r.tradeLevels as Record<string, unknown> | undefined;
  return (
    typeof r.id === 'string' &&
    r.id.length > 0 &&
    typeof r.createdAt === 'string' &&
    (r.direction === 'BUY' || r.direction === 'SELL') &&
    typeof r.spotPrice === 'number' &&
    Number.isFinite(r.spotPrice) &&
    tl != null &&
    typeof tl === 'object' &&
    typeof tl.referencePrice === 'number' &&
    Number.isFinite(tl.referencePrice) &&
    typeof tl.stopLoss === 'number' &&
    Number.isFinite(tl.stopLoss) &&
    typeof tl.takeProfit1 === 'number' &&
    Number.isFinite(tl.takeProfit1)
  );
}

function readDeletedActiveSureIdsByKey(storageKey: string): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? new Set(parsed.filter((id): id is string => typeof id === 'string' && id.length > 0))
      : new Set();
  } catch {
    return new Set();
  }
}

function persistDeletedActiveSureIdsByKey(storageKey: string, ids: Set<string>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      storageKey,
      JSON.stringify(Array.from(ids).slice(-50))
    );
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function readLocalSureHistoryByKey(storageKey: string): SureSignalEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const fresh = filterSignalsAfterResetCutoff(parsed.filter(isValidLocalSureEntry).slice(0, 200));
    if (fresh.length === 0 && parsed.length > 0) {
      window.localStorage.setItem(storageKey, '[]');
    } else if (fresh.length < parsed.length) {
      window.localStorage.setItem(storageKey, JSON.stringify(fresh));
    }
    return fresh;
  } catch {
    return [];
  }
}

function persistLocalSureHistoryByKey(storageKey: string, entries: SureSignalEntry[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      storageKey,
      JSON.stringify(entries.slice(0, 200))
    );
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

type BottomTab = 'TRADE' | 'NEWS' | 'SURE' | 'SIGNALS' | 'PROFILE';

interface BannerNotification {
  market: MarketAsset;
  kind: 'NEW' | 'TP_HIT' | 'SL_HIT' | 'AMBIGUOUS' | 'TEST';
  entry?: SureSignalEntry;
  customTitle?: string;
  customBody?: string;
}

const HeaderPriceStatus = memo(function HeaderPriceStatus() {
  const { quote } = useLiveQuoteState();
  const validPrice =
    quote && quote.freshness !== 'UNAVAILABLE' && quote.mid > 0 ? quote.mid : null;

  return (
    <div className="flex items-center gap-2 text-xs font-mono tabular-nums whitespace-nowrap shrink-0">
      {quote && quote.freshness !== 'UNAVAILABLE' && validPrice != null ? (
        <>
          <SmoothedPriceText
            value={validPrice}
            flashOnMove
            neutralClassName="text-zinc-100"
            upClassName="text-emerald-400"
            downClassName="text-red-400"
            className="text-xs sm:text-[13px] font-semibold leading-none transition-colors duration-150"
          />
          <span className="text-zinc-600">·</span>
          <span
            className={`inline-flex items-center gap-1.5 text-[11px] font-semibold tracking-wider ${
              quote.freshness === 'LIVE' ? 'text-emerald-400' : 'text-amber-400'
            }`}
          >
            {quote.freshness === 'LIVE' && (
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
            )}
            {quote.freshness}
          </span>
        </>
      ) : (
        <span className="text-red-400 font-semibold text-[11px]">UNAVAILABLE</span>
      )}
    </div>
  );
});

const BtcHeaderPriceStatus = memo(function BtcHeaderPriceStatus() {
  const { quote } = useBtcLiveQuoteState();
  const validPrice =
    quote && quote.freshness !== 'UNAVAILABLE' && quote.mid > 0 ? quote.mid : null;

  return (
    <div className="flex items-center gap-2 text-xs font-mono tabular-nums whitespace-nowrap shrink-0">
      {quote && quote.freshness !== 'UNAVAILABLE' && validPrice != null ? (
        <>
          <BtcSmoothedPriceText
            value={validPrice}
            flashOnMove
            neutralClassName="text-zinc-100"
            upClassName="text-emerald-400"
            downClassName="text-red-400"
            className="text-xs sm:text-[13px] font-semibold leading-none transition-colors duration-150"
          />
          <span className="text-zinc-600">·</span>
          <span
            className={`inline-flex items-center gap-1.5 text-[11px] font-semibold tracking-wider ${
              quote.freshness === 'LIVE' ? 'text-emerald-400' : 'text-amber-400'
            }`}
          >
            {quote.freshness === 'LIVE' && (
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
            )}
            {quote.freshness}
          </span>
        </>
      ) : (
        <span className="text-red-400 font-semibold text-[11px]">UNAVAILABLE</span>
      )}
    </div>
  );
});

export default function App() {
  const [activeMarket, setActiveMarket] = useState<MarketAsset>(() => readInitialActiveMarket());
  const [marketMenuOpen, setMarketMenuOpen] = useState(false);

  const [activeTab, setActiveTab] = useState<BottomTab>(() => {
    if (typeof window !== 'undefined') {
      const tabParam = new URLSearchParams(window.location.search).get('tab');
      if (tabParam === 'SURE' || tabParam === 'NEWS' || tabParam === 'SIGNALS' || tabParam === 'PROFILE') {
        return tabParam;
      }
    }
    return 'TRADE';
  });

  // XAUUSD isolated state
  const [reports, setReports] = useState<AnalysisReport[]>([]);
  const [reportsLoading, setReportsLoading] = useState(true);
  const [sureStatus, setSureStatus] = useState<SureSignalScanStatus | null>(null);
  const [sureLoading, setSureLoading] = useState(true);
  const [localSureHistory, setLocalSureHistory] = useState<SureSignalEntry[]>(() =>
    readLocalSureHistoryByKey(LOCAL_SURE_HISTORY_KEY)
  );
  const [deletedActiveIds, setDeletedActiveIds] = useState<Set<string>>(() =>
    readDeletedActiveSureIdsByKey(LOCAL_DELETED_ACTIVE_KEY)
  );
  const [serverSureHydrated, setServerSureHydrated] = useState(false);
  const [unreadSureAlertXau, setUnreadSureAlertXau] = useState(false);

  // BTCUSD isolated state
  const [btcReports, setBtcReports] = useState<AnalysisReport[]>([]);
  const [btcReportsLoading, setBtcReportsLoading] = useState(true);
  const [btcSureStatus, setBtcSureStatus] = useState<SureSignalScanStatus | null>(null);
  const [btcSureLoading, setBtcSureLoading] = useState(true);
  const [btcLocalSureHistory, setBtcLocalSureHistory] = useState<SureSignalEntry[]>(() =>
    readLocalSureHistoryByKey(BTC_LOCAL_SURE_HISTORY_KEY)
  );
  const [btcDeletedActiveIds, setBtcDeletedActiveIds] = useState<Set<string>>(() =>
    readDeletedActiveSureIdsByKey(BTC_LOCAL_DELETED_ACTIVE_KEY)
  );
  const [btcServerSureHydrated, setBtcServerSureHydrated] = useState(false);
  const [unreadSureAlertBtc, setUnreadSureAlertBtc] = useState(false);

  // Shared USD News & App State
  const [newsCalendar, setNewsCalendar] = useState<EconomicCalendarPayload | null>(null);
  const [newsProtection, setNewsProtection] = useState<NewsProtectionState | null>(null);
  const [newsLoading, setNewsLoading] = useState(true);
  const [newsRefreshing, setNewsRefreshing] = useState(false);
  const [newsError, setNewsError] = useState<string | null>(null);
  const [bannerAlert, setBannerAlert] = useState<BannerNotification | null>(null);
  const isOnline = useOnlineStatus();

  const marketMenuContainerRef = useRef<HTMLDivElement | null>(null);
  const activeMarketRef = useRef<MarketAsset>(activeMarket);
  activeMarketRef.current = activeMarket;
  const activeTabRef = useRef<BottomTab>(activeTab);
  activeTabRef.current = activeTab;

  // XAUUSD poll/stream refs
  const pollStateRef = useRef<AdaptivePollState>(createAdaptivePollState());
  const latestQuoteRef = useRef<MarketQuote | null>(null);
  const latestQuoteErrorRef = useRef<string | null>(null);
  const quoteInFlightRef = useRef(false);
  const lastStreamAtRef = useRef(0);
  const sureStatusesRef = useRef<Map<string, SureSignalStatus>>(new Map());
  const sureBaselineHydratedRef = useRef(false);
  const restoredActiveIdsRef = useRef<Set<string>>(new Set());

  // BTCUSD poll/stream refs
  const btcPollStateRef = useRef<AdaptivePollState>(createAdaptivePollState());
  const btcLatestQuoteRef = useRef<MarketQuote | null>(null);
  const btcLatestQuoteErrorRef = useRef<string | null>(null);
  const btcQuoteInFlightRef = useRef(false);
  const btcLastStreamAtRef = useRef(0);
  const btcSureStatusesRef = useRef<Map<string, SureSignalStatus>>(new Map());
  const btcSureBaselineHydratedRef = useRef(false);
  const btcRestoredActiveIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    persistActiveMarket(activeMarket);
  }, [activeMarket]);

  useEffect(() => {
    if (!marketMenuOpen) return;
    const handleOutside = (event: MouseEvent | TouchEvent) => {
      const container = marketMenuContainerRef.current;
      if (container && event.target instanceof Node && !container.contains(event.target)) {
        setMarketMenuOpen(false);
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMarketMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('touchstart', handleOutside, { passive: true });
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [marketMenuOpen]);

  const applyIncomingQuote = useCallback((nextQuote: MarketQuote | null, ok: boolean) => {
    if (nextQuote && nextQuote.freshness !== 'UNAVAILABLE' && nextQuote.mid > 0) {
      latestQuoteRef.current = nextQuote;
      latestQuoteErrorRef.current = null;
      publishLiveQuote(nextQuote, null);
      pollStateRef.current = evaluateAdaptivePollInterval(pollStateRef.current, nextQuote);
      return;
    }

    if (nextQuote) {
      latestQuoteRef.current = nextQuote;
    }
    if (!ok) {
      latestQuoteErrorRef.current = 'DATA UNAVAILABLE';
    }
    publishLiveQuote(latestQuoteRef.current, latestQuoteErrorRef.current);
    pollStateRef.current = evaluateAdaptivePollInterval(pollStateRef.current, null);
  }, []);

  const applyIncomingBtcQuote = useCallback((nextQuote: MarketQuote | null, ok: boolean) => {
    if (nextQuote && nextQuote.freshness !== 'UNAVAILABLE' && nextQuote.mid > 0) {
      btcLatestQuoteRef.current = nextQuote;
      btcLatestQuoteErrorRef.current = null;
      publishBtcLiveQuote(nextQuote, null);
      btcPollStateRef.current = evaluateAdaptivePollInterval(btcPollStateRef.current, nextQuote);
      return;
    }

    if (nextQuote) {
      btcLatestQuoteRef.current = nextQuote;
    }
    if (!ok) {
      btcLatestQuoteErrorRef.current = 'DATA UNAVAILABLE';
    }
    publishBtcLiveQuote(btcLatestQuoteRef.current, btcLatestQuoteErrorRef.current);
    btcPollStateRef.current = evaluateAdaptivePollInterval(btcPollStateRef.current, null);
  }, []);

  const fetchQuote = useCallback(async (): Promise<number> => {
    if (quoteInFlightRef.current) {
      return pollStateRef.current.currentIntervalMs;
    }
    quoteInFlightRef.current = true;
    try {
      const res = await fetchWithTimeout('/api/market/quote', { cache: 'no-store' }, 8_000);
      const json = await res.json().catch(() => ({}));
      const nextQuote: MarketQuote | null = json.quote ?? null;
      applyIncomingQuote(nextQuote, res.ok);
      return pollStateRef.current.currentIntervalMs;
    } catch {
      applyIncomingQuote(null, false);
      return pollStateRef.current.currentIntervalMs;
    } finally {
      quoteInFlightRef.current = false;
    }
  }, [applyIncomingQuote]);

  const fetchBtcQuote = useCallback(async (): Promise<number> => {
    if (btcQuoteInFlightRef.current) {
      return btcPollStateRef.current.currentIntervalMs;
    }
    btcQuoteInFlightRef.current = true;
    try {
      const res = await fetchWithTimeout('/api/btc/market/quote', { cache: 'no-store' }, 8_000);
      const json = await res.json().catch(() => ({}));
      const nextQuote: MarketQuote | null = json.quote ?? null;
      applyIncomingBtcQuote(nextQuote, res.ok);
      return btcPollStateRef.current.currentIntervalMs;
    } catch {
      applyIncomingBtcQuote(null, false);
      return btcPollStateRef.current.currentIntervalMs;
    } finally {
      btcQuoteInFlightRef.current = false;
    }
  }, [applyIncomingBtcQuote]);

  const fetchReports = useCallback(async () => {
    try {
      const res = await fetchWithTimeout('/api/reports', { cache: 'no-store' }, 12_000);
      if (!res.ok) return;
      const json = await res.json().catch(() => null);
      if (json && Array.isArray(json.reports)) {
        setReports(json.reports);
      }
    } catch {
      // Transient network errors should not crash UI
    } finally {
      setReportsLoading(false);
    }
  }, []);

  const fetchBtcReports = useCallback(async () => {
    try {
      const res = await fetchWithTimeout('/api/btc/reports', { cache: 'no-store' }, 12_000);
      if (!res.ok) return;
      const json = await res.json().catch(() => null);
      if (json && Array.isArray(json.reports)) {
        setBtcReports(json.reports);
      }
    } catch {
      // Transient network errors should not crash UI
    } finally {
      setBtcReportsLoading(false);
    }
  }, []);

  const fetchNewsCalendar = useCallback(async (forceRefresh = false) => {
    if (forceRefresh) {
      setNewsRefreshing(true);
    }
    try {
      const url = forceRefresh ? '/api/news/calendar?refresh=1' : '/api/news/calendar';
      const res = await fetchWithTimeout(url, { cache: 'no-store' }, 15_000);
      const json = (await res.json().catch(() => ({}))) as {
        calendar?: EconomicCalendarPayload;
        error?: string;
      };
      if (!res.ok || !json.calendar) {
        setNewsError(json.error || 'Economic news calendar data unavailable.');
        return;
      }
      setNewsCalendar(json.calendar);
      setNewsProtection(json.calendar.protection);
      setNewsError(null);
    } catch {
      setNewsError('Unable to reach economic news calendar service.');
    } finally {
      setNewsLoading(false);
      setNewsRefreshing(false);
    }
  }, []);

  const applyIncomingSureStatus = useCallback(
    (
      nextStatus: SureSignalScanStatus | null,
      options?: {
        explicitNewSignal?: SureSignalEntry;
        explicitClosedSignal?: SureSignalEntry;
      }
    ) => {
      if (nextStatus) {
        setSureStatus(nextStatus);
        setServerSureHydrated(true);
        setSureLoading(false);
        if (nextStatus.newsProtection) {
          setNewsProtection(nextStatus.newsProtection);
        }
      }

      const persistedSeen = getPersistedBannerSeenIds();
      const { events, nextStatuses, newlySeenKeys } = reconcileSureStatusTransitions({
        nextStatus,
        prevStatuses: sureStatusesRef.current,
        hasHydratedBaseline: sureBaselineHydratedRef.current,
        persistedSeenKeys: persistedSeen,
        explicitNewSignal: options?.explicitNewSignal,
        explicitClosedSignal: options?.explicitClosedSignal,
      });

      if (nextStatus) {
        sureStatusesRef.current = nextStatuses;
        sureBaselineHydratedRef.current = true;
      }

      if (newlySeenKeys.length > 0) {
        markBannerSeenIds(newlySeenKeys);
      }

      for (const evt of events) {
        setBannerAlert({ market: 'XAUUSD', kind: evt.kind, entry: evt.entry });
        if (activeTabRef.current !== 'SURE' || activeMarketRef.current !== 'XAUUSD') {
          setUnreadSureAlertXau(true);
        }
        if (evt.kind === 'NEW') {
          void notifyNewSureSignalOnPhone(evt.entry);
        } else {
          void notifySureSignalOutcomeOnPhone(evt.entry);
        }
      }
    },
    []
  );

  const applyIncomingBtcSureStatus = useCallback(
    (
      nextStatus: SureSignalScanStatus | null,
      options?: {
        explicitNewSignal?: SureSignalEntry;
        explicitClosedSignal?: SureSignalEntry;
      }
    ) => {
      if (nextStatus) {
        setBtcSureStatus(nextStatus);
        setBtcServerSureHydrated(true);
        setBtcSureLoading(false);
        if (nextStatus.newsProtection) {
          setNewsProtection(nextStatus.newsProtection);
        }
      }

      const persistedSeen = getBtcPersistedBannerSeenIds();
      const { events, nextStatuses, newlySeenKeys } = reconcileSureStatusTransitions({
        nextStatus,
        prevStatuses: btcSureStatusesRef.current,
        hasHydratedBaseline: btcSureBaselineHydratedRef.current,
        persistedSeenKeys: persistedSeen,
        explicitNewSignal: options?.explicitNewSignal,
        explicitClosedSignal: options?.explicitClosedSignal,
      });

      if (nextStatus) {
        btcSureStatusesRef.current = nextStatuses;
        btcSureBaselineHydratedRef.current = true;
      }

      if (newlySeenKeys.length > 0) {
        markBtcBannerSeenIds(newlySeenKeys);
      }

      for (const evt of events) {
        setBannerAlert({ market: 'BTCUSD', kind: evt.kind, entry: evt.entry });
        if (activeTabRef.current !== 'SURE' || activeMarketRef.current !== 'BTCUSD') {
          setUnreadSureAlertBtc(true);
        }
        if (evt.kind === 'NEW') {
          void notifyNewBtcSureSignalOnPhone(evt.entry);
        } else {
          void notifyBtcSureSignalOutcomeOnPhone(evt.entry);
        }
      }
    },
    []
  );

  const fetchSureStatus = useCallback(async () => {
    try {
      const res = await fetchWithTimeout('/api/sure-signals', { cache: 'no-store' }, 15_000);
      if (!res.ok) return;
      const json = await res.json().catch(() => null);
      if (json?.sureStatus) {
        applyIncomingSureStatus(json.sureStatus as SureSignalScanStatus);
      }
    } catch {
      // Ignore transient network errors; SSE / fallback poll retries automatically
    } finally {
      setSureLoading(false);
    }
  }, [applyIncomingSureStatus]);

  const fetchBtcSureStatus = useCallback(async () => {
    try {
      const res = await fetchWithTimeout('/api/btc/sure-signals', { cache: 'no-store' }, 15_000);
      if (!res.ok) return;
      const json = await res.json().catch(() => null);
      if (json?.sureStatus) {
        applyIncomingBtcSureStatus(json.sureStatus as SureSignalScanStatus);
      }
    } catch {
      // Ignore transient network errors; SSE / fallback poll retries automatically
    } finally {
      setBtcSureLoading(false);
    }
  }, [applyIncomingBtcSureStatus]);

  const handleDeleteSureSignal = useCallback(
    async (id: string) => {
      const nextDeleted = new Set(deletedActiveIds);
      nextDeleted.add(id);
      setDeletedActiveIds(nextDeleted);
      persistDeletedActiveSureIdsByKey(LOCAL_DELETED_ACTIVE_KEY, nextDeleted);

      setLocalSureHistory((prev) => {
        const filtered = prev.filter((h) => !(h.id === id && h.status === 'ACTIVE'));
        persistLocalSureHistoryByKey(LOCAL_SURE_HISTORY_KEY, filtered);
        return filtered;
      });

      try {
        const res = await fetchWithTimeout(
          `/api/sure-signals/${encodeURIComponent(id)}`,
          { method: 'DELETE' },
          10_000
        );
        if (res.ok) {
          const json = await res.json().catch(() => ({}));
          if (json.sureStatus) {
            applyIncomingSureStatus(json.sureStatus as SureSignalScanStatus);
          } else {
            setSureStatus((prev) =>
              prev ? { ...prev, history: prev.history.filter((h) => h.id !== id) } : prev
            );
          }
        } else if (res.status === 404) {
          setSureStatus((prev) =>
            prev ? { ...prev, history: prev.history.filter((h) => h.id !== id) } : prev
          );
        }
      } catch {
        // Ignore transient network error while deleting SURE signal
      }
    },
    [applyIncomingSureStatus, deletedActiveIds]
  );

  const handleDeleteBtcSureSignal = useCallback(
    async (id: string) => {
      const nextDeleted = new Set(btcDeletedActiveIds);
      nextDeleted.add(id);
      setBtcDeletedActiveIds(nextDeleted);
      persistDeletedActiveSureIdsByKey(BTC_LOCAL_DELETED_ACTIVE_KEY, nextDeleted);

      setBtcLocalSureHistory((prev) => {
        const filtered = prev.filter((h) => !(h.id === id && h.status === 'ACTIVE'));
        persistLocalSureHistoryByKey(BTC_LOCAL_SURE_HISTORY_KEY, filtered);
        return filtered;
      });

      try {
        const res = await fetchWithTimeout(
          `/api/btc/sure-signals/${encodeURIComponent(id)}`,
          { method: 'DELETE' },
          10_000
        );
        if (res.ok) {
          const json = await res.json().catch(() => ({}));
          if (json.sureStatus) {
            applyIncomingBtcSureStatus(json.sureStatus as SureSignalScanStatus);
          } else {
            setBtcSureStatus((prev) =>
              prev ? { ...prev, history: prev.history.filter((h) => h.id !== id) } : prev
            );
          }
        } else if (res.status === 404) {
          setBtcSureStatus((prev) =>
            prev ? { ...prev, history: prev.history.filter((h) => h.id !== id) } : prev
          );
        }
      } catch {
        // Ignore transient network error while deleting BTC SURE signal
      }
    },
    [applyIncomingBtcSureStatus, btcDeletedActiveIds]
  );

  useEffect(() => {
    const handleGestureUnlock = () => {
      if (isPhoneAlertsEnabled()) {
        void unlockAlertAudio();
      }
    };
    const handleVisibilityUnlock = () => {
      if (!document.hidden && isPhoneAlertsEnabled()) {
        void unlockAlertAudio();
      }
    };
    window.addEventListener('pointerdown', handleGestureUnlock, { passive: true });
    window.addEventListener('keydown', handleGestureUnlock, { passive: true });
    document.addEventListener('visibilitychange', handleVisibilityUnlock);
    return () => {
      window.removeEventListener('pointerdown', handleGestureUnlock);
      window.removeEventListener('keydown', handleGestureUnlock);
      document.removeEventListener('visibilitychange', handleVisibilityUnlock);
    };
  }, []);

  useEffect(() => {
    const unsubPreview = subscribeInAppAlertPreview((detail) => {
      setBannerAlert({
        market: detail.market ?? activeMarketRef.current,
        kind: 'TEST',
        customTitle: detail.title,
        customBody: detail.body,
      });
    });

    const handleSwMessage = (event: MessageEvent) => {
      const msg = event.data as
        | {
            type?: string;
            payload?: {
              title?: string;
              body?: string;
              url?: string;
              kind?: string;
            };
          }
        | undefined;
      if (!msg || msg.type !== 'LEADERS_PUSH_RECEIVED') return;

      if (isPhoneAlertsEnabled()) {
        void playSureSignalAlertFeedback();
      }

      if (msg.payload?.kind === 'TEST' && msg.payload.title) {
        setBannerAlert({
          market: activeMarketRef.current,
          kind: 'TEST',
          customTitle: msg.payload.title,
          customBody: msg.payload.body,
        });
        return;
      }

      if (msg.payload?.url?.includes('market=BTCUSD')) {
        void fetchBtcSureStatus();
      } else {
        void fetchSureStatus();
      }
    };

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', handleSwMessage);
    }

    return () => {
      unsubPreview();
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', handleSwMessage);
      }
    };
  }, [fetchSureStatus, fetchBtcSureStatus]);

  useEffect(() => {
    void syncWebPushSubscriptionIfEnabled();
    return subscribeNotificationPermissionSync((perm) => {
      if (perm === 'granted') {
        void syncWebPushSubscriptionIfEnabled();
      }
    });
  }, []);

  // Hydrate both markets on mount and refresh inactive market status/reports every 60s
  useEffect(() => {
    void fetchReports();
    void fetchBtcReports();
    void fetchSureStatus();
    void fetchBtcSureStatus();
    void fetchNewsCalendar(false);
    void fetchQuote();
    void fetchBtcQuote();

    const sureFallbackTimer = window.setInterval(() => {
      if (!document.hidden) {
        void fetchSureStatus();
        void fetchBtcSureStatus();
        void fetchNewsCalendar(false);
      }
    }, 60_000);

    return () => {
      window.clearInterval(sureFallbackTimer);
    };
  }, [
    fetchReports,
    fetchBtcReports,
    fetchSureStatus,
    fetchBtcSureStatus,
    fetchNewsCalendar,
    fetchQuote,
    fetchBtcQuote,
  ]);

  // Dedicated real-time SSE + adaptive quote poll tied cleanly to activeMarket
  useEffect(() => {
    let cancelled = false;
    let timerId: number | null = null;
    let reconnectTimerId: number | null = null;
    let reconnectAttempts = 0;
    let eventSource: EventSource | null = null;

    const isBtc = activeMarket === 'BTCUSD';
    const streamUrl = isBtc ? '/api/btc/market/stream' : '/api/market/stream';
    const pullQuote = isBtc ? fetchBtcQuote : fetchQuote;
    const pullSure = isBtc ? fetchBtcSureStatus : fetchSureStatus;
    const applyQuote = isBtc ? applyIncomingBtcQuote : applyIncomingQuote;
    const applySure = isBtc ? applyIncomingBtcSureStatus : applyIncomingSureStatus;
    const streamStampRef = isBtc ? btcLastStreamAtRef : lastStreamAtRef;
    const activePollRef = isBtc ? btcPollStateRef : pollStateRef;

    const clearScheduled = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };

    const clearReconnectTimer = () => {
      if (reconnectTimerId !== null) {
        window.clearTimeout(reconnectTimerId);
        reconnectTimerId = null;
      }
    };

    const closeStream = () => {
      clearReconnectTimer();
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
    };

    const openStream = () => {
      closeStream();
      if (cancelled || document.hidden || typeof EventSource === 'undefined') return;
      try {
        const es = new EventSource(streamUrl);
        es.onopen = () => {
          reconnectAttempts = 0;
          if (!cancelled) {
            void pullSure();
          }
        };
        es.onmessage = (event) => {
          if (cancelled) return;
          try {
            const payload = JSON.parse(event.data) as { quote?: MarketQuote };
            if (payload?.quote) {
              streamStampRef.current = Date.now();
              applyQuote(payload.quote, payload.quote.freshness !== 'UNAVAILABLE');
            }
          } catch {
            // Ignore malformed SSE tick frame
          }
        };
        es.addEventListener('sure_signal', (event) => {
          if (cancelled) return;
          try {
            const payload = JSON.parse((event as MessageEvent<string>).data) as {
              status?: SureSignalScanStatus;
              newSignal?: SureSignalEntry;
            };
            applySure(payload.status ?? null, {
              explicitNewSignal: payload.newSignal,
            });
          } catch {
            // Ignore malformed sure_signal frame
          }
        });
        es.addEventListener('sure_outcome', (event) => {
          if (cancelled) return;
          try {
            const payload = JSON.parse((event as MessageEvent<string>).data) as {
              status?: SureSignalScanStatus;
              closedSignal?: SureSignalEntry;
            };
            applySure(payload.status ?? null, {
              explicitClosedSignal: payload.closedSignal,
            });
          } catch {
            // Ignore malformed sure_outcome frame
          }
        });
        es.addEventListener('sure_status', (event) => {
          if (cancelled) return;
          try {
            const payload = JSON.parse((event as MessageEvent<string>).data) as {
              status?: SureSignalScanStatus;
            };
            if (payload.status) {
              applySure(payload.status);
            }
          } catch {
            // Ignore malformed sure_status frame
          }
        });
        es.addEventListener('news_status', (event) => {
          if (cancelled) return;
          try {
            const payload = JSON.parse((event as MessageEvent<string>).data) as {
              protection?: NewsProtectionState;
              calendar?: EconomicCalendarPayload;
            };
            if (payload.protection) {
              setNewsProtection(payload.protection);
            }
            if (payload.calendar) {
              setNewsCalendar(payload.calendar);
              setNewsError(null);
              setNewsLoading(false);
            }
          } catch {
            // Ignore malformed news_status frame
          }
        });
        es.onerror = () => {
          if (cancelled || document.hidden) return;
          closeStream();
          const backoffMs = Math.min(15_000, 2_000 * Math.pow(2, Math.min(3, reconnectAttempts)));
          reconnectAttempts += 1;
          reconnectTimerId = window.setTimeout(() => {
            if (!cancelled && !document.hidden) {
              openStream();
            }
          }, backoffMs);
        };
        eventSource = es;
      } catch {
        // Fallback to HTTP polling if EventSource is unavailable
      }
    };

    const scheduleNext = (delayMs: number) => {
      clearScheduled();
      if (cancelled || document.hidden) return;
      timerId = window.setTimeout(async () => {
        if (cancelled) return;
        const streamHealthy = Date.now() - streamStampRef.current < 4_500;
        const nextDelay =
          document.hidden || streamHealthy
            ? activePollRef.current.currentIntervalMs || STANDARD_POLL_INTERVAL_MS
            : await pullQuote();
        if (!cancelled) {
          scheduleNext(nextDelay);
        }
      }, delayMs);
    };

    const startLiveSync = async () => {
      openStream();
      const nextDelay = await pullQuote();
      if (!cancelled) {
        scheduleNext(nextDelay);
      }
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        clearScheduled();
        closeStream();
      } else {
        reconnectAttempts = 0;
        void startLiveSync();
        void fetchSureStatus();
        void fetchBtcSureStatus();
        void fetchNewsCalendar(false);
      }
    };

    void startLiveSync();
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      cancelled = true;
      clearScheduled();
      closeStream();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [
    activeMarket,
    applyIncomingQuote,
    applyIncomingBtcQuote,
    applyIncomingSureStatus,
    applyIncomingBtcSureStatus,
    fetchNewsCalendar,
    fetchQuote,
    fetchBtcQuote,
    fetchSureStatus,
    fetchBtcSureStatus,
  ]);

  const handleReportSaved = useCallback((report: AnalysisReport) => {
    setReports((prev) => {
      if (prev.some((r) => r.id === report.id)) return prev;
      return [report, ...prev];
    });
  }, []);

  const handleBtcReportSaved = useCallback((report: AnalysisReport) => {
    setBtcReports((prev) => {
      if (prev.some((r) => r.id === report.id)) return prev;
      return [report, ...prev];
    });
  }, []);

  const handleDeleteReport = useCallback(async (id: string) => {
    try {
      const res = await fetchWithTimeout(
        `/api/reports/${encodeURIComponent(id)}`,
        { method: 'DELETE' },
        10_000
      );
      if (res.ok || res.status === 404) {
        setReports((prev) => prev.filter((r) => r.id !== id));
      }
    } catch {
      // Ignore transient network error while deleting report
    }
  }, []);

  const handleDeleteBtcReport = useCallback(async (id: string) => {
    try {
      const res = await fetchWithTimeout(
        `/api/btc/reports/${encodeURIComponent(id)}`,
        { method: 'DELETE' },
        10_000
      );
      if (res.ok || res.status === 404) {
        setBtcReports((prev) => prev.filter((r) => r.id !== id));
      }
    } catch {
      // Ignore transient network error while deleting BTC report
    }
  }, []);

  const handleGoToTrade = useCallback(() => {
    setActiveTab('TRADE');
  }, []);

  const handleManualNewsRefresh = useCallback(() => {
    void fetchNewsCalendar(true);
  }, [fetchNewsCalendar]);

  const handleSelectMarket = useCallback((nextMarket: MarketAsset) => {
    setMarketMenuOpen(false);
    setActiveMarket(nextMarket);
    if (nextMarket === 'BTCUSD') {
      void fetchBtcQuote();
      void fetchBtcSureStatus();
      void fetchBtcReports();
    } else {
      void fetchQuote();
      void fetchSureStatus();
      void fetchReports();
    }
  }, [fetchBtcQuote, fetchBtcSureStatus, fetchBtcReports, fetchQuote, fetchSureStatus, fetchReports]);

  // Merged XAUUSD SURE history & status (filtered to fresh New Year 2027 window)
  const effectiveSureHistory = useMemo(() => {
    const serverHistory = sureStatus?.history ?? [];
    return filterSignalsAfterResetCutoff(
      mergeSureSignalHistories(serverHistory, localSureHistory)
    ).filter((entry) => !(entry.status === 'ACTIVE' && deletedActiveIds.has(entry.id)));
  }, [sureStatus?.history, localSureHistory, deletedActiveIds]);

  const effectiveSureStatus = useMemo<SureSignalScanStatus | null>(() => {
    if (!sureStatus) {
      if (effectiveSureHistory.length === 0) return null;
      const activeFromBackup = effectiveSureHistory.find((h) => h.status === 'ACTIVE') ?? null;
      return {
        scanning: false,
        tradeLocked: Boolean(activeFromBackup),
        lastScannedAt: null,
        nextScanAt: null,
        scanIntervalMs: 60_000,
        monitoringMode: 'REALTIME_SPOT_BBO',
        marketState: activeFromBackup
          ? activeFromBackup.direction === 'BUY'
            ? 'SURE_BUY'
            : 'SURE_SELL'
          : 'NO_SURE_SIGNAL',
        latestPrice: null,
        latestConfidencePct: activeFromBackup?.confidencePct ?? 0,
        latestScore: activeFromBackup?.combinedScore ?? 0,
        latestSetupScore: activeFromBackup?.setupScore ?? 0,
        latestAdx: activeFromBackup?.adxValue ?? null,
        reason: 'Restoring saved SURE history & synchronizing live market telemetry...',
        checks: [],
        activeSignal: effectiveSureHistory[0] ?? null,
        history: effectiveSureHistory,
        stats: computeClientSureStats(effectiveSureHistory),
      };
    }

    const activeFromMerged = effectiveSureHistory.find((h) => h.status === 'ACTIVE') ?? null;
    const serverActiveFresh =
      sureStatus.activeSignal &&
      filterSignalsAfterResetCutoff([sureStatus.activeSignal]).length > 0
        ? sureStatus.activeSignal
        : null;
    const isNewsBlockedNow =
      (newsProtection ?? sureStatus.newsProtection)?.blocked === true ||
      sureStatus.marketState === 'NEWS_PAUSED';
    const nextSpotlight = isNewsBlockedNow
      ? null
      : activeFromMerged ?? serverActiveFresh ?? effectiveSureHistory[0] ?? null;

    return {
      ...sureStatus,
      tradeLocked: Boolean(activeFromMerged || (serverActiveFresh && serverActiveFresh.status === 'ACTIVE')),
      activeSignal: nextSpotlight,
      history: effectiveSureHistory,
      stats: computeClientSureStats(effectiveSureHistory),
    };
  }, [sureStatus, effectiveSureHistory, newsProtection]);

  // Merged BTCUSD SURE history & status (filtered to fresh New Year 2027 window)
  const effectiveBtcSureHistory = useMemo(() => {
    const serverHistory = btcSureStatus?.history ?? [];
    return filterSignalsAfterResetCutoff(
      mergeSureSignalHistories(serverHistory, btcLocalSureHistory)
    ).filter((entry) => !(entry.status === 'ACTIVE' && btcDeletedActiveIds.has(entry.id)));
  }, [btcSureStatus?.history, btcLocalSureHistory, btcDeletedActiveIds]);

  const effectiveBtcSureStatus = useMemo<SureSignalScanStatus | null>(() => {
    if (!btcSureStatus) {
      if (effectiveBtcSureHistory.length === 0) return null;
      const activeFromBackup = effectiveBtcSureHistory.find((h) => h.status === 'ACTIVE') ?? null;
      return {
        scanning: false,
        tradeLocked: Boolean(activeFromBackup),
        lastScannedAt: null,
        nextScanAt: null,
        scanIntervalMs: 60_000,
        monitoringMode: 'REALTIME_SPOT_BBO',
        marketState: activeFromBackup
          ? activeFromBackup.direction === 'BUY'
            ? 'SURE_BUY'
            : 'SURE_SELL'
          : 'NO_SURE_SIGNAL',
        latestPrice: null,
        latestConfidencePct: activeFromBackup?.confidencePct ?? 0,
        latestScore: activeFromBackup?.combinedScore ?? 0,
        latestSetupScore: activeFromBackup?.setupScore ?? 0,
        latestAdx: activeFromBackup?.adxValue ?? null,
        reason: 'Restoring saved BTC SURE history & synchronizing live market telemetry...',
        checks: [],
        activeSignal: effectiveBtcSureHistory[0] ?? null,
        history: effectiveBtcSureHistory,
        stats: computeClientSureStats(effectiveBtcSureHistory),
      };
    }

    const activeFromMerged = effectiveBtcSureHistory.find((h) => h.status === 'ACTIVE') ?? null;
    const serverActiveFresh =
      btcSureStatus.activeSignal &&
      filterSignalsAfterResetCutoff([btcSureStatus.activeSignal]).length > 0
        ? btcSureStatus.activeSignal
        : null;
    const isNewsBlockedNow =
      (newsProtection ?? btcSureStatus.newsProtection)?.blocked === true ||
      btcSureStatus.marketState === 'NEWS_PAUSED';
    const nextSpotlight = isNewsBlockedNow
      ? null
      : activeFromMerged ?? serverActiveFresh ?? effectiveBtcSureHistory[0] ?? null;

    return {
      ...btcSureStatus,
      tradeLocked: Boolean(activeFromMerged || (serverActiveFresh && serverActiveFresh.status === 'ACTIVE')),
      activeSignal: nextSpotlight,
      history: effectiveBtcSureHistory,
      stats: computeClientSureStats(effectiveBtcSureHistory),
    };
  }, [btcSureStatus, effectiveBtcSureHistory, newsProtection]);

  // Persist merged real SURE histories to localStorage mirrors (clearing stale pre-reset records)
  useEffect(() => {
    persistLocalSureHistoryByKey(LOCAL_SURE_HISTORY_KEY, effectiveSureHistory);
  }, [effectiveSureHistory]);

  useEffect(() => {
    persistLocalSureHistoryByKey(BTC_LOCAL_SURE_HISTORY_KEY, effectiveBtcSureHistory);
  }, [effectiveBtcSureHistory]);

  // Restore any orphaned ACTIVE signal for XAUUSD
  useEffect(() => {
    if (!serverSureHydrated) return;
    const serverHistory = sureStatus?.history ?? [];
    const serverIds = new Set(serverHistory.map((h) => h.id));
    const orphanActive = effectiveSureHistory.find(
      (entry) =>
        entry.status === 'ACTIVE' &&
        !serverIds.has(entry.id) &&
        !deletedActiveIds.has(entry.id) &&
        !restoredActiveIdsRef.current.has(entry.id)
    );
    if (!orphanActive) return;

    restoredActiveIdsRef.current.add(orphanActive.id);
    void fetchWithTimeout(
      '/api/sure-signals/sync-active',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entry: orphanActive }),
      },
      12_000
    )
      .then(async (res) => {
        if (!res.ok) return;
        const json = await res.json().catch(() => null);
        if (json?.sureStatus) {
          applyIncomingSureStatus(json.sureStatus as SureSignalScanStatus);
        }
      })
      .catch(() => {
        restoredActiveIdsRef.current.delete(orphanActive.id);
      });
  }, [
    serverSureHydrated,
    sureStatus?.history,
    effectiveSureHistory,
    deletedActiveIds,
    applyIncomingSureStatus,
  ]);

  // Restore any orphaned ACTIVE signal for BTCUSD
  useEffect(() => {
    if (!btcServerSureHydrated) return;
    const serverHistory = btcSureStatus?.history ?? [];
    const serverIds = new Set(serverHistory.map((h) => h.id));
    const orphanActive = effectiveBtcSureHistory.find(
      (entry) =>
        entry.status === 'ACTIVE' &&
        !serverIds.has(entry.id) &&
        !btcDeletedActiveIds.has(entry.id) &&
        !btcRestoredActiveIdsRef.current.has(entry.id)
    );
    if (!orphanActive) return;

    btcRestoredActiveIdsRef.current.add(orphanActive.id);
    void fetchWithTimeout(
      '/api/btc/sure-signals/sync-active',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entry: orphanActive }),
      },
      12_000
    )
      .then(async (res) => {
        if (!res.ok) return;
        const json = await res.json().catch(() => null);
        if (json?.sureStatus) {
          applyIncomingBtcSureStatus(json.sureStatus as SureSignalScanStatus);
        }
      })
      .catch(() => {
        btcRestoredActiveIdsRef.current.delete(orphanActive.id);
      });
  }, [
    btcServerSureHydrated,
    btcSureStatus?.history,
    effectiveBtcSureHistory,
    btcDeletedActiveIds,
    applyIncomingBtcSureStatus,
  ]);

  const currentEffectiveSureStatus =
    activeMarket === 'BTCUSD' ? effectiveBtcSureStatus : effectiveSureStatus;
  const currentReportsCount = activeMarket === 'BTCUSD' ? btcReports.length : reports.length;
  const currentUnreadSureAlert = activeMarket === 'BTCUSD' ? unreadSureAlertBtc : unreadSureAlertXau;

  const effectiveNewsProtection =
    newsProtection ?? currentEffectiveSureStatus?.newsProtection ?? newsCalendar?.protection ?? null;
  const isNewsPaused =
    effectiveNewsProtection?.blocked === true || currentEffectiveSureStatus?.marketState === 'NEWS_PAUSED';
  const activeTradeLocked = (currentEffectiveSureStatus?.tradeLocked ?? false) && !isNewsPaused;
  const navSureMarketState = currentEffectiveSureStatus?.marketState;

  return (
    <div
      className={`min-h-screen flex flex-col ${
        activeTab === 'PROFILE' ? 'bg-[#F5EEDB] text-[#09090B]' : 'bg-transparent text-[#F4F7FC]'
      }`}
    >
      {/* Compact Sticky Top Bar (54px) */}
      <header className="sticky top-0 z-30 h-[54px] bg-[#040915]/[0.97] border-b border-[#D4AF37]/40">
        <div className="max-w-7xl mx-auto h-full px-3 sm:px-6 flex items-center justify-between gap-2">
          <div ref={marketMenuContainerRef} className="relative flex items-center shrink-0">
            <button
              type="button"
              onClick={() => setMarketMenuOpen((prev) => !prev)}
              aria-haspopup="menu"
              aria-expanded={marketMenuOpen}
              aria-label={`Switch market asset (current: LEADERS ${activeMarket})`}
              className="min-h-[44px] pr-2 -ml-1 pl-1 rounded-xl flex items-center gap-2 whitespace-nowrap hover:bg-white/[0.04] transition-colors cursor-pointer"
            >
              <span className="w-7 h-7 rounded-full bg-black overflow-hidden flex items-center justify-center shrink-0">
                <img
                  src={
                    activeMarket === 'BTCUSD'
                      ? '/assets/btc-symbol-only.png'
                      : '/assets/aistudio/IMG_20261206_205322_bcaa87c1.png'
                  }
                  alt={`LEADERS ${activeMarket}`}
                  className={
                    activeMarket === 'BTCUSD'
                      ? 'w-full h-full object-contain'
                      : 'w-full h-full object-contain scale-110'
                  }
                />
              </span>
              <span className="text-sm sm:text-base font-display font-bold tracking-tight whitespace-nowrap">
                <span className="text-white">LEADERS</span>{' '}
                <span className="text-[#F5D061]">{activeMarket}</span>
              </span>
              <ChevronDown
                className={`w-4 h-4 text-[#F5D061] transition-transform duration-150 shrink-0 ${
                  marketMenuOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {marketMenuOpen && (
              <div
                role="menu"
                aria-label="Select Market"
                className="absolute left-0 top-[52px] z-50 w-68 rounded-2xl royal-card p-1.5 space-y-1 shadow-[0_18px_40px_-10px_rgba(0,0,0,0.92)]"
              >
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={activeMarket === 'XAUUSD'}
                  onClick={() => handleSelectMarket('XAUUSD')}
                  className={`w-full min-h-[48px] px-3 py-2 rounded-xl flex items-center justify-between gap-2.5 text-left transition-colors cursor-pointer ${
                    activeMarket === 'XAUUSD'
                      ? 'bg-[#D4AF37]/15 border border-[#D4AF37]/30'
                      : 'border border-transparent hover:bg-white/[0.04]'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="w-7 h-7 rounded-full bg-black border border-[#D4AF37]/30 overflow-hidden flex items-center justify-center shrink-0">
                      <img
                        src="/assets/aistudio/IMG_20261206_205322_bcaa87c1.png"
                        alt="XAUUSD"
                        className="w-full h-full object-contain scale-110"
                      />
                    </span>
                    <div className="min-w-0">
                      <div className="text-xs font-display font-bold tracking-tight">
                        <span className="text-zinc-100">LEADERS</span>{' '}
                        <span className="text-[#F5D061]">XAUUSD</span>
                      </div>
                      <div className="text-[11px] font-mono text-zinc-400">
                        Spot Gold · XAU/USD
                      </div>
                    </div>
                  </div>
                  {activeMarket === 'XAUUSD' && (
                    <Check className="w-4 h-4 text-[#F5D061] shrink-0" />
                  )}
                </button>

                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={activeMarket === 'BTCUSD'}
                  onClick={() => handleSelectMarket('BTCUSD')}
                  className={`w-full min-h-[48px] px-3 py-2 rounded-xl flex items-center justify-between gap-2.5 text-left transition-colors cursor-pointer ${
                    activeMarket === 'BTCUSD'
                      ? 'bg-[#D4AF37]/15 border border-[#D4AF37]/30'
                      : 'border border-transparent hover:bg-white/[0.04]'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="w-7 h-7 rounded-full bg-black overflow-hidden flex items-center justify-center shrink-0">
                      <img
                        src="/assets/btc-symbol-only.png"
                        alt="BTCUSD"
                        className="w-full h-full object-contain"
                      />
                    </span>
                    <div className="min-w-0">
                      <div className="text-xs font-display font-bold tracking-tight">
                        <span className="text-zinc-100">LEADERS</span>{' '}
                        <span className="text-[#F5D061]">BTCUSD</span>
                      </div>
                      <div className="text-[11px] font-mono text-zinc-400">
                        Spot Bitcoin · BTC/USD · 24/7
                      </div>
                    </div>
                  </div>
                  {activeMarket === 'BTCUSD' && (
                    <Check className="w-4 h-4 text-[#F5D061] shrink-0" />
                  )}
                </button>
              </div>
            )}
          </div>

          {activeMarket === 'BTCUSD' ? <BtcHeaderPriceStatus /> : <HeaderPriceStatus />}
        </div>
      </header>

      {!isOnline && (
        <div className="fixed bottom-[66px] left-3 z-40 flex items-center gap-2 rounded-full bg-amber-500 px-3 py-1 text-[11px] font-semibold text-[#09090B] shadow-lg">
          <span className="h-1.5 w-1.5 rounded-full bg-[#09090B] animate-pulse" />
          Offline — Cached View
        </div>
      )}

      {/* Floating In-App Heads-Up Alert Banner when a SURE signal, TP/SL outcome, or test alert triggers */}
      {bannerAlert && !(isNewsPaused && bannerAlert.kind === 'NEW') && (
        <div className="fixed top-[58px] left-3 right-3 sm:left-6 sm:right-6 z-50 pointer-events-none">
          <div
            className={`pointer-events-auto max-w-2xl mx-auto rounded-2xl border px-4 py-3 flex flex-wrap items-center justify-between gap-2.5 shadow-[0_16px_36px_-10px_rgba(0,0,0,0.92)] ${
              bannerAlert.kind === 'TEST'
                ? 'border-[#F5D061]/55 bg-[#0A162C] text-[#FFE28A]'
                : bannerAlert.kind === 'AMBIGUOUS'
                ? 'border-amber-500/45 bg-[#19150A] text-amber-300'
                : bannerAlert.kind === 'TP_HIT' ||
                  (bannerAlert.kind === 'NEW' && bannerAlert.entry?.direction === 'BUY')
                ? 'border-emerald-500/45 bg-[#071A15] text-emerald-300'
                : 'border-rose-500/45 bg-[#1C0B10] text-rose-300'
            }`}
          >
            <div className="flex items-start sm:items-center gap-2 text-xs font-mono min-w-0 flex-1">
              {bannerAlert.kind === 'TEST' ? (
                <Bell className="w-4 h-4 text-[#F5D061] shrink-0 mt-0.5 sm:mt-0 animate-bounce" />
              ) : bannerAlert.entry?.direction === 'BUY' ? (
                <ArrowUp className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5 sm:mt-0" />
              ) : (
                <ArrowDown className="w-4 h-4 text-red-400 shrink-0 mt-0.5 sm:mt-0" />
              )}
              {bannerAlert.kind === 'TEST' ? (
                <div className="min-w-0">
                  <div className="font-bold text-[#F5D061]">
                    {bannerAlert.customTitle || 'Phone Alerts Active'}
                  </div>
                  {bannerAlert.customBody && (
                    <div className="text-[11px] text-zinc-200 leading-snug">
                      {bannerAlert.customBody}
                    </div>
                  )}
                </div>
              ) : (
                <>
                  <span className="px-1.5 py-0.5 rounded bg-white/10 text-[10px] font-bold text-[#F5D061] shrink-0">
                    {bannerAlert.market === 'BTCUSD' ? 'BTC/USD' : 'XAU/USD'}
                  </span>
                  {bannerAlert.kind === 'NEW' && bannerAlert.entry ? (
                    <>
                      <span className="font-bold">SURE {bannerAlert.entry.direction}</span>
                      <span className="text-zinc-200">
                        ${safeFixed(bannerAlert.entry.spotPrice)} · Score{' '}
                        {bannerAlert.entry.setupScore ?? bannerAlert.entry.confidencePct}/100 · TP $
                        {safeFixed(bannerAlert.entry.tradeLevels?.takeProfit1)}
                      </span>
                    </>
                  ) : bannerAlert.entry ? (
                    <>
                      <span className="font-bold">
                        {bannerAlert.kind === 'TP_HIT'
                          ? 'TP HIT'
                          : bannerAlert.kind === 'SL_HIT'
                          ? 'SL HIT'
                          : 'AMBIGUOUS'}{' '}
                        · SURE {bannerAlert.entry.direction}
                      </span>
                      <span className="text-zinc-200">
                        Close ${safeFixed(bannerAlert.entry.closePrice ?? bannerAlert.entry.spotPrice)} (
                        {safeNumber(bannerAlert.entry.pnlPoints) >= 0 ? '+' : ''}
                        {safeFixed(bannerAlert.entry.pnlPoints, 2, '0.00')} pts)
                      </span>
                    </>
                  ) : null}
                </>
              )}
            </div>
            <div className="flex items-center gap-2 ml-auto shrink-0">
              {bannerAlert.kind !== 'TEST' && (
                <button
                  type="button"
                  onClick={() => {
                    const targetMarket = bannerAlert.market;
                    setActiveMarket(targetMarket);
                    setActiveTab('SURE');
                    if (targetMarket === 'BTCUSD') {
                      setUnreadSureAlertBtc(false);
                    } else {
                      setUnreadSureAlertXau(false);
                    }
                    setBannerAlert(null);
                  }}
                  className="px-2.5 py-1 rounded-lg bg-[#D4AF37] text-[#09090B] text-[11px] font-semibold cursor-pointer"
                >
                  Open SURE
                </button>
              )}
              <button
                type="button"
                onClick={() => setBannerAlert(null)}
                aria-label="Dismiss alert"
                className="p-1 text-zinc-400 hover:text-zinc-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Content */}
      <main
        className={
          activeTab === 'PROFILE'
            ? 'flex-1 w-full flex flex-col pb-[58px]'
            : 'flex-1 w-full max-w-7xl mx-auto px-3 sm:px-6 pt-3 pb-20'
        }
      >
        {activeMarket === 'XAUUSD' ? (
          <div className={activeTab === 'TRADE' ? 'block' : 'hidden'} aria-hidden={activeTab !== 'TRADE'}>
            <TradeView
              isActive={activeTab === 'TRADE' && activeMarket === 'XAUUSD'}
              reports={reports}
              reportsLoading={reportsLoading}
              newsProtection={effectiveNewsProtection}
              onRefreshQuote={fetchQuote}
              onReportSaved={handleReportSaved}
              onDeleteReport={handleDeleteReport}
              onNewsProtectionSync={setNewsProtection}
            />
          </div>
        ) : (
          <div className={activeTab === 'TRADE' ? 'block' : 'hidden'} aria-hidden={activeTab !== 'TRADE'}>
            <BtcTradeView
              isActive={activeTab === 'TRADE' && activeMarket === 'BTCUSD'}
              reports={btcReports}
              reportsLoading={btcReportsLoading}
              newsProtection={effectiveNewsProtection}
              onRefreshQuote={fetchBtcQuote}
              onReportSaved={handleBtcReportSaved}
              onDeleteReport={handleDeleteBtcReport}
              onNewsProtectionSync={setNewsProtection}
            />
          </div>
        )}

        {activeTab === 'NEWS' ? (
          <NewsCalendarView
            calendar={newsCalendar}
            loading={newsLoading}
            refreshing={newsRefreshing}
            error={newsError}
            onRefresh={handleManualNewsRefresh}
          />
        ) : activeTab === 'SURE' ? (
          activeMarket === 'BTCUSD' ? (
            <BtcSureSignalsView
              sureStatus={effectiveBtcSureStatus}
              newsProtection={effectiveNewsProtection}
              loading={btcSureLoading}
              onDeleteHistoryItem={handleDeleteBtcSureSignal}
            />
          ) : (
            <SureSignalsView
              sureStatus={effectiveSureStatus}
              newsProtection={effectiveNewsProtection}
              loading={sureLoading}
              onDeleteHistoryItem={handleDeleteSureSignal}
            />
          )
        ) : activeTab === 'SIGNALS' ? (
          activeMarket === 'BTCUSD' ? (
            <BtcSignalsView
              reports={btcReports}
              newsProtection={effectiveNewsProtection}
              loading={btcReportsLoading}
              onDeleteReport={handleDeleteBtcReport}
              onGoToTrade={handleGoToTrade}
            />
          ) : (
            <SignalsView
              reports={reports}
              newsProtection={effectiveNewsProtection}
              loading={reportsLoading}
              onDeleteReport={handleDeleteReport}
              onGoToTrade={handleGoToTrade}
            />
          )
        ) : activeTab === 'PROFILE' ? (
          <ProfileView />
        ) : null}
      </main>

      {/* Bottom Navigation — Trade | News | Sure | Signal | Profile */}
      <nav
        aria-label="Primary Bottom Navigation"
        className="fixed bottom-0 left-0 right-0 z-40 h-[58px] bg-[#040915]/[0.98] border-t border-[#D4AF37]/25 pb-[env(safe-area-inset-bottom)]"
      >
        <div className="max-w-xl mx-auto h-full grid grid-cols-5 items-center px-1.5 gap-0.5">
          <button
            type="button"
            onClick={() => setActiveTab('TRADE')}
            className={`min-h-[44px] rounded-xl flex flex-col items-center justify-center gap-0.5 transition-colors cursor-pointer ${
              activeTab === 'TRADE'
                ? 'text-[#F5D061]'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <CandlestickChart className="w-[18px] h-[18px]" />
            <span className="text-[10px] font-medium tracking-wide whitespace-nowrap">
              Trade
            </span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('NEWS')}
            aria-label="Economic News Calendar"
            className={`relative min-h-[44px] rounded-xl flex flex-col items-center justify-center gap-0.5 transition-colors cursor-pointer ${
              activeTab === 'NEWS'
                ? 'text-[#F5D061]'
                : isNewsPaused || effectiveNewsProtection?.warningActive
                ? 'text-red-400 hover:text-red-300'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            {(isNewsPaused || effectiveNewsProtection?.warningActive) && (
              <span className="absolute top-1.5 right-3 w-2 h-2 rounded-full bg-red-500 animate-pulse" />
            )}
            <Newspaper className="w-[18px] h-[18px]" />
            <span className="text-[10px] font-medium tracking-wide whitespace-nowrap">
              News
            </span>
          </button>

          <div className="h-full flex items-center justify-center px-0.5">
            <button
              type="button"
              onClick={() => {
                setActiveTab('SURE');
                if (activeMarket === 'BTCUSD') {
                  setUnreadSureAlertBtc(false);
                  void fetchBtcSureStatus();
                } else {
                  setUnreadSureAlertXau(false);
                  void fetchSureStatus();
                }
              }}
              aria-label="Sure Signal Auto Scanner"
              className={`relative w-full h-[46px] px-1.5 rounded-xl flex flex-col items-center justify-center gap-[2px] border transition-colors cursor-pointer overflow-hidden ${
                isNewsPaused
                  ? 'border-red-400/75 bg-gradient-to-b from-red-600/30 via-red-950/80 to-[#14060A] text-red-100'
                  : activeTradeLocked && navSureMarketState === 'SURE_BUY'
                  ? 'border-emerald-400/75 bg-gradient-to-b from-emerald-500/30 via-emerald-950/80 to-[#04140F] text-emerald-100'
                  : activeTradeLocked && navSureMarketState === 'SURE_SELL'
                  ? 'border-red-400/75 bg-gradient-to-b from-red-500/30 via-red-950/80 to-[#14060A] text-red-100'
                  : activeTab === 'SURE'
                  ? 'border-[#FFE28A] bg-gradient-to-b from-[#FFF0A8] via-[#E5C158] to-[#C29724] text-[#09090B] shadow-[0_0_20px_-2px_rgba(245,208,97,0.7),inset_0_1px_0_rgba(255,255,255,0.6)]'
                  : 'border-[#D4AF37]/55 bg-gradient-to-b from-[#1E1A11] via-[#0F131D] to-[#060911] text-[#F5D061] shadow-[inset_0_1px_0_rgba(245,208,97,0.28)]'
              }`}
            >
              {currentUnreadSureAlert && !isNewsPaused && (
                <span className="absolute top-1 right-1.5 z-10 w-2 h-2 rounded-full bg-[#FFE28A] ring-2 ring-[#040915] animate-pulse" />
              )}
              <SureIconBadge
                variant="nav"
                active={activeTab === 'SURE'}
                tone={
                  isNewsPaused
                    ? 'paused'
                    : activeTradeLocked && navSureMarketState === 'SURE_BUY'
                    ? 'buy'
                    : activeTradeLocked && navSureMarketState === 'SURE_SELL'
                    ? 'sell'
                    : 'gold'
                }
              />
              <span
                className={`relative z-[1] text-[10px] leading-none font-display font-bold tracking-[0.08em] uppercase whitespace-nowrap ${
                  activeTab === 'SURE' &&
                  !isNewsPaused &&
                  !(
                    activeTradeLocked &&
                    (navSureMarketState === 'SURE_BUY' || navSureMarketState === 'SURE_SELL')
                  )
                    ? 'text-[#09090B]'
                    : ''
                }`}
              >
                {isNewsPaused
                  ? 'NO TRADE'
                  : activeTradeLocked && navSureMarketState === 'SURE_BUY'
                  ? 'BUY'
                  : activeTradeLocked && navSureMarketState === 'SURE_SELL'
                  ? 'SELL'
                  : 'SURE'}
              </span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => setActiveTab('SIGNALS')}
            className={`min-h-[44px] rounded-xl flex flex-col items-center justify-center gap-0.5 transition-colors cursor-pointer ${
              activeTab === 'SIGNALS'
                ? 'text-[#F5D061]'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <FileText className="w-[18px] h-[18px]" />
            <span className="text-[10px] font-medium tracking-wide whitespace-nowrap">
              Signal{currentReportsCount > 0 ? ` (${currentReportsCount})` : ''}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('PROFILE')}
            className={`min-h-[44px] rounded-xl flex flex-col items-center justify-center gap-0.5 transition-colors cursor-pointer ${
              activeTab === 'PROFILE'
                ? 'text-[#F5D061]'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <User className="w-[18px] h-[18px]" />
            <span className="text-[10px] font-medium tracking-wide whitespace-nowrap">
              Profile
            </span>
          </button>
        </div>
      </nav>
    </div>
  );
}
