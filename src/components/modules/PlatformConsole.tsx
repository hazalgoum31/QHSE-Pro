import { useMemo, useState } from 'react';
import { Doughnut } from 'react-chartjs-2';
import { Check, Copy, KeyRound, Lock, Megaphone, Plus, Trash2 } from 'lucide-react';
import { getChartColors } from '../../lib/chartSetup';
import {
  createSubscriptionVouchers,
  deletePlatformUpdate,
  deleteVoucher,
  publishPlatformUpdate,
} from '../../lib/firestoreService';
import { getTranslations } from '../../lib/i18n';
import { getDaysUntilExpiry } from '../../lib/rbac';
import { todayIso } from '../../lib/riskUtils';
import type {
  Lang,
  PlatformUpdate,
  SubscriptionPlan,
  SubscriptionVoucher,
  TenantMetric,
  UpdateCategory,
} from '../../types/qhse';
import {
  EmptyState,
  Field,
  FilterTabs,
  inputCls,
  KpiTile,
  PageHeader,
  primaryBtnCls,
  secondaryBtnCls,
} from '../ui/Primitives';

interface Props {
  metrics: TenantMetric[];
  vouchers: SubscriptionVoucher[];
  updates: PlatformUpdate[];
  lang: Lang;
  dark: boolean;
  onRefresh: () => Promise<void>;
}

export function PlatformConsole({ metrics, vouchers, updates, lang, dark, onRefresh }: Props) {
  const t = getTranslations(lang);
  const colors = getChartColors(dark);
  const [tab, setTab] = useState<'overview' | 'vouchers' | 'updates'>('overview');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [copiedCode, setCopiedCode] = useState('');

  const [voucherForm, setVoucherForm] = useState({
    plan: 'annual' as SubscriptionPlan,
    maxSites: 10,
    durationDays: 365,
    annualPriceUsd: 600,
    count: 1,
  });

  const [updateForm, setUpdateForm] = useState({
    version: '',
    category: 'feature' as UpdateCategory,
    title: '',
    summary: '',
  });

  const stats = useMemo(() => {
    const today = todayIso();
    let annualActive = 0;
    let trialActive = 0;
    let expiringSoon = 0;
    let expiredOrSuspended = 0;
    let revenue = 0;

    const byPlan: Record<SubscriptionPlan, { total: number; active: number; expiring: number; maxSitesSum: number }> = {
      trial: { total: 0, active: 0, expiring: 0, maxSitesSum: 0 },
      annual: { total: 0, active: 0, expiring: 0, maxSitesSum: 0 },
      enterprise: { total: 0, active: 0, expiring: 0, maxSitesSum: 0 },
    };

    for (const m of metrics) {
      const p = byPlan[m.plan] ? m.plan : 'trial';
      byPlan[p].total += 1;
      byPlan[p].maxSitesSum += m.maxSites || 0;

      const isBlocked = m.subscriptionStatus === 'suspended' || m.subscriptionStatus === 'expired' || m.expiresAt < today;
      if (isBlocked) {
        expiredOrSuspended += 1;
        continue;
      }

      byPlan[p].active += 1;
      const daysLeft = getDaysUntilExpiry(m.expiresAt);
      if (daysLeft >= 0 && daysLeft <= 30) {
        expiringSoon += 1;
        byPlan[p].expiring += 1;
      }

      if (m.subscriptionStatus === 'trial' || m.plan === 'trial') {
        trialActive += 1;
      } else {
        annualActive += 1;
        revenue += Number(m.annualPriceUsd || 0);
      }
    }

    const availableVouchers = vouchers.filter((v) => v.status === 'available').length;
    const redeemedVouchers = vouchers.filter((v) => v.status === 'redeemed').length;

    return {
      total: metrics.length,
      annualActive,
      trialActive,
      expiringSoon,
      expiredOrSuspended,
      revenue,
      byPlan,
      availableVouchers,
      redeemedVouchers,
    };
  }, [metrics, vouchers]);

  const handleCopyCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(code);
      setTimeout(() => setCopiedCode(''), 2000);
    } catch {
      setNotice(code);
    }
  };

  const handleGenerateVouchers = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const codes = await createSubscriptionVouchers(voucherForm);
      setNotice(`${codes.length} × ${t.saas.availableVouchers}: ${codes.join(' · ')}`);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteVoucher = async (code: string) => {
    setSaving(true);
    setError('');
    try {
      await deleteVoucher(code);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handlePublishUpdate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!updateForm.version.trim() || !updateForm.title.trim() || !updateForm.summary.trim()) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await publishPlatformUpdate(updateForm);
      setUpdateForm({ version: '', category: 'feature', title: '', summary: '' });
      setNotice(`${t.saas.publishUpdate} · v${updateForm.version.trim()}`);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteUpdate = async (id: string) => {
    setSaving(true);
    setError('');
    try {
      await deletePlatformUpdate(id);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const planLabel = (plan: SubscriptionPlan) =>
    plan === 'trial' ? t.saas.planTrial : plan === 'annual' ? t.saas.planAnnual : t.saas.planEnterprise;

  const categoryLabel = (cat: UpdateCategory) =>
    cat === 'feature'
      ? t.saas.catFeature
      : cat === 'security'
        ? t.saas.catSecurity
        : cat === 'compliance'
          ? t.saas.catCompliance
          : t.saas.catMaintenance;

  const doughnutData = {
    labels: [t.saas.annualSubs, t.saas.trialSubs, t.saas.expiredOrSuspended],
    datasets: [
      {
        data: [stats.annualActive, stats.trialActive, stats.expiredOrSuspended],
        backgroundColor: ['#0f766e', '#0284c7', '#d97706'],
        borderWidth: 0,
      },
    ],
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title={t.saas.consoleZeroTitle}
        subtitle={t.saas.consoleZeroSubtitle}
      />

      {/* Strict Zero-Knowledge Confidentiality Notice */}
      <div className="px-4 py-3.5 rounded-xl border border-teal-200 dark:border-teal-900 bg-teal-50/70 dark:bg-teal-950/30 flex items-start gap-3">
        <Lock className="w-4 h-4 text-teal-700 dark:text-teal-400 shrink-0 mt-0.5" />
        <div className="space-y-0.5 text-xs">
          <div className="font-semibold text-teal-900 dark:text-teal-200">
            {t.saas.confidentialBadge}
          </div>
          <p className="text-teal-800/90 dark:text-teal-300/90 leading-relaxed">
            {t.saas.confidentialOwnerNote}
          </p>
        </div>
      </div>

      {notice && (
        <div className="px-4 py-3 rounded-lg border border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/40 text-xs text-emerald-900 dark:text-emerald-200 flex items-center justify-between gap-3">
          <span className="font-mono-num break-all">{notice}</span>
          <button type="button" onClick={() => setNotice('')} className="underline shrink-0 cursor-pointer">
            {t.close}
          </button>
        </div>
      )}

      {error && (
        <div className="px-4 py-3 rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-xs text-red-800 dark:text-red-300 flex items-center justify-between gap-3">
          <span>{error}</span>
          <button type="button" onClick={() => setError('')} className="underline shrink-0 cursor-pointer">
            {t.close}
          </button>
        </div>
      )}

      {/* Strictly Anonymous KPIs */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
        <KpiTile label={t.saas.totalOrgs} value={stats.total} />
        <KpiTile label={t.saas.annualSubs} value={stats.annualActive} tone="emerald" />
        <KpiTile label={t.saas.trialSubs} value={stats.trialActive} />
        <KpiTile label={t.saas.expiringSoon} value={stats.expiringSoon} tone={stats.expiringSoon > 0 ? 'amber' : 'default'} />
        <KpiTile label={t.saas.expiredOrSuspended} value={stats.expiredOrSuspended} tone={stats.expiredOrSuspended > 0 ? 'red' : 'default'} />
        <KpiTile label={t.saas.estAnnualRevenue} value={`$${stats.revenue.toLocaleString()}`} />
      </div>

      <FilterTabs
        active={tab}
        onChange={setTab}
        tabs={[
          { id: 'overview', label: t.saas.tabOverview, count: stats.total },
          { id: 'vouchers', label: t.saas.tabVouchers, count: stats.availableVouchers },
          { id: 'updates', label: t.saas.tabUpdates, count: updates.length },
        ]}
      />

      {tab === 'overview' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-300">
              {t.saas.planBreakdown}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                    <th className="text-start px-4 py-3">{t.admin.role}</th>
                    <th className="text-end px-3 py-3">{t.saas.totalOrgs}</th>
                    <th className="text-end px-3 py-3">{t.saas.activeSubs}</th>
                    <th className="text-end px-3 py-3">{t.saas.expiringSoon}</th>
                    <th className="text-end px-4 py-3">{t.saas.maxSitesLabel} (Avg)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {(['trial', 'annual', 'enterprise'] as SubscriptionPlan[]).map((plan) => {
                    const row = stats.byPlan[plan];
                    const avgSites = row.total > 0 ? Math.round(row.maxSitesSum / row.total) : 0;
                    return (
                      <tr key={plan}>
                        <td className="px-4 py-3 font-medium text-slate-900 dark:text-slate-100">
                          {planLabel(plan)}
                        </td>
                        <td className="px-3 py-3 text-end font-mono-num text-slate-700 dark:text-slate-300">{row.total}</td>
                        <td className="px-3 py-3 text-end font-mono-num text-emerald-700 dark:text-emerald-400">{row.active}</td>
                        <td className="px-3 py-3 text-end font-mono-num text-amber-700 dark:text-amber-400">{row.expiring}</td>
                        <td className="px-4 py-3 text-end font-mono-num text-slate-600 dark:text-slate-400">{avgSites}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="px-4 py-3 border-t border-slate-100 dark:border-slate-800/80 text-[11px] text-slate-500 flex flex-wrap gap-x-4 gap-y-1">
              <span>{t.saas.availableVouchers}: <strong className="font-mono-num text-slate-800 dark:text-slate-200">{stats.availableVouchers}</strong></span>
              <span>·</span>
              <span>{t.saas.redeemedVouchers}: <strong className="font-mono-num text-slate-800 dark:text-slate-200">{stats.redeemedVouchers}</strong></span>
            </div>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 flex flex-col justify-between gap-4">
            <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-300">
              {t.saas.activeSubs}
            </h3>
            {stats.total === 0 ? (
              <div className="py-10 text-center text-xs text-slate-500">{t.noData}</div>
            ) : (
              <div className="h-52 flex items-center justify-center">
                <Doughnut
                  data={doughnutData}
                  options={{
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: {
                      legend: {
                        position: 'bottom',
                        labels: { color: colors.text, boxWidth: 10, font: { size: 11 } },
                      },
                    },
                  }}
                />
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'vouchers' && (
        <div className="space-y-6">
          <form
            onSubmit={handleGenerateVouchers}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4"
          >
            <div className="space-y-1">
              <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-teal-700 dark:text-teal-400" />
                {t.saas.voucherTitle}
              </div>
              <p className="text-xs text-slate-500 leading-relaxed">{t.saas.voucherHint}</p>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
              <Field label={t.admin.role}>
                <select
                  value={voucherForm.plan}
                  onChange={(e) => setVoucherForm({ ...voucherForm, plan: e.target.value as SubscriptionPlan })}
                  className={inputCls}
                >
                  <option value="annual">{t.saas.planAnnual}</option>
                  <option value="enterprise">{t.saas.planEnterprise}</option>
                </select>
              </Field>
              <Field label={t.saas.maxSitesLabel}>
                <input
                  type="number"
                  min={1}
                  max={500}
                  value={voucherForm.maxSites}
                  onChange={(e) => setVoucherForm({ ...voucherForm, maxSites: Number(e.target.value) })}
                  className={inputCls}
                />
              </Field>
              <Field label={t.saas.voucherDuration}>
                <input
                  type="number"
                  min={1}
                  max={1825}
                  value={voucherForm.durationDays}
                  onChange={(e) => setVoucherForm({ ...voucherForm, durationDays: Number(e.target.value) })}
                  className={inputCls}
                />
              </Field>
              <Field label={t.saas.annualPriceUsd}>
                <input
                  type="number"
                  min={0}
                  value={voucherForm.annualPriceUsd}
                  onChange={(e) => setVoucherForm({ ...voucherForm, annualPriceUsd: Number(e.target.value) })}
                  className={inputCls}
                />
              </Field>
              <Field label={t.saas.voucherCount}>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={voucherForm.count}
                  onChange={(e) => setVoucherForm({ ...voucherForm, count: Number(e.target.value) })}
                  className={inputCls}
                />
              </Field>
            </div>
            <div className="flex justify-end">
              <button type="submit" disabled={saving} className={primaryBtnCls}>
                <Plus className="w-4 h-4" />
                {saving ? t.saving : t.saas.generateVouchers}
              </button>
            </div>
          </form>

          {vouchers.length === 0 ? (
            <EmptyState title={t.noData} body={t.saas.voucherHint} />
          ) : (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                      <th className="text-start px-4 py-3">{t.saas.tabVouchers}</th>
                      <th className="text-start px-3 py-3">{t.admin.role}</th>
                      <th className="text-end px-3 py-3">{t.saas.maxSitesLabel}</th>
                      <th className="text-end px-3 py-3">{t.saas.voucherDuration}</th>
                      <th className="text-end px-3 py-3">{t.saas.annualPriceUsd}</th>
                      <th className="text-start px-3 py-3">{t.fire.status}</th>
                      <th className="text-end px-4 py-3">{t.actionsCol}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                    {vouchers.map((v) => (
                      <tr key={v.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="px-4 py-3">
                          <span className="font-mono-num text-xs font-semibold text-slate-900 dark:text-slate-100">
                            {v.id}
                          </span>
                        </td>
                        <td className="px-3 py-3 text-xs">{planLabel(v.plan)}</td>
                        <td className="px-3 py-3 text-end font-mono-num text-xs">{v.maxSites}</td>
                        <td className="px-3 py-3 text-end font-mono-num text-xs">{v.durationDays}</td>
                        <td className="px-3 py-3 text-end font-mono-num text-xs">${v.annualPriceUsd}</td>
                        <td className={`px-3 py-3 text-xs font-medium ${v.status === 'available' ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-400'}`}>
                          {v.status === 'available' ? t.saas.voucherAvailable : t.saas.voucherRedeemed}
                        </td>
                        <td className="px-4 py-3 text-end">
                          {v.status === 'available' && (
                            <div className="inline-flex items-center gap-3">
                              <button
                                type="button"
                                onClick={() => void handleCopyCode(v.id)}
                                className="inline-flex items-center gap-1 text-xs font-medium text-teal-700 dark:text-teal-400 hover:underline whitespace-nowrap cursor-pointer"
                              >
                                {copiedCode === v.id ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                                {copiedCode === v.id ? t.saas.copied : t.saas.copyCode}
                              </button>
                              <button
                                type="button"
                                disabled={saving}
                                onClick={() => void handleDeleteVoucher(v.id)}
                                className="text-slate-400 hover:text-red-600 cursor-pointer"
                                aria-label={t.delete}
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {tab === 'updates' && (
        <div className="space-y-6">
          <form
            onSubmit={handlePublishUpdate}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4"
          >
            <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <Megaphone className="w-4 h-4 text-teal-700 dark:text-teal-400" />
              {t.saas.publishUpdate}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
              <Field label={t.saas.updateVersion} required>
                <input
                  value={updateForm.version}
                  onChange={(e) => setUpdateForm({ ...updateForm, version: e.target.value })}
                  placeholder="2.4.0"
                  className={`${inputCls} font-mono-num`}
                  required
                />
              </Field>
              <Field label={t.saas.updateCategory}>
                <select
                  value={updateForm.category}
                  onChange={(e) => setUpdateForm({ ...updateForm, category: e.target.value as UpdateCategory })}
                  className={inputCls}
                >
                  <option value="feature">{t.saas.catFeature}</option>
                  <option value="security">{t.saas.catSecurity}</option>
                  <option value="compliance">{t.saas.catCompliance}</option>
                  <option value="maintenance">{t.saas.catMaintenance}</option>
                </select>
              </Field>
              <div className="sm:col-span-2">
                <Field label={t.saas.updateTitleLabel} required>
                  <input
                    value={updateForm.title}
                    onChange={(e) => setUpdateForm({ ...updateForm, title: e.target.value })}
                    className={inputCls}
                    required
                  />
                </Field>
              </div>
            </div>
            <Field label={t.saas.updateSummary} required>
              <textarea
                rows={3}
                value={updateForm.summary}
                onChange={(e) => setUpdateForm({ ...updateForm, summary: e.target.value })}
                className={inputCls}
                required
              />
            </Field>
            <div className="flex justify-end">
              <button type="submit" disabled={saving} className={primaryBtnCls}>
                <Plus className="w-4 h-4" />
                {saving ? t.saving : t.saas.publishUpdate}
              </button>
            </div>
          </form>

          {updates.length === 0 ? (
            <EmptyState title={t.saas.updatesFeedEmpty} />
          ) : (
            <div className="divide-y divide-slate-200 dark:divide-slate-800 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
              {updates.map((upd) => (
                <div key={upd.id} className="p-4 sm:p-5 flex items-start justify-between gap-4">
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-mono-num font-semibold text-teal-700 dark:text-teal-400">
                        v{upd.version}
                      </span>
                      <span className="text-slate-300 dark:text-slate-700">·</span>
                      <span className="text-slate-600 dark:text-slate-400">{categoryLabel(upd.category)}</span>
                      <span className="text-slate-300 dark:text-slate-700">·</span>
                      <span className="font-mono-num text-slate-500">{upd.publishedAt}</span>
                    </div>
                    <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{upd.title}</h4>
                    <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed whitespace-pre-line">
                      {upd.summary}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleDeleteUpdate(upd.id)}
                    className={`${secondaryBtnCls} px-2.5 py-1.5 text-red-600 hover:text-red-700`}
                    aria-label={t.delete}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
