import { useRef, useState } from 'react';
import { Check, Copy, DatabaseBackup, Download, Eye, EyeOff, KeyRound, Lock, Plus, RefreshCw, Trash2, Upload } from 'lucide-react';
import { downloadJson } from '../../lib/exportUtils';
import { getTranslations } from '../../lib/i18n';
import {
  buildJsonBackupPayload,
  buildOrgLink,
  createCloudBackup,
  createInvitation,
  deleteCloudBackup,
  redeemSubscriptionVoucher,
  restoreFromCloudBackup,
  restoreMergeFromPayload,
  revokeInvitation,
  rotateOrgSecretLink,
  saveSite,
  seedSampleOperationalData,
  updateUserAdmin,
} from '../../lib/firestoreService';
import { getDaysUntilExpiry, isExpiringSoon } from '../../lib/rbac';
import { formatTimestamp } from '../../lib/riskUtils';
import type { Lang, Organization, QhseDataBundle, Site, UserProfile, UserRole, UserStatus } from '../../types/qhse';
import { EmptyState, Field, FilterTabs, inputCls, Modal, PageHeader, primaryBtnCls, secondaryBtnCls, statusColorClass, textActionBtnCls } from '../ui/Primitives';

interface Props {
  orgId: string;
  organization: Organization | null;
  bundle: QhseDataBundle;
  lang: Lang;
  profile: UserProfile | null;
  onRefresh: () => Promise<void>;
  onOrgUpdated?: (updated: Organization) => void;
  onShowNewCredentials?: (creds: { title: string; slug: string; accessCode?: string; expiresAt?: string }) => void;
}

const MAX_JSON_BYTES = 15 * 1024 * 1024; // 15 MB limit per spec

export function AdminPortal({ orgId, organization, bundle, lang, profile, onRefresh, onOrgUpdated, onShowNewCredentials }: Props) {
  const t = getTranslations(lang);
  const [copiedField, setCopiedField] = useState<'link' | 'code' | ''>('');
  const [showSecrets, setShowSecrets] = useState(false);
  const [voucherCode, setVoucherCode] = useState('');
  const [voucherError, setVoucherError] = useState('');
  const [tab, setTab] = useState<'users' | 'sites' | 'subscription' | 'backup' | 'activity'>('users');
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState('');
  const fileRef = useRef<HTMLInputElement | null>(null);

  const [siteOpen, setSiteOpen] = useState(false);
  const [siteForm, setSiteForm] = useState({
    id: '' as string | undefined,
    code: '',
    name: '',
    region: '',
    managerName: '',
    managerEmail: '',
    workHoursMonth: 24000,
    active: true,
  });

  const [invOpen, setInvOpen] = useState(false);
  const [invForm, setInvForm] = useState({
    email: '',
    displayName: '',
    role: 'site_manager' as UserRole,
    siteIds: [] as string[],
  });

  const [editUser, setEditUser] = useState<UserProfile | null>(null);
  const [userPatch, setUserPatch] = useState({
    displayName: '',
    jobTitle: '',
    role: 'site_manager' as UserRole,
    status: 'active' as UserStatus,
    siteIds: [] as string[],
  });

  const [backupLabel, setBackupLabel] = useState(`QHSE Backup ${new Date().toISOString().slice(0, 10)}`);

  const toggleSiteInList = (list: string[], id: string) =>
    list.includes(id) ? list.filter((x) => x !== id) : [...list, id];

  const handleSaveSite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!siteForm.id && organization && bundle.sites.length >= organization.maxSites) {
      setMsg(t.saas.siteLimitReached);
      setSiteOpen(false);
      return;
    }
    setSaving(true);
    try {
      await saveSite(orgId, siteForm, profile);
      setSiteOpen(false);
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const handleCreateInvitation = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await createInvitation(orgId, invForm, profile);
      setInvOpen(false);
      setInvForm({ email: '', displayName: '', role: 'site_manager', siteIds: [] });
      setMsg(t.admin.invNote);
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const handleSaveUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editUser) return;
    setSaving(true);
    try {
      await updateUserAdmin(orgId, editUser, userPatch, profile);
      setEditUser(null);
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const handleCloudBackup = async () => {
    setSaving(true);
    setMsg('');
    try {
      await createCloudBackup(orgId, bundle, backupLabel, profile);
      setMsg(`Cloud backup created: ${backupLabel}`);
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const handleExportJson = () => {
    const payload = buildJsonBackupPayload(bundle, backupLabel, orgId);
    downloadJson(`qhse-pro-backup-${new Date().toISOString().slice(0, 10)}.json`, payload);
  };

  const handleImportJson = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > MAX_JSON_BYTES) {
      setMsg('File exceeds 15 MB limit.');
      return;
    }
    setSaving(true);
    setMsg('');
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed.collections !== 'object') {
        setMsg('Invalid backup JSON structure.');
        return;
      }
      const res = await restoreMergeFromPayload(orgId, parsed.collections, profile);
      setMsg(`Merge-Only restore complete: ${res.merged} merged, ${res.skipped} skipped.`);
      await onRefresh();
    } catch (err) {
      setMsg(`Import error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleRestoreCloud = async (backupId: string) => {
    setSaving(true);
    setMsg('');
    try {
      const res = await restoreFromCloudBackup(orgId, backupId, profile);
      setMsg(`Cloud merge restore complete: ${res.merged} merged, ${res.skipped} skipped.`);
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteCloud = async (backupId: string) => {
    setSaving(true);
    setMsg('');
    try {
      await deleteCloudBackup(orgId, backupId, profile);
      setMsg(lang === 'ar' ? 'تم حذف النسخة الاحتياطية بنجاح.' : 'Backup deleted successfully.');
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const handleSeed = async () => {
    setSaving(true);
    setMsg('');
    try {
      await seedSampleOperationalData(orgId, profile);
      setMsg('Sample multi-site operational data loaded.');
      await onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const openEditSite = (s?: Site) => {
    if (s) {
      setSiteForm({
        id: s.id, code: s.code, name: s.name, region: s.region,
        managerName: s.managerName || '', managerEmail: s.managerEmail || '',
        workHoursMonth: s.workHoursMonth || 24000, active: s.active,
      });
    } else {
      setSiteForm({ id: undefined, code: '', name: '', region: '', managerName: '', managerEmail: '', workHoursMonth: 24000, active: true });
    }
    setSiteOpen(true);
  };

  const handleRotateLink = async () => {
    if (!organization) return;
    setSaving(true);
    setMsg('');
    setVoucherError('');
    try {
      const res = await rotateOrgSecretLink(organization);
      const updated: Organization = {
        ...organization,
        slug: res.newSlug,
        accessCode: res.newAccessCode,
        metricId: res.metricId,
      };
      onOrgUpdated?.(updated);
      onShowNewCredentials?.({
        title: t.saas.secretCredentialsTitle,
        slug: res.newSlug,
        accessCode: res.newAccessCode,
        expiresAt: updated.subscriptionExpiresAt,
      });
      setShowSecrets(true);
    } catch (err) {
      setVoucherError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleRedeemVoucher = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!organization || !voucherCode.trim()) return;
    setSaving(true);
    setVoucherError('');
    setMsg('');
    try {
      const res = await redeemSubscriptionVoucher(organization, voucherCode);
      const updated: Organization = {
        ...organization,
        slug: res.newSlug,
        accessCode: res.newAccessCode,
        subscriptionExpiresAt: res.newExpiry,
        plan: res.plan,
        maxSites: res.maxSites,
        annualPriceUsd: res.annualPriceUsd,
        subscriptionStatus: 'active',
        metricId: res.metricId,
      };
      setVoucherCode('');
      onOrgUpdated?.(updated);
      onShowNewCredentials?.({
        title: t.saas.voucherSuccessTitle,
        slug: res.newSlug,
        accessCode: res.newAccessCode,
        expiresAt: res.newExpiry,
      });
      setShowSecrets(true);
    } catch (err) {
      const code = err instanceof Error ? err.message : String(err);
      if (code === 'VOUCHER_NOT_FOUND') setVoucherError(t.saas.voucherNotFound);
      else if (code === 'VOUCHER_ALREADY_USED') setVoucherError(t.saas.voucherAlreadyUsed);
      else if (code === 'INVALID_VOUCHER') setVoucherError(t.saas.voucherInvalid);
      else if (code === 'EMAIL_NOT_VERIFIED') setVoucherError(lang === 'ar' ? 'يجب تأكيد البريد الإلكتروني للمتابعة.' : 'Email verification is required.');
      else if (code.includes('RATE_LIMITED') || code.includes('429')) setVoucherError(lang === 'ar' ? 'تم تجاوز حد المحاولات. يرجى الانتظار قليلاً.' : 'Rate limit exceeded. Please wait a moment.');
      else setVoucherError(code);
    } finally {
      setSaving(false);
    }
  };

  const copySecret = async (field: 'link' | 'code', val: string) => {
    try {
      await navigator.clipboard.writeText(val);
      setCopiedField(field);
      setTimeout(() => setCopiedField(''), 2000);
    } catch {
      setMsg(val);
    }
  };

  const daysLeft = organization ? getDaysUntilExpiry(organization.subscriptionExpiresAt) : 0;
  const expiring = isExpiringSoon(organization, 30);

  return (
    <div className="space-y-6">
      <PageHeader
        title={t.admin.title}
        subtitle={t.admin.subtitle}
        actions={
          tab === 'sites' ? (
            <button type="button" onClick={() => openEditSite()} className={primaryBtnCls}>
              <Plus className="w-4 h-4" />
              {t.admin.addSite}
            </button>
          ) : tab === 'users' ? (
            <button type="button" onClick={() => setInvOpen(true)} className={primaryBtnCls}>
              <Plus className="w-4 h-4" />
              {t.admin.inviteUser}
            </button>
          ) : undefined
        }
      />

      {organization && (
        <div
          className={`rounded-xl border px-4 py-3 flex flex-wrap items-center justify-between gap-3 ${
            expiring
              ? 'border-amber-300 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/30'
              : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900'
          }`}
        >
          <div className="flex items-center gap-2 flex-wrap text-xs">
            <Lock className="w-3.5 h-3.5 text-teal-700 dark:text-teal-400 shrink-0" />
            <span className="font-semibold text-slate-900 dark:text-slate-100">{organization.name}</span>
            <span className="text-slate-400">·</span>
            <span className={expiring ? 'font-medium text-amber-700 dark:text-amber-400' : 'font-medium text-emerald-700 dark:text-emerald-400'}>
              {organization.subscriptionStatus === 'trial' ? t.saas.subTrial : t.saas.subActive}
            </span>
            <span className="text-slate-400">·</span>
            <span className="font-mono-num text-slate-600 dark:text-slate-400">
              {t.saas.expiresOn}: {organization.subscriptionExpiresAt} ({Math.max(0, daysLeft)} {t.saas.daysLeft})
            </span>
            <span className="text-slate-400">·</span>
            <span className="font-mono-num text-slate-500">
              {bundle.sites.length}/{organization.maxSites} {t.admin.tabSites}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            {tab !== 'subscription' && (
              <button
                type="button"
                onClick={() => setTab('subscription')}
                className={secondaryBtnCls}
              >
                <KeyRound className="w-3.5 h-3.5" />
                {lang === 'ar'
                  ? 'الاشتراك والرابط السري'
                  : lang === 'fr'
                    ? 'Abonnement & accès'
                    : 'Subscription & Access'}
              </button>
            )}
          </div>
        </div>
      )}

      {msg && (
        <div className="px-4 py-3 rounded-lg border border-teal-300 dark:border-teal-800 bg-teal-50 dark:bg-teal-950/40 text-sm text-teal-900 dark:text-teal-200 flex items-center justify-between gap-3">
          <span>{msg}</span>
          <button type="button" onClick={() => setMsg('')} className="text-xs underline shrink-0">{t.close}</button>
        </div>
      )}

      <FilterTabs
        active={tab}
        onChange={setTab}
        tabs={[
          { id: 'users', label: t.admin.tabUsers, count: bundle.users.length },
          { id: 'sites', label: t.admin.tabSites, count: bundle.sites.length },
          {
            id: 'subscription',
            label:
              lang === 'ar'
                ? 'الاشتراك والرابط السري'
                : lang === 'fr'
                  ? 'Abonnement & accès'
                  : 'Subscription & Access',
          },
          { id: 'backup', label: t.admin.tabBackup, count: bundle.backups.length },
          { id: 'activity', label: t.admin.tabActivity, count: bundle.activityLog.length },
        ]}
      />

      {tab === 'subscription' && organization && (
        <div className="space-y-5">
          {/* Plain-language Admin Guide */}
          <div className="rounded-xl border border-teal-200 dark:border-teal-900 bg-teal-50/60 dark:bg-teal-950/30 p-4 space-y-2.5 text-xs leading-relaxed">
            <div className="font-semibold text-teal-900 dark:text-teal-200 flex items-center gap-2">
              <Lock className="w-4 h-4 shrink-0" />
              {lang === 'ar'
                ? 'هذه الصفحة مرئية لك وحدك كمدير للمؤسسة — لا يراها مسؤولو المواقع ولا إدارة المنصة'
                : lang === 'fr'
                  ? 'Cette page est visible uniquement par vous (administrateur de l’organisation)'
                  : 'Visible only to you as Organization Admin — hidden from site managers and platform staff'}
            </div>
            <ul className="space-y-1 text-teal-900/90 dark:text-teal-300/90 list-disc list-inside">
              <li>
                {lang === 'ar'
                  ? 'الرابط السري وكود الدخول: استعملهما فقط عند دعوة مسؤول موقع جديد للدخول إلى مساحة مؤسستك.'
                  : lang === 'fr'
                    ? 'Lien secret & code : à partager uniquement avec vos nouveaux responsables de site.'
                    : 'Secret link & code: share them only when inviting a new site manager to your workspace.'}
              </li>
              <li>
                {lang === 'ar'
                  ? 'زر «تدوير الرابط»: اضغطه إذا غادر أحد الموظفين أو اشتبهت بتسرّب الرابط لإبطال القديم فوراً وإنشاء جديد.'
                  : lang === 'fr'
                    ? 'Bouton « Renouveler le lien » : à utiliser si un employé quitte l’organisation ou en cas de fuite.'
                    : 'Rotate link button: use it if a staff member leaves or if the link is exposed.'}
              </li>
              <li>
                {lang === 'ar'
                  ? 'خانة مفتاح التجديد (KEY-XXXX): خانة إدخال فقط — عند انتهاء اشتراكك، الصق فيها المفتاح الذي تتسلمه بعد الدفع لتُمدّد المدة ويُجدّد رابطك تلقائياً.'
                  : lang === 'fr'
                    ? 'Champ clé de renouvellement (KEY-XXXX) : saisie uniquement — collez la clé reçue après paiement pour prolonger l’abonnement.'
                    : 'Renewal key field (KEY-XXXX): input only — paste the key received after payment to extend your subscription and rotate your link.'}
              </li>
            </ul>
          </div>

          {/* Secret Link & Code Card */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-5">
            <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-4">
              <div className="space-y-1 min-w-0">
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  {t.saas.secretCredentialsTitle}
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                  {t.saas.secretCredentialsWarning}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0 flex-wrap">
                <button
                  type="button"
                  onClick={() => setShowSecrets((s) => !s)}
                  className={secondaryBtnCls}
                >
                  {showSecrets ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  {showSecrets ? t.saas.hide : t.saas.reveal}
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleRotateLink()}
                  className={secondaryBtnCls}
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  {t.saas.rotateLinkBtn}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 px-3.5 py-2.5 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[11px] font-medium text-slate-500">{t.saas.secretLinkLabel}</div>
                  <div className="text-xs font-mono-num text-teal-700 dark:text-teal-400 truncate mt-0.5">
                    {showSecrets ? buildOrgLink(organization.slug) : '••••••••••••••••••••••••••••'}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void copySecret('link', buildOrgLink(organization.slug))}
                  className="inline-flex items-center gap-1 text-xs font-medium text-teal-700 dark:text-teal-400 hover:underline shrink-0 cursor-pointer"
                >
                  {copiedField === 'link' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedField === 'link' ? t.saas.copied : t.saas.copyLink}
                </button>
              </div>

              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 px-3.5 py-2.5 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[11px] font-medium text-slate-500">{t.saas.secretCodeLabel}</div>
                  <div className="text-xs font-mono-num text-slate-900 dark:text-slate-100 truncate mt-0.5">
                    {showSecrets ? (organization.accessCode || organization.slug) : '••••-••••-••••-••••'}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void copySecret('code', organization.accessCode || organization.slug)}
                  className="inline-flex items-center gap-1 text-xs font-medium text-teal-700 dark:text-teal-400 hover:underline shrink-0 cursor-pointer"
                >
                  {copiedField === 'code' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedField === 'code' ? t.saas.copied : t.saas.copyCode}
                </button>
              </div>
            </div>

            {/* Anonymous Voucher Redemption Form */}
            <form onSubmit={handleRedeemVoucher} className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
                <span className="text-xs font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                  <KeyRound className="w-3.5 h-3.5 text-teal-700 dark:text-teal-400" />
                  {t.saas.voucherRedeemTitle}
                </span>
                <span className="text-[11px] text-slate-500">{t.saas.rotateConfirmHint}</span>
              </div>
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  value={voucherCode}
                  onChange={(e) => setVoucherCode(e.target.value.toUpperCase())}
                  placeholder={t.saas.voucherPlaceholder}
                  className={`${inputCls} font-mono-num text-xs sm:max-w-xs`}
                />
                <button type="submit" disabled={saving || !voucherCode.trim()} className={primaryBtnCls}>
                  {saving ? t.saving : t.saas.redeemBtn}
                </button>
              </div>
              {voucherError && (
                <p className="text-xs text-red-700 dark:text-red-400">{voucherError}</p>
              )}
            </form>
          </div>
        </div>
      )}

      {tab === 'users' && (
        <div className="space-y-6">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                    <th className="text-start px-4 py-3">{t.admin.displayName}</th>
                    <th className="text-start px-3 py-3">{t.admin.userEmail}</th>
                    <th className="text-start px-3 py-3">{t.admin.role}</th>
                    <th className="text-start px-3 py-3">{t.admin.assignedSites}</th>
                    <th className="text-start px-3 py-3">{t.fire.status}</th>
                    <th className="text-end px-4 py-3">{t.actionsCol}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {bundle.users.map((u) => (
                    <tr key={u.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <td className="px-4 py-3">
                        <div className="font-medium text-slate-900 dark:text-slate-100">{u.displayName}</div>
                        <div className="text-xs text-slate-500">{u.jobTitle || '—'}</div>
                      </td>
                      <td className="px-3 py-3 font-mono-num text-xs text-slate-600 dark:text-slate-400">{u.email}</td>
                      <td className="px-3 py-3 text-xs">{u.role === 'admin' ? t.roleAdmin : t.roleSiteManager}</td>
                      <td className="px-3 py-3 font-mono-num text-xs text-slate-500">{u.role === 'admin' ? t.allSites : u.siteIds.join(', ') || '—'}</td>
                      <td className={`px-3 py-3 text-xs font-medium ${statusColorClass(u.status)}`}>
                        {u.status === 'active' ? t.active : u.status === 'pending' ? t.pending : t.suspended}
                      </td>
                      <td className="px-4 py-3 text-end">
                        <button
                          type="button"
                          onClick={() => {
                            setEditUser(u);
                            setUserPatch({ displayName: u.displayName, jobTitle: u.jobTitle || '', role: u.role, status: u.status, siteIds: [...u.siteIds] });
                          }}
                          className={textActionBtnCls}
                        >
                          {t.edit}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {bundle.invitations.length > 0 && (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-300">
                {t.admin.inviteUser} ({bundle.invitations.length})
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                    {bundle.invitations.map((inv) => (
                      <tr key={inv.id}>
                        <td className="px-4 py-2.5 text-xs font-medium">{inv.displayName}</td>
                        <td className="px-3 py-2.5 font-mono-num text-xs text-slate-500">{inv.email}</td>
                        <td className="px-3 py-2.5 text-xs">{inv.role === 'admin' ? t.roleAdmin : t.roleSiteManager}</td>
                        <td className="px-3 py-2.5 font-mono-num text-xs text-slate-500">{t.admin.expiresAt}: {inv.expiresAt.slice(0, 10)}</td>
                        <td className="px-3 py-2.5 text-xs">{inv.status}</td>
                        <td className="px-4 py-2.5 text-end">
                          {inv.status === 'pending' && (
                            <button
                              type="button"
                              onClick={async () => {
                                await revokeInvitation(orgId, inv, profile);
                                await onRefresh();
                              }}
                              className="text-xs text-red-600 hover:underline"
                            >
                              Revoke
                            </button>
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

      {tab === 'sites' && (
        bundle.sites.length === 0 ? (
          <EmptyState
            title={t.dashboard.noSitesTitle}
            body={t.admin.seedDesc}
            action={
              <button type="button" onClick={handleSeed} disabled={saving} className={primaryBtnCls}>
                {saving ? t.saving : t.loadSampleData}
              </button>
            }
          />
        ) : (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400">
                    <th className="text-start px-4 py-3">{t.dashboard.siteCode}</th>
                    <th className="text-start px-3 py-3">{t.dashboard.siteName}</th>
                    <th className="text-start px-3 py-3">{t.dashboard.region}</th>
                    <th className="text-start px-3 py-3">{t.admin.managerName}</th>
                    <th className="text-end px-3 py-3">{t.admin.workHoursMonth}</th>
                    <th className="text-start px-3 py-3">{t.fire.status}</th>
                    <th className="text-end px-4 py-3">{t.actionsCol}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {bundle.sites.map((s) => (
                    <tr key={s.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <td className="px-4 py-3 font-mono-num text-xs font-medium">{s.code}</td>
                      <td className="px-3 py-3 font-medium text-slate-900 dark:text-slate-100">{s.name}</td>
                      <td className="px-3 py-3 text-xs text-slate-600 dark:text-slate-400">{s.region}</td>
                      <td className="px-3 py-3 text-xs text-slate-600 dark:text-slate-400">{s.managerName || '—'}</td>
                      <td className="px-3 py-3 text-end font-mono-num text-xs">{(s.workHoursMonth || 0).toLocaleString()}</td>
                      <td className={`px-3 py-3 text-xs font-medium ${s.active ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-400'}`}>{s.active ? t.active : t.archived}</td>
                      <td className="px-4 py-3 text-end">
                        <button type="button" onClick={() => openEditSite(s)} className={textActionBtnCls}>{t.edit}</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )
      )}

      {tab === 'backup' && (
        <div className="space-y-6">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">{t.admin.backupRulesNote}</p>
            <div className="flex flex-col sm:flex-row gap-3">
              <input value={backupLabel} onChange={(e) => setBackupLabel(e.target.value)} className={`${inputCls} max-w-sm`} placeholder={t.admin.backupLabel} />
              <button type="button" onClick={handleCloudBackup} disabled={saving} className={primaryBtnCls}>
                <DatabaseBackup className="w-4 h-4" />
                {t.admin.createCloudBackup}
              </button>
              <button type="button" onClick={handleExportJson} className={secondaryBtnCls}>
                <Download className="w-4 h-4" />
                {t.admin.exportJsonBackup}
              </button>
              <button type="button" onClick={() => fileRef.current?.click()} disabled={saving} className={secondaryBtnCls}>
                <Upload className="w-4 h-4" />
                {t.admin.importJsonBackup}
              </button>
              <input ref={fileRef} type="file" accept=".json,application/json" onChange={handleImportJson} className="hidden" />
            </div>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{t.admin.seedTitle}</h3>
              <p className="text-xs text-slate-500 mt-0.5">{t.admin.seedDesc}</p>
            </div>
            <button type="button" onClick={handleSeed} disabled={saving} className={secondaryBtnCls}>
              {saving ? t.saving : t.loadSampleData}
            </button>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-300">
              {t.admin.backupHistory}
            </div>
            {bundle.backups.length === 0 ? (
              <div className="p-6 text-sm text-slate-500">{t.noData}</div>
            ) : (
              <table className="w-full text-sm">
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {bundle.backups.map((b) => (
                    <tr key={b.id}>
                      <td className="px-4 py-3 font-medium text-slate-900 dark:text-slate-100">
                        <div className="flex items-center gap-2">
                          <span>{b.label}</span>
                          {b.status === 'creating' && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-300">
                              {lang === 'ar' ? 'جار الإنشاء...' : 'Creating...'}
                            </span>
                          )}
                          {b.status === 'failed' && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300">
                              {lang === 'ar' ? 'فشل' : 'Failed'}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-3 font-mono-num text-xs text-slate-500">{formatTimestamp(b.createdAt)}</td>
                      <td className="px-3 py-3 font-mono-num text-xs text-slate-600 dark:text-slate-400">
                        {b.totalDocs} {t.admin.docsCount} · {b.collectionsCount} {t.admin.collectionsCount}
                        {b.totalChunks ? ` · ${b.totalChunks} chunks` : ''}
                      </td>
                      <td className="px-4 py-3 text-end space-x-2 rtl:space-x-reverse">
                        <button
                          type="button"
                          disabled={saving || b.status === 'creating' || b.status === 'failed'}
                          onClick={() => handleRestoreCloud(b.id)}
                          className={textActionBtnCls}
                        >
                          {t.admin.restoreMerge}
                        </button>
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => handleDeleteCloud(b.id)}
                          className="inline-flex items-center gap-1 text-xs text-rose-600 hover:text-rose-700 dark:text-rose-400 dark:hover:text-rose-300 disabled:opacity-50"
                          title={lang === 'ar' ? 'حذف النسخة الاحتياطية' : 'Delete backup'}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {tab === 'activity' && (
        bundle.activityLog.length === 0 ? (
          <EmptyState title={t.noData} />
        ) : (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {[...bundle.activityLog]
                    .sort((a, b) => formatTimestamp(b.createdAt).localeCompare(formatTimestamp(a.createdAt)))
                    .map((log) => (
                      <tr key={log.id}>
                        <td className="px-4 py-2.5 font-mono-num text-xs text-slate-500 whitespace-nowrap">{formatTimestamp(log.createdAt)}</td>
                        <td className="px-3 py-2.5 text-xs font-medium text-slate-700 dark:text-slate-300 whitespace-nowrap">{log.module}</td>
                        <td className="px-3 py-2.5 text-xs text-slate-600 dark:text-slate-400">{log.summary}</td>
                        <td className="px-4 py-2.5 text-end text-xs text-slate-500 whitespace-nowrap">{log.actorName}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </div>
        )
      )}

      {/* Site Modal */}
      <Modal open={siteOpen} onClose={() => setSiteOpen(false)} title={siteForm.id ? t.edit : t.admin.addSite} size="md">
        <form onSubmit={handleSaveSite} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t.dashboard.siteCode} required><input value={siteForm.code} disabled={!!siteForm.id} onChange={(e) => setSiteForm({ ...siteForm, code: e.target.value })} className={inputCls} required /></Field>
            <Field label={t.dashboard.region} required><input value={siteForm.region} onChange={(e) => setSiteForm({ ...siteForm, region: e.target.value })} className={inputCls} required /></Field>
          </div>
          <Field label={t.dashboard.siteName} required><input value={siteForm.name} onChange={(e) => setSiteForm({ ...siteForm, name: e.target.value })} className={inputCls} required /></Field>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t.admin.managerName}><input value={siteForm.managerName} onChange={(e) => setSiteForm({ ...siteForm, managerName: e.target.value })} className={inputCls} /></Field>
            <Field label={t.admin.managerEmail}><input type="email" value={siteForm.managerEmail} onChange={(e) => setSiteForm({ ...siteForm, managerEmail: e.target.value })} className={inputCls} /></Field>
          </div>
          <Field label={t.admin.workHoursMonth}><input type="number" min={0} value={siteForm.workHoursMonth} onChange={(e) => setSiteForm({ ...siteForm, workHoursMonth: Number(e.target.value) })} className={inputCls} /></Field>
          <label className="flex items-center gap-2 text-sm cursor-pointer">
            <input type="checkbox" checked={siteForm.active} onChange={(e) => setSiteForm({ ...siteForm, active: e.target.checked })} className="w-4 h-4 accent-teal-700" />
            {t.active}
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setSiteOpen(false)} className={secondaryBtnCls}>{t.cancel}</button>
            <button type="submit" disabled={saving} className={primaryBtnCls}>{saving ? t.saving : t.save}</button>
          </div>
        </form>
      </Modal>

      {/* Invitation Modal */}
      <Modal open={invOpen} onClose={() => setInvOpen(false)} title={t.admin.inviteUser} size="md">
        <form onSubmit={handleCreateInvitation} className="space-y-4">
          <p className="text-xs text-slate-500">{t.admin.invNote}</p>
          <Field label={t.admin.userEmail} required><input type="email" value={invForm.email} onChange={(e) => setInvForm({ ...invForm, email: e.target.value })} className={inputCls} required /></Field>
          <Field label={t.admin.displayName} required><input value={invForm.displayName} onChange={(e) => setInvForm({ ...invForm, displayName: e.target.value })} className={inputCls} required /></Field>
          <Field label={t.admin.role}>
            <select value={invForm.role} onChange={(e) => setInvForm({ ...invForm, role: e.target.value as UserRole })} className={inputCls}>
              <option value="site_manager">{t.roleSiteManager}</option>
              <option value="admin">{t.roleAdmin}</option>
            </select>
          </Field>
          {invForm.role === 'site_manager' && (
            <div className="space-y-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">{t.admin.assignedSites}</span>
              <div className="space-y-1.5 max-h-40 overflow-y-auto border border-slate-200 dark:border-slate-800 rounded-lg p-2.5">
                {bundle.sites.map((s) => (
                  <label key={s.id} className="flex items-center gap-2 text-xs cursor-pointer">
                    <input type="checkbox" checked={invForm.siteIds.includes(s.id)} onChange={() => setInvForm({ ...invForm, siteIds: toggleSiteInList(invForm.siteIds, s.id) })} className="accent-teal-700" />
                    {s.code} · {s.name}
                  </label>
                ))}
              </div>
            </div>
          )}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setInvOpen(false)} className={secondaryBtnCls}>{t.cancel}</button>
            <button type="submit" disabled={saving} className={primaryBtnCls}>{saving ? t.saving : t.save}</button>
          </div>
        </form>
      </Modal>

      {/* Edit User Modal */}
      <Modal open={!!editUser} onClose={() => setEditUser(null)} title={`${t.edit} · ${editUser?.email || ''}`} size="md">
        <form onSubmit={handleSaveUser} className="space-y-4">
          <Field label={t.admin.displayName} required><input value={userPatch.displayName} onChange={(e) => setUserPatch({ ...userPatch, displayName: e.target.value })} className={inputCls} required /></Field>
          <Field label={t.admin.jobTitle}><input value={userPatch.jobTitle} onChange={(e) => setUserPatch({ ...userPatch, jobTitle: e.target.value })} className={inputCls} /></Field>
          <div className="grid grid-cols-2 gap-4">
            <Field label={t.admin.role}>
              <select value={userPatch.role} onChange={(e) => setUserPatch({ ...userPatch, role: e.target.value as UserRole })} className={inputCls}>
                <option value="site_manager">{t.roleSiteManager}</option>
                <option value="admin">{t.roleAdmin}</option>
              </select>
            </Field>
            <Field label={t.fire.status}>
              <select value={userPatch.status} onChange={(e) => setUserPatch({ ...userPatch, status: e.target.value as UserStatus })} className={inputCls}>
                <option value="active">{t.active}</option>
                <option value="pending">{t.pending}</option>
                <option value="suspended">{t.suspended}</option>
              </select>
            </Field>
          </div>
          {userPatch.role === 'site_manager' && (
            <div className="space-y-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">{t.admin.assignedSites}</span>
              <div className="space-y-1.5 max-h-40 overflow-y-auto border border-slate-200 dark:border-slate-800 rounded-lg p-2.5">
                {bundle.sites.map((s) => (
                  <label key={s.id} className="flex items-center gap-2 text-xs cursor-pointer">
                    <input type="checkbox" checked={userPatch.siteIds.includes(s.id)} onChange={() => setUserPatch({ ...userPatch, siteIds: toggleSiteInList(userPatch.siteIds, s.id) })} className="accent-teal-700" />
                    {s.code} · {s.name}
                  </label>
                ))}
              </div>
            </div>
          )}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setEditUser(null)} className={secondaryBtnCls}>{t.cancel}</button>
            <button type="submit" disabled={saving} className={primaryBtnCls}>{saving ? t.saving : t.save}</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
