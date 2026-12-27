import { useMemo, useState } from 'react';
import { Bar, Line } from 'react-chartjs-2';
import { Plus } from 'lucide-react';
import { getChartColors } from '../../lib/chartSetup';
import { getTranslations } from '../../lib/i18n';
import { saveEnvMetric } from '../../lib/firestoreService';
import type { Lang, QhseDataBundle } from '../../types/qhse';
import { EmptyState, Field, inputCls, KpiTile, Modal, PageHeader, primaryBtnCls, secondaryBtnCls, textActionBtnCls } from '../ui/Primitives';

interface Props {
  orgId: string;
  bundle: QhseDataBundle;
  siteId: string;
  lang: Lang;
  dark: boolean;
  onRefresh: () => Promise<void>;
}

export function EnvironmentModule({ orgId, bundle, siteId, lang, dark, onRefresh }: Props) {
  const t = getTranslations(lang);
  const colors = getChartColors(dark);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({
    id: '' as string | undefined,
    siteId: siteId !== 'all' ? siteId : bundle.sites[0]?.id || '',
    period: new Date().toISOString().slice(0, 7),
    electricityKwh: 0,
    waterM3: 0,
    wasteTotalKg: 0,
    wasteRecycledKg: 0,
    wasteHazardousKg: 0,
    sourceNote: '',
  });

  const rows = useMemo(
    () =>
      bundle.envMetrics
        .filter((e) => siteId === 'all' || e.siteId === siteId)
        .sort((a, b) => a.period.localeCompare(b.period)),
    [bundle.envMetrics, siteId]
  );

  const totalElec = rows.reduce((s, r) => s + r.electricityKwh, 0);
  const totalWater = rows.reduce((s, r) => s + r.waterM3, 0);
  const totalWaste = rows.reduce((s, r) => s + r.wasteTotalKg, 0);
  const totalRecycled = rows.reduce((s, r) => s + r.wasteRecycledKg, 0);
  const totalHaz = rows.reduce((s, r) => s + r.wasteHazardousKg, 0);
  const recyclingPct = totalWaste > 0 ? Math.round((totalRecycled / totalWaste) * 100) : 0;

  const siteCode = (id: string) => bundle.sites.find((s) => s.id === id)?.code || id;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.siteId || !/^\d{4}-\d{2}$/.test(form.period)) return;
    setSaving(true);
    try {
      await saveEnvMetric(orgId, form);
      setOpen(false);
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const labels = rows.map((r) => `${r.period} (${siteCode(r.siteId)})`);

  return (
    <div className="space-y-6">
      <PageHeader
        title={t.env.title}
        subtitle={t.env.subtitle}
        actions={
          <button
            type="button"
            disabled={bundle.sites.length === 0}
            onClick={() => {
              setForm({
                id: undefined, siteId: siteId !== 'all' ? siteId : bundle.sites[0]?.id || '',
                period: new Date().toISOString().slice(0, 7), electricityKwh: 0, waterM3: 0,
                wasteTotalKg: 0, wasteRecycledKg: 0, wasteHazardousKg: 0, sourceNote: '',
              });
              setOpen(true);
            }}
            className={primaryBtnCls}
          >
            <Plus className="w-4 h-4" />
            {t.env.addMetric}
          </button>
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <KpiTile label={t.env.electricity} value={totalElec.toLocaleString()} subtext={`~${Math.round(totalElec * 0.45).toLocaleString()} kg CO₂`} />
        <KpiTile label={t.env.water} value={totalWater.toLocaleString()} />
        <KpiTile label={t.env.wasteTotal} value={totalWaste.toLocaleString()} subtext={`${totalHaz.toLocaleString()} kg haz.`} tone={totalHaz > 0 ? 'amber' : 'default'} />
        <KpiTile label={t.env.recyclingPct} value={totalWaste > 0 ? `${recyclingPct}%` : '—'} subtext={`${totalRecycled.toLocaleString()} kg`} tone={recyclingPct >= 50 ? 'emerald' : 'default'} />
      </div>

      {rows.length === 0 ? (
        <EmptyState title={t.noData} />
      ) : (
        <>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 mb-4">{t.env.trendEnergy}</h2>
              <div className="h-60">
                <Line
                  data={{
                    labels,
                    datasets: [
                      { label: t.env.electricity, data: rows.map((r) => r.electricityKwh), borderColor: colors.teal, backgroundColor: colors.teal, tension: 0.3 },
                      { label: t.env.water, data: rows.map((r) => r.waterM3), borderColor: colors.sky, backgroundColor: colors.sky, tension: 0.3 },
                    ],
                  }}
                  options={{
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: { legend: { labels: { color: colors.text } } },
                    scales: {
                      x: { ticks: { color: colors.muted }, grid: { display: false } },
                      y: { beginAtZero: true, ticks: { color: colors.muted }, grid: { color: colors.grid } },
                    },
                  }}
                />
              </div>
            </div>

            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 mb-4">{t.env.trendWaste}</h2>
              <div className="h-60">
                <Bar
                  data={{
                    labels,
                    datasets: [
                      { label: t.env.wasteTotal, data: rows.map((r) => r.wasteTotalKg), backgroundColor: colors.slate, borderRadius: 4 },
                      { label: t.env.wasteRecycled, data: rows.map((r) => r.wasteRecycledKg), backgroundColor: colors.emerald, borderRadius: 4 },
                      { label: t.env.wasteHazardous, data: rows.map((r) => r.wasteHazardousKg), backgroundColor: colors.red, borderRadius: 4 },
                    ],
                  }}
                  options={{
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: { legend: { labels: { color: colors.text } } },
                    scales: {
                      x: { ticks: { color: colors.muted }, grid: { display: false } },
                      y: { beginAtZero: true, ticks: { color: colors.muted }, grid: { color: colors.grid } },
                    },
                  }}
                />
              </div>
            </div>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                    <th className="text-start px-4 py-3">{t.env.period}</th>
                    <th className="text-start px-3 py-3">{t.dashboard.siteCode}</th>
                    <th className="text-end px-3 py-3">{t.env.electricity}</th>
                    <th className="text-end px-3 py-3">{t.env.water}</th>
                    <th className="text-end px-3 py-3">{t.env.wasteTotal}</th>
                    <th className="text-end px-3 py-3">{t.env.wasteRecycled}</th>
                    <th className="text-end px-3 py-3">{t.env.wasteHazardous}</th>
                    <th className="text-end px-3 py-3">{t.env.recyclingPct}</th>
                    <th className="text-end px-4 py-3">{t.actionsCol}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {rows.map((r) => {
                    const pct = r.wasteTotalKg > 0 ? Math.round((r.wasteRecycledKg / r.wasteTotalKg) * 100) : 0;
                    return (
                      <tr key={r.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="px-4 py-3 font-mono-num text-xs font-medium whitespace-nowrap">{r.period}</td>
                        <td className="px-3 py-3 font-mono-num text-xs text-slate-500 whitespace-nowrap">{siteCode(r.siteId)}</td>
                        <td className="px-3 py-3 text-end font-mono-num text-xs">{r.electricityKwh.toLocaleString()}</td>
                        <td className="px-3 py-3 text-end font-mono-num text-xs">{r.waterM3.toLocaleString()}</td>
                        <td className="px-3 py-3 text-end font-mono-num text-xs">{r.wasteTotalKg.toLocaleString()}</td>
                        <td className="px-3 py-3 text-end font-mono-num text-xs text-emerald-700 dark:text-emerald-400">{r.wasteRecycledKg.toLocaleString()}</td>
                        <td className="px-3 py-3 text-end font-mono-num text-xs text-red-700 dark:text-red-400">{r.wasteHazardousKg.toLocaleString()}</td>
                        <td className="px-3 py-3 text-end font-mono-num text-xs font-semibold">{pct}%</td>
                        <td className="px-4 py-3 text-end whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => {
                              setForm({
                                id: r.id, siteId: r.siteId, period: r.period, electricityKwh: r.electricityKwh,
                                waterM3: r.waterM3, wasteTotalKg: r.wasteTotalKg, wasteRecycledKg: r.wasteRecycledKg,
                                wasteHazardousKg: r.wasteHazardousKg, sourceNote: r.sourceNote || '',
                              });
                              setOpen(true);
                            }}
                            className={textActionBtnCls}
                          >
                            {t.edit}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      <Modal open={open} onClose={() => setOpen(false)} title={t.env.addMetric} size="lg">
        <form onSubmit={handleSave} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t.selectSite} required>
              <select value={form.siteId} onChange={(e) => setForm({ ...form, siteId: e.target.value })} className={inputCls}>
                {bundle.sites.map((s) => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}
              </select>
            </Field>
            <Field label={t.env.period} required>
              <input value={form.period} placeholder="2026-12" pattern="^\d{4}-\d{2}$" onChange={(e) => setForm({ ...form, period: e.target.value })} className={inputCls} required />
            </Field>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <Field label={t.env.electricity} required><input type="number" min={0} value={form.electricityKwh} onChange={(e) => setForm({ ...form, electricityKwh: Number(e.target.value) })} className={inputCls} required /></Field>
            <Field label={t.env.water} required><input type="number" min={0} value={form.waterM3} onChange={(e) => setForm({ ...form, waterM3: Number(e.target.value) })} className={inputCls} required /></Field>
            <Field label={t.env.wasteTotal} required><input type="number" min={0} value={form.wasteTotalKg} onChange={(e) => setForm({ ...form, wasteTotalKg: Number(e.target.value) })} className={inputCls} required /></Field>
            <Field label={t.env.wasteRecycled} required><input type="number" min={0} value={form.wasteRecycledKg} onChange={(e) => setForm({ ...form, wasteRecycledKg: Number(e.target.value) })} className={inputCls} required /></Field>
            <Field label={t.env.wasteHazardous} required><input type="number" min={0} value={form.wasteHazardousKg} onChange={(e) => setForm({ ...form, wasteHazardousKg: Number(e.target.value) })} className={inputCls} required /></Field>
          </div>
          <Field label={t.env.sourceNote}><input value={form.sourceNote} onChange={(e) => setForm({ ...form, sourceNote: e.target.value })} className={inputCls} /></Field>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpen(false)} className={secondaryBtnCls}>{t.cancel}</button>
            <button type="submit" disabled={saving} className={primaryBtnCls}>{saving ? t.saving : t.save}</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
