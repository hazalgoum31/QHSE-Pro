import { useMemo, useState } from 'react';
import { Link2, Plus } from 'lucide-react';
import { getTranslations } from '../../lib/i18n';
import { canCloseIncident } from '../../lib/rbac';
import { saveCapa, saveIncident } from '../../lib/firestoreService';
import { computeSafetyRates, todayIso } from '../../lib/riskUtils';
import type { Incident, IncidentStatus, IncidentType, Lang, QhseDataBundle, UserProfile, UserRole } from '../../types/qhse';
import {
  EmptyState,
  Field,
  inputCls,
  KpiTile,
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
  role: UserRole;
  profile: UserProfile | null;
  onRefresh: () => Promise<void>;
}

const emptyInc = (siteId: string) => ({
  id: '' as string | undefined,
  siteId,
  code: `INC-${Date.now().toString().slice(-4)}`,
  date: todayIso(),
  location: '',
  type: 'near_miss' as IncidentType,
  title: '',
  description: '',
  lostWorkDays: 0,
  why1: '',
  why2: '',
  why3: '',
  why4: '',
  why5: '',
  rootCause: '',
  immediateAction: '',
  status: 'open' as IncidentStatus,
});

export function IncidentsModule({ orgId, bundle, siteId, lang, role, profile, onRefresh }: Props) {
  const t = getTranslations(lang);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(() => emptyInc(siteId !== 'all' ? siteId : bundle.sites[0]?.id || ''));
  const [saving, setSaving] = useState(false);
  const [capaTarget, setCapaTarget] = useState<Incident | null>(null);
  const [capaTitle, setCapaTitle] = useState('');
  const [capaDue, setCapaDue] = useState(todayIso());

  const incidents = useMemo(
    () => bundle.incidents.filter((i) => siteId === 'all' || i.siteId === siteId),
    [bundle.incidents, siteId]
  );

  const totalWorkHours = useMemo(() => {
    const sites = bundle.sites.filter((s) => siteId === 'all' || s.id === siteId);
    const monthly = sites.reduce((sum, s) => sum + (s.workHoursMonth || 0), 0);
    return monthly * 12;
  }, [bundle.sites, siteId]);

  const ltiCount = incidents.filter((i) => i.type === 'lti').length;
  const lostDays = incidents.reduce((sum, i) => sum + (i.lostWorkDays || 0), 0);
  const { tf, tg } = computeSafetyRates(ltiCount, lostDays, totalWorkHours);

  const siteCode = (id: string) => bundle.sites.find((s) => s.id === id)?.code || id;
  const statusLabel = (s: IncidentStatus) => ({ open: t.open, investigating: t.investigating, closed: t.closed }[s]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.siteId || !form.title.trim()) return;
    setSaving(true);
    try {
      await saveIncident(orgId, form, profile);
      setOpen(false);
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const handleCreateCapa = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!capaTarget || !capaTitle.trim()) return;
    setSaving(true);
    try {
      await saveCapa(
        orgId,
        {
          siteId: capaTarget.siteId,
          code: `CAPA-I-${capaTarget.code.slice(0, 8)}-${Date.now().toString().slice(-3)}`,
          sourceType: 'incident',
          sourceId: capaTarget.id,
          sourceRef: capaTarget.code,
          actionType: 'corrective',
          title: capaTitle.trim(),
          description: capaTarget.rootCause || capaTarget.description,
          rootCause: capaTarget.rootCause || '',
          priority: capaTarget.type === 'lti' ? 'critical' : 'high',
          assigneeName: profile?.displayName || 'Site Manager',
          dueDate: capaDue,
          status: 'open',
        },
        null,
        profile,
        role === 'admin'
      );
      setCapaTarget(null);
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title={t.incidents.title}
        subtitle={t.incidents.subtitle}
        actions={
          <button
            type="button"
            disabled={bundle.sites.length === 0}
            onClick={() => {
              setForm(emptyInc(siteId !== 'all' ? siteId : bundle.sites[0]?.id || ''));
              setOpen(true);
            }}
            className={primaryBtnCls}
          >
            <Plus className="w-4 h-4" />
            {t.incidents.addIncident}
          </button>
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <KpiTile label={t.dashboard.ltiCount} value={ltiCount} subtext={`${lostDays} ${t.dashboard.lostDays}`} tone={ltiCount > 0 ? 'red' : 'emerald'} />
        <KpiTile label={t.incidents.tfLabel} value={tf} subtext={t.incidents.workHours + `: ${totalWorkHours.toLocaleString()}`} />
        <KpiTile label={t.incidents.tgLabel} value={tg} subtext={`${lostDays} ${t.dashboard.lostDays}`} />
        <KpiTile label={t.dashboard.nearMiss} value={incidents.filter((i) => i.type === 'near_miss').length} subtext={`${incidents.filter((i) => i.type === 'stop_card').length} ${t.dashboard.stopCards}`} tone="teal" />
      </div>

      <p className="text-xs text-slate-500 dark:text-slate-400 font-mono-num">{t.incidents.formulaNote}</p>

      {incidents.length === 0 ? (
        <EmptyState title={t.noData} />
      ) : (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <th className="text-start px-4 py-3">{t.incidents.code}</th>
                  <th className="text-start px-3 py-3">{t.incidents.date}</th>
                  <th className="text-start px-3 py-3">{t.dashboard.siteCode}</th>
                  <th className="text-start px-3 py-3">{t.incidents.type}</th>
                  <th className="text-start px-3 py-3">{t.incidents.headline}</th>
                  <th className="text-end px-3 py-3">{t.incidents.lostWorkDays}</th>
                  <th className="text-start px-3 py-3">{t.incidents.status}</th>
                  <th className="text-end px-4 py-3">{t.actionsCol}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {incidents.map((inc) => (
                  <tr key={inc.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="px-4 py-3 font-mono-num text-xs font-medium whitespace-nowrap">{inc.code}</td>
                    <td className="px-3 py-3 font-mono-num text-xs text-slate-500 whitespace-nowrap">{inc.date}</td>
                    <td className="px-3 py-3 font-mono-num text-xs text-slate-500 whitespace-nowrap">{siteCode(inc.siteId)}</td>
                    <td className="px-3 py-3 text-xs text-slate-700 dark:text-slate-300 whitespace-nowrap">{t.incidents.types[inc.type]}</td>
                    <td className="px-3 py-3">
                      <div className="font-medium text-slate-900 dark:text-slate-100">{inc.title}</div>
                      <div className="text-xs text-slate-500">{inc.location}{inc.rootCause ? ` · ${inc.rootCause}` : ''}</div>
                    </td>
                    <td className="px-3 py-3 text-end font-mono-num text-xs">{inc.lostWorkDays}</td>
                    <td className={`px-3 py-3 text-xs font-medium whitespace-nowrap ${statusColorClass(inc.status)}`}>{statusLabel(inc.status)}</td>
                    <td className="px-4 py-3 text-end whitespace-nowrap">
                      <div className="inline-flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() => {
                            setForm({
                              id: inc.id,
                              siteId: inc.siteId,
                              code: inc.code,
                              date: inc.date,
                              location: inc.location,
                              type: inc.type,
                              title: inc.title,
                              description: inc.description,
                              lostWorkDays: inc.lostWorkDays,
                              why1: inc.why1 || '',
                              why2: inc.why2 || '',
                              why3: inc.why3 || '',
                              why4: inc.why4 || '',
                              why5: inc.why5 || '',
                              rootCause: inc.rootCause || '',
                              immediateAction: inc.immediateAction || '',
                              status: inc.status,
                            });
                            setOpen(true);
                          }}
                          className={textActionBtnCls}
                        >
                          {t.edit}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setCapaTarget(inc);
                            setCapaTitle(`Prevent recurrence: ${inc.title}`);
                          }}
                          className="text-xs text-slate-600 dark:text-slate-400 hover:text-teal-700 dark:hover:text-teal-400"
                          title={t.risk.linkCapa}
                        >
                          <Link2 className="w-3.5 h-3.5 inline" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <Modal open={open} onClose={() => setOpen(false)} title={form.id ? t.edit : t.incidents.addIncident} size="xl">
        <form onSubmit={handleSave} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-4">
            <Field label={t.selectSite} required>
              <select value={form.siteId} disabled={!!form.id} onChange={(e) => setForm({ ...form, siteId: e.target.value })} className={inputCls}>
                {bundle.sites.map((s) => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}
              </select>
            </Field>
            <Field label={t.incidents.code} required>
              <input value={form.code} disabled={!!form.id} onChange={(e) => setForm({ ...form, code: e.target.value })} className={inputCls} required />
            </Field>
            <Field label={t.incidents.date} required>
              <input type="date" value={form.date} disabled={!!form.id} onChange={(e) => setForm({ ...form, date: e.target.value })} className={inputCls} required />
            </Field>
            <Field label={t.incidents.type} required>
              <select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value as IncidentType })} className={inputCls}>
                {(Object.keys(t.incidents.types) as IncidentType[]).map((k) => (
                  <option key={k} value={k}>{t.incidents.types[k]}</option>
                ))}
              </select>
            </Field>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <Field label={t.incidents.headline} required>
              <input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} className={inputCls} required />
            </Field>
            <Field label={t.incidents.location} required>
              <input value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} className={inputCls} required />
            </Field>
            <Field label={t.incidents.lostWorkDays}>
              <input type="number" min={0} value={form.lostWorkDays} onChange={(e) => setForm({ ...form, lostWorkDays: Number(e.target.value) })} className={inputCls} />
            </Field>
          </div>
          <Field label={t.incidents.description} required>
            <textarea rows={2} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} className={inputCls} required />
          </Field>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t.incidents.immediateAction}>
              <input value={form.immediateAction} onChange={(e) => setForm({ ...form, immediateAction: e.target.value })} className={inputCls} />
            </Field>
            <Field label={t.incidents.status}>
              <select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value as IncidentStatus })} className={inputCls}>
                <option value="open">{t.open}</option>
                <option value="investigating">{t.investigating}</option>
                {canCloseIncident(role) && <option value="closed">{t.closed}</option>}
              </select>
            </Field>
          </div>
          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-3">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{t.incidents.fiveWhys}</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {(['why1', 'why2', 'why3', 'why4', 'why5'] as const).map((w, idx) => (
                <Field key={w} label={`${idx + 1}. Why`}>
                  <input value={form[w]} onChange={(e) => setForm({ ...form, [w]: e.target.value })} className={inputCls} />
                </Field>
              ))}
              <Field label={t.incidents.rootCause}>
                <input value={form.rootCause} onChange={(e) => setForm({ ...form, rootCause: e.target.value })} className={inputCls} />
              </Field>
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
            <button type="button" onClick={() => setOpen(false)} className={secondaryBtnCls}>{t.cancel}</button>
            <button type="submit" disabled={saving} className={primaryBtnCls}>{saving ? t.saving : t.save}</button>
          </div>
        </form>
      </Modal>

      <Modal open={!!capaTarget} onClose={() => setCapaTarget(null)} title={`${t.risk.linkCapa} · ${capaTarget?.code || ''}`} size="md">
        <form onSubmit={handleCreateCapa} className="space-y-4">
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
