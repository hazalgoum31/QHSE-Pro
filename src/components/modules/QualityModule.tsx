import { useMemo, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { getTranslations } from '../../lib/i18n';
import { deleteSwot, saveIshikawa, savePdca, saveSwot } from '../../lib/firestoreService';
import type {
  IshikawaAnalysis,
  Lang,
  PdcaPhase,
  QhseDataBundle,
  QualityPdca,
  SwotCategory,
  UserProfile,
  UserRole,
} from '../../types/qhse';
import { EmptyState, Field, FilterTabs, inputCls, Modal, PageHeader, primaryBtnCls, secondaryBtnCls, statusColorClass, textActionBtnCls } from '../ui/Primitives';
import { CapaModule } from './CapaModule';

interface Props {
  orgId: string;
  bundle: QhseDataBundle;
  siteId: string;
  lang: Lang;
  role: UserRole;
  profile: UserProfile | null;
  onRefresh: () => Promise<void>;
}

export function QualityModule({ orgId, bundle, siteId, lang, role, profile, onRefresh }: Props) {
  const t = getTranslations(lang);
  const [tab, setTab] = useState<'capa' | 'pdca' | 'swot' | 'ishikawa'>('pdca');
  const [saving, setSaving] = useState(false);

  const [pdcaOpen, setPdcaOpen] = useState(false);
  const [pdcaForm, setPdcaForm] = useState({
    id: '' as string | undefined,
    siteId: siteId !== 'all' ? siteId : bundle.sites[0]?.id || '',
    code: `PDCA-${Date.now().toString().slice(-3)}`,
    title: '',
    phase: 'plan' as PdcaPhase,
    planNote: '',
    doNote: '',
    checkNote: '',
    actNote: '',
    targetMetric: '',
    status: 'active' as 'active' | 'completed',
  });

  const [swotOpen, setSwotOpen] = useState(false);
  const [swotForm, setSwotForm] = useState({
    siteId: siteId !== 'all' ? siteId : bundle.sites[0]?.id || '',
    category: 'strength' as SwotCategory,
    title: '',
    description: '',
    impact: 'medium' as 'low' | 'medium' | 'high',
  });

  const [ishOpen, setIshOpen] = useState(false);
  const [ishForm, setIshForm] = useState({
    id: '' as string | undefined,
    siteId: siteId !== 'all' ? siteId : bundle.sites[0]?.id || '',
    problemTitle: '',
    man: '',
    machine: '',
    method: '',
    material: '',
    environment: '',
    measurement: '',
    conclusion: '',
  });

  const pdcaList = useMemo(() => bundle.qualityPdca.filter((x) => siteId === 'all' || x.siteId === siteId), [bundle.qualityPdca, siteId]);
  const swotList = useMemo(() => bundle.swot.filter((x) => siteId === 'all' || x.siteId === siteId), [bundle.swot, siteId]);
  const ishList = useMemo(() => bundle.ishikawa.filter((x) => siteId === 'all' || x.siteId === siteId), [bundle.ishikawa, siteId]);

  const handleSavePdca = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pdcaForm.siteId || !pdcaForm.title.trim()) return;
    setSaving(true);
    try {
      await savePdca(orgId, pdcaForm);
      setPdcaOpen(false);
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const handleSaveSwot = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!swotForm.siteId || !swotForm.title.trim()) return;
    setSaving(true);
    try {
      await saveSwot(orgId, swotForm);
      setSwotOpen(false);
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const handleSaveIsh = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ishForm.siteId || !ishForm.problemTitle.trim()) return;
    setSaving(true);
    try {
      await saveIshikawa(orgId, ishForm);
      setIshOpen(false);
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const editPdca = (p: QualityPdca) => {
    setPdcaForm({
      id: p.id,
      siteId: p.siteId,
      code: p.code,
      title: p.title,
      phase: p.phase,
      planNote: p.planNote || '',
      doNote: p.doNote || '',
      checkNote: p.checkNote || '',
      actNote: p.actNote || '',
      targetMetric: p.targetMetric || '',
      status: p.status,
    });
    setPdcaOpen(true);
  };

  const editIsh = (x: IshikawaAnalysis) => {
    setIshForm({
      id: x.id,
      siteId: x.siteId,
      problemTitle: x.problemTitle,
      man: x.man || '',
      machine: x.machine || '',
      method: x.method || '',
      material: x.material || '',
      environment: x.environment || '',
      measurement: x.measurement || '',
      conclusion: x.conclusion || '',
    });
    setIshOpen(true);
  };

  const swotCategories: Array<{ id: SwotCategory; label: string; tone: string }> = [
    { id: 'strength', label: t.quality.strength, tone: 'text-emerald-700 dark:text-emerald-400' },
    { id: 'weakness', label: t.quality.weakness, tone: 'text-amber-700 dark:text-amber-400' },
    { id: 'opportunity', label: t.quality.opportunity, tone: 'text-sky-700 dark:text-sky-400' },
    { id: 'threat', label: t.quality.threat, tone: 'text-red-700 dark:text-red-400' },
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title={t.quality.title}
        subtitle={t.quality.subtitle}
        actions={
          tab === 'pdca' ? (
            <button
              type="button"
              disabled={bundle.sites.length === 0}
              onClick={() => {
                setPdcaForm({
                  id: undefined, siteId: siteId !== 'all' ? siteId : bundle.sites[0]?.id || '',
                  code: `PDCA-${Date.now().toString().slice(-3)}`, title: '', phase: 'plan',
                  planNote: '', doNote: '', checkNote: '', actNote: '', targetMetric: '', status: 'active',
                });
                setPdcaOpen(true);
              }}
              className={primaryBtnCls}
            >
              <Plus className="w-4 h-4" />
              {t.quality.addPdca}
            </button>
          ) : tab === 'swot' ? (
            <button
              type="button"
              disabled={bundle.sites.length === 0}
              onClick={() => {
                setSwotForm({ siteId: siteId !== 'all' ? siteId : bundle.sites[0]?.id || '', category: 'strength', title: '', description: '', impact: 'medium' });
                setSwotOpen(true);
              }}
              className={primaryBtnCls}
            >
              <Plus className="w-4 h-4" />
              {t.quality.addSwot}
            </button>
          ) : tab === 'ishikawa' ? (
            <button
              type="button"
              disabled={bundle.sites.length === 0}
              onClick={() => {
                setIshForm({
                  id: undefined, siteId: siteId !== 'all' ? siteId : bundle.sites[0]?.id || '',
                  problemTitle: '', man: '', machine: '', method: '', material: '', environment: '', measurement: '', conclusion: '',
                });
                setIshOpen(true);
              }}
              className={primaryBtnCls}
            >
              <Plus className="w-4 h-4" />
              {t.quality.addIshikawa}
            </button>
          ) : undefined
        }
      />

      <FilterTabs
        active={tab}
        onChange={setTab}
        tabs={[
          { id: 'pdca', label: t.quality.tabPdca, count: pdcaList.length },
          { id: 'swot', label: t.quality.tabSwot, count: swotList.length },
          { id: 'ishikawa', label: t.quality.tabIshikawa, count: ishList.length },
          { id: 'capa', label: t.quality.tabCapa },
        ]}
      />

      {tab === 'capa' && (
        <CapaModule orgId={orgId} bundle={bundle} siteId={siteId} lang={lang} role={role} profile={profile} onRefresh={onRefresh} embedded />
      )}

      {tab === 'pdca' && (
        pdcaList.length === 0 ? (
          <EmptyState title={t.noData} />
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {pdcaList.map((p) => (
              <div key={p.id} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div className="text-xs font-mono-num text-slate-500">
                      {p.code} · {t.quality[p.phase]} · <span className={statusColorClass(p.status)}>{p.status === 'active' ? t.active : t.completed}</span>
                    </div>
                    <h3 className="mt-1 text-base font-semibold text-slate-900 dark:text-slate-100">{p.title}</h3>
                    {p.targetMetric && <p className="text-xs text-teal-700 dark:text-teal-400 mt-0.5">{t.quality.targetMetric}: {p.targetMetric}</p>}
                  </div>
                  <button type="button" onClick={() => editPdca(p)} className={textActionBtnCls}>{t.edit}</button>
                </div>
                <div className="grid grid-cols-2 gap-3 text-xs border-t border-slate-200 dark:border-slate-800 pt-3">
                  <div><div className="font-semibold text-slate-700 dark:text-slate-300">{t.quality.plan}</div><p className="text-slate-500 mt-0.5">{p.planNote || '—'}</p></div>
                  <div><div className="font-semibold text-slate-700 dark:text-slate-300">{t.quality.do}</div><p className="text-slate-500 mt-0.5">{p.doNote || '—'}</p></div>
                  <div><div className="font-semibold text-slate-700 dark:text-slate-300">{t.quality.check}</div><p className="text-slate-500 mt-0.5">{p.checkNote || '—'}</p></div>
                  <div><div className="font-semibold text-slate-700 dark:text-slate-300">{t.quality.act}</div><p className="text-slate-500 mt-0.5">{p.actNote || '—'}</p></div>
                </div>
              </div>
            ))}
          </div>
        )
      )}

      {tab === 'swot' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {swotCategories.map((cat) => {
            const items = swotList.filter((i) => i.category === cat.id);
            return (
              <div key={cat.id} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3">
                <h3 className={`text-sm font-semibold ${cat.tone}`}>{cat.label} ({items.length})</h3>
                {items.length === 0 ? (
                  <p className="text-xs text-slate-400">{t.noData}</p>
                ) : (
                  <div className="divide-y divide-slate-100 dark:divide-slate-800/80">
                    {items.map((item) => (
                      <div key={item.id} className="py-2.5 flex items-start justify-between gap-3">
                        <div>
                          <div className="text-sm font-medium text-slate-900 dark:text-slate-100">{item.title}</div>
                          {item.description && <p className="text-xs text-slate-500 mt-0.5">{item.description}</p>}
                          <div className="text-xs text-slate-400 mt-0.5">{t.quality.impact}: {item.impact}</div>
                        </div>
                        <button
                          type="button"
                          onClick={async () => {
                            await deleteSwot(item.id);
                            await onRefresh();
                          }}
                          className="text-slate-400 hover:text-red-600 p-1"
                          aria-label={t.delete}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {tab === 'ishikawa' && (
        ishList.length === 0 ? (
          <EmptyState title={t.noData} />
        ) : (
          <div className="space-y-6">
            {ishList.map((ish) => (
              <div key={ish.id} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">{ish.problemTitle}</h3>
                    {ish.conclusion && <p className="text-xs text-slate-500 mt-1">{t.quality.conclusion}: {ish.conclusion}</p>}
                  </div>
                  <button type="button" onClick={() => editIsh(ish)} className={textActionBtnCls}>{t.edit}</button>
                </div>

                {/* Visual Fishbone SVG Diagram */}
                <div className="overflow-x-auto">
                  <svg viewBox="0 0 820 260" className="w-full min-w-[680px] h-auto" role="img" aria-label={ish.problemTitle}>
                    <line x1="30" y1="130" x2="650" y2="130" stroke="currentColor" strokeWidth="2.5" className="text-teal-700 dark:text-teal-500" />
                    <polygon points="650,122 666,130 650,138" fill="currentColor" className="text-teal-700 dark:text-teal-500" />
                    <rect x="668" y="96" width="142" height="68" rx="8" fill="none" stroke="currentColor" strokeWidth="1.5" className="text-slate-400 dark:text-slate-600" />
                    <foreignObject x="674" y="102" width="130" height="56">
                      <div className="text-[11px] font-semibold text-slate-900 dark:text-slate-100 leading-tight flex items-center justify-center h-full text-center overflow-hidden">
                        {ish.problemTitle}
                      </div>
                    </foreignObject>
                    {[
                      { x: 160, yTop: true, label: t.quality.man, val: ish.man },
                      { x: 360, yTop: true, label: t.quality.machine, val: ish.machine },
                      { x: 560, yTop: true, label: t.quality.method, val: ish.method },
                      { x: 160, yTop: false, label: t.quality.material, val: ish.material },
                      { x: 360, yTop: false, label: t.quality.env, val: ish.environment },
                      { x: 560, yTop: false, label: t.quality.measurement, val: ish.measurement },
                    ].map((bone) => (
                      <g key={bone.label}>
                        <line
                          x1={bone.x - 50}
                          y1={bone.yTop ? 40 : 220}
                          x2={bone.x}
                          y2={130}
                          stroke="currentColor"
                          strokeWidth="1.5"
                          className="text-slate-400 dark:text-slate-600"
                        />
                        <text x={bone.x - 130} y={bone.yTop ? 24 : 244} className="fill-slate-900 dark:fill-slate-100 text-[11px] font-semibold">
                          {bone.label}
                        </text>
                        <foreignObject x={bone.x - 130} y={bone.yTop ? 32 : 172} width="160" height="50">
                          <div className="text-[10px] text-slate-600 dark:text-slate-400 leading-snug overflow-hidden">
                            {bone.val || '—'}
                          </div>
                        </foreignObject>
                      </g>
                    ))}
                  </svg>
                </div>
              </div>
            ))}
          </div>
        )
      )}

      {/* PDCA Modal */}
      <Modal open={pdcaOpen} onClose={() => setPdcaOpen(false)} title={t.quality.addPdca} size="lg">
        <form onSubmit={handleSavePdca} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <Field label={t.selectSite} required>
              <select value={pdcaForm.siteId} onChange={(e) => setPdcaForm({ ...pdcaForm, siteId: e.target.value })} className={inputCls}>
                {bundle.sites.map((s) => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}
              </select>
            </Field>
            <Field label={t.risk.code} required><input value={pdcaForm.code} onChange={(e) => setPdcaForm({ ...pdcaForm, code: e.target.value })} className={inputCls} required /></Field>
            <Field label={t.quality.phase}>
              <select value={pdcaForm.phase} onChange={(e) => setPdcaForm({ ...pdcaForm, phase: e.target.value as PdcaPhase })} className={inputCls}>
                <option value="plan">{t.quality.plan}</option>
                <option value="do">{t.quality.do}</option>
                <option value="check">{t.quality.check}</option>
                <option value="act">{t.quality.act}</option>
              </select>
            </Field>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t.capa.headline} required><input value={pdcaForm.title} onChange={(e) => setPdcaForm({ ...pdcaForm, title: e.target.value })} className={inputCls} required /></Field>
            <Field label={t.quality.targetMetric}><input value={pdcaForm.targetMetric} onChange={(e) => setPdcaForm({ ...pdcaForm, targetMetric: e.target.value })} className={inputCls} /></Field>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label={t.quality.plan}><textarea rows={2} value={pdcaForm.planNote} onChange={(e) => setPdcaForm({ ...pdcaForm, planNote: e.target.value })} className={inputCls} /></Field>
            <Field label={t.quality.do}><textarea rows={2} value={pdcaForm.doNote} onChange={(e) => setPdcaForm({ ...pdcaForm, doNote: e.target.value })} className={inputCls} /></Field>
            <Field label={t.quality.check}><textarea rows={2} value={pdcaForm.checkNote} onChange={(e) => setPdcaForm({ ...pdcaForm, checkNote: e.target.value })} className={inputCls} /></Field>
            <Field label={t.quality.act}><textarea rows={2} value={pdcaForm.actNote} onChange={(e) => setPdcaForm({ ...pdcaForm, actNote: e.target.value })} className={inputCls} /></Field>
          </div>
          <Field label={t.fire.status}>
            <select value={pdcaForm.status} onChange={(e) => setPdcaForm({ ...pdcaForm, status: e.target.value as 'active' | 'completed' })} className={inputCls}>
              <option value="active">{t.active}</option>
              <option value="completed">{t.completed}</option>
            </select>
          </Field>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setPdcaOpen(false)} className={secondaryBtnCls}>{t.cancel}</button>
            <button type="submit" disabled={saving} className={primaryBtnCls}>{saving ? t.saving : t.save}</button>
          </div>
        </form>
      </Modal>

      {/* SWOT Modal */}
      <Modal open={swotOpen} onClose={() => setSwotOpen(false)} title={t.quality.addSwot} size="md">
        <form onSubmit={handleSaveSwot} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t.selectSite} required>
              <select value={swotForm.siteId} onChange={(e) => setSwotForm({ ...swotForm, siteId: e.target.value })} className={inputCls}>
                {bundle.sites.map((s) => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}
              </select>
            </Field>
            <Field label={t.risk.category}>
              <select value={swotForm.category} onChange={(e) => setSwotForm({ ...swotForm, category: e.target.value as SwotCategory })} className={inputCls}>
                <option value="strength">{t.quality.strength}</option>
                <option value="weakness">{t.quality.weakness}</option>
                <option value="opportunity">{t.quality.opportunity}</option>
                <option value="threat">{t.quality.threat}</option>
              </select>
            </Field>
          </div>
          <Field label={t.capa.headline} required><input value={swotForm.title} onChange={(e) => setSwotForm({ ...swotForm, title: e.target.value })} className={inputCls} required /></Field>
          <Field label={t.capa.description}><textarea rows={2} value={swotForm.description} onChange={(e) => setSwotForm({ ...swotForm, description: e.target.value })} className={inputCls} /></Field>
          <Field label={t.quality.impact}>
            <select value={swotForm.impact} onChange={(e) => setSwotForm({ ...swotForm, impact: e.target.value as 'low' | 'medium' | 'high' })} className={inputCls}>
              <option value="low">{t.low}</option>
              <option value="medium">{t.medium}</option>
              <option value="high">{t.high}</option>
            </select>
          </Field>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setSwotOpen(false)} className={secondaryBtnCls}>{t.cancel}</button>
            <button type="submit" disabled={saving} className={primaryBtnCls}>{saving ? t.saving : t.save}</button>
          </div>
        </form>
      </Modal>

      {/* Ishikawa Modal */}
      <Modal open={ishOpen} onClose={() => setIshOpen(false)} title={t.quality.addIshikawa} size="lg">
        <form onSubmit={handleSaveIsh} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t.selectSite} required>
              <select value={ishForm.siteId} onChange={(e) => setIshForm({ ...ishForm, siteId: e.target.value })} className={inputCls}>
                {bundle.sites.map((s) => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}
              </select>
            </Field>
            <Field label={t.quality.problemTitle} required><input value={ishForm.problemTitle} onChange={(e) => setIshForm({ ...ishForm, problemTitle: e.target.value })} className={inputCls} required /></Field>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label={t.quality.man}><textarea rows={2} value={ishForm.man} onChange={(e) => setIshForm({ ...ishForm, man: e.target.value })} className={inputCls} /></Field>
            <Field label={t.quality.machine}><textarea rows={2} value={ishForm.machine} onChange={(e) => setIshForm({ ...ishForm, machine: e.target.value })} className={inputCls} /></Field>
            <Field label={t.quality.method}><textarea rows={2} value={ishForm.method} onChange={(e) => setIshForm({ ...ishForm, method: e.target.value })} className={inputCls} /></Field>
            <Field label={t.quality.material}><textarea rows={2} value={ishForm.material} onChange={(e) => setIshForm({ ...ishForm, material: e.target.value })} className={inputCls} /></Field>
            <Field label={t.quality.env}><textarea rows={2} value={ishForm.environment} onChange={(e) => setIshForm({ ...ishForm, environment: e.target.value })} className={inputCls} /></Field>
            <Field label={t.quality.measurement}><textarea rows={2} value={ishForm.measurement} onChange={(e) => setIshForm({ ...ishForm, measurement: e.target.value })} className={inputCls} /></Field>
          </div>
          <Field label={t.quality.conclusion}><textarea rows={2} value={ishForm.conclusion} onChange={(e) => setIshForm({ ...ishForm, conclusion: e.target.value })} className={inputCls} /></Field>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setIshOpen(false)} className={secondaryBtnCls}>{t.cancel}</button>
            <button type="submit" disabled={saving} className={primaryBtnCls}>{saving ? t.saving : t.save}</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
