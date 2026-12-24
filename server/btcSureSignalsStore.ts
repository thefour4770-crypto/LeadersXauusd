import fs from 'node:fs/promises';
import path from 'node:path';
import type { SureHistoryStats, SureSignalEntry } from '../src/types/market.ts';

const DEFAULT_DATA_DIR = path.resolve(process.cwd(), 'data');
let btcSureSignalsFile = path.join(DEFAULT_DATA_DIR, 'btc-sure-signals.json');
const MAX_SURE_SIGNALS = 200;

let writeLock: Promise<void> = Promise.resolve();

export function setBtcSureSignalsStoreFile(filePath: string): void {
  btcSureSignalsFile = path.resolve(filePath);
}

function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeLock.then(fn, fn);
  writeLock = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function isValidBtcSureSignalRecord(entry: unknown): entry is SureSignalEntry {
  if (!entry || typeof entry !== 'object') return false;
  const candidate = entry as Partial<SureSignalEntry>;
  if (typeof candidate.id !== 'string' || !candidate.id.trim()) return false;
  if (typeof candidate.createdAt !== 'string' || !candidate.createdAt.trim()) return false;
  if (candidate.direction !== 'BUY' && candidate.direction !== 'SELL') return false;
  if (
    candidate.status !== 'ACTIVE' &&
    candidate.status !== 'TP_HIT' &&
    candidate.status !== 'SL_HIT' &&
    candidate.status !== 'AMBIGUOUS'
  ) {
    return false;
  }
  const tl = candidate.tradeLevels;
  if (
    !tl ||
    typeof tl !== 'object' ||
    !Number.isFinite(tl.referencePrice) ||
    !Number.isFinite(tl.stopLoss) ||
    !Number.isFinite(tl.takeProfit1)
  ) {
    return false;
  }
  return true;
}

function normalizeEntry(entry: SureSignalEntry): SureSignalEntry {
  const normalized: SureSignalEntry = { ...entry };
  if (normalized.closedAt && (normalized.durationMs == null || !Number.isFinite(normalized.durationMs))) {
    const startMs = Date.parse(normalized.createdAt);
    const endMs = Date.parse(normalized.closedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      normalized.durationMs = endMs - startMs;
    }
  }
  return normalized;
}

function safeTimeMs(iso: string | undefined): number {
  if (!iso) return 0;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

async function ensureStoreFile(): Promise<SureSignalEntry[]> {
  await fs.mkdir(path.dirname(btcSureSignalsFile), { recursive: true });
  try {
    const raw = await fs.readFile(btcSureSignalsFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter(isValidBtcSureSignalRecord).map(normalizeEntry);
    }
    return [];
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      await fs.writeFile(btcSureSignalsFile, '[]', 'utf8');
    }
    return [];
  }
}

async function writeAtomic(entries: SureSignalEntry[]): Promise<void> {
  await fs.mkdir(path.dirname(btcSureSignalsFile), { recursive: true });
  const tmpFile = `${btcSureSignalsFile}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;
  try {
    await fs.writeFile(tmpFile, JSON.stringify(entries, null, 2), 'utf8');
    await fs.rename(tmpFile, btcSureSignalsFile);
  } catch (err) {
    await fs.unlink(tmpFile).catch(() => {});
    throw err;
  }
}

function parseRewardRatioNumber(rrText: string): number | null {
  const match = /1\s*:\s*([0-9]+(?:\.[0-9]+)?)/.exec(rrText);
  if (!match) return null;
  const val = Number(match[1]);
  return Number.isFinite(val) && val > 0 ? val : null;
}

export function computeBtcSureHistoryStats(entries: SureSignalEntry[]): SureHistoryStats {
  const tpHits = entries.filter((e) => e.status === 'TP_HIT').length;
  const slHits = entries.filter((e) => e.status === 'SL_HIT').length;
  const ambiguousOutcomes = entries.filter((e) => e.status === 'AMBIGUOUS').length;
  const activeSignals = entries.filter((e) => e.status === 'ACTIVE').length;
  const completed = entries.filter((e) => e.status !== 'ACTIVE');
  const decided = tpHits + slHits;
  const winRatePct = decided > 0 ? Number(((tpHits / decided) * 100).toFixed(1)) : null;

  const rrValues = completed
    .map((e) => parseRewardRatioNumber(e.riskRewardRatio))
    .filter((v): v is number => v !== null);
  const avgRiskReward =
    rrValues.length > 0
      ? Number((rrValues.reduce((sum, v) => sum + v, 0) / rrValues.length).toFixed(2))
      : null;

  const durations = completed
    .map((e) => e.durationMs)
    .filter((d): d is number => typeof d === 'number' && Number.isFinite(d) && d >= 0);
  const avgDurationMs =
    durations.length > 0
      ? Math.round(durations.reduce((sum, d) => sum + d, 0) / durations.length)
      : null;

  const netPnlPoints = Number(
    completed
      .reduce((sum, e) => {
        if (typeof e.pnlPoints === 'number' && Number.isFinite(e.pnlPoints)) {
          return sum + e.pnlPoints;
        }
        return sum;
      }, 0)
      .toFixed(2)
  );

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

export async function listBtcSureSignals(): Promise<SureSignalEntry[]> {
  return withLock(async () => {
    const entries = await ensureStoreFile();
    return [...entries].sort(
      (a, b) => safeTimeMs(b.createdAt) - safeTimeMs(a.createdAt)
    );
  });
}

export async function saveBtcSureSignal(
  entry: SureSignalEntry
): Promise<{ saved: boolean; entry: SureSignalEntry; activeConflict?: SureSignalEntry }> {
  if (!isValidBtcSureSignalRecord(entry)) {
    throw new Error('Refusing to save invalid BTC/USD SURE signal entry');
  }
  return withLock(async () => {
    const entries = await ensureStoreFile();
    const sorted = [...entries].sort(
      (a, b) => safeTimeMs(b.createdAt) - safeTimeMs(a.createdAt)
    );
    const normalized = normalizeEntry(entry);

    if (normalized.status === 'ACTIVE') {
      const existingActive = sorted.find((e) => e.status === 'ACTIVE');
      if (existingActive) {
        return { saved: false, entry: existingActive, activeConflict: existingActive };
      }
    }

    const updated = [normalized, ...sorted.filter((e) => e.id !== normalized.id)].slice(0, MAX_SURE_SIGNALS);
    await writeAtomic(updated);
    return { saved: true, entry: normalized };
  });
}

export async function updateBtcSureSignal(
  id: string,
  patch: Partial<SureSignalEntry>
): Promise<SureSignalEntry | null> {
  return withLock(async () => {
    const entries = await ensureStoreFile();
    const idx = entries.findIndex((item) => item.id === id);
    if (idx === -1) return null;

    // Completed BTC SURE signals are immutable and cannot be overwritten
    if (entries[idx].status !== 'ACTIVE') {
      return entries[idx];
    }

    const updatedItem = normalizeEntry({ ...entries[idx], ...patch });
    const next = entries.map((item, i) => (i === idx ? updatedItem : item));
    await writeAtomic(next);
    return updatedItem;
  });
}

export async function deleteBtcSureSignalById(id: string): Promise<boolean> {
  return withLock(async () => {
    const entries = await ensureStoreFile();
    const filtered = entries.filter((item) => item.id !== id);
    if (filtered.length === entries.length) return false;
    await writeAtomic(filtered);
    return true;
  });
}
