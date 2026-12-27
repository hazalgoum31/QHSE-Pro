import { useMemo, useState } from 'react';
import { Building2, Check, Copy, ExternalLink, Plus, RefreshCw, ShieldCheck } from 'lucide-react';
import {
  addOneYearIso,
  buildOrgLink,
  normalizeSlug,
  renewOrganizationSubscription,
  saveOrganization,
  setOrganizationStatus,
  updateOrgRequestStatus,
} from '../../lib/firestoreService';
import { getTranslations } from '../../lib/i18n';
import { todayIso } from '../../lib/riskUtils';
import type {
  Lang,
  Organization,
  OrgRequest,
  SubscriptionPlan,
  SubscriptionStatus,
} from '../../types/qhse';
import {
  EmptyState,
  Field,
  FilterTabs,
  inputCls,
  KpiTile,
  Modal,
  PageHeader,
  primaryBtnCls,
  secondaryBtnCls,
  textActionBtnCls,
} from '../ui/Primitives';

interface Props {
  organizations: Organization[];
  orgRequests: OrgRequest[];
  lang: Lang;
  onRefresh: () => Promise<void>;
  onOpenWorkspace: (org: Organization) => void;
}

export function PlatformConsole({ organizations, orgRequests, lang, onRefresh, onOpenWorkspace }: Props) {
  const t = getTranslations(lang);
  const [tab, setTab] = useState<'orgs' | 'requests'>('orgs');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [copiedSlug, setCopiedSlug] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [editingOrg, setEditingOrg] = useState<Organization | null>(null);
  const [convertingReqId, setConvertingReqId] = useState<string | null>(null);

  const [form, setForm] = useState({
    name: '',
    slug: '',
    adminEmail: '',
    country: '',
    phone: '',
    plan: 'annual' as SubscriptionPlan,
    subscriptionStatus: 'active' as SubscriptionStatus,
    subscriptionStartsAt: todayIso(),
    subscriptionExpiresAt: addOneYearIso(),
    maxSites: 10,
    annualPriceUsd: 600,
  });

  const stats = useMemo(() => {
    const today = todayIso();
    const soonDate = new Date();
    soonDate.setDate(soonDate.getDate() + 30);
    const soonIso = soonDate.toISOString().slice(0, 10);

    const active = organizations.filter(
      (o) => (o.subscriptionStatus === 'active' || o.subscriptionStatus === 'trial') && o.subscriptionExpiresAt >= today
    ).length;
    const expiringSoon = organizations.filter(
      (o) =>
        (o.subscriptionStatus === 'active' || o.subscriptionStatus === 'trial') &&
        o.subscriptionExpiresAt >= today &&
        o.subscriptionExpiresAt <= soonIso
    ).length;
    const pendingReqs = orgRequests.filter((r) => r.status === 'pending').length;
    return { total: organizations.length, active, expiringSoon, pendingReqs };
  }, [organizations, orgRequests]);

  const copyLink = async (slug: string) => {
    const url = buildOrgLink(slug);
    try {
      await navigator.clipboard.writeText(url);
      setCopiedSlug(slug);
      setTimeout(() => setCopiedSlug(''), 2200);
    } catch {
      setNotice(url);
    }
  };

  const openCreate = () => {
    setEditingOrg(null);
    setConvertingReqId(null);
    setForm({
      name: '',
      slug: '',
      adminEmail: '',
      country: '',
      phone: '',
      plan: 'annual',
      subscriptionStatus: 'active',
      subscriptionStartsAt: todayIso(),
      subscriptionExpiresAt: addOneYearIso(),
      maxSites: 10,
      annualPriceUsd: 600,
    });
    setModalOpen(true);
  };

  const openEdit = (org: Organization) => {
    setEditingOrg(org);
    setConvertingReqId(null);
    setForm({
      name: org.name,
      slug: org.slug,
      adminEmail: org.adminEmail,
      country: org.country || '',
      phone: org.phone || '',
      plan: org.plan,
      subscriptionStatus: org.subscriptionStatus,
      subscriptionStartsAt: org.subscriptionStartsAt,
      subscriptionExpiresAt: org.subscriptionExpiresAt,
      maxSites: org.maxSites,
      annualPriceUsd: org.annualPriceUsd || 0,
    });
    setModalOpen(true);
  };

  const openConvertRequest = (req: OrgRequest) => {
    setEditingOrg(null);
    setConvertingReqId(req.id);
    setForm({
      name: req.orgName,
      slug: req.slugWanted,
      adminEmail: req.adminEmail,
      country: req.country || '',
      phone: req.phone || '',
      plan: 'annual',
      subscriptionStatus: 'active',
      subscriptionStartsAt: todayIso(),
      subscriptionExpiresAt: addOneYearIso(),
      maxSites: Math.max(5, req.expectedSites || 5),
      annualPriceUsd: 600,
    });
    setModalOpen(true);
  };

  const handleSaveOrg = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanSlug = normalizeSlug(form.slug);
    if (!form.name.trim() || cleanSlug.length < 2 || !form.adminEmail.trim()) return;
    setSaving(true);
    setNotice('');
    try {
      const orgId = await saveOrganization({
        id: editingOrg?.id,
        previousSlug: editingOrg?.slug,
        name: form.name,
        slug: cleanSlug,
        adminEmail: form.adminEmail,
        country: form.country,
        phone: form.phone,
        plan: form.plan,
        subscriptionStatus: form.subscriptionStatus,
        subscriptionStartsAt: form.subscriptionStartsAt,
        subscriptionExpiresAt: form.subscriptionExpiresAt,
        maxSites: form.maxSites,
        annualPriceUsd: form.annualPriceUsd,
      });
      if (convertingReqId) {
        await updateOrgRequestStatus(convertingReqId, 'approved', orgId);
      }
      const dedicatedUrl = buildOrgLink(cleanSlug);
      setNotice(`${t.saas.dedicatedLink}: ${dedicatedUrl}`);
      setModalOpen(false);
      await onRefresh();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleRenew = async (org: Organization) => {
    setSaving(true);
    setNotice('');
    try {
      const exp = await renewOrganizationSubscription(org);
      setNotice(`${org.name} → ${t.saas.expiresOn} ${exp}`);
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const handleToggleSuspend = async (org: Organization) => {
    setSaving(true);
    setNotice('');
    try {
      const next: SubscriptionStatus = org.subscriptionStatus === 'suspended' ? 'active' : 'suspended';
      await setOrganizationStatus(org, next);
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const handleRejectReq = async (req: OrgRequest) => {
    setSaving(true);
    try {
      await updateOrgRequestStatus(req.id, 'rejected');
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const statusMeta = (org: Organization) => {
    const expired = org.subscriptionExpiresAt && org.subscriptionExpiresAt < todayIso();
    if (org.subscriptionStatus === 'suspended') {
      return { label: t.saas.subSuspended, cls: 'text-red-700 dark:text-red-400' };
    }
    if (org.subscriptionStatus === 'expired' || expired) {
      return { label: t.saas.subExpired, cls: 'text-amber-700 dark:text-amber-400' };
    }
    if (org.subscriptionStatus === 'trial') {
      return { label: t.saas.subTrial, cls: 'text-sky-700 dark:text-sky-400' };
    }
    return { label: t.saas.subActive, cls: 'text-emerald-700 dark:text-emerald-400' };
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title={t.saas.consoleTitle}
        subtitle={t.saas.consoleSubtitle}
        actions={
          <button type="button" onClick={openCreate} className={primaryBtnCls}>
            <Plus className="w-4 h-4" />
            {t.saas.createOrg}
          </button>
        }
      />

      {notice && (
        <div className="px-4 py-3 rounded-lg border border-teal-200 dark:border-teal-800 bg-teal-50 dark:bg-teal-950/40 text-xs text-teal-900 dark:text-teal-200 flex items-center justify-between gap-3">
          <span className="font-mono-num break-all">{notice}</span>
          <button type="button" onClick={() => setNotice('')} className="underline shrink-0 cursor-pointer">
            {t.close}
          </button>
        </div>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <KpiTile label={t.saas.totalOrgs} value={stats.total} />
        <KpiTile label={t.saas.activeSubs} value={stats.active} tone="emerald" />
        <KpiTile label={t.saas.expiringSoon} value={stats.expiringSoon} tone={stats.expiringSoon > 0 ? 'amber' : 'default'} />
        <KpiTile label={t.saas.pendingRequests} value={stats.pendingReqs} tone={stats.pendingReqs > 0 ? 'amber' : 'default'} />
      </div>

      <FilterTabs
        active={tab}
        onChange={setTab}
        tabs={[
          { id: 'orgs', label: t.saas.tabOrganizations, count: organizations.length },
          { id: 'requests', label: t.saas.tabRequests, count: stats.pendingReqs },
        ]}
      />

      {tab === 'orgs' && (
        organizations.length === 0 ? (
          <EmptyState
            title={t.noData}
            body={t.saas.shareWithAdminHint}
            action={
              <button type="button" onClick={openCreate} className={primaryBtnCls}>
                <Plus className="w-4 h-4" />
                {t.saas.createOrg}
              </button>
            }
          />
        ) : (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                    <th className="text-start px-4 py-3">{t.saas.orgName}</th>
                    <th className="text-start px-3 py-3">{t.saas.dedicatedLink}</th>
                    <th className="text-start px-3 py-3">{t.saas.adminEmail}</th>
                    <th className="text-start px-3 py-3">{t.fire.status}</th>
                    <th className="text-start px-3 py-3">{t.saas.expiresAt}</th>
                    <th className="text-end px-3 py-3">{t.saas.maxSitesLabel}</th>
                    <th className="text-end px-4 py-3">{t.actionsCol}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {organizations.map((org) => {
                    const meta = statusMeta(org);
                    const isCopied = copiedSlug === org.slug;
                    return (
                      <tr key={org.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="px-4 py-3">
                          <div className="font-medium text-slate-900 dark:text-slate-100 flex items-center gap-2">
                            <Building2 className="w-3.5 h-3.5 text-teal-700 dark:text-teal-400 shrink-0" />
                            <span>{org.name}</span>
                          </div>
                          <div className="text-[11px] text-slate-500 mt-0.5 font-mono-num">
                            {org.plan} {org.country ? `· ${org.country}` : ''} {org.annualPriceUsd ? `· $${org.annualPriceUsd}/yr` : ''}
                          </div>
                        </td>
                        <td className="px-3 py-3">
                          <button
                            type="button"
                            onClick={() => void copyLink(org.slug)}
                            className="inline-flex items-center gap-1.5 text-xs font-mono-num text-teal-700 dark:text-teal-400 hover:underline whitespace-nowrap cursor-pointer"
                          >
                            {isCopied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                            <span>/?org={org.slug}</span>
                          </button>
                        </td>
                        <td className="px-3 py-3 font-mono-num text-xs text-slate-600 dark:text-slate-400">{org.adminEmail}</td>
                        <td className={`px-3 py-3 text-xs font-medium whitespace-nowrap ${meta.cls}`}>{meta.label}</td>
                        <td className="px-3 py-3 font-mono-num text-xs text-slate-700 dark:text-slate-300 whitespace-nowrap">
                          {org.subscriptionExpiresAt}
                        </td>
                        <td className="px-3 py-3 text-end font-mono-num text-xs text-slate-700 dark:text-slate-300">{org.maxSites}</td>
                        <td className="px-4 py-3 text-end">
                          <div className="inline-flex items-center gap-2.5 flex-wrap justify-end">
                            <button
                              type="button"
                              onClick={() => onOpenWorkspace(org)}
                              className="inline-flex items-center gap-1 text-xs font-medium text-teal-700 dark:text-teal-400 hover:underline whitespace-nowrap cursor-pointer"
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                              {t.saas.openWorkspace}
                            </button>
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => void handleRenew(org)}
                              className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700 dark:text-emerald-400 hover:underline whitespace-nowrap cursor-pointer"
                            >
                              <RefreshCw className="w-3 h-3" />
                              {t.saas.renewOneYear}
                            </button>
                            <button
                              type="button"
                              onClick={() => openEdit(org)}
                              className={textActionBtnCls}
                            >
                              {t.edit}
                            </button>
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => void handleToggleSuspend(org)}
                              className="text-xs text-slate-500 hover:text-red-600 dark:hover:text-red-400 hover:underline whitespace-nowrap cursor-pointer"
                            >
                              {org.subscriptionStatus === 'suspended' ? t.saas.activateOrg : t.saas.suspendOrg}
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
      )}

      {tab === 'requests' && (
        orgRequests.length === 0 ? (
          <EmptyState title={t.noData} />
        ) : (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                    <th className="text-start px-4 py-3">{t.saas.orgName}</th>
                    <th className="text-start px-3 py-3">{t.saas.contactName}</th>
                    <th className="text-start px-3 py-3">{t.saas.adminEmail}</th>
                    <th className="text-end px-3 py-3">{t.saas.expectedSites}</th>
                    <th className="text-start px-3 py-3">{t.fire.status}</th>
                    <th className="text-end px-4 py-3">{t.actionsCol}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {orgRequests.map((req) => (
                    <tr key={req.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <td className="px-4 py-3">
                        <div className="font-medium text-slate-900 dark:text-slate-100">{req.orgName}</div>
                        <div className="text-[11px] font-mono-num text-slate-500">/?org={req.slugWanted}{req.country ? ` · ${req.country}` : ''}</div>
                        {req.message && <div className="text-xs text-slate-500 mt-1 max-w-xs">{req.message}</div>}
                      </td>
                      <td className="px-3 py-3 text-xs">
                        <div>{req.contactName}</div>
                        {req.phone && <div className="text-slate-500 font-mono-num">{req.phone}</div>}
                      </td>
                      <td className="px-3 py-3 font-mono-num text-xs text-slate-600 dark:text-slate-400">{req.adminEmail}</td>
                      <td className="px-3 py-3 text-end font-mono-num text-xs">{req.expectedSites}</td>
                      <td className="px-3 py-3 text-xs font-medium">
                        {req.status === 'pending' ? (
                          <span className="text-amber-700 dark:text-amber-400">{t.pending}</span>
                        ) : req.status === 'approved' ? (
                          <span className="text-emerald-700 dark:text-emerald-400">{t.saas.approved}</span>
                        ) : (
                          <span className="text-red-700 dark:text-red-400">{t.saas.rejected}</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-end">
                        {req.status === 'pending' && (
                          <div className="inline-flex items-center gap-3">
                            <button
                              type="button"
                              onClick={() => openConvertRequest(req)}
                              className="inline-flex items-center gap-1 text-xs font-medium text-teal-700 dark:text-teal-400 hover:underline whitespace-nowrap cursor-pointer"
                            >
                              <ShieldCheck className="w-3.5 h-3.5" />
                              {t.saas.approveAndCreate}
                            </button>
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => void handleRejectReq(req)}
                              className="text-xs text-red-600 hover:underline cursor-pointer"
                            >
                              {t.saas.rejectRequest}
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
        )
      )}

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editingOrg ? t.saas.editOrg : t.saas.createOrg}
        size="lg"
      >
        <form onSubmit={handleSaveOrg} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t.saas.orgName} required>
              <input
                value={form.name}
                onChange={(e) => {
                  const name = e.target.value;
                  setForm((f) => ({
                    ...f,
                    name,
                    slug: editingOrg ? f.slug : f.slug || normalizeSlug(name),
                  }));
                }}
                className={inputCls}
                required
              />
            </Field>
            <Field label={t.saas.slugWanted} required>
              <input
                value={form.slug}
                onChange={(e) => setForm({ ...form, slug: normalizeSlug(e.target.value) })}
                placeholder="acme-hse"
                className={`${inputCls} font-mono-num`}
                required
              />
            </Field>
          </div>

          <div className="text-[11px] font-mono-num text-teal-700 dark:text-teal-400 bg-teal-50 dark:bg-teal-950/30 border border-teal-200 dark:border-teal-900 rounded-lg px-3 py-2">
            {t.saas.dedicatedLink}: {buildOrgLink(form.slug || 'org-code')}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t.saas.adminEmail} required>
              <input
                type="email"
                value={form.adminEmail}
                onChange={(e) => setForm({ ...form, adminEmail: e.target.value })}
                className={inputCls}
                required
              />
            </Field>
            <Field label={t.saas.phone}>
              <input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} className={inputCls} />
            </Field>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <Field label={t.saas.country}>
              <input value={form.country} onChange={(e) => setForm({ ...form, country: e.target.value })} className={inputCls} />
            </Field>
            <Field label={t.saas.maxSitesLabel} required>
              <input
                type="number"
                min={1}
                max={500}
                value={form.maxSites}
                onChange={(e) => setForm({ ...form, maxSites: Number(e.target.value) })}
                className={inputCls}
                required
              />
            </Field>
            <Field label={t.saas.annualPriceUsd}>
              <input
                type="number"
                min={0}
                value={form.annualPriceUsd}
                onChange={(e) => setForm({ ...form, annualPriceUsd: Number(e.target.value) })}
                className={inputCls}
              />
            </Field>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t.admin.role}>
              <select value={form.plan} onChange={(e) => setForm({ ...form, plan: e.target.value as SubscriptionPlan })} className={inputCls}>
                <option value="trial">{t.saas.planTrial}</option>
                <option value="annual">{t.saas.planAnnual}</option>
                <option value="enterprise">{t.saas.planEnterprise}</option>
              </select>
            </Field>
            <Field label={t.fire.status}>
              <select
                value={form.subscriptionStatus}
                onChange={(e) => setForm({ ...form, subscriptionStatus: e.target.value as SubscriptionStatus })}
                className={inputCls}
              >
                <option value="active">{t.saas.subActive}</option>
                <option value="trial">{t.saas.subTrial}</option>
                <option value="expired">{t.saas.subExpired}</option>
                <option value="suspended">{t.saas.subSuspended}</option>
              </select>
            </Field>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t.saas.startsAt} required>
              <input
                type="date"
                value={form.subscriptionStartsAt}
                onChange={(e) => setForm({ ...form, subscriptionStartsAt: e.target.value })}
                className={inputCls}
                required
              />
            </Field>
            <Field label={t.saas.expiresAt} required>
              <input
                type="date"
                value={form.subscriptionExpiresAt}
                onChange={(e) => setForm({ ...form, subscriptionExpiresAt: e.target.value })}
                className={inputCls}
                required
              />
            </Field>
          </div>

          <p className="text-xs text-slate-500">{t.saas.shareWithAdminHint}</p>

          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setModalOpen(false)} className={secondaryBtnCls}>{t.cancel}</button>
            <button type="submit" disabled={saving} className={primaryBtnCls}>{saving ? t.saving : t.save}</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
