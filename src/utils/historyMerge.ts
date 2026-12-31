import type {
  AnalysisReport,
  SureHistoryStats,
  SureSignalEntry,
} from '../types/market.ts';

const VALID_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export function isValidFirestoreId(id: string | undefined | null): id is string {
  return typeof id === 'string' && VALID_DOC_ID_RE.test(id);
}

// Fresh New Year 2027 reset (2027-01-01 00:00:00 IST = 2026-12-31T18:30:00.000Z)
export const SURE_HISTORY_RESET_CUTOFF_ISO = '2026-12-31T18:30:00.000Z';

function safeTimeMs(iso: string | undefined): number {
  if (!iso) return 0;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

export function filterSignalsAfterResetCutoff(
  entries: SureSignalEntry[],
  cutoffIso: string = SURE_HISTORY_RESET_CUTOFF_ISO
): SureSignalEntry[] {
  const cutoffMs = safeTimeMs(cutoffIso);
  if (cutoffMs <= 0) return entries;
  return entries.filter((entry) => safeTimeMs(entry.createdAt) >= cutoffMs);
}

function mergePartialTpFields(primary: SureSignalEntry, fallback: SureSignalEntry): SureSignalEntry {
  if (primary.partialTpHit || !fallback.partialTpHit) {
    if (primary.partialTpPrice != null || fallback.partialTpPrice == null) {
      return primary;
    }
    return { ...primary, partialTpPrice: fallback.partialTpPrice };
  }
  return {
    ...primary,
    partialTpPrice: primary.partialTpPrice ?? fallback.partialTpPrice,
    partialTpHit: fallback.partialTpHit,
    partialTpHitAt: primary.partialTpHitAt ?? fallback.partialTpHitAt,
    partialTpPnlPoints: primary.partialTpPnlPoints ?? fallback.partialTpPnlPoints,
    breakevenSlMoved: primary.breakevenSlMoved ?? fallback.breakevenSlMoved,
  };
}

function preferSureEntry(a: SureSignalEntry, b: SureSignalEntry): SureSignalEntry {
  const aClosed = a.status !== 'ACTIVE';
  const bClosed = b.status !== 'ACTIVE';
  if (aClosed && !bClosed) return mergePartialTpFields(a, b);
  if (bClosed && !aClosed) return mergePartialTpFields(b, a);
  if (aClosed && bClosed) {
    if (a.closedAt && !b.closedAt) return mergePartialTpFields(a, b);
    if (b.closedAt && !a.closedAt) return mergePartialTpFields(b, a);
    return mergePartialTpFields(a, b);
  }
  // Both ACTIVE: never regress from 1.0R partial-TP/breakeven state back to un-hedged state
  const aPartial = a.partialTpHit === true || a.breakevenSlMoved === true;
  const bPartial = b.partialTpHit === true || b.breakevenSlMoved === true;
  if (aPartial && !bPartial) return mergePartialTpFields(a, b);
  if (bPartial && !aPartial) return mergePartialTpFields(b, a);
  const aCheck = safeTimeMs(a.lastCheckedAt);
  const bCheck = safeTimeMs(b.lastCheckedAt);
  return aCheck >= bCheck ? mergePartialTpFields(a, b) : mergePartialTpFields(b, a);
}

export function mergeSureSignalHistories(
  serverHistory: SureSignalEntry[],
  firestoreHistory: SureSignalEntry[]
): SureSignalEntry[] {
  const byId = new Map<string, SureSignalEntry>();
  for (const item of firestoreHistory) {
    if (!item?.id) continue;
    const prev = byId.get(item.id);
    byId.set(item.id, prev ? preferSureEntry(item, prev) : item);
  }
  for (const item of serverHistory) {
    if (!item?.id) continue;
    const prev = byId.get(item.id);
    byId.set(item.id, prev ? preferSureEntry(item, prev) : item);
  }

  // Also guard against duplicate records created with identical timestamp, direction & entry price
  const bySignature = new Map<string, SureSignalEntry>();
  for (const item of byId.values()) {
    const sig = `${item.createdAt}|${item.direction}|${item.tradeLevels?.referencePrice ?? item.spotPrice}`;
    const prev = bySignature.get(sig);
    bySignature.set(sig, prev ? preferSureEntry(item, prev) : item);
  }

  return Array.from(bySignature.values()).sort(
    (a, b) => safeTimeMs(b.createdAt) - safeTimeMs(a.createdAt)
  );
}

export function mergeAnalysisReports(
  serverReports: AnalysisReport[],
  firestoreReports: AnalysisReport[]
): AnalysisReport[] {
  const byId = new Map<string, AnalysisReport>();
  for (const r of firestoreReports) {
    if (r?.id) byId.set(r.id, r);
  }
  for (const r of serverReports) {
    if (r?.id) byId.set(r.id, r);
  }
  return Array.from(byId.values()).sort(
    (a, b) => safeTimeMs(b.createdAt) - safeTimeMs(a.createdAt)
  );
}

function parseRiskRewardRatio(rr: string | undefined): number | null {
  if (!rr) return null;
  const parts = rr.split(':');
  const val = Number((parts[parts.length - 1] ?? '').trim());
  return Number.isFinite(val) && val > 0 ? val : null;
}

export function computeClientSureStats(history: SureSignalEntry[]): SureHistoryStats {
  const tpHits = history.filter((h) => h.status === 'TP_HIT').length;
  const slHits = history.filter((h) => h.status === 'SL_HIT').length;
  const ambiguousOutcomes = history.filter((h) => h.status === 'AMBIGUOUS').length;
  const activeSignals = history.filter((h) => h.status === 'ACTIVE').length;
  const completed = history.filter((h) => h.status !== 'ACTIVE');

  const resolvedWinsLosses = tpHits + slHits;
  const winRatePct =
    resolvedWinsLosses > 0 ? Number(((tpHits / resolvedWinsLosses) * 100).toFixed(1)) : null;

  const rrValues = completed
    .map((c) => parseRiskRewardRatio(c.riskRewardRatio ?? c.tradeLevels?.rewardRiskRatio1))
    .filter((v): v is number => v !== null);
  const avgRiskReward =
    rrValues.length > 0
      ? Number((rrValues.reduce((s, v) => s + v, 0) / rrValues.length).toFixed(2))
      : null;

  const durations = completed
    .map((c) => {
      if (typeof c.durationMs === 'number' && Number.isFinite(c.durationMs) && c.durationMs >= 0) {
        return c.durationMs;
      }
      if (c.closedAt) {
        const diff = new Date(c.closedAt).getTime() - new Date(c.createdAt).getTime();
        return Number.isFinite(diff) && diff >= 0 ? diff : null;
      }
      return null;
    })
    .filter((v): v is number => v !== null);

  const avgDurationMs =
    durations.length > 0
      ? Math.round(durations.reduce((s, v) => s + v, 0) / durations.length)
      : null;

  const pnlValues = completed
    .map((c) => c.pnlPoints)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const netPnlPoints =
    pnlValues.length > 0
      ? Number(pnlValues.reduce((s, v) => s + v, 0).toFixed(2))
      : 0;

  return {
    totalSignals: completed.length,
    tpHits,
    slHits,
    ambiguousOutcomes,
    activeSignals,
    winRatePct,
    avgRiskReward,
    avgDurationMs,
    netPnlPoints,
  };
}
