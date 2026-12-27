import { useMemo, useState } from 'react';
import { Download, Printer } from 'lucide-react';
import { downloadCsv, printCurrentReport } from '../../lib/exportUtils';
import { getTranslations } from '../../lib/i18n';
import { computeReductionPct, computeSafetyRates, todayIso } from '../../lib/riskUtils';
import type { Lang, QhseDataBundle } from '../../types/qhse';
import { EmptyState, FilterTabs, PageHeader, primaryBtnCls, secondaryBtnCls } from '../ui/Primitives';

interface Props {
  bundle: QhseDataBundle;
  siteId: string;
  lang: Lang;
}

type ReportType = 'risks' | 'fire' | 'incidents' | 'capa';

export function ReportsModule({ bundle, siteId, lang }: Props) {
  const t = getTranslations(lang);
  const [report, setReport] = useState<ReportType>('risks');

  const siteCode = (id: string) => bundle.sites.find((s) => s.id === id)?.code || id;
  const scoped = <T extends { siteId: string }>(arr: T[]) => arr.filter((x) => siteId === 'all' || x.siteId === siteId);

  const tableData = useMemo(() => {
    if (report === 'risks') {
      const items = scoped(bundle.risks);
      return {
        filename: `QHSE_Risks_${siteId}_${todayIso()}`,
        headers: [t.risk.code, t.dashboard.siteCode, t.risk.process, t.risk.potentialHazard, t.risk.initialView, t.risk.residualView, t.risk.reduction, t.risk.ownerName, t.fire.status],
        rows: items.map((r) => [
          r.code, siteCode(r.siteId), r.process, r.potentialHazard,
          r.initialScore, r.residualScore, `${computeReductionPct(r.initialScore, r.residualScore)}%`,
          r.ownerName, r.status,
        ]),
      };
    }
    if (report === 'fire') {
      const items = scoped(bundle.fireEquipment);
      return {
        filename: `QHSE_Fire_${siteId}_${todayIso()}`,
        headers: [t.fire.code, t.dashboard.siteCode, t.fire.type, t.fire.zone, t.fire.capacity, t.fire.nextInspection, t.fire.hydroTest, t.fire.status],
        rows: items.map((f) => [
          f.code, siteCode(f.siteId), t.fire.types[f.type], f.zone, f.capacity || '',
          f.nextInspectionDate || '', f.hydroTestDate || '', f.status,
        ]),
      };
    }
    if (report === 'incidents') {
      const items = scoped(bundle.incidents);
      const lti = items.filter((i) => i.type === 'lti').length;
      const lost = items.reduce((s, i) => s + (i.lostWorkDays || 0), 0);
      const hrs = bundle.sites.filter((s) => siteId === 'all' || s.id === siteId).reduce((s, x) => s + (x.workHoursMonth || 0) * 12, 0);
      const rates = computeSafetyRates(lti, lost, hrs);
      return {
        filename: `QHSE_Incidents_${siteId}_${todayIso()}`,
        summary: `TF=${rates.tf} · TG=${rates.tg} · LTI=${lti} · ${t.dashboard.lostDays}=${lost}`,
        headers: [t.incidents.code, t.incidents.date, t.dashboard.siteCode, t.incidents.type, t.incidents.headline, t.incidents.location, t.incidents.lostWorkDays, t.incidents.status],
        rows: items.map((i) => [
          i.code, i.date, siteCode(i.siteId), t.incidents.types[i.type], i.title, i.location, i.lostWorkDays, i.status,
        ]),
      };
    }
    const items = scoped(bundle.actions);
    return {
      filename: `QHSE_CAPA_${siteId}_${todayIso()}`,
      headers: [t.capa.code, t.dashboard.siteCode, t.capa.source, t.capa.headline, t.capa.priority, t.capa.assignee, t.capa.dueDate, t.capa.status],
      rows: items.map((a) => [
        a.code, siteCode(a.siteId), t.capa.sources[a.sourceType], a.title, a.priority, a.assigneeName, a.dueDate, a.status,
      ]),
    };
  }, [report, bundle, siteId, t]);

  return (
    <div className="space-y-6">
      <PageHeader
        title={t.reports.title}
        subtitle={t.reports.subtitle}
        actions={
          <>
            <button type="button" onClick={printCurrentReport} className={secondaryBtnCls}>
              <Printer className="w-4 h-4" />
              {t.printPdf}
            </button>
            <button
              type="button"
              disabled={tableData.rows.length === 0}
              onClick={() => downloadCsv(tableData.filename, tableData.headers, tableData.rows)}
              className={primaryBtnCls}
            >
              <Download className="w-4 h-4" />
              {t.exportCsv}
            </button>
          </>
        }
      />

      <FilterTabs
        active={report}
        onChange={setReport}
        tabs={[
          { id: 'risks', label: t.reports.riskReport },
          { id: 'fire', label: t.reports.fireReport },
          { id: 'incidents', label: t.reports.incidentReport },
          { id: 'capa', label: t.reports.capaReport },
        ]}
      />

      <div className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-3">
        <span>{t.reports.generatedAt}: <strong className="font-mono-num">{todayIso()}</strong></span>
        <span>·</span>
        <span>{t.reports.rowsCount}: <strong className="font-mono-num">{tableData.rows.length}</strong></span>
        {'summary' in tableData && tableData.summary && (
          <>
            <span>·</span>
            <span className="font-mono-num font-medium text-slate-700 dark:text-slate-300">{tableData.summary}</span>
          </>
        )}
        <span className="no-print">· {t.reports.csvNote}</span>
      </div>

      {tableData.rows.length === 0 ? (
        <EmptyState title={t.noData} />
      ) : (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                  {tableData.headers.map((h) => (
                    <th key={h} className="text-start px-4 py-3 whitespace-nowrap">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {tableData.rows.map((row, rIdx) => (
                  <tr key={rIdx} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    {row.map((cell, cIdx) => (
                      <td key={cIdx} className={`px-4 py-2.5 text-xs text-slate-700 dark:text-slate-300 ${typeof cell === 'number' ? 'font-mono-num' : ''}`}>
                        {String(cell ?? '—')}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
