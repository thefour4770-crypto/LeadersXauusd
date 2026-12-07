import type { SureSignalEntry } from '../src/types/market.ts';
import { sendPushNotificationToAll } from './webPushStore.ts';

function formatPrice(value: unknown, fallback = '0.00'): string {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(2) : fallback;
}

export async function sendBtcSureSignalWebPush(entry: SureSignalEntry): Promise<void> {
  const score = entry.setupScore ?? entry.confidencePct ?? 0;
  const entryPrice = formatPrice(entry.spotPrice);
  const sl = formatPrice(entry.tradeLevels?.stopLoss);
  const tp = formatPrice(entry.tradeLevels?.takeProfit1);
  const rr = entry.riskRewardRatio || entry.tradeLevels?.rewardRiskRatio1 || '1 : 1.50';

  await sendPushNotificationToAll({
    title: `BTC/USD SURE ${entry.direction} — $${entryPrice}`,
    body: `Score ${score}/100 · R:R ${rr} · SL $${sl} · TP $${tp} · Tap to open SURE tab`,
    tag: `leaders-btc-sure-${entry.id}`,
    url: '/?market=BTCUSD&tab=SURE',
    requireInteraction: true,
    renotify: true,
    silent: false,
    vibrate: [240, 100, 240, 100, 320],
    kind: 'NEW',
    signalId: entry.id,
  });
}

export async function sendBtcSureOutcomeWebPush(entry: SureSignalEntry): Promise<void> {
  if (entry.status !== 'TP_HIT' && entry.status !== 'SL_HIT' && entry.status !== 'AMBIGUOUS') {
    return;
  }

  const label =
    entry.status === 'TP_HIT'
      ? 'BTC/USD TP HIT'
      : entry.status === 'SL_HIT'
      ? 'BTC/USD SL HIT'
      : 'BTC/USD AMBIGUOUS';
  const closePrice = formatPrice(entry.closePrice ?? entry.spotPrice);
  const rawPnl =
    typeof entry.pnlPoints === 'number' && Number.isFinite(entry.pnlPoints) ? entry.pnlPoints : 0;
  const pnlSign = rawPnl >= 0 ? '+' : '';
  const pnlText = `${pnlSign}${rawPnl.toFixed(2)} pts`;

  await sendPushNotificationToAll({
    title: `${label} · SURE ${entry.direction}`,
    body: `Closed at $${closePrice} (${pnlText}). Auto scanner unlocked for next BTC/USD setup.`,
    tag: `leaders-btc-outcome-${entry.id}`,
    url: '/?market=BTCUSD&tab=SURE',
    requireInteraction: true,
    renotify: true,
    silent: false,
    vibrate: entry.status === 'TP_HIT' ? [180, 90, 240] : [300, 120, 300],
    kind: entry.status,
    signalId: entry.id,
  });
}
