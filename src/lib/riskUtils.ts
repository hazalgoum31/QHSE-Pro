export type RiskBand = 'low' | 'medium' | 'high' | 'critical';

export function computeRiskScore(severity: number, probability: number): number {
  const s = Math.max(1, Math.min(5, Math.round(severity)));
  const p = Math.max(1, Math.min(5, Math.round(probability)));
  return s * p;
}

export function getRiskBand(score: number): RiskBand {
  if (score >= 17) return 'critical';
  if (score >= 10) return 'high';
  if (score >= 5) return 'medium';
  return 'low';
}

export function computeReductionPct(initialScore: number, residualScore: number): number {
  if (initialScore <= 0) return 0;
  const pct = ((initialScore - residualScore) / initialScore) * 100;
  return Math.round(pct * 10) / 10;
}

export function getRiskBandClasses(band: RiskBand): string {
  switch (band) {
    case 'critical':
      return 'text-red-700 dark:text-red-400';
    case 'high':
      return 'text-amber-700 dark:text-amber-400';
    case 'medium':
      return 'text-sky-700 dark:text-sky-400';
    default:
      return 'text-emerald-700 dark:text-emerald-400';
  }
}

export function getMatrixCellBg(score: number, isSelected: boolean): string {
  const ring = isSelected ? 'ring-2 ring-slate-900 dark:ring-white ring-offset-1 dark:ring-offset-slate-900' : '';
  if (score >= 17) {
    return `bg-red-100 text-red-900 dark:bg-red-950/70 dark:text-red-200 hover:bg-red-200 dark:hover:bg-red-900/80 ${ring}`;
  }
  if (score >= 10) {
    return `bg-amber-100 text-amber-900 dark:bg-amber-950/70 dark:text-amber-200 hover:bg-amber-200 dark:hover:bg-amber-900/80 ${ring}`;
  }
  if (score >= 5) {
    return `bg-sky-100 text-sky-900 dark:bg-sky-950/60 dark:text-sky-200 hover:bg-sky-200 dark:hover:bg-sky-900/70 ${ring}`;
  }
  return `bg-emerald-100 text-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200 hover:bg-emerald-200 dark:hover:bg-emerald-900/70 ${ring}`;
}

/**
 * Computes TF (Frequency Rate) and TG (Severity Rate)
 * TF = (Number of LTI * 1,000,000) / Total Work Hours
 * TG = (Lost Work Days * 1,000) / Total Work Hours
 */
export function computeSafetyRates(ltiCount: number, lostWorkDays: number, totalWorkHours: number) {
  if (totalWorkHours <= 0) {
    return { tf: 0, tg: 0 };
  }
  const tf = Math.round(((ltiCount * 1_000_000) / totalWorkHours) * 100) / 100;
  const tg = Math.round(((lostWorkDays * 1_000) / totalWorkHours) * 100) / 100;
  return { tf, tg };
}

export function isDateOverdue(dateStr?: string): boolean {
  if (!dateStr) return false;
  const today = new Date().toISOString().slice(0, 10);
  return dateStr < today;
}

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export function formatShortDate(value: unknown): string {
  if (!value) return '—';
  if (typeof value === 'string') return value.slice(0, 10);
  if (typeof value === 'object' && value !== null && 'toDate' in value && typeof (value as { toDate: () => Date }).toDate === 'function') {
    return (value as { toDate: () => Date }).toDate().toISOString().slice(0, 10);
  }
  return '—';
}

export function formatTimestamp(value: unknown): string {
  if (!value) return '—';
  if (typeof value === 'string') return value.replace('T', ' ').slice(0, 16);
  if (typeof value === 'object' && value !== null && 'toDate' in value && typeof (value as { toDate: () => Date }).toDate === 'function') {
    return (value as { toDate: () => Date }).toDate().toISOString().replace('T', ' ').slice(0, 16);
  }
  return '—';
}
