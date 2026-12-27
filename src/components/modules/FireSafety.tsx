import { useMemo, useState } from 'react';
import { ClipboardCheck, Plus } from 'lucide-react';
import { getTranslations } from '../../lib/i18n';
import { logFireInspection, saveFireEquipment } from '../../lib/firestoreService';
import { todayIso } from '../../lib/riskUtils';
import type { FireEquipment, FireEquipmentType, FireStatus, Lang, QhseDataBundle, UserProfile } from '../../types/qhse';
import {
  EmptyState,
  Field,
  FilterTabs,
  inputCls,
  Modal,
  PageHeader,
  primaryBtnCls,
  secondaryBtnCls,
  statusColorClass,
  textActionBtnCls,
} from '../ui/Primitives';

interface Props {
  orgId: string;
  bundle: QhseDataBundle;
  siteId: string;
  lang: Lang;
  profile: UserProfile | null;
  onRefresh: () => Promise<void>;
}

const emptyEq = (siteId: string) => ({
  id: '' as string | undefined,
  siteId,
  code: `EXT-${Date.now().toString().slice(-4)}`,
  zone: '',
  type: 'powder' as FireEquipmentType,
  manufacturer: '',
  capacity: '',
  mfgDate: todayIso(),
  nextInspectionDate: todayIso(),
  hydroTestDate: '',
  status: 'compliant' as FireStatus,
});

export function FireSafety({ orgId, bundle, siteId, lang, profile, onRefresh }: Props) {
  const t = getTranslations(lang);
  const [tab, setTab] = useState<'equipment' | 'inspections'>('equipment');
  const [eqOpen, setEqOpen] = useState(false);
  const [eqForm, setEqForm] = useState(() => emptyEq(siteId !== 'all' ? siteId : bundle.sites[0]?.id || ''));
  const [inspectTarget, setInspectTarget] = useState<FireEquipment | null>(null);
  const [inspForm, setInspForm] = useState({
    inspectorName: profile?.displayName || '',
    inspectedAt: todayIso(),
    pressureOk: true,
    sealOk: true,
    hoseOk: true,
    signageOk: true,
    accessOk: true,
    testValid: true,
    result: 'compliant' as FireStatus,
    notes: '',
  });
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');

  const equipment = useMemo(
    () => bundle.fireEquipment.filter((f) => siteId === 'all' || f.siteId === siteId),
    [bundle.fireEquipment, siteId]
  );
  const inspections = useMemo(
    () => bundle.fireInspections.filter((i) => siteId === 'all' || i.siteId === siteId),
    [bundle.fireInspections, siteId]
  );

  const siteCode = (id: string) => bundle.sites.find((s) => s.id === id)?.code || id;
  const statusLabel = (s: FireStatus) =>
    ({ compliant: t.compliant, needs_maintenance: t.needs_maintenance, non_compliant: t.non_compliant, out_of_service: t.out_of_service }[s]);

  const handleSaveEq = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!eqForm.siteId || !eqForm.code.trim() || !eqForm.zone.trim()) return;
    setSaving(true);
    try {
      await saveFireEquipment(orgId, eqForm, profile);
      setEqOpen(false);
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const handleInspect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inspectTarget) return;
    setSaving(true);
    try {
      const res = await logFireInspection(inspectTarget, inspForm, profile);
      if (res.capaId) {
        setNotice(`${t.fire.autoCapaCreated} (${inspectTarget.code})`);
      }
      setInspectTarget(null);
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const toggleCheck = (key: 'pressureOk' | 'sealOk' | 'hoseOk' | 'signageOk' | 'accessOk' | 'testValid') => {
    const next = { ...inspForm, [key]: !inspForm[key] };
    const allOk = next.pressureOk && next.sealOk && next.hoseOk && next.signageOk && next.accessOk && next.testValid;
    if (!allOk && next.result === 'compliant') next.result = 'needs_maintenance';
    setInspForm(next);
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title={t.fire.title}
        subtitle={t.fire.subtitle}
        actions={
          <button
            type="button"
            disabled={bundle.sites.length === 0}
            onClick={() => {
              setEqForm(emptyEq(siteId !== 'all' ? siteId : bundle.sites[0]?.id || ''));
              setEqOpen(true);
            }}
            className={primaryBtnCls}
          >
            <Plus className="w-4 h-4" />
            {t.fire.addEquipment}
          </button>
        }
      />

      {notice && (
        <div className="px-4 py-3 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-sm text-amber-900 dark:text-amber-200 flex items-center justify-between">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice('')} className="text-xs underline">{t.close}</button>
        </div>
      )}

      <FilterTabs
        active={tab}
        onChange={setTab}
        tabs={[
          { id: 'equipment', label: t.fire.equipmentTab, count: equipment.length },
          { id: 'inspections', label: t.fire.inspectionsTab, count: inspections.length },
        ]}
      />

      {tab === 'equipment' ? (
        equipment.length === 0 ? (
          <EmptyState title={t.noData} />
        ) : (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                    <th className="text-start px-4 py-3">{t.fire.code}</th>
                    <th className="text-start px-3 py-3">{t.dashboard.siteCode}</th>
                    <th className="text-start px-3 py-3">{t.fire.type}</th>
                    <th className="text-start px-3 py-3">{t.fire.zone}</th>
                    <th className="text-start px-3 py-3">{t.fire.capacity}</th>
                    <th className="text-start px-3 py-3">{t.fire.nextInspection}</th>
                    <th className="text-start px-3 py-3">{t.fire.status}</th>
                    <th className="text-end px-4 py-3">{t.actionsCol}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {equipment.map((f) => (
                    <tr key={f.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                      <td className="px-4 py-3 font-mono-num text-xs font-medium text-slate-800 dark:text-slate-200 whitespace-nowrap">{f.code}</td>
                      <td className="px-3 py-3 font-mono-num text-xs text-slate-500 whitespace-nowrap">{siteCode(f.siteId)}</td>
                      <td className="px-3 py-3 text-xs text-slate-700 dark:text-slate-300 whitespace-nowrap">{t.fire.types[f.type]}</td>
                      <td className="px-3 py-3 text-slate-800 dark:text-slate-200">{f.zone}</td>
                      <td className="px-3 py-3 font-mono-num text-xs text-slate-500 whitespace-nowrap">{f.capacity || '—'}</td>
                      <td className="px-3 py-3 font-mono-num text-xs text-slate-600 dark:text-slate-400 whitespace-nowrap">{f.nextInspectionDate || '—'}</td>
                      <td className={`px-3 py-3 text-xs font-medium whitespace-nowrap ${statusColorClass(f.status)}`}>{statusLabel(f.status)}</td>
                      <td className="px-4 py-3 text-end whitespace-nowrap">
                        <div className="inline-flex items-center gap-3">
                          <button
                            type="button"
                            onClick={() => {
                              setInspectTarget(f);
                              setInspForm({
                                inspectorName: profile?.displayName || '',
                                inspectedAt: todayIso(),
                                pressureOk: true,
                                sealOk: true,
                                hoseOk: true,
                                signageOk: true,
                                accessOk: true,
                                testValid: true,
                                result: 'compliant',
                                notes: '',
                              });
                            }}
                            className={`${textActionBtnCls} inline-flex items-center gap-1`}
                          >
                            <ClipboardCheck className="w-3.5 h-3.5" />
                            {t.inspect}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setEqForm({
                                id: f.id,
                                siteId: f.siteId,
                                code: f.code,
                                zone: f.zone,
                                type: f.type,
                                manufacturer: f.manufacturer || '',
                                capacity: f.capacity || '',
                                mfgDate: f.mfgDate || '',
                                nextInspectionDate: f.nextInspectionDate || '',
                                hydroTestDate: f.hydroTestDate || '',
                                status: f.status,
                              });
                              setEqOpen(true);
                            }}
                            className="text-xs text-slate-600 dark:text-slate-400 hover:underline"
                          >
                            {t.edit}
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )
      ) : inspections.length === 0 ? (
        <EmptyState title={t.noData} />
      ) : (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <th className="text-start px-4 py-3">{t.fire.inspectedAt}</th>
                  <th className="text-start px-3 py-3">{t.fire.code}</th>
                  <th className="text-start px-3 py-3">{t.fire.inspector}</th>
                  <th className="text-start px-3 py-3">{t.fire.status}</th>
                  <th className="text-start px-3 py-3">CAPA</th>
                  <th className="text-start px-4 py-3">{t.fire.notes}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {inspections.map((ins) => (
                  <tr key={ins.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="px-4 py-3 font-mono-num text-xs whitespace-nowrap">{ins.inspectedAt}</td>
                    <td className="px-3 py-3 font-mono-num text-xs font-medium whitespace-nowrap">{ins.equipmentCode}</td>
                    <td className="px-3 py-3 text-xs text-slate-600 dark:text-slate-400">{ins.inspectorName}</td>
                    <td className={`px-3 py-3 text-xs font-medium whitespace-nowrap ${statusColorClass(ins.result)}`}>{statusLabel(ins.result)}</td>
                    <td className="px-3 py-3 font-mono-num text-xs text-teal-700 dark:text-teal-400">{ins.linkedCapaId ? 'Linked' : '—'}</td>
                    <td className="px-4 py-3 text-xs text-slate-600 dark:text-slate-400">{ins.notes || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Equipment Modal */}
      <Modal open={eqOpen} onClose={() => setEqOpen(false)} title={eqForm.id ? t.edit : t.fire.addEquipment} size="lg">
        <form onSubmit={handleSaveEq} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <Field label={t.selectSite} required>
              <select value={eqForm.siteId} disabled={!!eqForm.id} onChange={(e) => setEqForm({ ...eqForm, siteId: e.target.value })} className={inputCls}>
                {bundle.sites.map((s) => (
                  <option key={s.id} value={s.id}>{s.code} · {s.name}</option>
                ))}
              </select>
            </Field>
            <Field label={t.fire.code} required>
              <input value={eqForm.code} disabled={!!eqForm.id} onChange={(e) => setEqForm({ ...eqForm, code: e.target.value })} className={inputCls} required />
            </Field>
            <Field label={t.fire.type} required>
              <select value={eqForm.type} onChange={(e) => setEqForm({ ...eqForm, type: e.target.value as FireEquipmentType })} className={inputCls}>
                {(Object.keys(t.fire.types) as FireEquipmentType[]).map((k) => (
                  <option key={k} value={k}>{t.fire.types[k]}</option>
                ))}
              </select>
            </Field>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t.fire.zone} required>
              <input value={eqForm.zone} onChange={(e) => setEqForm({ ...eqForm, zone: e.target.value })} className={inputCls} required />
            </Field>
            <Field label={t.fire.status}>
              <select value={eqForm.status} onChange={(e) => setEqForm({ ...eqForm, status: e.target.value as FireStatus })} className={inputCls}>
                <option value="compliant">{t.compliant}</option>
                <option value="needs_maintenance">{t.needs_maintenance}</option>
                <option value="non_compliant">{t.non_compliant}</option>
                <option value="out_of_service">{t.out_of_service}</option>
              </select>
            </Field>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t.fire.manufacturer}><input value={eqForm.manufacturer} onChange={(e) => setEqForm({ ...eqForm, manufacturer: e.target.value })} className={inputCls} /></Field>
            <Field label={t.fire.capacity}><input value={eqForm.capacity} onChange={(e) => setEqForm({ ...eqForm, capacity: e.target.value })} className={inputCls} /></Field>
            <Field label={t.fire.mfgDate}><input type="date" value={eqForm.mfgDate} onChange={(e) => setEqForm({ ...eqForm, mfgDate: e.target.value })} className={inputCls} /></Field>
            <Field label={t.fire.nextInspection}><input type="date" value={eqForm.nextInspectionDate} onChange={(e) => setEqForm({ ...eqForm, nextInspectionDate: e.target.value })} className={inputCls} /></Field>
            <Field label={t.fire.hydroTest}><input type="date" value={eqForm.hydroTestDate} onChange={(e) => setEqForm({ ...eqForm, hydroTestDate: e.target.value })} className={inputCls} /></Field>
          </div>
          <div className="flex justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
            <button type="button" onClick={() => setEqOpen(false)} className={secondaryBtnCls}>{t.cancel}</button>
            <button type="submit" disabled={saving} className={primaryBtnCls}>{saving ? t.saving : t.save}</button>
          </div>
        </form>
      </Modal>

      {/* Periodic Inspection Checklist Modal */}
      <Modal open={!!inspectTarget} onClose={() => setInspectTarget(null)} title={`${t.fire.inspectNow} · ${inspectTarget?.code || ''}`} size="md">
        <form onSubmit={handleInspect} className="space-y-4">
          <p className="text-xs text-slate-600 dark:text-slate-400">{t.fire.autoCapaHint}</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t.fire.inspector} required>
              <input value={inspForm.inspectorName} onChange={(e) => setInspForm({ ...inspForm, inspectorName: e.target.value })} className={inputCls} required />
            </Field>
            <Field label={t.fire.inspectedAt} required>
              <input type="date" value={inspForm.inspectedAt} onChange={(e) => setInspForm({ ...inspForm, inspectedAt: e.target.value })} className={inputCls} required />
            </Field>
          </div>
          <div className="space-y-2 py-2 border-y border-slate-200 dark:border-slate-800">
            {(['pressureOk', 'sealOk', 'hoseOk', 'signageOk', 'accessOk', 'testValid'] as const).map((k) => (
              <label key={k} className="flex items-center gap-2.5 text-sm text-slate-800 dark:text-slate-200 cursor-pointer">
                <input type="checkbox" checked={inspForm[k]} onChange={() => toggleCheck(k)} className="w-4 h-4 accent-teal-700" />
                {t.fire.checklist[k]}
              </label>
            ))}
          </div>
          <Field label={t.fire.status} required>
            <select value={inspForm.result} onChange={(e) => setInspForm({ ...inspForm, result: e.target.value as FireStatus })} className={inputCls}>
              <option value="compliant">{t.compliant}</option>
              <option value="needs_maintenance">{t.needs_maintenance}</option>
              <option value="non_compliant">{t.non_compliant}</option>
              <option value="out_of_service">{t.out_of_service}</option>
            </select>
          </Field>
          <Field label={t.fire.notes}>
            <textarea rows={2} value={inspForm.notes} onChange={(e) => setInspForm({ ...inspForm, notes: e.target.value })} className={inputCls} />
          </Field>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setInspectTarget(null)} className={secondaryBtnCls}>{t.cancel}</button>
            <button type="submit" disabled={saving} className={primaryBtnCls}>{saving ? t.saving : t.save}</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
