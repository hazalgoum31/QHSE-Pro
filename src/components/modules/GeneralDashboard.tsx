import { Bar, Doughnut } from 'react-chartjs-2';
import { getChartColors } from '../../lib/chartSetup';
import type { Lang, QhseDataBundle } from '../../types/qhse';
import { getTranslations } from '../../lib/i18n';
import { isDateOverdue } from '../../lib/riskUtils';
import { EmptyState, KpiTile, PageHeader, primaryBtnCls, textActionBtnCls } from '../ui/Primitives';

interface Props {
  bundle: QhseDataBundle;
  lang: Lang;
  dark: boolean;
  onDrillSite: (siteId: string) => void;
  onSeedSample?: () => void;
  seeding?: boolean;
}

export function GeneralDashboard({ bundle, lang, dark, onDrillSite, onSeedSample, seeding }: Props) {
  const t = getTranslations(lang);
  const colors = getChartColors(dark);

  const activeRisks = bundle.risks.filter((r) => r.status === 'active');
  const criticalRisks = activeRisks.filter((r) => r.initialScore >= 17);
  const openCapa = bundle.actions.filter((a) => a.status === 'open' || a.status === 'in_progress');
  const overdueCapa = openCapa.filter((a) => isDateOverdue(a.dueDate));
  const fireTotal = bundle.fireEquipment.length;
  const fireCompliant = bundle.fireEquipment.filter((f) => f.status === 'compliant').length;
  const firePct = fireTotal > 0 ? Math.round((fireCompliant / fireTotal) * 100) : 0;
  const ltiCount = bundle.incidents.filter((i) => i.type === 'lti').length;

  const siteRows = bundle.sites.map((s) => {
    const sRisks = activeRisks.filter((r) => r.siteId === s.id);
    const sCrit = sRisks.filter((r) => r.initialScore >= 17).length;
    const sCapa = openCapa.filter((a) => a.siteId === s.id).length;
    const sFire = bundle.fireEquipment.filter((f) => f.siteId === s.id);
    const sFireComp = sFire.filter((f) => f.status === 'compliant').length;
    const sFirePct = sFire.length > 0 ? Math.round((sFireComp / sFire.length) * 100) : 0;
    const sInc = bundle.incidents.filter((i) => i.siteId === s.id).length;
    return { site: s, risks: sRisks.length, critical: sCrit, openCapa: sCapa, firePct: sFirePct, incidents: sInc };
  });

  if (bundle.sites.length === 0) {
    return (
      <div className="space-y-6">
        <PageHeader title={t.dashboard.execTitle} subtitle={t.dashboard.execSubtitle} />
        <EmptyState
          title={t.dashboard.noSitesTitle}
          body={t.dashboard.noSitesBody}
          action={
            onSeedSample && (
              <button type="button" onClick={onSeedSample} disabled={seeding} className={primaryBtnCls}>
                {seeding ? t.saving : t.loadSampleData}
              </button>
            )
          }
        />
      </div>
    );
  }

  const barData = {
    labels: siteRows.map((r) => r.site.code),
    datasets: [
      {
        label: t.dashboard.activeRisks,
        data: siteRows.map((r) => r.risks),
        backgroundColor: colors.teal,
        borderRadius: 4,
      },
      {
        label: t.dashboard.openCapa,
        data: siteRows.map((r) => r.openCapa),
        backgroundColor: colors.amber,
        borderRadius: 4,
      },
      {
        label: t.dashboard.incidentsCount,
        data: siteRows.map((r) => r.incidents),
        backgroundColor: colors.red,
        borderRadius: 4,
      },
    ],
  };

  const capaStatusCounts = [
    bundle.actions.filter((a) => a.status === 'open').length,
    bundle.actions.filter((a) => a.status === 'in_progress').length,
    bundle.actions.filter((a) => a.status === 'completed').length,
    bundle.actions.filter((a) => a.status === 'verified').length,
  ];

  const doughnutData = {
    labels: [t.open, t.in_progress, t.completed, t.verified],
    datasets: [
      {
        data: capaStatusCounts,
        backgroundColor: [colors.red, colors.amber, colors.sky, colors.emerald],
        borderWidth: 0,
      },
    ],
  };

  return (
    <div className="space-y-6">
      <PageHeader title={t.dashboard.execTitle} subtitle={t.dashboard.execSubtitle} />

      <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
        <KpiTile label={t.dashboard.activeRisks} value={activeRisks.length} subtext={`${criticalRisks.length} ${t.dashboard.criticalRisks}`} tone={criticalRisks.length > 0 ? 'amber' : 'default'} />
        <KpiTile label={t.dashboard.openCapa} value={openCapa.length} subtext={`${overdueCapa.length} ${t.dashboard.overdueCapa}`} tone={overdueCapa.length > 0 ? 'red' : 'default'} />
        <KpiTile label={t.dashboard.fireCompliance} value={fireTotal > 0 ? `${firePct}%` : '—'} subtext={`${fireCompliant}/${fireTotal} ${t.dashboard.totalAssets}`} tone={firePct >= 80 ? 'emerald' : 'amber'} />
        <KpiTile label={t.dashboard.incidentsCount} value={bundle.incidents.length} subtext={`${ltiCount} LTI`} tone={ltiCount > 0 ? 'red' : 'default'} />
        <KpiTile label={t.admin.tabSites} value={bundle.sites.length} subtext={`${bundle.audits.length} ${t.nav.audits}`} tone="teal" />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 mb-4">
            {t.dashboard.siteComparison}
          </h2>
          <div className="h-64">
            <Bar
              data={barData}
              options={{
                responsive: true,
                maintainAspectRatio: false,
                plugins: { legend: { labels: { color: colors.text, font: { size: 12 } } } },
                scales: {
                  x: { ticks: { color: colors.muted }, grid: { display: false } },
                  y: { beginAtZero: true, ticks: { color: colors.muted, precision: 0 }, grid: { color: colors.grid } },
                },
              }}
            />
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 mb-4">
            {t.dashboard.capaStatusChart}
          </h2>
          <div className="h-64 flex items-center justify-center">
            {bundle.actions.length > 0 ? (
              <Doughnut
                data={doughnutData}
                options={{
                  responsive: true,
                  maintainAspectRatio: false,
                  cutout: '62%',
                  plugins: { legend: { position: 'bottom', labels: { color: colors.text, font: { size: 12 } } } },
                }}
              />
            ) : (
              <p className="text-sm text-slate-500">{t.noData}</p>
            )}
          </div>
        </div>
      </div>

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            {t.dashboard.siteComparison}
          </h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                <th className="text-start px-5 py-3">{t.dashboard.siteCode}</th>
                <th className="text-start px-4 py-3">{t.dashboard.siteName}</th>
                <th className="text-start px-4 py-3">{t.dashboard.region}</th>
                <th className="text-start px-4 py-3">{t.dashboard.manager}</th>
                <th className="text-end px-4 py-3">{t.dashboard.activeRisks}</th>
                <th className="text-end px-4 py-3">{t.dashboard.openCapa}</th>
                <th className="text-end px-4 py-3">{t.dashboard.compliancePct}</th>
                <th className="text-end px-5 py-3">{t.actionsCol}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
              {siteRows.map(({ site, risks, critical, openCapa: oc, firePct: fp }) => (
                <tr key={site.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                  <td className="px-5 py-3 font-mono-num text-xs font-medium text-slate-700 dark:text-slate-300">{site.code}</td>
                  <td className="px-4 py-3 font-medium text-slate-900 dark:text-slate-100">{site.name}</td>
                  <td className="px-4 py-3 text-slate-600 dark:text-slate-400">{site.region}</td>
                  <td className="px-4 py-3 text-slate-600 dark:text-slate-400">{site.managerName || '—'}</td>
                  <td className="px-4 py-3 text-end font-mono-num text-slate-800 dark:text-slate-200">
                    {risks}{critical > 0 ? <span className="ms-1.5 text-xs text-red-600 dark:text-red-400">({critical})</span> : null}
                  </td>
                  <td className="px-4 py-3 text-end font-mono-num text-slate-800 dark:text-slate-200">{oc}</td>
                  <td className="px-4 py-3 text-end font-mono-num font-medium text-slate-800 dark:text-slate-200">{fp}%</td>
                  <td className="px-5 py-3 text-end">
                    <button type="button" onClick={() => onDrillSite(site.id)} className={textActionBtnCls}>
                      {t.dashboard.drillDown}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
