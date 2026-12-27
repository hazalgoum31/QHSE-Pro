import { useMemo, useState } from 'react';
import { Link2, Plus } from 'lucide-react';
import { getTranslations } from '../../lib/i18n';
import { saveAudit, saveCapa } from '../../lib/firestoreService';
import { todayIso } from '../../lib/riskUtils';
import type { AuditRecord, AuditStandard, AuditStatus, Lang, QhseDataBundle, UserProfile } from '../../types/qhse';
import {
  EmptyState,
  Field,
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

const STANDARDS: AuditStandard[] = ['ISO 9001', 'ISO 14001', 'ISO 45001', 'ISO 17025', '5S', 'Internal', 'Regulatory'];

export function AuditsModule({ orgId, bundle, siteId, lang, profile, onRefresh }: Props) {
  const t = getTranslations(lang);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({
    id: '' as string | undefined,
    siteId: siteId !== 'all' ? siteId : bundle.sites[0]?.id || '',
    code: `AUD-${Date.now().toString().slice(-4)}`,
    standard: 'ISO 45001' as AuditStandard,
    standardVersion: '2018 (Amd 2024)',
    auditorName: profile?.displayName || '',
    auditDate: todayIso(),
    scope: '',
    findingsCount: 0,
    ncCount: 0,
    scorePct: 100,
    status: 'planned' as AuditStatus,
    notes: '',
  });

  const audits = useMemo(
    () => bundle.audits.filter((a) => siteId === 'all' || a.siteId === siteId),
    [bundle.audits, siteId]
  );
  const siteCode = (id: string) => bundle.sites.find((s) => s.id === id)?.code || id;
  const statusLabel = (s: AuditStatus) => ({ planned: t.planned, in_progress: t.in_progress, completed: t.completed }[s]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.siteId || !form.scope.trim()) return;
    setSaving(true);
    try {
      await saveAudit(orgId, form, profile);
      setOpen(false);
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const handleQuickCapa = async (a: AuditRecord) => {
    setSaving(true);
    try {
      await saveCapa(
        orgId,
        {
          siteId: a.siteId,
          code: `CAPA-A-${a.code.slice(0, 8)}-${Date.now().toString().slice(-3)}`,
          sourceType: 'audit',
          sourceId: a.id,
          sourceRef: a.code,
          actionType: 'corrective',
          title: `Resolve audit NC: ${a.standard} (${a.code})`,
          description: a.notes || `Address ${a.ncCount} non-conformities identified during ${a.scope}.`,
          priority: a.ncCount >= 3 ? 'high' : 'medium',
          assigneeName: a.auditorName,
          dueDate: todayIso(),
          status: 'open',
        },
        null,
        profile,
        true
      );
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title={t.audits.title}
        subtitle={t.audits.subtitle}
        actions={
          <button
            type="button"
            disabled={bundle.sites.length === 0}
            onClick={() => {
              setForm({
                id: undefined,
                siteId: siteId !== 'all' ? siteId : bundle.sites[0]?.id || '',
                code: `AUD-${Date.now().toString().slice(-4)}`,
                standard: 'ISO 45001',
                standardVersion: '',
                auditorName: profile?.displayName || '',
                auditDate: todayIso(),
                scope: '',
                findingsCount: 0,
                ncCount: 0,
                scorePct: 100,
                status: 'planned',
                notes: '',
              });
              setOpen(true);
            }}
            className={primaryBtnCls}
          >
            <Plus className="w-4 h-4" />
            {t.audits.addAudit}
          </button>
        }
      />

      <p className="text-xs text-slate-600 dark:text-slate-400 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg px-4 py-2.5">
        {t.audits.adminNotice}
      </p>

      {audits.length === 0 ? (
        <EmptyState title={t.noData} />
      ) : (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <th className="text-start px-4 py-3">{t.audits.code}</th>
                  <th className="text-start px-3 py-3">{t.dashboard.siteCode}</th>
                  <th className="text-start px-3 py-3">{t.audits.standard}</th>
                  <th className="text-start px-3 py-3">{t.audits.scope}</th>
                  <th className="text-start px-3 py-3">{t.audits.auditDate}</th>
                  <th className="text-end px-3 py-3">{t.audits.ncCount}</th>
                  <th className="text-end px-3 py-3">{t.audits.scorePct}</th>
                  <th className="text-start px-3 py-3">{t.fire.status}</th>
                  <th className="text-end px-4 py-3">{t.actionsCol}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {audits.map((a) => (
                  <tr key={a.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="px-4 py-3 font-mono-num text-xs font-medium whitespace-nowrap">{a.code}</td>
                    <td className="px-3 py-3 font-mono-num text-xs text-slate-500 whitespace-nowrap">{siteCode(a.siteId)}</td>
                    <td className="px-3 py-3 text-xs whitespace-nowrap">
                      <span className="font-medium text-slate-800 dark:text-slate-200">{a.standard}</span>
                      {a.standardVersion && <span className="text-slate-400 ms-1">· {a.standardVersion}</span>}
                    </td>
                    <td className="px-3 py-3 text-slate-700 dark:text-slate-300">{a.scope}</td>
                    <td className="px-3 py-3 font-mono-num text-xs text-slate-500 whitespace-nowrap">{a.auditDate}</td>
                    <td className="px-3 py-3 text-end font-mono-num text-xs">{a.ncCount}</td>
                    <td className="px-3 py-3 text-end font-mono-num text-xs font-semibold">{a.scorePct}%</td>
                    <td className={`px-3 py-3 text-xs font-medium whitespace-nowrap ${statusColorClass(a.status)}`}>{statusLabel(a.status)}</td>
                    <td className="px-4 py-3 text-end whitespace-nowrap">
                      <div className="inline-flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() => {
                            setForm({
                              id: a.id,
                              siteId: a.siteId,
                              code: a.code,
                              standard: a.standard,
                              standardVersion: a.standardVersion || '',
                              auditorName: a.auditorName,
                              auditDate: a.auditDate,
                              scope: a.scope,
                              findingsCount: a.findingsCount,
                              ncCount: a.ncCount,
                              scorePct: a.scorePct,
                              status: a.status,
                              notes: a.notes || '',
                            });
                            setOpen(true);
                          }}
                          className={textActionBtnCls}
                        >
                          {t.edit}
                        </button>
                        {a.ncCount > 0 && (
                          <button type="button" onClick={() => handleQuickCapa(a)} className="text-xs text-slate-600 dark:text-slate-400 hover:text-teal-700" title={t.risk.linkCapa}>
                            <Link2 className="w-3.5 h-3.5 inline" />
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

      <Modal open={open} onClose={() => setOpen(false)} title={form.id ? t.edit : t.audits.addAudit} size="lg">
        <form onSubmit={handleSave} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <Field label={t.selectSite} required>
              <select value={form.siteId} onChange={(e) => setForm({ ...form, siteId: e.target.value })} className={inputCls}>
                {bundle.sites.map((s) => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}
              </select>
            </Field>
            <Field label={t.audits.code} required>
              <input value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} className={inputCls} required />
            </Field>
            <Field label={t.audits.standard} required>
              <select value={form.standard} onChange={(e) => setForm({ ...form, standard: e.target.value as AuditStandard })} className={inputCls}>
                {STANDARDS.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </Field>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <Field label={t.audits.version}><input value={form.standardVersion} onChange={(e) => setForm({ ...form, standardVersion: e.target.value })} className={inputCls} /></Field>
            <Field label={t.audits.auditor} required><input value={form.auditorName} onChange={(e) => setForm({ ...form, auditorName: e.target.value })} className={inputCls} required /></Field>
            <Field label={t.audits.auditDate} required><input type="date" value={form.auditDate} onChange={(e) => setForm({ ...form, auditDate: e.target.value })} className={inputCls} required /></Field>
          </div>
          <Field label={t.audits.scope} required><input value={form.scope} onChange={(e) => setForm({ ...form, scope: e.target.value })} className={inputCls} required /></Field>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <Field label={t.audits.findings}><input type="number" min={0} value={form.findingsCount} onChange={(e) => setForm({ ...form, findingsCount: Number(e.target.value) })} className={inputCls} /></Field>
            <Field label={t.audits.ncCount}><input type="number" min={0} value={form.ncCount} onChange={(e) => setForm({ ...form, ncCount: Number(e.target.value) })} className={inputCls} /></Field>
            <Field label={t.audits.scorePct}><input type="number" min={0} max={100} value={form.scorePct} onChange={(e) => setForm({ ...form, scorePct: Number(e.target.value) })} className={inputCls} /></Field>
            <Field label={t.fire.status}>
              <select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value as AuditStatus })} className={inputCls}>
                <option value="planned">{t.planned}</option>
                <option value="in_progress">{t.in_progress}</option>
                <option value="completed">{t.completed}</option>
              </select>
            </Field>
          </div>
          <Field label={t.audits.notes}><textarea rows={3} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} className={inputCls} /></Field>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpen(false)} className={secondaryBtnCls}>{t.cancel}</button>
            <button type="submit" disabled={saving} className={primaryBtnCls}>{saving ? t.saving : t.save}</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
