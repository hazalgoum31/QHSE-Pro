import { useMemo, useState } from 'react';
import { CheckCircle2, Plus } from 'lucide-react';
import { getTranslations } from '../../lib/i18n';
import { canVerifyCapa } from '../../lib/rbac';
import { saveCapa } from '../../lib/firestoreService';
import { isDateOverdue, todayIso } from '../../lib/riskUtils';
import type {
  CapaAction,
  CapaActionType,
  CapaPriority,
  CapaSourceType,
  CapaStatus,
  Lang,
  QhseDataBundle,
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
  embedded?: boolean;
}

export function CapaModule({ orgId, bundle, siteId, lang, role, profile, onRefresh, embedded }: Props) {
  const t = getTranslations(lang);
  const [statusFilter, setStatusFilter] = useState<'all' | CapaStatus>('all');
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<CapaAction | null>(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({
    id: '' as string | undefined,
    siteId: siteId !== 'all' ? siteId : bundle.sites[0]?.id || '',
    code: `CAPA-${Date.now().toString().slice(-4)}`,
    sourceType: 'risk' as CapaSourceType,
    sourceRef: '',
    actionType: 'corrective' as CapaActionType,
    title: '',
    description: '',
    rootCause: '',
    priority: 'medium' as CapaPriority,
    assigneeName: '',
    dueDate: todayIso(),
    status: 'open' as CapaStatus,
    evidence: '',
    verificationNote: '',
    effective: true,
  });

  const scoped = useMemo(
    () => bundle.actions.filter((a) => siteId === 'all' || a.siteId === siteId),
    [bundle.actions, siteId]
  );

  const filtered = useMemo(
    () => scoped.filter((a) => statusFilter === 'all' || a.status === statusFilter),
    [scoped, statusFilter]
  );

  const siteCode = (id: string) => bundle.sites.find((s) => s.id === id)?.code || id;
  const statusLabel = (s: CapaStatus) => ({ open: t.open, in_progress: t.in_progress, completed: t.completed, verified: t.verified }[s]);
  const prioLabel = (p: CapaPriority) => ({ low: t.low, medium: t.medium, high: t.high, critical: t.critical }[p]);

  const openCreate = () => {
    setEditing(null);
    setForm({
      id: undefined,
      siteId: siteId !== 'all' ? siteId : bundle.sites[0]?.id || '',
      code: `CAPA-${Date.now().toString().slice(-4)}`,
      sourceType: 'risk',
      sourceRef: '',
      actionType: 'corrective',
      title: '',
      description: '',
      rootCause: '',
      priority: 'medium',
      assigneeName: profile?.displayName || '',
      dueDate: todayIso(),
      status: 'open',
      evidence: '',
      verificationNote: '',
      effective: true,
    });
    setOpen(true);
  };

  const openEdit = (a: CapaAction) => {
    setEditing(a);
    setForm({
      id: a.id,
      siteId: a.siteId,
      code: a.code,
      sourceType: a.sourceType,
      sourceRef: a.sourceRef || '',
      actionType: a.actionType,
      title: a.title,
      description: a.description,
      rootCause: a.rootCause || '',
      priority: a.priority,
      assigneeName: a.assigneeName,
      dueDate: a.dueDate,
      status: a.status,
      evidence: a.evidence || '',
      verificationNote: a.verificationNote || '',
      effective: a.effective ?? true,
    });
    setOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.siteId || !form.title.trim()) return;
    setSaving(true);
    try {
      await saveCapa(orgId, form, editing, profile, role === 'admin');
      setOpen(false);
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      {!embedded && (
        <PageHeader
          title={t.capa.title}
          subtitle={t.capa.subtitle}
          actions={
            <button type="button" disabled={bundle.sites.length === 0} onClick={openCreate} className={primaryBtnCls}>
              <Plus className="w-4 h-4" />
              {t.capa.addCapa}
            </button>
          }
        />
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <FilterTabs
          active={statusFilter}
          onChange={setStatusFilter}
          tabs={[
            { id: 'all', label: t.allSites === 'All Sites' ? 'All' : t.nav.capa, count: scoped.length },
            { id: 'open', label: t.open, count: scoped.filter((a) => a.status === 'open').length },
            { id: 'in_progress', label: t.in_progress, count: scoped.filter((a) => a.status === 'in_progress').length },
            { id: 'completed', label: t.completed, count: scoped.filter((a) => a.status === 'completed').length },
            { id: 'verified', label: t.verified, count: scoped.filter((a) => a.status === 'verified').length },
          ]}
        />
        {embedded && (
          <button type="button" disabled={bundle.sites.length === 0} onClick={openCreate} className={primaryBtnCls}>
            <Plus className="w-4 h-4" />
            {t.capa.addCapa}
          </button>
        )}
      </div>

      <p className="text-xs text-slate-500 dark:text-slate-400">{t.capa.verifyRuleHint}</p>

      {filtered.length === 0 ? (
        <EmptyState title={t.noData} />
      ) : (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <th className="text-start px-4 py-3">{t.capa.code}</th>
                  <th className="text-start px-3 py-3">{t.dashboard.siteCode}</th>
                  <th className="text-start px-3 py-3">{t.capa.source}</th>
                  <th className="text-start px-3 py-3">{t.capa.headline}</th>
                  <th className="text-start px-3 py-3">{t.capa.priority}</th>
                  <th className="text-start px-3 py-3">{t.capa.assignee}</th>
                  <th className="text-start px-3 py-3">{t.capa.dueDate}</th>
                  <th className="text-start px-3 py-3">{t.capa.status}</th>
                  <th className="text-end px-4 py-3">{t.actionsCol}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {filtered.map((a) => {
                  const overdue = (a.status === 'open' || a.status === 'in_progress') && isDateOverdue(a.dueDate);
                  return (
                    <tr key={a.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <td className="px-4 py-3 font-mono-num text-xs font-medium whitespace-nowrap">{a.code}</td>
                      <td className="px-3 py-3 font-mono-num text-xs text-slate-500 whitespace-nowrap">{siteCode(a.siteId)}</td>
                      <td className="px-3 py-3 text-xs text-slate-600 dark:text-slate-400 whitespace-nowrap">
                        {t.capa.sources[a.sourceType]}{a.sourceRef ? ` · ${a.sourceRef}` : ''}
                      </td>
                      <td className="px-3 py-3">
                        <div className="font-medium text-slate-900 dark:text-slate-100">{a.title}</div>
                        <div className="text-xs text-slate-500">{a.actionType === 'corrective' ? t.capa.corrective : t.capa.preventive}</div>
                      </td>
                      <td className={`px-3 py-3 text-xs font-medium whitespace-nowrap ${statusColorClass(a.priority)}`}>{prioLabel(a.priority)}</td>
                      <td className="px-3 py-3 text-xs text-slate-600 dark:text-slate-400 whitespace-nowrap">{a.assigneeName}</td>
                      <td className={`px-3 py-3 font-mono-num text-xs whitespace-nowrap ${overdue ? 'text-red-600 dark:text-red-400 font-semibold' : 'text-slate-600 dark:text-slate-400'}`}>
                        {a.dueDate}{overdue ? ` · ${t.capa.overdue}` : ''}
                      </td>
                      <td className={`px-3 py-3 text-xs font-medium whitespace-nowrap ${statusColorClass(a.status)}`}>
                        {a.status === 'verified' && <CheckCircle2 className="w-3.5 h-3.5 inline me-1" />}
                        {statusLabel(a.status)}
                      </td>
                      <td className="px-4 py-3 text-end whitespace-nowrap">
                        <button type="button" onClick={() => openEdit(a)} className={textActionBtnCls}>
                          {a.status === 'completed' && canVerifyCapa(role) ? t.verify : t.edit}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <Modal open={open} onClose={() => setOpen(false)} title={editing ? `${t.edit} · ${editing.code}` : t.capa.addCapa} size="lg">
        <form onSubmit={handleSave} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <Field label={t.selectSite} required>
              <select value={form.siteId} disabled={!!editing} onChange={(e) => setForm({ ...form, siteId: e.target.value })} className={inputCls}>
                {bundle.sites.map((s) => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}
              </select>
            </Field>
            <Field label={t.capa.code} required>
              <input value={form.code} disabled={!!editing} onChange={(e) => setForm({ ...form, code: e.target.value })} className={inputCls} required />
            </Field>
            <Field label={t.capa.source}>
              <select value={form.sourceType} disabled={!!editing} onChange={(e) => setForm({ ...form, sourceType: e.target.value as CapaSourceType })} className={inputCls}>
                {(Object.keys(t.capa.sources) as CapaSourceType[]).map((k) => (
                  <option key={k} value={k}>{t.capa.sources[k]}</option>
                ))}
              </select>
            </Field>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <Field label={t.capa.actionType}>
              <select value={form.actionType} disabled={!!editing} onChange={(e) => setForm({ ...form, actionType: e.target.value as CapaActionType })} className={inputCls}>
                <option value="corrective">{t.capa.corrective}</option>
                <option value="preventive">{t.capa.preventive}</option>
              </select>
            </Field>
            <Field label={t.capa.priority}>
              <select value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value as CapaPriority })} className={inputCls}>
                <option value="low">{t.low}</option>
                <option value="medium">{t.medium}</option>
                <option value="high">{t.high}</option>
                <option value="critical">{t.critical}</option>
              </select>
            </Field>
            <Field label={t.capa.dueDate} required>
              <input type="date" value={form.dueDate} onChange={(e) => setForm({ ...form, dueDate: e.target.value })} className={inputCls} required />
            </Field>
          </div>
          <Field label={t.capa.headline} required>
            <input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} className={inputCls} required />
          </Field>
          <Field label={t.capa.description} required>
            <textarea rows={2} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} className={inputCls} required />
          </Field>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t.capa.assignee} required>
              <input value={form.assigneeName} onChange={(e) => setForm({ ...form, assigneeName: e.target.value })} className={inputCls} required />
            </Field>
            <Field label={t.capa.status}>
              <select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value as CapaStatus })} className={inputCls}>
                <option value="open">{t.open}</option>
                <option value="in_progress">{t.in_progress}</option>
                <option value="completed">{t.completed}</option>
                {canVerifyCapa(role) && <option value="verified">{t.verified}</option>}
              </select>
            </Field>
          </div>
          <Field label={t.capa.evidence}>
            <textarea rows={2} value={form.evidence} onChange={(e) => setForm({ ...form, evidence: e.target.value })} className={inputCls} />
          </Field>
          {canVerifyCapa(role) && form.status === 'verified' && (
            <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-3">
              <Field label={t.capa.verificationNote}>
                <textarea rows={2} value={form.verificationNote} onChange={(e) => setForm({ ...form, verificationNote: e.target.value })} className={inputCls} />
              </Field>
              <label className="flex items-center gap-2 text-sm text-slate-800 dark:text-slate-200 cursor-pointer">
                <input type="checkbox" checked={form.effective} onChange={(e) => setForm({ ...form, effective: e.target.checked })} className="w-4 h-4 accent-teal-700" />
                {t.capa.effective}
              </label>
            </div>
          )}
          <div className="flex justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
            <button type="button" onClick={() => setOpen(false)} className={secondaryBtnCls}>{t.cancel}</button>
            <button type="submit" disabled={saving} className={primaryBtnCls}>{saving ? t.saving : t.save}</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
