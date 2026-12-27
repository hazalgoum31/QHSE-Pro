import { Bar, Doughnut } from 'react-chartjs-2';
import { getChartColors } from '../../lib/chartSetup';
import { getTranslations } from '../../lib/i18n';
import { computeReductionPct, getRiskBand } from '../../lib/riskUtils';
import type { Lang, QhseDataBundle } from '../../types/qhse';
import { KpiTile, PageHeader } from '../ui/Primitives';

interface Props {
  bundle: QhseDataBundle;
  siteId: string;
  lang: Lang;
  dark: boolean;
}

export function SiteDashboard({ bundle, siteId, lang, dark }: Props) {
  const t = getTranslations(lang);
  const colors = getChartColors(dark);
  const match = (sId: string) => siteId === 'all' || sId === siteId;

  const site = bundle.sites.find((s) => s.id === siteId);
  const risks = bundle.risks.filter((r) => match(r.siteId) && r.status === 'active');
  const fire = bundle.fireEquipment.filter((f) => match(f.siteId));
  const incidents = bundle.incidents.filter((i) => match(i.siteId));
  const env = bundle.envMetrics.filter((e) => match(e.siteId));
  const actions = bundle.actions.filter((a) => match(a.siteId));

  const lti = incidents.filter((i) => i.type === 'lti').length;
  const minor = incidents.filter((i) => i.type === 'minor_injury').length;
  const workAcc = incidents.filter((i) => i.type === 'work_accident').length;
  const nearMiss = incidents.filter((i) => i.type === 'near_miss').length;
  const stopCards = incidents.filter((i) => i.type === 'stop_card').length;
  const lostDays = incidents.reduce((sum, i) => sum + (i.lostWorkDays || 0), 0);

  const avgReduction =
    risks.length > 0
      ? Math.round(
          (risks.reduce((s, r) => s + computeReductionPct(r.initialScore, r.residualScore), 0) / risks.length) * 10
        ) / 10
      : 0;

  const totalKwh = env.reduce((s, e) => s + e.electricityKwh, 0);
  const totalWater = env.reduce((s, e) => s + e.waterM3, 0);
  const totalWaste = env.reduce((s, e) => s + e.wasteTotalKg, 0);
  const totalRecycled = env.reduce((s, e) => s + e.wasteRecycledKg, 0);
  const recoveryPct = totalWaste > 0 ? Math.round((totalRecycled / totalWaste) * 100) : 0;

  const fireComp = fire.filter((f) => f.status === 'compliant').length;
  const firePct = fire.length > 0 ? Math.round((fireComp / fire.length) * 100) : 0;

  const bands = ['low', 'medium', 'high', 'critical'] as const;
  const initBandCounts = bands.map((b) => risks.filter((r) => getRiskBand(r.initialScore) === b).length);
  const resBandCounts = bands.map((b) => risks.filter((r) => getRiskBand(r.residualScore) === b).length);

  return (
    <div className="space-y-6">
      <PageHeader
        title={site ? `${t.dashboard.siteTitle} · ${site.name}` : t.dashboard.siteTitle}
        subtitle={site ? `${site.code} · ${site.region}${site.managerName ? ` · ${site.managerName}` : ''}` : t.dashboard.siteSubtitle}
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <KpiTile label={t.dashboard.ltiCount} value={lti} subtext={`${lostDays} ${t.dashboard.lostDays}`} tone={lti > 0 ? 'red' : 'emerald'} />
        <KpiTile label={t.dashboard.nearMiss} value={nearMiss} subtext={`${stopCards} ${t.dashboard.stopCards}`} tone="teal" />
        <KpiTile label={t.dashboard.avgReduction} value={`${avgReduction}%`} subtext={`${risks.length} ${t.dashboard.activeRisks}`} tone="emerald" />
        <KpiTile label={t.dashboard.fireCompliance} value={fire.length > 0 ? `${firePct}%` : '—'} subtext={`${fireComp}/${fire.length} ${t.dashboard.totalAssets}`} tone={firePct >= 80 ? 'emerald' : 'amber'} />
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <KpiTile label={t.dashboard.workAccidents} value={workAcc} subtext={`${minor} ${t.dashboard.minorInjuries}`} />
        <KpiTile label={t.dashboard.openCapa} value={actions.filter((a) => a.status === 'open' || a.status === 'in_progress').length} subtext={`${actions.filter((a) => a.status === 'verified').length} ${t.verified}`} />
        <KpiTile label={t.dashboard.energyKwh} value={totalKwh.toLocaleString()} subtext={`${totalWater.toLocaleString()} m³`} />
        <KpiTile label={t.dashboard.wasteRecovery} value={totalWaste > 0 ? `${recoveryPct}%` : '—'} subtext={`${totalRecycled.toLocaleString()} / ${totalWaste.toLocaleString()} kg`} tone={recoveryPct >= 50 ? 'emerald' : 'default'} />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 mb-4">
            {t.dashboard.riskByBand}
          </h2>
          <div className="h-64">
            <Bar
              data={{
                labels: [t.risk.bandLow, t.risk.bandMedium, t.risk.bandHigh, t.risk.bandCritical],
                datasets: [
                  { label: t.risk.initialView, data: initBandCounts, backgroundColor: colors.amber, borderRadius: 4 },
                  { label: t.risk.residualView, data: resBandCounts, backgroundColor: colors.teal, borderRadius: 4 },
                ],
              }}
              options={{
                responsive: true,
                maintainAspectRatio: false,
                plugins: { legend: { labels: { color: colors.text } } },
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
            {t.dashboard.incidentsBreakdown}
          </h2>
          <div className="h-64 flex items-center justify-center">
            {incidents.length > 0 ? (
              <Doughnut
                data={{
                  labels: [
                    t.incidents.types.lti,
                    t.incidents.types.work_accident,
                    t.incidents.types.minor_injury,
                    t.incidents.types.near_miss,
                    t.incidents.types.stop_card,
                  ],
                  datasets: [
                    {
                      data: [lti, workAcc, minor, nearMiss, stopCards],
                      backgroundColor: [colors.red, colors.amber, colors.sky, colors.tealSoft, colors.emerald],
                      borderWidth: 0,
                    },
                  ],
                }}
                options={{
                  responsive: true,
                  maintainAspectRatio: false,
                  cutout: '60%',
                  plugins: { legend: { position: 'bottom', labels: { color: colors.text, font: { size: 11 } } } },
                }}
              />
            ) : (
              <p className="text-sm text-slate-500">{t.noData}</p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
