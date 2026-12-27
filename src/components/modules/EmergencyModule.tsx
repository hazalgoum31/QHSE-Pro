import { useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { getTranslations } from '../../lib/i18n';
import { logEmergencyDrill, saveEmergencyPlan } from '../../lib/firestoreService';
import { isDateOverdue, todayIso } from '../../lib/riskUtils';
import type {
  DrillOutcome,
  EmergencyPlan,
  EmergencyPlanStatus,
  EmergencyPlanType,
  Lang,
  QhseDataBundle,
  UserProfile,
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
  profile: UserProfile | null;
  onRefresh: () => Promise<void>;
}

export function EmergencyModule({ orgId, bundle, siteId, lang, profile, onRefresh }: Props) {
  const t = getTranslations(lang);
  const [tab, setTab] = useState<'plans' | 'drills'>('plans');
  const [planOpen, setPlanOpen] = useState(false);
  const [drillPlan, setDrillPlan] = useState<EmergencyPlan | null>(null);
  const [saving, setSaving] = useState(false);

  const [planForm, setPlanForm] = useState({
    id: '' as string | undefined,
    siteId: siteId !== 'all' ? siteId : bundle.sites[0]?.id || '',
    code: `PII-${Date.now().toString().slice(-4)}`,
    title: '',
    planType: 'PII' as EmergencyPlanType,
    scenarios: '',
    responseTeam: '',
    contactInfo: '',
    resources: '',
    nextDrillDate: todayIso(),
    status: 'active' as EmergencyPlanStatus,
  });

  const [drillForm, setDrillForm] = useState({
    scenario: '',
    drillDate: todayIso(),
    participantsCount: 20,
    responseTimeMin: 6,
    outcome: 'passed' as DrillOutcome,
    positives: '',
    improvements: '',
  });

  const plans = useMemo(
    () => bundle.plans.filter((p) => siteId === 'all' || p.siteId === siteId),
    [bundle.plans, siteId]
  );
  const drills = useMemo(
    () => bundle.drills.filter((d) => siteId === 'all' || d.siteId === siteId),
    [bundle.drills, siteId]
  );
  const siteCode = (id: string) => bundle.sites.find((s) => s.id === id)?.code || id;
  const outcomeLabel = (o: DrillOutcome) => ({ passed: t.passed, needs_improvement: t.needs_maintenance, failed: t.failed }[o]);

  const handleSavePlan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!planForm.siteId || !planForm.title.trim()) return;
    setSaving(true);
    try {
      await saveEmergencyPlan(orgId, planForm, profile);
      setPlanOpen(false);
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const handleLogDrill = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!drillPlan || !drillForm.scenario.trim()) return;
    setSaving(true);
    try {
      await logEmergencyDrill(
        orgId,
        {
          planId: drillPlan.id,
          planCode: drillPlan.code,
          siteId: drillPlan.siteId,
          ...drillForm,
        },
        profile
      );
      setDrillPlan(null);
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title={t.emergency.title}
        subtitle={t.emergency.subtitle}
        actions={
          <button
            type="button"
            disabled={bundle.sites.length === 0}
            onClick={() => {
              setPlanForm({
                id: undefined,
                siteId: siteId !== 'all' ? siteId : bundle.sites[0]?.id || '',
                code: `PII-${Date.now().toString().slice(-4)}`,
                title: '',
                planType: 'PII',
                scenarios: '',
                responseTeam: '',
                contactInfo: '',
                resources: '',
                nextDrillDate: todayIso(),
                status: 'active',
              });
              setPlanOpen(true);
            }}
            className={primaryBtnCls}
          >
            <Plus className="w-4 h-4" />
            {t.emergency.addPlan}
          </button>
        }
      />

      <FilterTabs
        active={tab}
        onChange={setTab}
        tabs={[
          { id: 'plans', label: t.emergency.plansTab, count: plans.length },
          { id: 'drills', label: t.emergency.drillsTab, count: drills.length },
        ]}
      />

      {tab === 'plans' ? (
        plans.length === 0 ? (
          <EmptyState title={t.noData} />
        ) : (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                    <th className="text-start px-4 py-3">{t.emergency.code}</th>
                    <th className="text-start px-3 py-3">{t.dashboard.siteCode}</th>
                    <th className="text-start px-3 py-3">{t.emergency.planType}</th>
                    <th className="text-start px-3 py-3">{t.emergency.headline}</th>
                    <th className="text-start px-3 py-3">{t.emergency.nextDrill}</th>
                    <th className="text-start px-3 py-3">{t.fire.status}</th>
                    <th className="text-end px-4 py-3">{t.actionsCol}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {plans.map((p) => {
                    const overdue = p.status !== 'archived' && isDateOverdue(p.nextDrillDate);
                    return (
                      <tr key={p.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="px-4 py-3 font-mono-num text-xs font-medium whitespace-nowrap">{p.code}</td>
                        <td className="px-3 py-3 font-mono-num text-xs text-slate-500 whitespace-nowrap">{siteCode(p.siteId)}</td>
                        <td className="px-3 py-3 text-xs text-slate-600 dark:text-slate-400 whitespace-nowrap">{t.emergency.planTypes[p.planType]}</td>
                        <td className="px-3 py-3">
                          <div className="font-medium text-slate-900 dark:text-slate-100">{p.title}</div>
                          <div className="text-xs text-slate-500 truncate max-w-xs">{p.scenarios}</div>
                        </td>
                        <td className={`px-3 py-3 font-mono-num text-xs whitespace-nowrap ${overdue ? 'text-red-600 dark:text-red-400 font-semibold' : 'text-slate-600 dark:text-slate-400'}`}>
                          {p.nextDrillDate}{overdue ? ` · ${t.emergency.overdueDrill}` : ''}
                        </td>
                        <td className={`px-3 py-3 text-xs font-medium whitespace-nowrap ${statusColorClass(p.status)}`}>
                          {p.status === 'active' ? t.active : p.status === 'review_due' ? t.review_due : t.archived}
                        </td>
                        <td className="px-4 py-3 text-end whitespace-nowrap">
                          <div className="inline-flex items-center gap-3">
                            <button
                              type="button"
                              onClick={() => {
                                setDrillPlan(p);
                                setDrillForm({
                                  scenario: p.scenarios.split(',')[0]?.trim() || p.title,
                                  drillDate: todayIso(),
                                  participantsCount: 20,
                                  responseTimeMin: 6,
                                  outcome: 'passed',
                                  positives: '',
                                  improvements: '',
                                });
                              }}
                              className={textActionBtnCls}
                            >
                              {t.emergency.addDrill}
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setPlanForm({
                                  id: p.id,
                                  siteId: p.siteId,
                                  code: p.code,
                                  title: p.title,
                                  planType: p.planType,
                                  scenarios: p.scenarios,
                                  responseTeam: p.responseTeam || '',
                                  contactInfo: p.contactInfo || '',
                                  resources: p.resources || '',
                                  nextDrillDate: p.nextDrillDate,
                                  status: p.status,
                                });
                                setPlanOpen(true);
                              }}
                              className="text-xs text-slate-600 dark:text-slate-400 hover:underline"
                            >
                              {t.edit}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )
      ) : drills.length === 0 ? (
        <EmptyState title={t.noData} />
      ) : (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <th className="text-start px-4 py-3">{t.emergency.drillDate}</th>
                  <th className="text-start px-3 py-3">{t.emergency.code}</th>
                  <th className="text-start px-3 py-3">{t.emergency.scenarios}</th>
                  <th className="text-end px-3 py-3">{t.emergency.participants}</th>
                  <th className="text-end px-3 py-3">{t.emergency.responseTime}</th>
                  <th className="text-start px-3 py-3">{t.emergency.outcome}</th>
                  <th className="text-start px-4 py-3">{t.emergency.improvements}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {drills.map((d) => (
                  <tr key={d.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="px-4 py-3 font-mono-num text-xs whitespace-nowrap">{d.drillDate}</td>
                    <td className="px-3 py-3 font-mono-num text-xs font-medium whitespace-nowrap">{d.planCode}</td>
                    <td className="px-3 py-3 text-slate-800 dark:text-slate-200">{d.scenario}</td>
                    <td className="px-3 py-3 text-end font-mono-num text-xs">{d.participantsCount}</td>
                    <td className="px-3 py-3 text-end font-mono-num text-xs">{d.responseTimeMin}</td>
                    <td className={`px-3 py-3 text-xs font-medium whitespace-nowrap ${statusColorClass(d.outcome)}`}>{outcomeLabel(d.outcome)}</td>
                    <td className="px-4 py-3 text-xs text-slate-600 dark:text-slate-400">{d.improvements || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Plan Modal */}
      <Modal open={planOpen} onClose={() => setPlanOpen(false)} title={planForm.id ? t.edit : t.emergency.addPlan} size="lg">
        <form onSubmit={handleSavePlan} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <Field label={t.selectSite} required>
              <select value={planForm.siteId} disabled={!!planForm.id} onChange={(e) => setPlanForm({ ...planForm, siteId: e.target.value })} className={inputCls}>
                {bundle.sites.map((s) => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}
              </select>
            </Field>
            <Field label={t.emergency.code} required>
              <input value={planForm.code} disabled={!!planForm.id} onChange={(e) => setPlanForm({ ...planForm, code: e.target.value })} className={inputCls} required />
            </Field>
            <Field label={t.emergency.planType}>
              <select value={planForm.planType} onChange={(e) => setPlanForm({ ...planForm, planType: e.target.value as EmergencyPlanType })} className={inputCls}>
                {(Object.keys(t.emergency.planTypes) as EmergencyPlanType[]).map((k) => (
                  <option key={k} value={k}>{t.emergency.planTypes[k]}</option>
                ))}
              </select>
            </Field>
          </div>
          <Field label={t.emergency.headline} required>
            <input value={planForm.title} onChange={(e) => setPlanForm({ ...planForm, title: e.target.value })} className={inputCls} required />
          </Field>
          <Field label={t.emergency.scenarios} required>
            <textarea rows={2} value={planForm.scenarios} onChange={(e) => setPlanForm({ ...planForm, scenarios: e.target.value })} className={inputCls} required />
          </Field>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t.emergency.responseTeam}><input value={planForm.responseTeam} onChange={(e) => setPlanForm({ ...planForm, responseTeam: e.target.value })} className={inputCls} /></Field>
            <Field label={t.emergency.contactInfo}><input value={planForm.contactInfo} onChange={(e) => setPlanForm({ ...planForm, contactInfo: e.target.value })} className={inputCls} /></Field>
            <Field label={t.emergency.nextDrill} required><input type="date" value={planForm.nextDrillDate} onChange={(e) => setPlanForm({ ...planForm, nextDrillDate: e.target.value })} className={inputCls} required /></Field>
            <Field label={t.fire.status}>
              <select value={planForm.status} onChange={(e) => setPlanForm({ ...planForm, status: e.target.value as EmergencyPlanStatus })} className={inputCls}>
                <option value="active">{t.active}</option>
                <option value="review_due">{t.review_due}</option>
                <option value="archived">{t.archived}</option>
              </select>
            </Field>
          </div>
          <Field label={t.emergency.resources}><input value={planForm.resources} onChange={(e) => setPlanForm({ ...planForm, resources: e.target.value })} className={inputCls} /></Field>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setPlanOpen(false)} className={secondaryBtnCls}>{t.cancel}</button>
            <button type="submit" disabled={saving} className={primaryBtnCls}>{saving ? t.saving : t.save}</button>
          </div>
        </form>
      </Modal>

      {/* Log Drill Modal */}
      <Modal open={!!drillPlan} onClose={() => setDrillPlan(null)} title={`${t.emergency.addDrill} · ${drillPlan?.code || ''}`} size="md">
        <form onSubmit={handleLogDrill} className="space-y-4">
          <Field label={t.emergency.scenarios} required><input value={drillForm.scenario} onChange={(e) => setDrillForm({ ...drillForm, scenario: e.target.value })} className={inputCls} required /></Field>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <Field label={t.emergency.drillDate} required><input type="date" value={drillForm.drillDate} onChange={(e) => setDrillForm({ ...drillForm, drillDate: e.target.value })} className={inputCls} required /></Field>
            <Field label={t.emergency.participants}><input type="number" min={0} value={drillForm.participantsCount} onChange={(e) => setDrillForm({ ...drillForm, participantsCount: Number(e.target.value) })} className={inputCls} /></Field>
            <Field label={t.emergency.responseTime}><input type="number" min={0} step="0.5" value={drillForm.responseTimeMin} onChange={(e) => setDrillForm({ ...drillForm, responseTimeMin: Number(e.target.value) })} className={inputCls} /></Field>
          </div>
          <Field label={t.emergency.outcome}>
            <select value={drillForm.outcome} onChange={(e) => setDrillForm({ ...drillForm, outcome: e.target.value as DrillOutcome })} className={inputCls}>
              <option value="passed">{t.passed}</option>
              <option value="needs_improvement">{t.needs_maintenance}</option>
              <option value="failed">{t.failed}</option>
            </select>
          </Field>
          <Field label={t.emergency.positives}><textarea rows={2} value={drillForm.positives} onChange={(e) => setDrillForm({ ...drillForm, positives: e.target.value })} className={inputCls} /></Field>
          <Field label={t.emergency.improvements}><textarea rows={2} value={drillForm.improvements} onChange={(e) => setDrillForm({ ...drillForm, improvements: e.target.value })} className={inputCls} /></Field>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setDrillPlan(null)} className={secondaryBtnCls}>{t.cancel}</button>
            <button type="submit" disabled={saving} className={primaryBtnCls}>{saving ? t.saving : t.save}</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
