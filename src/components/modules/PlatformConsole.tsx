import { useMemo, useState } from 'react';
import { Doughnut } from 'react-chartjs-2';
import { Check, Copy, Download, KeyRound, Languages, Lock, Megaphone, MessageSquareHeart, Plus, Star, Trash2 } from 'lucide-react';
import { getChartColors } from '../../lib/chartSetup';
import {
  createSubscriptionVouchers,
  deletePlatformPoll,
  deletePlatformUpdate,
  deleteVoucher,
  publishPlatformPoll,
  publishPlatformUpdate,
  togglePlatformPollActive,
  updatePlatformPollTranslations,
} from '../../lib/firestoreService';
import { getTranslations } from '../../lib/i18n';
import {
  getAvailablePollLanguages,
  getLocalizedPollOptions,
  getLocalizedPollQuestion,
} from '../../lib/pollLocalization';
import { getDaysUntilExpiry } from '../../lib/rbac';
import { todayIso } from '../../lib/riskUtils';
import type {
  Lang,
  PlatformPoll,
  PlatformPollResponse,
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
  polls: PlatformPoll[];
  pollResponses: PlatformPollResponse[];
  lang: Lang;
  dark: boolean;
  onRefresh: () => Promise<void>;
}

export function PlatformConsole({ metrics, vouchers, updates, polls, pollResponses, lang, dark, onRefresh }: Props) {
  const t = getTranslations(lang);
  const colors = getChartColors(dark);
  const [tab, setTab] = useState<'overview' | 'vouchers' | 'updates' | 'polls' | 'assets'>('overview');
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

  const [pollLang, setPollLang] = useState<Lang>(lang);
  const [pollForm, setPollForm] = useState<{
    questions: Record<Lang, string>;
    options: Record<Lang, string[]>;
    allowRating: boolean;
    allowComment: boolean;
  }>({
    questions: { ar: '', fr: '', en: '' },
    options: { ar: ['', ''], fr: ['', ''], en: ['', ''] },
    allowRating: true,
    allowComment: true,
  });
  const [editingPollId, setEditingPollId] = useState('');
  const [editPollLang, setEditPollLang] = useState<Lang>('fr');
  const [editPollDraft, setEditPollDraft] = useState<{
    questions: Record<Lang, string>;
    options: Record<Lang, string[]>;
  }>({
    questions: { ar: '', fr: '', en: '' },
    options: { ar: [], fr: [], en: [] },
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

  const handlePublishPoll = async (e: React.FormEvent) => {
    e.preventDefault();
    const slotCount = pollForm.options.ar.length;
    const primaryLang: Lang =
      pollForm.questions.ar.trim() && pollForm.options.ar.filter((o) => o.trim()).length >= 2
        ? 'ar'
        : pollForm.questions.fr.trim() && pollForm.options.fr.filter((o) => o.trim()).length >= 2
          ? 'fr'
          : 'en';
    const primaryQuestion = pollForm.questions[primaryLang].trim();
    const keptIndexes = Array.from({ length: slotCount }, (_, i) => i).filter(
      (i) => (pollForm.options[primaryLang][i] || '').trim().length > 0
    );

    if (!primaryQuestion || keptIndexes.length < 2) {
      setError(
        lang === 'ar'
          ? 'أدخل سؤال الاستطلاع وخيارين على الأقل في لغة واحدة على الأقل (العربية أو الفرنسية أو الإنجليزية).'
          : lang === 'fr'
            ? 'Saisissez une question et au moins 2 choix dans au moins une langue (AR, FR ou EN).'
            : 'Enter a poll question and at least 2 options in at least one language (AR, FR, or EN).'
      );
      return;
    }

    const pickOptions = (target: Lang) => keptIndexes.map((i) => (pollForm.options[target][i] || '').trim());

    setSaving(true);
    setError('');
    setNotice('');
    try {
      await publishPlatformPoll({
        question: primaryQuestion,
        options: pickOptions(primaryLang),
        questionAr: pollForm.questions.ar.trim() || undefined,
        questionFr: pollForm.questions.fr.trim() || undefined,
        questionEn: pollForm.questions.en.trim() || undefined,
        optionsAr: pickOptions('ar'),
        optionsFr: pickOptions('fr'),
        optionsEn: pickOptions('en'),
        allowRating: pollForm.allowRating,
        allowComment: pollForm.allowComment,
      });
      setPollForm({
        questions: { ar: '', fr: '', en: '' },
        options: { ar: ['', ''], fr: ['', ''], en: ['', ''] },
        allowRating: true,
        allowComment: true,
      });
      setNotice(
        lang === 'ar'
          ? 'تم نشر سبر الآراء المجهول لجميع المشتركين.'
          : lang === 'fr'
            ? 'Sondage anonyme publié à tous les abonnés.'
            : 'Anonymous poll broadcast to all subscribers.'
      );
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const openPollTranslationEditor = (poll: PlatformPoll) => {
    const count = poll.options.length;
    const pad = (arr: string[] | undefined, fallback?: string[]) =>
      Array.from({ length: count }, (_, i) => arr?.[i] ?? fallback?.[i] ?? '');
    const isArabicPrimary = /[\u0600-\u06FF]/.test(poll.question || '');
    setEditingPollId(poll.id);
    setEditPollLang(lang === 'ar' ? 'fr' : lang);
    setEditPollDraft({
      questions: {
        ar: poll.questionAr ?? (isArabicPrimary ? poll.question : ''),
        fr: poll.questionFr ?? '',
        en: poll.questionEn ?? '',
      },
      options: {
        ar: pad(poll.optionsAr, isArabicPrimary ? poll.options : undefined),
        fr: pad(poll.optionsFr),
        en: pad(poll.optionsEn),
      },
    });
  };

  const handleSavePollTranslations = async (poll: PlatformPoll) => {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await updatePlatformPollTranslations(poll, {
        questionAr: editPollDraft.questions.ar,
        questionFr: editPollDraft.questions.fr,
        questionEn: editPollDraft.questions.en,
        optionsAr: editPollDraft.options.ar,
        optionsFr: editPollDraft.options.fr,
        optionsEn: editPollDraft.options.en,
      });
      setEditingPollId('');
      setNotice(
        lang === 'ar'
          ? 'تم حفظ ترجمات الاستطلاع بنجاح دون التأثير على الأصوات الحالية.'
          : lang === 'fr'
            ? 'Traductions enregistrées sans affecter les votes existants.'
            : 'Poll translations saved without affecting existing votes.'
      );
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTogglePoll = async (poll: PlatformPoll) => {
    setSaving(true);
    setError('');
    try {
      await togglePlatformPollActive(poll, !poll.active);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDeletePoll = async (id: string) => {
    setSaving(true);
    setError('');
    try {
      await deletePlatformPoll(id);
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
        backgroundColor: ['#0f766e', '#64748b', '#cbd5e1'],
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
          {
            id: 'polls',
            label: lang === 'ar' ? 'سبر الآراء' : lang === 'fr' ? 'Sondages' : 'Opinion Polls',
            count: polls.filter((p) => p.active).length,
          },
          {
            id: 'assets',
            label: lang === 'ar' ? 'الأيقونات والوسائط' : lang === 'fr' ? 'Icônes & médias' : 'Brand Assets',
            count: 6,
          },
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
      {tab === 'polls' && (
        <div className="space-y-6">
          <form
            onSubmit={handlePublishPoll}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4"
          >
            <div className="space-y-1">
              <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                <MessageSquareHeart className="w-4 h-4 text-teal-700 dark:text-teal-400" />
                {lang === 'ar'
                  ? 'إنشاء سبر آراء مجهول الهوية'
                  : lang === 'fr'
                    ? 'Créer un sondage anonyme'
                    : 'Create Anonymous Opinion Poll'}
              </div>
              <p className="text-xs text-slate-500 leading-relaxed">
                {lang === 'ar'
                  ? 'يظهر الاستطلاع لجميع المشتركين داخل المنصة، وتُحفظ الإجابات بشكل مجهول تماماً بدون اسم المؤسسة أو البريد الإلكتروني أو الرابط.'
                  : lang === 'fr'
                    ? 'Diffusé à tous les abonnés : les réponses sont totalement anonymes (aucun nom d’organisation, e-mail ni lien).'
                    : 'Broadcast to all subscribers: responses contain zero organization name, email, or link.'}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              {(['ar', 'fr', 'en'] as Lang[]).map((code) => {
                const filled = Boolean(pollForm.questions[code].trim());
                const active = pollLang === code;
                const label = code === 'ar' ? 'العربية (AR)' : code === 'fr' ? 'Français (FR)' : 'English (EN)';
                return (
                  <button
                    key={code}
                    type="button"
                    onClick={() => setPollLang(code)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
                      active
                        ? 'border-teal-700 bg-teal-50 dark:bg-teal-950/40 text-teal-800 dark:text-teal-300'
                        : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    <Languages className="w-3.5 h-3.5" />
                    {label}
                    {filled && <Check className="w-3 h-3 text-emerald-600" />}
                  </button>
                );
              })}
              <span className="text-[11px] text-slate-500">
                {lang === 'ar'
                  ? 'أدخل الترجمة لكل لغة ليظهر الاستطلاع بلغة كل مستخدم تلقائياً.'
                  : lang === 'fr'
                    ? 'Renseignez chaque langue pour afficher le sondage dans la langue de l’utilisateur.'
                    : 'Fill each language so subscribers automatically see the poll in their own language.'}
              </span>
            </div>

            <Field
              label={
                pollLang === 'ar'
                  ? 'سؤال الاستطلاع (العربية)'
                  : pollLang === 'fr'
                    ? 'Question du sondage (Français)'
                    : 'Poll Question (English)'
              }
            >
              <input
                type="text"
                dir={pollLang === 'ar' ? 'rtl' : 'ltr'}
                maxLength={220}
                value={pollForm.questions[pollLang]}
                onChange={(e) =>
                  setPollForm({
                    ...pollForm,
                    questions: { ...pollForm.questions, [pollLang]: e.target.value },
                  })
                }
                placeholder={
                  pollLang === 'ar'
                    ? 'مثال: ما رأيك في سهولة استخدام منصة QHSE Pro؟'
                    : pollLang === 'fr'
                      ? 'Ex : Que pensez-vous de la facilité d’utilisation de QHSE Pro ?'
                      : 'e.g. How satisfied are you with QHSE Pro?'
                }
                className={inputCls}
              />
            </Field>

            <div className="space-y-2">
              <div className="text-xs font-medium text-slate-700 dark:text-slate-300">
                {pollLang === 'ar'
                  ? 'خيارات الإجابة بالعربية (2 إلى 6)'
                  : pollLang === 'fr'
                    ? 'Choix de réponse en français (2 à 6)'
                    : 'Answer Options in English (2–6)'}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {pollForm.options[pollLang].map((opt, idx) => (
                  <div key={idx} className="flex items-center gap-2">
                    <input
                      type="text"
                      dir={pollLang === 'ar' ? 'rtl' : 'ltr'}
                      maxLength={80}
                      value={opt}
                      onChange={(e) => {
                        const nextLangOpts = [...pollForm.options[pollLang]];
                        nextLangOpts[idx] = e.target.value;
                        setPollForm({
                          ...pollForm,
                          options: { ...pollForm.options, [pollLang]: nextLangOpts },
                        });
                      }}
                      placeholder={`${pollLang === 'ar' ? 'خيار' : 'Option'} ${idx + 1}`}
                      className={inputCls}
                    />
                    {pollForm.options.ar.length > 2 && (
                      <button
                        type="button"
                        onClick={() =>
                          setPollForm({
                            ...pollForm,
                            options: {
                              ar: pollForm.options.ar.filter((_, i) => i !== idx),
                              fr: pollForm.options.fr.filter((_, i) => i !== idx),
                              en: pollForm.options.en.filter((_, i) => i !== idx),
                            },
                          })
                        }
                        className="p-2 rounded-lg text-slate-400 hover:text-red-600 cursor-pointer"
                        aria-label={t.delete}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
              {pollForm.options.ar.length < 6 && (
                <button
                  type="button"
                  onClick={() =>
                    setPollForm({
                      ...pollForm,
                      options: {
                        ar: [...pollForm.options.ar, ''],
                        fr: [...pollForm.options.fr, ''],
                        en: [...pollForm.options.en, ''],
                      },
                    })
                  }
                  className={`${secondaryBtnCls} px-3 py-1.5 text-xs`}
                >
                  <Plus className="w-3.5 h-3.5" />
                  {lang === 'ar' ? 'إضافة خيار' : lang === 'fr' ? 'Ajouter une option' : 'Add option'}
                </button>
              )}
            </div>

            <div className="flex flex-wrap gap-5 pt-1 text-xs text-slate-700 dark:text-slate-300">
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={pollForm.allowRating}
                  onChange={(e) => setPollForm({ ...pollForm, allowRating: e.target.checked })}
                  className="rounded border-slate-300 text-teal-700"
                />
                {lang === 'ar' ? 'تفعيل تقييم النجوم (1–5)' : lang === 'fr' ? 'Activer la note (1–5 étoiles)' : 'Enable 1–5 star rating'}
              </label>
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={pollForm.allowComment}
                  onChange={(e) => setPollForm({ ...pollForm, allowComment: e.target.checked })}
                  className="rounded border-slate-300 text-teal-700"
                />
                {lang === 'ar' ? 'السماح بملاحظة مجهولة اختيارية' : lang === 'fr' ? 'Autoriser un commentaire anonyme' : 'Allow optional anonymous note'}
              </label>
            </div>

            <div className="flex justify-end">
              <button type="submit" disabled={saving} className={primaryBtnCls}>
                <Plus className="w-4 h-4" />
                {saving
                  ? t.saving
                  : lang === 'ar'
                    ? 'نشر الاستطلاع للمشتركين'
                    : lang === 'fr'
                      ? 'Publier le sondage'
                      : 'Publish Poll to Subscribers'}
              </button>
            </div>
          </form>

          {polls.length === 0 ? (
            <EmptyState
              title={
                lang === 'ar'
                  ? 'لا توجد استطلاعات رأي حالياً'
                  : lang === 'fr'
                    ? 'Aucun sondage pour le moment'
                    : 'No opinion polls yet'
              }
            />
          ) : (
            <div className="space-y-4">
              {polls.map((poll) => {
                const votes = pollResponses.filter((r) => r.pollId === poll.id);
                const total = votes.length;
                const rated = votes.filter((r) => typeof r.rating === 'number');
                const avgRating = rated.length
                  ? (rated.reduce((sum, r) => sum + (r.rating || 0), 0) / rated.length).toFixed(1)
                  : null;
                const comments = votes.map((r) => (r.comment || '').trim()).filter(Boolean);

                const availLangs = getAvailablePollLanguages(poll);
                const localizedQuestion = getLocalizedPollQuestion(poll, lang);
                const localizedOptions = getLocalizedPollOptions(poll, lang);
                const isEditingTranslations = editingPollId === poll.id;

                return (
                  <div
                    key={poll.id}
                    className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span
                            className={`font-semibold ${
                              poll.active
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : 'text-slate-500'
                            }`}
                          >
                            {poll.active
                              ? lang === 'ar'
                                ? 'نشط (يظهر للمشتركين)'
                                : lang === 'fr'
                                  ? 'Actif'
                                  : 'Active'
                              : lang === 'ar'
                                ? 'مغلق'
                                : lang === 'fr'
                                  ? 'Fermé'
                                  : 'Closed'}
                          </span>
                          <span className="text-slate-300 dark:text-slate-700">·</span>
                          <span className="font-mono-num text-slate-500">{poll.publishedAt}</span>
                          <span className="text-slate-300 dark:text-slate-700">·</span>
                          <span className="font-mono-num text-slate-600 dark:text-slate-400">
                            {total} {lang === 'ar' ? 'تصويت مجهول' : lang === 'fr' ? 'votes anonymes' : 'anonymous votes'}
                          </span>
                          <span className="text-slate-300 dark:text-slate-700">·</span>
                          <span className="inline-flex items-center gap-1 font-mono-num uppercase text-[10px] font-semibold text-teal-700 dark:text-teal-400">
                            {availLangs.join(' / ')}
                          </span>
                          {avgRating && (
                            <>
                              <span className="text-slate-300 dark:text-slate-700">·</span>
                              <span className="inline-flex items-center gap-1 font-mono-num text-amber-600 dark:text-amber-400 font-semibold">
                                <Star className="w-3.5 h-3.5 fill-current" />
                                {avgRating}/5
                              </span>
                            </>
                          )}
                        </div>
                        <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                          {localizedQuestion}
                        </h4>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() =>
                            isEditingTranslations ? setEditingPollId('') : openPollTranslationEditor(poll)
                          }
                          className={`${secondaryBtnCls} px-3 py-1.5 text-xs`}
                        >
                          <Languages className="w-3.5 h-3.5" />
                          {lang === 'ar' ? 'ترجمة' : lang === 'fr' ? 'Traduire' : 'Translate'}
                        </button>
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => void handleTogglePoll(poll)}
                          className={`${secondaryBtnCls} px-3 py-1.5 text-xs`}
                        >
                          {poll.active
                            ? lang === 'ar'
                              ? 'إيقاف'
                              : lang === 'fr'
                                ? 'Fermer'
                                : 'Close'
                            : lang === 'ar'
                              ? 'إعادة فتح'
                              : lang === 'fr'
                                ? 'Rouvrir'
                                : 'Reopen'}
                        </button>
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => void handleDeletePoll(poll.id)}
                          className={`${secondaryBtnCls} px-2.5 py-1.5 text-red-600 hover:text-red-700`}
                          aria-label={t.delete}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {isEditingTranslations && (
                      <div className="p-4 rounded-lg border border-teal-200 dark:border-teal-900/70 bg-teal-50/40 dark:bg-teal-950/20 space-y-3">
                        <div className="flex flex-wrap items-center gap-2">
                          {(['ar', 'fr', 'en'] as Lang[]).map((code) => (
                            <button
                              key={code}
                              type="button"
                              onClick={() => setEditPollLang(code)}
                              className={`px-2.5 py-1 rounded-md text-xs font-medium border cursor-pointer ${
                                editPollLang === code
                                  ? 'border-teal-700 bg-white dark:bg-slate-900 text-teal-800 dark:text-teal-300'
                                  : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400'
                              }`}
                            >
                              {code === 'ar' ? 'العربية (AR)' : code === 'fr' ? 'Français (FR)' : 'English (EN)'}
                            </button>
                          ))}
                        </div>
                        <input
                          type="text"
                          dir={editPollLang === 'ar' ? 'rtl' : 'ltr'}
                          maxLength={220}
                          value={editPollDraft.questions[editPollLang]}
                          onChange={(e) =>
                            setEditPollDraft({
                              ...editPollDraft,
                              questions: { ...editPollDraft.questions, [editPollLang]: e.target.value },
                            })
                          }
                          placeholder={
                            editPollLang === 'ar'
                              ? 'سؤال الاستطلاع بالعربية'
                              : editPollLang === 'fr'
                                ? 'Question en français'
                                : 'Question in English'
                          }
                          className={inputCls}
                        />
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {poll.options.map((baseOpt, idx) => (
                            <input
                              key={idx}
                              type="text"
                              dir={editPollLang === 'ar' ? 'rtl' : 'ltr'}
                              maxLength={80}
                              value={editPollDraft.options[editPollLang][idx] ?? ''}
                              onChange={(e) => {
                                const nextArr = [...editPollDraft.options[editPollLang]];
                                nextArr[idx] = e.target.value;
                                setEditPollDraft({
                                  ...editPollDraft,
                                  options: { ...editPollDraft.options, [editPollLang]: nextArr },
                                });
                              }}
                              placeholder={`${idx + 1}. ${baseOpt}`}
                              className={inputCls}
                            />
                          ))}
                        </div>
                        <div className="flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setEditingPollId('')}
                            className={`${secondaryBtnCls} px-3 py-1.5 text-xs`}
                          >
                            {t.cancel}
                          </button>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => void handleSavePollTranslations(poll)}
                            className={`${primaryBtnCls} px-3 py-1.5 text-xs`}
                          >
                            {saving ? t.saving : t.save}
                          </button>
                        </div>
                      </div>
                    )}

                    <div className="space-y-2.5">
                      {localizedOptions.map((opt, idx) => {
                        const count = votes.filter((v) => v.optionIndex === idx).length;
                        const pct = total > 0 ? Math.round((count / total) * 100) : 0;
                        return (
                          <div key={idx} className="space-y-1">
                            <div className="flex items-center justify-between text-xs gap-2">
                              <span className="text-slate-700 dark:text-slate-300">{opt}</span>
                              <span className="font-mono-num text-slate-500 shrink-0">
                                {count} ({pct}%)
                              </span>
                            </div>
                            <div className="h-2 rounded-sm bg-slate-100 dark:bg-slate-800 overflow-hidden">
                              <div
                                className="h-full bg-teal-700 dark:bg-teal-500"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {comments.length > 0 && (
                      <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2">
                        <div className="text-xs font-medium text-slate-600 dark:text-slate-400">
                          {lang === 'ar'
                            ? `ملاحظات مجهولة (${comments.length})`
                            : lang === 'fr'
                              ? `Commentaires anonymes (${comments.length})`
                              : `Anonymous notes (${comments.length})`}
                        </div>
                        <ul className="space-y-1.5 max-h-48 overflow-y-auto">
                          {comments.map((c, i) => (
                            <li
                              key={i}
                              className="text-xs text-slate-700 dark:text-slate-300 bg-slate-50 dark:bg-slate-800/60 rounded-lg px-3 py-2 leading-relaxed"
                            >
                              {c}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
      {tab === 'assets' && (
        <div className="space-y-4">
          <div className="px-4 py-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-xs text-slate-600 dark:text-slate-400">
            {lang === 'ar'
              ? 'حمّل أيقونات التطبيق وصورة الغلاف بدقة عالية لاستخدامها في Google Play وواتساب وفيسبوك وتيكتوك ويوتيوب.'
              : lang === 'fr'
                ? 'Téléchargez les icônes et la bannière haute résolution pour Google Play, WhatsApp, Facebook, TikTok et YouTube.'
                : 'Download high-resolution app icons and the share banner for Google Play, WhatsApp, Facebook, TikTok, and YouTube.'}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {[
              {
                src: '/icon-1024.png',
                filename: 'qhse-pro-icon-1024.png',
                title: lang === 'ar' ? 'أيقونة فائقة الدقة (1024)' : lang === 'fr' ? 'Icône haute résolution (1024)' : 'High-Res App Icon (1024)',
                meta: '1024 × 1024 · PNG',
                use: lang === 'ar' ? 'متاجر التطبيقات والطباعة' : lang === 'fr' ? 'Stores & impression' : 'App stores & high-DPI use',
                wide: false,
              },
              {
                src: '/pwa-512x512.png',
                filename: 'qhse-pro-icon-512.png',
                title: lang === 'ar' ? 'أيقونة التطبيق الرسمية' : lang === 'fr' ? 'Icône officielle' : 'Official App Icon',
                meta: '512 × 512 · PNG',
                use: lang === 'ar' ? 'Google Play والشبكات الاجتماعية' : lang === 'fr' ? 'Google Play & réseaux sociaux' : 'Google Play & social profiles',
                wide: false,
              },
              {
                src: '/pwa-maskable-512x512.png',
                filename: 'qhse-pro-icon-maskable-512.png',
                title: lang === 'ar' ? 'أيقونة قابلة للاقتصاص (Maskable)' : lang === 'fr' ? 'Icône adaptable (Maskable)' : 'Maskable App Icon',
                meta: '512 × 512 · PNG',
                use: lang === 'ar' ? 'الأيقونات الدائرية والمربعة على أندرويد' : lang === 'fr' ? 'Icônes rondes / adaptatives Android' : 'Android adaptive shapes',
                wide: false,
              },
              {
                src: '/icon.svg',
                filename: 'qhse-pro-logo.svg',
                title: lang === 'ar' ? 'الشعار بصيغة SVG' : lang === 'fr' ? 'Logo SVG' : 'SVG Logo',
                meta: 'SVG · 512 × 512',
                use: lang === 'ar' ? 'الويب والواجهات المدمجة' : lang === 'fr' ? 'Web & interfaces intégrées' : 'Web & app header icon',
                wide: false,
              },
              {
                src: '/pwa-192x192.png',
                filename: 'qhse-pro-icon-192.png',
                title: lang === 'ar' ? 'أيقونة متصفح وأندرويد' : lang === 'fr' ? 'Icône navigateur / Android' : 'Web & Android Icon',
                meta: '192 × 192 · PNG',
                use: lang === 'ar' ? 'أيقونة مصغرة للويب' : lang === 'fr' ? 'Icône web compacte' : 'Compact web icon',
                wide: false,
              },
              {
                src: '/apple-touch-icon.png',
                filename: 'qhse-pro-apple-touch-icon.png',
                title: lang === 'ar' ? 'أيقونة آيفون (iOS)' : lang === 'fr' ? 'Icône iPhone (iOS)' : 'Apple Touch Icon',
                meta: '180 × 180 · PNG',
                use: lang === 'ar' ? 'شاشة iPhone الرئيسية' : lang === 'fr' ? 'Écran d’accueil iPhone' : 'iPhone home screen',
                wide: false,
              },
              {
                src: '/og-image.jpg',
                filename: 'qhse-pro-banner.jpg',
                title: lang === 'ar' ? 'صورة الغلاف وبطاقة المشاركة' : lang === 'fr' ? 'Bannière & carte de partage' : 'Share Banner & Cover',
                meta: '1376 × 768 · JPG',
                use: lang === 'ar' ? 'واتساب وفيسبوك ولينكدإن ويوتيوب' : lang === 'fr' ? 'WhatsApp, Facebook, LinkedIn, YouTube' : 'WhatsApp, Facebook, LinkedIn, YouTube',
                wide: true,
              },
            ].map((asset) => (
              <div
                key={asset.src}
                className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex flex-col gap-3"
              >
                <div className="h-36 rounded-lg bg-slate-100 dark:bg-slate-800/70 flex items-center justify-center overflow-hidden p-3">
                  <img
                    src={asset.wide ? asset.src : `${asset.src}?v=2`}
                    alt={asset.title}
                    className={
                      asset.wide
                        ? 'w-full h-full object-cover rounded-md'
                        : 'w-24 h-24 object-contain'
                    }
                  />
                </div>
                <div className="space-y-0.5 flex-1">
                  <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">{asset.title}</div>
                  <div className="text-[11px] font-mono-num text-teal-700 dark:text-teal-400">{asset.meta}</div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">{asset.use}</div>
                </div>
                <a
                  href={asset.src}
                  download={asset.filename}
                  className={`${primaryBtnCls} justify-center w-full`}
                >
                  <Download className="w-4 h-4" />
                  {lang === 'ar' ? 'تحميل الصورة' : lang === 'fr' ? 'Télécharger' : 'Download'}
                </a>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
