import { useMemo, useState } from 'react';
import { History, Link2, Plus, Search } from 'lucide-react';
import { getTranslations } from '../../lib/i18n';
import { canArchiveRisk } from '../../lib/rbac';
import { appendRiskHistory, reviewRisk, saveCapa, saveRisk, setRiskArchiveState } from '../../lib/firestoreService';
import {
  computeReductionPct,
  computeRiskScore,
  formatTimestamp,
  getMatrixCellBg,
  getRiskBand,
  getRiskBandClasses,
  todayIso,
} from '../../lib/riskUtils';
import type {
  Lang,
  QhseDataBundle,
  Risk,
  RiskCategory,
  RiskReferenceType,
  UserProfile,
  UserRole,
} from '../../types/qhse';
import {
  EmptyState,
  Field,
  FilterTabs,
  inputCls,
  Modal,
  PageHeader,
  primaryBtnCls,
  secondaryBtnCls,
  textActionBtnCls,
} from '../ui/Primitives';

interface Props {
  orgId: string;
  bundle: QhseDataBundle;
  siteId: string;
  lang: Lang;
  role: UserRole;
  profile: UserProfile | null;
  onRefresh: () => Promise<void>;
}

const emptyForm = (defaultSiteId: string) => ({
  id: '' as string | undefined,
  siteId: defaultSiteId,
  code: `RSK-${Date.now().toString().slice(-4)}`,
  process: '',
  activity: '',
  hazardSource: '',
  potentialHazard: '',
  consequences: '',
  category: 'safety' as RiskCategory,
  referenceType: 'legal' as RiskReferenceType,
  referenceSource: '',
  ownerName: '',
  initialSeverity: 3,
  initialProbability: 3,
  controlElimination: '',
  controlSubstitution: '',
  controlEngineering: '',
  controlAdministrative: '',
  controlPpe: '',
  residualSeverity: 2,
  residualProbability: 2,
  reviewDate: todayIso(),
  reviewNote: '',
});

export function RiskManagement({ orgId, bundle, siteId, lang, role, profile, onRefresh }: Props) {
  const t = getTranslations(lang);
  const [statusTab, setStatusTab] = useState<'active' | 'archived'>('active');
  const [matrixMode, setMatrixMode] = useState<'initial' | 'residual'>('initial');
  const [selectedCell, setSelectedCell] = useState<{ s: number; p: number } | null>(null);
  const [search, setSearch] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Risk | null>(null);
  const [form, setForm] = useState(() => emptyForm(siteId !== 'all' ? siteId : bundle.sites[0]?.id || ''));
  const [saving, setSaving] = useState(false);

  const [historyRisk, setHistoryRisk] = useState<Risk | null>(null);
  const [reviewTarget, setReviewTarget] = useState<Risk | null>(null);
  const [reviewNote, setReviewNote] = useState('');
  const [reviewDate, setReviewDate] = useState(todayIso());
  const [archiveTarget, setArchiveTarget] = useState<Risk | null>(null);
  const [archiveReason, setArchiveReason] = useState('');
  const [capaTarget, setCapaTarget] = useState<Risk | null>(null);
  const [capaTitle, setCapaTitle] = useState('');
  const [capaDue, setCapaDue] = useState(todayIso());

  const scopedRisks = useMemo(
    () => bundle.risks.filter((r) => (siteId === 'all' || r.siteId === siteId)),
    [bundle.risks, siteId]
  );

  const activeRisks = scopedRisks.filter((r) => r.status === 'active');
  const archivedRisks = scopedRisks.filter((r) => r.status === 'archived');

  const filteredRisks = useMemo(() => {
    const base = statusTab === 'active' ? activeRisks : archivedRisks;
    return base.filter((r) => {
      if (selectedCell) {
        const s = matrixMode === 'initial' ? r.initialSeverity : r.residualSeverity;
        const p = matrixMode === 'initial' ? r.initialProbability : r.residualProbability;
        if (s !== selectedCell.s || p !== selectedCell.p) return false;
      }
      if (search.trim()) {
        const q = search.toLowerCase();
        return (
          r.code.toLowerCase().includes(q) ||
          r.potentialHazard.toLowerCase().includes(q) ||
          r.hazardSource.toLowerCase().includes(q) ||
          r.process.toLowerCase().includes(q) ||
          r.ownerName.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [statusTab, activeRisks, archivedRisks, selectedCell, matrixMode, search]);

  const cellCounts = useMemo(() => {
    const map: Record<string, number> = {};
    for (const r of activeRisks) {
      const s = matrixMode === 'initial' ? r.initialSeverity : r.residualSeverity;
      const p = matrixMode === 'initial' ? r.initialProbability : r.residualProbability;
      const key = `${s}-${p}`;
      map[key] = (map[key] || 0) + 1;
    }
    return map;
  }, [activeRisks, matrixMode]);

  const bandLabel = (score: number) => {
    const band = getRiskBand(score);
    return { low: t.risk.bandLow, medium: t.risk.bandMedium, high: t.risk.bandHigh, critical: t.risk.bandCritical }[band];
  };

  const catLabel = (c: RiskCategory) =>
    ({ safety: t.risk.catSafety, health: t.risk.catHealth, environment: t.risk.catEnv, quality: t.risk.catQuality, fire: t.risk.catFire }[c]);

  const openCreate = () => {
    setEditing(null);
    setForm(emptyForm(siteId !== 'all' ? siteId : bundle.sites[0]?.id || ''));
    setModalOpen(true);
  };

  const openEdit = (r: Risk) => {
    setEditing(r);
    setForm({
      id: r.id,
      siteId: r.siteId,
      code: r.code,
      process: r.process,
      activity: r.activity,
      hazardSource: r.hazardSource,
      potentialHazard: r.potentialHazard,
      consequences: r.consequences,
      category: r.category,
      referenceType: r.referenceType,
      referenceSource: r.referenceSource || '',
      ownerName: r.ownerName,
      initialSeverity: r.initialSeverity,
      initialProbability: r.initialProbability,
      controlElimination: r.controlElimination || '',
      controlSubstitution: r.controlSubstitution || '',
      controlEngineering: r.controlEngineering || '',
      controlAdministrative: r.controlAdministrative || '',
      controlPpe: r.controlPpe || '',
      residualSeverity: r.residualSeverity,
      residualProbability: r.residualProbability,
      reviewDate: r.reviewDate || todayIso(),
      reviewNote: r.reviewNote || '',
    });
    setModalOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.siteId || !form.process.trim() || !form.potentialHazard.trim()) return;
    setSaving(true);
    try {
      await saveRisk(orgId, { ...form, status: editing?.status || 'active', archiveReason: editing?.archiveReason || '' }, editing, profile);
      setModalOpen(false);
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const handleReview = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reviewTarget) return;
    setSaving(true);
    try {
      await reviewRisk(reviewTarget, reviewNote, reviewDate, profile);
      setReviewTarget(null);
      setReviewNote('');
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const handleArchiveToggle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!archiveTarget) return;
    setSaving(true);
    try {
      const next = archiveTarget.status === 'active' ? 'archived' : 'active';
      await setRiskArchiveState(archiveTarget, next, archiveReason, profile);
      setArchiveTarget(null);
      setArchiveReason('');
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const handleLinkCapa = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!capaTarget || !capaTitle.trim()) return;
    setSaving(true);
    try {
      await saveCapa(
        orgId,
        {
          siteId: capaTarget.siteId,
          code: `CAPA-R-${capaTarget.code.slice(0, 8)}-${Date.now().toString().slice(-3)}`,
          sourceType: 'risk',
          sourceId: capaTarget.id,
          sourceRef: capaTarget.code,
          actionType: 'preventive',
          title: capaTitle.trim(),
          description: `Linked from risk ${capaTarget.code}: ${capaTarget.potentialHazard}`,
          priority: capaTarget.initialScore >= 17 ? 'critical' : capaTarget.initialScore >= 10 ? 'high' : 'medium',
          assigneeName: capaTarget.ownerName,
          dueDate: capaDue,
          status: 'open',
        },
        null,
        profile,
        role === 'admin'
      );
      await appendRiskHistory({
        orgId: capaTarget.orgId || orgId,
        riskId: capaTarget.id,
        siteId: capaTarget.siteId,
        action: 'capa_linked',
        note: `CAPA created: ${capaTitle.trim()}`,
        prevScore: capaTarget.residualScore,
        newScore: capaTarget.residualScore,
        prevStatus: capaTarget.status,
        newStatus: capaTarget.status,
        profile,
      });
      setCapaTarget(null);
      setCapaTitle('');
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const initScore = computeRiskScore(form.initialSeverity, form.initialProbability);
  const resScore = computeRiskScore(form.residualSeverity, form.residualProbability);
  const redPct = computeReductionPct(initScore, resScore);

  const selectedHistory = useMemo(() => {
    if (!historyRisk) return [];
    return bundle.riskHistory.filter((h) => h.riskId === historyRisk.id);
  }, [bundle.riskHistory, historyRisk]);

  const siteNameById = (id: string) => bundle.sites.find((s) => s.id === id)?.code || id;

  return (
    <div className="space-y-6">
      <PageHeader
        title={t.risk.title}
        subtitle={t.risk.subtitle}
        actions={
          <button type="button" onClick={openCreate} disabled={bundle.sites.length === 0} className={primaryBtnCls}>
            <Plus className="w-4 h-4" />
            {t.risk.addRisk}
          </button>
        }
      />

      {/* Interactive 5x5 Matrix */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{t.risk.matrixTitle}</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">{t.risk.matrixHint}</p>
          </div>
          <div className="flex items-center gap-2">
            <FilterTabs
              active={matrixMode}
              onChange={(v) => {
                setMatrixMode(v);
                setSelectedCell(null);
              }}
              tabs={[
                { id: 'initial', label: t.risk.initialView },
                { id: 'residual', label: t.risk.residualView },
              ]}
            />
            {selectedCell && (
              <button type="button" onClick={() => setSelectedCell(null)} className={textActionBtnCls}>
                {t.risk.clearFilter}
              </button>
            )}
          </div>
        </div>

        <div className="overflow-x-auto">
          <div className="min-w-[440px]">
            <div className="grid grid-cols-6 gap-1.5 text-center text-xs">
              <div className="flex items-end justify-center pb-1 text-slate-400 font-medium">S \ P</div>
              {[1, 2, 3, 4, 5].map((p) => (
                <div key={p} className="pb-1 text-slate-500 dark:text-slate-400 font-mono-num">
                  P{p}
                </div>
              ))}
              {[5, 4, 3, 2, 1].map((s) => (
                <div key={s} className="contents">
                  <div className="flex items-center justify-center font-mono-num text-slate-500 dark:text-slate-400">
                    S{s}
                  </div>
                  {[1, 2, 3, 4, 5].map((p) => {
                    const score = s * p;
                    const count = cellCounts[`${s}-${p}`] || 0;
                    const isSelected = selectedCell?.s === s && selectedCell?.p === p;
                    return (
                      <button
                        key={`${s}-${p}`}
                        type="button"
                        onClick={() => setSelectedCell(isSelected ? null : { s, p })}
                        className={`h-11 rounded-lg flex items-center justify-between px-2.5 transition-colors cursor-pointer ${getMatrixCellBg(score, isSelected)}`}
                      >
                        <span className="font-mono-num text-xs font-medium opacity-75">{score}</span>
                        <span className="font-mono-num text-sm font-semibold">{count > 0 ? count : ''}</span>
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Filter & Register */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <FilterTabs
          active={statusTab}
          onChange={setStatusTab}
          tabs={[
            { id: 'active', label: t.risk.tabActive, count: activeRisks.length },
            { id: 'archived', label: t.risk.tabArchived, count: archivedRisks.length },
          ]}
        />
        <div className="relative w-full sm:w-72">
          <Search className="w-4 h-4 text-slate-400 absolute start-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t.searchPlaceholder}
            className={`${inputCls} ps-9`}
          />
        </div>
      </div>

      {filteredRisks.length === 0 ? (
        <EmptyState title={t.noData} />
      ) : (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <th className="text-start px-4 py-3">{t.risk.code}</th>
                  <th className="text-start px-3 py-3">{t.dashboard.siteCode}</th>
                  <th className="text-start px-3 py-3">{t.risk.potentialHazard}</th>
                  <th className="text-start px-3 py-3">{t.risk.category}</th>
                  <th className="text-end px-3 py-3">{t.risk.initialView}</th>
                  <th className="text-end px-3 py-3">{t.risk.residualView}</th>
                  <th className="text-end px-3 py-3">{t.risk.reduction}</th>
                  <th className="text-start px-3 py-3">{t.risk.ownerName}</th>
                  <th className="text-end px-4 py-3">{t.actionsCol}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {filteredRisks.map((r) => (
                  <tr key={r.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                    <td className="px-4 py-3 font-mono-num text-xs font-medium text-slate-700 dark:text-slate-300 whitespace-nowrap">{r.code}</td>
                    <td className="px-3 py-3 font-mono-num text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">{siteNameById(r.siteId)}</td>
                    <td className="px-3 py-3">
                      <div className="font-medium text-slate-900 dark:text-slate-100">{r.potentialHazard}</div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">{r.process} · {r.activity}</div>
                    </td>
                    <td className="px-3 py-3 text-xs text-slate-600 dark:text-slate-400 whitespace-nowrap">
                      {catLabel(r.category)}
                    </td>
                    <td className={`px-3 py-3 text-end font-mono-num text-xs font-semibold whitespace-nowrap ${getRiskBandClasses(getRiskBand(r.initialScore))}`}>
                      {r.initialScore} · {bandLabel(r.initialScore)}
                    </td>
                    <td className={`px-3 py-3 text-end font-mono-num text-xs font-semibold whitespace-nowrap ${getRiskBandClasses(getRiskBand(r.residualScore))}`}>
                      {r.residualScore} · {bandLabel(r.residualScore)}
                    </td>
                    <td className="px-3 py-3 text-end font-mono-num text-xs text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
                      {computeReductionPct(r.initialScore, r.residualScore)}%
                    </td>
                    <td className="px-3 py-3 text-xs text-slate-600 dark:text-slate-400 whitespace-nowrap">{r.ownerName}</td>
                    <td className="px-4 py-3 text-end whitespace-nowrap">
                      <div className="inline-flex items-center gap-3">
                        <button type="button" onClick={() => openEdit(r)} className={textActionBtnCls}>{t.edit}</button>
                        <button
                          type="button"
                          onClick={() => {
                            setReviewTarget(r);
                            setReviewDate(r.reviewDate || todayIso());
                          }}
                          className={textActionBtnCls}
                        >
                          {t.review}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setCapaTarget(r);
                            setCapaTitle(`Mitigate ${r.potentialHazard}`);
                          }}
                          className="text-xs text-slate-600 dark:text-slate-400 hover:text-teal-700 dark:hover:text-teal-400"
                          title={t.risk.linkCapa}
                        >
                          <Link2 className="w-3.5 h-3.5 inline" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setHistoryRisk(r)}
                          className="text-xs text-slate-600 dark:text-slate-400 hover:text-teal-700 dark:hover:text-teal-400"
                          title={t.risk.historyTitle}
                        >
                          <History className="w-3.5 h-3.5 inline" />
                        </button>
                        {canArchiveRisk(role) && (
                          <button
                            type="button"
                            onClick={() => setArchiveTarget(r)}
                            className="text-xs font-medium text-amber-700 dark:text-amber-400 hover:underline"
                          >
                            {r.status === 'active' ? t.archive : t.restore}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Create / Edit Risk Modal */}
      <Modal open={modalOpen} onClose={() => setModalOpen(false)} title={editing ? t.risk.editRisk : t.risk.addRisk} size="xl">
        <form onSubmit={handleSave} className="space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <Field label={t.selectSite} required>
              <select value={form.siteId} disabled={!!editing} onChange={(e) => setForm({ ...form, siteId: e.target.value })} className={inputCls} required>
                {bundle.sites.map((s) => (
                  <option key={s.id} value={s.id}>{s.code} · {s.name}</option>
                ))}
              </select>
            </Field>
            <Field label={t.risk.code} required>
              <input value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} className={inputCls} required />
            </Field>
            <Field label={t.risk.category} required>
              <select value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value as RiskCategory })} className={inputCls}>
                <option value="safety">{t.risk.catSafety}</option>
                <option value="health">{t.risk.catHealth}</option>
                <option value="environment">{t.risk.catEnv}</option>
                <option value="quality">{t.risk.catQuality}</option>
                <option value="fire">{t.risk.catFire}</option>
              </select>
            </Field>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t.risk.process} required>
              <input value={form.process} onChange={(e) => setForm({ ...form, process: e.target.value })} className={inputCls} required />
            </Field>
            <Field label={t.risk.activity} required>
              <input value={form.activity} onChange={(e) => setForm({ ...form, activity: e.target.value })} className={inputCls} required />
            </Field>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t.risk.hazardSource} required>
              <input value={form.hazardSource} onChange={(e) => setForm({ ...form, hazardSource: e.target.value })} className={inputCls} required />
            </Field>
            <Field label={t.risk.potentialHazard} required>
              <input value={form.potentialHazard} onChange={(e) => setForm({ ...form, potentialHazard: e.target.value })} className={inputCls} required />
            </Field>
          </div>

          <Field label={t.risk.consequences} required>
            <input value={form.consequences} onChange={(e) => setForm({ ...form, consequences: e.target.value })} className={inputCls} required />
          </Field>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <Field label={t.risk.referenceType}>
              <select value={form.referenceType} onChange={(e) => setForm({ ...form, referenceType: e.target.value as RiskReferenceType })} className={inputCls}>
                <option value="legal">{t.risk.refLegal}</option>
                <option value="recommendation">{t.risk.refRec}</option>
              </select>
            </Field>
            <Field label={t.risk.referenceSource}>
              <input value={form.referenceSource} onChange={(e) => setForm({ ...form, referenceSource: e.target.value })} className={inputCls} />
            </Field>
            <Field label={t.risk.ownerName} required>
              <input value={form.ownerName} onChange={(e) => setForm({ ...form, ownerName: e.target.value })} className={inputCls} required />
            </Field>
          </div>

          {/* Initial Assessment */}
          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{t.risk.initialEval}</h3>
              <span className={`font-mono-num text-sm font-semibold ${getRiskBandClasses(getRiskBand(initScore))}`}>
                R = {initScore} · {bandLabel(initScore)}
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field label={t.risk.severity}>
                <select value={form.initialSeverity} onChange={(e) => setForm({ ...form, initialSeverity: Number(e.target.value) })} className={inputCls}>
                  {[1, 2, 3, 4, 5].map((n) => (
                    <option key={n} value={n}>{t.risk.sevLabels[n]}</option>
                  ))}
                </select>
              </Field>
              <Field label={t.risk.probability}>
                <select value={form.initialProbability} onChange={(e) => setForm({ ...form, initialProbability: Number(e.target.value) })} className={inputCls}>
                  {[1, 2, 3, 4, 5].map((n) => (
                    <option key={n} value={n}>{t.risk.probLabels[n]}</option>
                  ))}
                </select>
              </Field>
            </div>
          </div>

          {/* Hierarchy of Controls */}
          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-3">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{t.risk.controlsTitle}</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label={t.risk.elim}><input value={form.controlElimination} onChange={(e) => setForm({ ...form, controlElimination: e.target.value })} className={inputCls} /></Field>
              <Field label={t.risk.subst}><input value={form.controlSubstitution} onChange={(e) => setForm({ ...form, controlSubstitution: e.target.value })} className={inputCls} /></Field>
              <Field label={t.risk.eng}><input value={form.controlEngineering} onChange={(e) => setForm({ ...form, controlEngineering: e.target.value })} className={inputCls} /></Field>
              <Field label={t.risk.admin}><input value={form.controlAdministrative} onChange={(e) => setForm({ ...form, controlAdministrative: e.target.value })} className={inputCls} /></Field>
              <Field label={t.risk.ppe}><input value={form.controlPpe} onChange={(e) => setForm({ ...form, controlPpe: e.target.value })} className={inputCls} /></Field>
              <Field label={t.risk.reviewDate}><input type="date" value={form.reviewDate} onChange={(e) => setForm({ ...form, reviewDate: e.target.value })} className={inputCls} /></Field>
            </div>
          </div>

          {/* Residual Assessment */}
          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{t.risk.residualEval}</h3>
              <span className={`font-mono-num text-sm font-semibold ${getRiskBandClasses(getRiskBand(resScore))}`}>
                R = {resScore} · {bandLabel(resScore)} · {t.risk.reduction}: {redPct}%
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field label={t.risk.severity}>
                <select value={form.residualSeverity} onChange={(e) => setForm({ ...form, residualSeverity: Number(e.target.value) })} className={inputCls}>
                  {[1, 2, 3, 4, 5].map((n) => (
                    <option key={n} value={n}>{t.risk.sevLabels[n]}</option>
                  ))}
                </select>
              </Field>
              <Field label={t.risk.probability}>
                <select value={form.residualProbability} onChange={(e) => setForm({ ...form, residualProbability: Number(e.target.value) })} className={inputCls}>
                  {[1, 2, 3, 4, 5].map((n) => (
                    <option key={n} value={n}>{t.risk.probLabels[n]}</option>
                  ))}
                </select>
              </Field>
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
            <button type="button" onClick={() => setModalOpen(false)} className={secondaryBtnCls}>{t.cancel}</button>
            <button type="submit" disabled={saving} className={primaryBtnCls}>{saving ? t.saving : t.save}</button>
          </div>
        </form>
      </Modal>

      {/* Immutable Risk History Modal */}
      <Modal open={!!historyRisk} onClose={() => setHistoryRisk(null)} title={`${t.risk.historyTitle} · ${historyRisk?.code || ''}`} size="lg">
        {selectedHistory.length === 0 ? (
          <p className="text-sm text-slate-500">{t.noData}</p>
        ) : (
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {selectedHistory.map((h) => (
              <div key={h.id} className="py-3 flex flex-col gap-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-900 dark:text-slate-100">
                    {t.risk.histActions[h.action]}
                  </span>
                  <span className="font-mono-num text-slate-500">{formatTimestamp(h.createdAt)}</span>
                </div>
                <p className="text-sm text-slate-600 dark:text-slate-300">{h.note}</p>
                <div className="text-xs text-slate-500">
                  {h.actorName} · {t.risk.score}: {h.prevScore !== undefined ? `${h.prevScore} → ` : ''}{h.newScore} · {h.newStatus}
                </div>
              </div>
            ))}
          </div>
        )}
      </Modal>

      {/* Periodic Review Modal */}
      <Modal open={!!reviewTarget} onClose={() => setReviewTarget(null)} title={`${t.review} · ${reviewTarget?.code || ''}`} size="md">
        <form onSubmit={handleReview} className="space-y-4">
          <Field label={t.risk.reviewDate} required>
            <input type="date" value={reviewDate} onChange={(e) => setReviewDate(e.target.value)} className={inputCls} required />
          </Field>
          <Field label={t.risk.reviewNote} required>
            <textarea rows={3} value={reviewNote} onChange={(e) => setReviewNote(e.target.value)} className={inputCls} required />
          </Field>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setReviewTarget(null)} className={secondaryBtnCls}>{t.cancel}</button>
            <button type="submit" disabled={saving} className={primaryBtnCls}>{saving ? t.saving : t.save}</button>
          </div>
        </form>
      </Modal>

      {/* Archive / Restore Modal */}
      <Modal open={!!archiveTarget} onClose={() => setArchiveTarget(null)} title={`${archiveTarget?.status === 'active' ? t.archive : t.restore} · ${archiveTarget?.code || ''}`} size="md">
        <form onSubmit={handleArchiveToggle} className="space-y-4">
          <Field label={t.risk.archiveReason} required>
            <textarea rows={3} value={archiveReason} onChange={(e) => setArchiveReason(e.target.value)} className={inputCls} required />
          </Field>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setArchiveTarget(null)} className={secondaryBtnCls}>{t.cancel}</button>
            <button type="submit" disabled={saving} className={primaryBtnCls}>{saving ? t.saving : t.save}</button>
          </div>
        </form>
      </Modal>

      {/* Link CAPA Modal */}
      <Modal open={!!capaTarget} onClose={() => setCapaTarget(null)} title={`${t.risk.linkCapa} · ${capaTarget?.code || ''}`} size="md">
        <form onSubmit={handleLinkCapa} className="space-y-4">
          <Field label={t.capa.headline} required>
            <input value={capaTitle} onChange={(e) => setCapaTitle(e.target.value)} className={inputCls} required />
          </Field>
          <Field label={t.capa.dueDate} required>
            <input type="date" value={capaDue} onChange={(e) => setCapaDue(e.target.value)} className={inputCls} required />
          </Field>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setCapaTarget(null)} className={secondaryBtnCls}>{t.cancel}</button>
            <button type="submit" disabled={saving} className={primaryBtnCls}>{saving ? t.saving : t.save}</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
