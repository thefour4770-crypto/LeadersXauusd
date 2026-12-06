import fs from 'node:fs/promises';
import path from 'node:path';
import type { AnalysisReport } from '../src/types/market.ts';

const DEFAULT_DATA_DIR = path.resolve(process.cwd(), 'data');
let btcReportsFile = path.join(DEFAULT_DATA_DIR, 'btc-reports.json');
const MAX_REPORTS = 100;

let writeLock: Promise<void> = Promise.resolve();

export function setBtcReportsStoreFile(filePath: string): void {
  btcReportsFile = path.resolve(filePath);
}

function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeLock.then(fn, fn);
  writeLock = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

async function ensureStoreFile(): Promise<AnalysisReport[]> {
  await fs.mkdir(path.dirname(btcReportsFile), { recursive: true });
  try {
    const raw = await fs.readFile(btcReportsFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed as AnalysisReport[];
    }
  } catch {
    // Missing or corrupt file initialized below
  }
  await fs.writeFile(btcReportsFile, '[]', 'utf8');
  return [];
}

async function writeReportsAtomic(reports: AnalysisReport[]): Promise<void> {
  await fs.mkdir(path.dirname(btcReportsFile), { recursive: true });
  const tmpFile = `${btcReportsFile}.tmp`;
  await fs.writeFile(tmpFile, JSON.stringify(reports, null, 2), 'utf8');
  await fs.rename(tmpFile, btcReportsFile);
}

export async function listBtcReports(): Promise<AnalysisReport[]> {
  return withLock(async () => {
    const reports = await ensureStoreFile();
    return [...reports].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
  });
}

export async function getBtcReportById(id: string): Promise<AnalysisReport | null> {
  return withLock(async () => {
    const reports = await ensureStoreFile();
    return reports.find((r) => r.id === id) ?? null;
  });
}

export async function saveBtcReport(report: AnalysisReport): Promise<AnalysisReport> {
  return withLock(async () => {
    const reports = await ensureStoreFile();
    const updated = [report, ...reports.filter((r) => r.id !== report.id)].slice(0, MAX_REPORTS);
    await writeReportsAtomic(updated);
    return report;
  });
}

export async function deleteBtcReportById(id: string): Promise<boolean> {
  return withLock(async () => {
    const reports = await ensureStoreFile();
    const filtered = reports.filter((r) => r.id !== id);
    if (filtered.length === reports.length) {
      return false;
    }
    await writeReportsAtomic(filtered);
    return true;
  });
}
