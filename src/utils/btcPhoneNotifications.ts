import type { SureSignalEntry } from '../types/market.ts';
import { safeFixed, safeNumber } from './format.ts';
import {
  getNotificationPermissionState,
  hasActiveWebPushSubscription,
  isPhoneAlertsEnabled,
  playSureSignalAlertFeedback,
} from './phoneNotifications.ts';

export {
  enableAndTestPhoneAlerts,
  getNotificationPermissionState,
  isPhoneAlertsEnabled,
  playSureSignalAlertFeedback,
  reconcileSureStatusTransitions,
  sendTestPhoneNotification,
  setPhoneAlertsEnabledPref,
  subscribeNotificationPermissionSync,
  subscribePhoneAlertsPrefChange,
  unsubscribeWebPush,
  type DetectedSureNotificationEvent,
  type EnableAlertsResult,
  type NotificationPermissionState,
} from './phoneNotifications.ts';

const BTC_NOTIFIED_IDS_KEY = 'leaders_btc_notified_sure_signal_ids_v1';
const BTC_BANNER_SEEN_IDS_KEY = 'leaders_btc_banner_seen_sure_ids_v1';

type ExtendedNotificationOptions = NotificationOptions & {
  renotify?: boolean;
  vibrate?: number[];
};

function getBtcNotifiedIds(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(BTC_NOTIFIED_IDS_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((x) => typeof x === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function markBtcIdNotified(id: string): void {
  if (typeof window === 'undefined') return;
  try {
    const ids = Array.from(getBtcNotifiedIds());
    ids.unshift(id);
    window.localStorage.setItem(BTC_NOTIFIED_IDS_KEY, JSON.stringify(Array.from(new Set(ids)).slice(0, 60)));
  } catch {
    // Ignore storage errors
  }
}

export function getBtcPersistedBannerSeenIds(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(BTC_BANNER_SEEN_IDS_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((x) => typeof x === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

export function markBtcBannerSeenIds(keys: string[]): void {
  if (typeof window === 'undefined' || keys.length === 0) return;
  try {
    const merged = [...keys, ...Array.from(getBtcPersistedBannerSeenIds())];
    const unique = Array.from(new Set(merged)).slice(0, 80);
    window.localStorage.setItem(BTC_BANNER_SEEN_IDS_KEY, JSON.stringify(unique));
  } catch {
    // Ignore storage errors
  }
}

async function showBtcBrowserOrSwNotification(
  title: string,
  options: ExtendedNotificationOptions
): Promise<boolean> {
  if (getNotificationPermissionState() !== 'granted') {
    return false;
  }

  const normalizedOptions: ExtendedNotificationOptions = {
    ...options,
    renotify: options.renotify ?? Boolean(options.tag),
    requireInteraction: options.requireInteraction ?? true,
    silent: false,
    data: options.data ?? { url: '/?market=BTCUSD&tab=SURE' },
  };

  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg && typeof reg.showNotification === 'function') {
        await reg.showNotification(title, normalizedOptions);
        return true;
      }
    } catch {
      // Fallback to direct Notification constructor below
    }
  }

  try {
    new Notification(title, normalizedOptions);
    return true;
  } catch {
    return false;
  }
}

export async function notifyNewBtcSureSignalOnPhone(entry: SureSignalEntry): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  if (!isPhoneAlertsEnabled()) {
    return false;
  }

  const dedupKey = `new-${entry.id}`;
  const notified = getBtcNotifiedIds();
  if (notified.has(dedupKey) || notified.has(entry.id)) {
    return false;
  }
  markBtcIdNotified(dedupKey);

  await playSureSignalAlertFeedback();

  if (await hasActiveWebPushSubscription()) {
    return true;
  }

  const arrow = entry.direction === 'BUY' ? '▲ SURE BUY' : '▼ SURE SELL';
  const title = `${arrow} · BTC/USD $${safeFixed(entry.spotPrice)}`;
  const body = `Score ${entry.setupScore ?? entry.confidencePct}/100 · Entry $${safeFixed(
    entry.tradeLevels?.referencePrice ?? entry.spotPrice
  )} · SL $${safeFixed(entry.tradeLevels?.stopLoss)} · TP $${safeFixed(entry.tradeLevels?.takeProfit1)}`;

  return showBtcBrowserOrSwNotification(title, {
    body,
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag: `leaders-btc-sure-${entry.id}`,
    renotify: true,
    requireInteraction: true,
    vibrate: [200, 100, 200],
  });
}

export async function notifyBtcSureSignalOutcomeOnPhone(entry: SureSignalEntry): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  if (entry.status !== 'TP_HIT' && entry.status !== 'SL_HIT' && entry.status !== 'AMBIGUOUS') return false;
  if (!isPhoneAlertsEnabled()) {
    return false;
  }

  const dedupKey = `outcome-${entry.id}-${entry.status}`;
  const notified = getBtcNotifiedIds();
  if (notified.has(dedupKey)) {
    return false;
  }
  markBtcIdNotified(dedupKey);

  await playSureSignalAlertFeedback();

  if (await hasActiveWebPushSubscription()) {
    return true;
  }

  const isTp = entry.status === 'TP_HIT';
  const isAmbiguous = entry.status === 'AMBIGUOUS';
  const title = isTp
    ? `BTC/USD TP HIT · SURE ${entry.direction} Closed`
    : isAmbiguous
    ? `BTC/USD AMBIGUOUS · SURE ${entry.direction} Closed`
    : `BTC/USD SL HIT · SURE ${entry.direction} Closed`;
  const pnl = safeNumber(entry.pnlPoints);
  const pnlText = `${pnl >= 0 ? '+' : ''}${safeFixed(pnl, 2, '0.00')} pts`;
  const closeStr = `$${safeFixed(entry.closePrice ?? entry.spotPrice)}`;
  const body = `Entry $${safeFixed(entry.tradeLevels?.referencePrice ?? entry.spotPrice)} → Close ${closeStr} (${pnlText}). Auto-scanner resumed for next BTC/USD SURE signal.`;

  return showBtcBrowserOrSwNotification(title, {
    body,
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag: `leaders-btc-outcome-${entry.id}`,
    renotify: true,
    requireInteraction: true,
    vibrate: isTp ? [180, 80, 260] : [260, 100, 260],
  });
}
