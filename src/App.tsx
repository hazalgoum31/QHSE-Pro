import { useCallback, useEffect, useState } from 'react';
import { onAuthStateChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Building2,
  ClipboardCheck,
  FileBarChart2,
  Flame,
  Globe,
  LayoutDashboard,
  Leaf,
  LogOut,
  Menu,
  Moon,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Siren,
  Sun,
  TrendingUp,
  Users,
  X,
} from 'lucide-react';
import { auth, googleProvider, isQuotaError, testConnection } from './lib/firebase';
import {
  ensureUserProfile,
  getOrgDirectoryEntry,
  loadPlatformData,
  loadQhseBundle,
  normalizeSlug,
  seedSampleOperationalData,
  submitOrgRequest,
} from './lib/firestoreService';
import { getTranslations } from './lib/i18n';
import { canAccessModule, isSubscriptionActive } from './lib/rbac';
import type {
  Lang,
  ModuleId,
  Organization,
  OrgDirectoryEntry,
  OrgRequest,
  QhseDataBundle,
  ThemeMode,
  UserProfile,
  UserRole,
} from './types/qhse';
import { AdminPortal } from './components/modules/AdminPortal';
import { AuditsModule } from './components/modules/AuditsModule';
import { CapaModule } from './components/modules/CapaModule';
import { EmergencyModule } from './components/modules/EmergencyModule';
import { EnvironmentModule } from './components/modules/EnvironmentModule';
import { FireSafety } from './components/modules/FireSafety';
import { GeneralDashboard } from './components/modules/GeneralDashboard';
import { IncidentsModule } from './components/modules/IncidentsModule';
import { PlatformConsole } from './components/modules/PlatformConsole';
import { QualityModule } from './components/modules/QualityModule';
import { ReportsModule } from './components/modules/ReportsModule';
import { RiskManagement } from './components/modules/RiskManagement';
import { SiteDashboard } from './components/modules/SiteDashboard';
import { OfflineIndicator } from './components/ui/OfflineIndicator';
import { Field, inputCls, Modal, primaryBtnCls, secondaryBtnCls } from './components/ui/Primitives';
import { PWAInstallButton } from './components/ui/PWAInstallButton';

const EMPTY_BUNDLE: QhseDataBundle = {
  sites: [],
  users: [],
  invitations: [],
  risks: [],
  riskHistory: [],
  fireEquipment: [],
  fireInspections: [],
  actions: [],
  incidents: [],
  audits: [],
  plans: [],
  drills: [],
  qualityPdca: [],
  swot: [],
  ishikawa: [],
  envMetrics: [],
  backups: [],
  activityLog: [],
};

const NAV_GROUPS: Array<{
  key: 'overview' | 'operations' | 'governance' | 'system';
  items: Array<{ id: ModuleId; icon: typeof LayoutDashboard }>;
}> = [
  {
    key: 'overview',
    items: [
      { id: 'platform_console', icon: Globe },
      { id: 'general_dashboard', icon: LayoutDashboard },
      { id: 'site_dashboard', icon: Building2 },
    ],
  },
  {
    key: 'operations',
    items: [
      { id: 'risks', icon: ShieldAlert },
      { id: 'fire_safety', icon: Flame },
      { id: 'incidents', icon: AlertTriangle },
      { id: 'capa', icon: ShieldCheck },
      { id: 'emergency', icon: Siren },
    ],
  },
  {
    key: 'governance',
    items: [
      { id: 'audits', icon: ClipboardCheck },
      { id: 'quality', icon: TrendingUp },
      { id: 'environment', icon: Leaf },
    ],
  },
  {
    key: 'system',
    items: [
      { id: 'reports', icon: FileBarChart2 },
      { id: 'admin_portal', icon: Users },
    ],
  },
];

function getInitialOrgSlugFromUrl(): string {
  if (typeof window === 'undefined') return '';
  const params = new URLSearchParams(window.location.search);
  return normalizeSlug(params.get('org') || '');
}

export default function App() {
  const [lang, setLang] = useState<Lang>(() => {
    const saved = localStorage.getItem('qhse_lang');
    return saved === 'fr' || saved === 'en' || saved === 'ar' ? saved : 'ar';
  });
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem('qhse_theme');
    return saved === 'dark' ? 'dark' : 'light';
  });

  // Dedicated org link context (/?org=<slug>)
  const [urlSlug, setUrlSlug] = useState<string>(() => getInitialOrgSlugFromUrl());
  const [orgEntry, setOrgEntry] = useState<OrgDirectoryEntry | null>(null);
  const [orgLookupDone, setOrgLookupDone] = useState(false);
  const [orgLookupError, setOrgLookupError] = useState('');
  const [orgCodeInput, setOrgCodeInput] = useState('');

  // Prospective organization subscription request modal
  const [reqOpen, setReqOpen] = useState(false);
  const [reqSubmitting, setReqSubmitting] = useState(false);
  const [reqSent, setReqSent] = useState(false);
  const [reqError, setReqError] = useState('');
  const [reqForm, setReqForm] = useState({
    orgName: '',
    slugWanted: '',
    contactName: '',
    adminEmail: '',
    phone: '',
    country: '',
    expectedSites: 3,
    message: '',
  });

  const [authReady, setAuthReady] = useState(false);
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [isPlatformOwner, setIsPlatformOwner] = useState(false);
  const [userOrg, setUserOrg] = useState<Organization | null>(null);
  const [activeOrg, setActiveOrg] = useState<Organization | null>(null);
  const [authError, setAuthError] = useState('');

  // Platform Owner SaaS state
  const [platformOrgs, setPlatformOrgs] = useState<Organization[]>([]);
  const [platformRequests, setPlatformRequests] = useState<OrgRequest[]>([]);

  const [bundle, setBundle] = useState<QhseDataBundle>(EMPTY_BUNDLE);
  const [dataLoading, setDataLoading] = useState(false);
  const [dataError, setDataError] = useState('');
  const [seeding, setSeeding] = useState(false);

  const [activeModule, setActiveModule] = useState<ModuleId>('general_dashboard');
  const [selectedSiteId, setSelectedSiteId] = useState<string>('all');
  const [drawerOpen, setDrawerOpen] = useState(false);

  const t = getTranslations(lang);
  const role: UserRole = isAdmin ? 'admin' : 'site_manager';
  const dark = theme === 'dark';
  const activeOrgId = activeOrg?.id || (profile?.orgId && profile.orgId !== 'platform' && profile.orgId !== 'unassigned' ? profile.orgId : '');

  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
    localStorage.setItem('qhse_lang', lang);
  }, [lang]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    localStorage.setItem('qhse_theme', theme);
  }, [dark, theme]);

  useEffect(() => {
    testConnection();
  }, []);

  // Resolve ?org=<slug> directory entry (public-safe, zero PII)
  useEffect(() => {
    let active = true;
    const resolve = async () => {
      if (!urlSlug) {
        setOrgEntry(null);
        setOrgLookupError('');
        setOrgLookupDone(true);
        return;
      }
      setOrgLookupDone(false);
      setOrgLookupError('');
      const entry = await getOrgDirectoryEntry(urlSlug);
      if (!active) return;
      if (entry) {
        setOrgEntry(entry);
        setOrgLookupError('');
      } else {
        setOrgEntry(null);
        setOrgLookupError(t.saas.orgNotFound);
      }
      setOrgLookupDone(true);
    };
    void resolve();
    return () => {
      active = false;
    };
  }, [urlSlug, t.saas.orgNotFound]);

  const refreshPlatform = useCallback(async () => {
    setDataLoading(true);
    setDataError('');
    try {
      const data = await loadPlatformData();
      setPlatformOrgs(data.organizations);
      setPlatformRequests(data.orgRequests);
    } catch (err) {
      setDataError(err instanceof Error ? err.message : String(err));
    } finally {
      setDataLoading(false);
    }
  }, []);

  const refreshData = useCallback(
    async (orgIdOverride?: string, adminFlag?: boolean, siteIdsOverride?: string[]) => {
      const useOrgId = orgIdOverride ?? activeOrgId;
      const useAdmin = adminFlag ?? isAdmin;
      const useSiteIds = siteIdsOverride ?? (profile?.siteIds || []);
      if (!useOrgId || useOrgId === 'platform' || useOrgId === 'unassigned') {
        setBundle(EMPTY_BUNDLE);
        return;
      }
      setDataLoading(true);
      setDataError('');
      try {
        const next = await loadQhseBundle(useOrgId, useAdmin, useSiteIds);
        setBundle(next);
        if (!useAdmin && next.sites.length > 0 && selectedSiteId === 'all') {
          setSelectedSiteId(next.sites[0].id);
        }
      } catch (err) {
        if (isQuotaError(err)) {
          setDataError('Firestore daily quota exceeded. Quota resets at midnight Pacific.');
        } else {
          setDataError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        setDataLoading(false);
      }
    },
    [activeOrgId, isAdmin, profile?.siteIds, selectedSiteId]
  );

  const hydrateUser = useCallback(
    async (user: User | null, targetOrgId?: string | null) => {
      if (!user) {
        setProfile(null);
        setIsAdmin(false);
        setIsPlatformOwner(false);
        setUserOrg(null);
        setActiveOrg(null);
        setPlatformOrgs([]);
        setPlatformRequests([]);
        setBundle(EMPTY_BUNDLE);
        setAuthReady(true);
        return;
      }
      try {
        const res = await ensureUserProfile(targetOrgId);
        setProfile(res.profile);
        setIsAdmin(res.isAdmin);
        setIsPlatformOwner(res.isPlatformOwner);
        setUserOrg(res.organization);

        if (res.isPlatformOwner) {
          setActiveOrg(null);
          setActiveModule('platform_console');
          await refreshPlatform();
        } else if (res.organization) {
          setActiveOrg(res.organization);
          if (!res.isAdmin && res.profile.status === 'active') {
            setActiveModule('site_dashboard');
            setSelectedSiteId(res.profile.siteIds[0] || 'all');
          } else {
            setActiveModule('general_dashboard');
          }
          if (res.isAdmin || res.profile.status === 'active') {
            if (isSubscriptionActive(res.organization)) {
              await refreshData(res.organization.id, res.isAdmin, res.profile.siteIds);
            }
          }
        }
      } catch (err) {
        setAuthError(err instanceof Error ? err.message : String(err));
      } finally {
        setAuthReady(true);
      }
    },
    [refreshData, refreshPlatform]
  );

  useEffect(() => {
    if (!orgLookupDone) return;
    const unsub = onAuthStateChanged(auth, (user) => {
      setFirebaseUser(user);
      setAuthError('');
      void hydrateUser(user, orgEntry?.orgId || null);
    });
    return unsub;
  }, [orgLookupDone]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleOpenOrgByCode = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = normalizeSlug(orgCodeInput);
    if (!clean) return;
    const nextUrl = `${window.location.pathname}?org=${encodeURIComponent(clean)}`;
    window.history.pushState({}, '', nextUrl);
    setUrlSlug(clean);
  };

  const handleClearOrgLink = () => {
    window.history.pushState({}, '', window.location.pathname);
    setUrlSlug('');
    setOrgCodeInput('');
    setOrgLookupError('');
  };

  const handleSubmitOrgRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setReqError('');
    setReqSubmitting(true);
    try {
      await submitOrgRequest(reqForm);
      setReqSent(true);
    } catch (err) {
      setReqError(err instanceof Error ? err.message : String(err));
    } finally {
      setReqSubmitting(false);
    }
  };

  const handleOpenTenantWorkspace = async (org: Organization) => {
    setActiveOrg(org);
    setSelectedSiteId('all');
    setActiveModule('general_dashboard');
    await refreshData(org.id, true, []);
  };

  const handleBackToPlatform = () => {
    setActiveOrg(null);
    setBundle(EMPTY_BUNDLE);
    setActiveModule('platform_console');
    void refreshPlatform();
  };

  const handleSignIn = async () => {
    setAuthError('');
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Sign-in failed');
    }
  };

  const handleSignOut = async () => {
    await signOut(auth);
  };

  const handleSeedSample = async () => {
    if (!activeOrgId) return;
    setSeeding(true);
    try {
      await seedSampleOperationalData(activeOrgId, profile);
      await refreshData(activeOrgId, true, []);
    } finally {
      setSeeding(false);
    }
  };

  const LangSwitcher = () => (
    <div className="inline-flex items-center p-0.5 bg-slate-100 dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700">
      {(['ar', 'fr', 'en'] as Lang[]).map((code) => (
        <button
          key={code}
          type="button"
          onClick={() => setLang(code)}
          className={`px-2 py-1 text-[11px] font-semibold uppercase rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
            lang === code
              ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-50 shadow-sm'
              : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
          }`}
        >
          {code}
        </button>
      ))}
    </div>
  );

  // Boot loading
  if (!authReady || !orgLookupDone) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950">
        <div className="flex items-center gap-3 text-sm text-slate-600 dark:text-slate-400">
          <Activity className="w-4 h-4 animate-spin text-teal-700" />
          {t.loading}
        </div>
      </div>
    );
  }

  // Signed-out Screen (SaaS Landing OR Branded Org Portal /?org=<slug>)
  if (!firebaseUser) {
    return (
      <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
        <OfflineIndicator lang={lang} />
        <div className="flex items-center justify-between gap-3 px-4 sm:px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
          <div className="flex items-center gap-2.5 min-w-0">
            <img src="/icon.svg" alt="QHSE Pro" className="w-7 h-7 rounded-lg shrink-0" />
            <span className="text-lg font-bold tracking-tight text-slate-900 dark:text-slate-50 whitespace-nowrap shrink-0">
              {t.brand}
            </span>
          </div>
          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            <PWAInstallButton lang={lang} compact />
            <LangSwitcher />
            <button
              type="button"
              onClick={() => setTheme(dark ? 'light' : 'dark')}
              aria-label={dark ? t.lightMode : t.darkMode}
              className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              {dark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>
          </div>
        </div>

        <main className="flex-1 flex items-center justify-center p-4 sm:p-6">
          <div className="w-full max-w-4xl grid grid-cols-1 lg:grid-cols-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden">
            <div className="lg:col-span-3 p-8 sm:p-12 flex flex-col justify-between gap-8">
              <div>
                <div className="text-xs font-medium text-teal-700 dark:text-teal-400">
                  {orgEntry ? `${t.saas.dedicatedLink} · /?org=${orgEntry.slug}` : t.saas.annualPlanBadge}
                </div>
                <h1 className="mt-2 text-3xl sm:text-4xl font-bold tracking-tight text-slate-900 dark:text-slate-50 text-balance">
                  {orgEntry ? orgEntry.name : t.authTitle}
                </h1>
                <p className="mt-2 text-sm font-medium text-slate-700 dark:text-slate-300">
                  {t.appSubtitle}
                </p>
                <p className="mt-4 text-sm text-slate-600 dark:text-slate-400 leading-relaxed max-w-lg">
                  {t.authDescription}
                </p>
              </div>

              <div className="space-y-4 pt-6 border-t border-slate-200 dark:border-slate-800">
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-6 gap-y-2.5 text-xs text-slate-600 dark:text-slate-400">
                  <div>01 · {t.nav.risks}</div>
                  <div>02 · {t.nav.fire_safety}</div>
                  <div>03 · {t.nav.incidents}</div>
                  <div>04 · {t.nav.capa}</div>
                  <div>05 · {t.nav.audits}</div>
                  <div>06 · {t.nav.environment}</div>
                </div>
                <div className="flex flex-wrap items-center gap-3 pt-2">
                  <button
                    type="button"
                    onClick={() => {
                      setReqSent(false);
                      setReqError('');
                      setReqOpen(true);
                    }}
                    className={secondaryBtnCls}
                  >
                    {t.saas.requestWorkspace}
                  </button>
                  <PWAInstallButton lang={lang} variant="ghost" />
                </div>
              </div>
            </div>

            <div className="lg:col-span-2 p-8 sm:p-10 bg-slate-50 dark:bg-slate-950/60 border-t lg:border-t-0 lg:border-s border-slate-200 dark:border-slate-800 flex flex-col justify-center gap-5">
              <div className="space-y-1.5">
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  {orgEntry ? orgEntry.name : t.signInWithGoogle}
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                  {t.authVerifyHint}
                </p>
              </div>

              {orgLookupError && (
                <div className="text-xs text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 rounded-lg px-3 py-2 flex items-center justify-between gap-2">
                  <span>{orgLookupError}</span>
                  <button type="button" onClick={handleClearOrgLink} className="underline shrink-0 cursor-pointer">
                    {t.close}
                  </button>
                </div>
              )}

              {authError && (
                <p className="text-xs text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 rounded-lg px-3 py-2">
                  {authError}
                </p>
              )}

              <button type="button" onClick={handleSignIn} className={`${primaryBtnCls} w-full py-2.5`}>
                {t.signInWithGoogle}
              </button>

              {orgEntry ? (
                <button
                  type="button"
                  onClick={handleClearOrgLink}
                  className="text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 underline text-start cursor-pointer"
                >
                  {t.saas.enterOrgCode}
                </button>
              ) : (
                <form onSubmit={handleOpenOrgByCode} className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-2">
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                    {t.saas.enterOrgCode}
                  </label>
                  <div className="flex gap-2">
                    <input
                      value={orgCodeInput}
                      onChange={(e) => setOrgCodeInput(e.target.value)}
                      placeholder={t.saas.orgCodePlaceholder}
                      className={`${inputCls} font-mono-num text-xs`}
                    />
                    <button type="submit" className={secondaryBtnCls}>
                      {t.saas.openOrgLink}
                    </button>
                  </div>
                </form>
              )}

              <div className="text-[11px] text-slate-400 font-mono-num">
                AR · FR · EN · RTL / LTR · PWA
              </div>
            </div>
          </div>
        </main>

        {/* Request Organization Workspace Modal */}
        <Modal open={reqOpen} onClose={() => setReqOpen(false)} title={t.saas.requestTitle} size="lg">
          {reqSent ? (
            <div className="space-y-4 py-2">
              <h3 className="text-base font-semibold text-emerald-700 dark:text-emerald-400">
                {t.saas.requestSentTitle}
              </h3>
              <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                {t.saas.requestSentBody}
              </p>
              <div className="flex justify-end">
                <button type="button" onClick={() => setReqOpen(false)} className={primaryBtnCls}>
                  {t.close}
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmitOrgRequest} className="space-y-4">
              <p className="text-xs text-slate-500 dark:text-slate-400">{t.saas.requestSubtitle}</p>
              {reqError && (
                <div className="text-xs text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 rounded-lg px-3 py-2">
                  {reqError}
                </div>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <Field label={t.saas.orgName} required>
                  <input
                    value={reqForm.orgName}
                    onChange={(e) => {
                      const val = e.target.value;
                      setReqForm((f) => ({ ...f, orgName: val, slugWanted: f.slugWanted || normalizeSlug(val) }));
                    }}
                    className={inputCls}
                    required
                  />
                </Field>
                <Field label={t.saas.slugWanted} required>
                  <input
                    value={reqForm.slugWanted}
                    onChange={(e) => setReqForm({ ...reqForm, slugWanted: normalizeSlug(e.target.value) })}
                    placeholder="acme-hse"
                    className={`${inputCls} font-mono-num`}
                    required
                  />
                </Field>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <Field label={t.saas.contactName} required>
                  <input
                    value={reqForm.contactName}
                    onChange={(e) => setReqForm({ ...reqForm, contactName: e.target.value })}
                    className={inputCls}
                    required
                  />
                </Field>
                <Field label={t.saas.adminEmail} required>
                  <input
                    type="email"
                    value={reqForm.adminEmail}
                    onChange={(e) => setReqForm({ ...reqForm, adminEmail: e.target.value })}
                    className={inputCls}
                    required
                  />
                </Field>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <Field label={t.saas.phone}>
                  <input value={reqForm.phone} onChange={(e) => setReqForm({ ...reqForm, phone: e.target.value })} className={inputCls} />
                </Field>
                <Field label={t.saas.country}>
                  <input value={reqForm.country} onChange={(e) => setReqForm({ ...reqForm, country: e.target.value })} className={inputCls} />
                </Field>
                <Field label={t.saas.expectedSites} required>
                  <input
                    type="number"
                    min={1}
                    max={500}
                    value={reqForm.expectedSites}
                    onChange={(e) => setReqForm({ ...reqForm, expectedSites: Number(e.target.value) })}
                    className={inputCls}
                    required
                  />
                </Field>
              </div>
              <Field label={t.saas.message}>
                <textarea
                  rows={3}
                  value={reqForm.message}
                  onChange={(e) => setReqForm({ ...reqForm, message: e.target.value })}
                  className={inputCls}
                />
              </Field>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setReqOpen(false)} className={secondaryBtnCls}>{t.cancel}</button>
                <button type="submit" disabled={reqSubmitting} className={primaryBtnCls}>
                  {reqSubmitting ? t.saving : t.saas.submitRequest}
                </button>
              </div>
            </form>
          )}
        </Modal>
      </div>
    );
  }

  // Unassigned user gate (signed in without dedicated org link)
  if (!isPlatformOwner && (!profile?.orgId || profile.orgId === 'unassigned')) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 p-6">
        <div className="max-w-md w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-8 space-y-5">
          <div className="flex items-center justify-between">
            <span className="text-lg font-bold text-slate-900 dark:text-slate-50">{t.brand}</span>
            <LangSwitcher />
          </div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-50">{t.saas.unassignedTitle}</h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">{t.saas.unassignedBody}</p>
          <div className="text-xs font-mono-num text-slate-500">{profile?.email || firebaseUser.email}</div>
          <div className="flex flex-wrap gap-2 pt-2">
            <button type="button" onClick={handleSignOut} className={secondaryBtnCls}>
              <LogOut className="w-4 h-4" />
              {t.signOut}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Subscription expired or suspended gate (for tenant members only)
  if (!isPlatformOwner && userOrg && !isSubscriptionActive(userOrg)) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 p-6">
        <div className="max-w-md w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-8 space-y-5">
          <div className="flex items-center justify-between">
            <span className="text-lg font-bold text-slate-900 dark:text-slate-50">{userOrg.name}</span>
            <LangSwitcher />
          </div>
          <h1 className="text-xl font-semibold text-amber-700 dark:text-amber-400">{t.saas.subscriptionBlockedTitle}</h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">{t.saas.subscriptionBlockedBody}</p>
          <div className="text-xs font-mono-num text-slate-500">
            {t.saas.expiresOn}: {userOrg.subscriptionExpiresAt} · {userOrg.subscriptionStatus}
          </div>
          <div className="flex gap-2 pt-2">
            <button type="button" onClick={() => void hydrateUser(firebaseUser, userOrg.id)} className={primaryBtnCls}>
              <RefreshCw className="w-4 h-4" />
              {t.refreshStatus}
            </button>
            <button type="button" onClick={handleSignOut} className={secondaryBtnCls}>
              <LogOut className="w-4 h-4" />
              {t.signOut}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Pending / Suspended User Gate
  if (!isPlatformOwner && !isAdmin && profile && profile.status !== 'active') {
    const isPending = profile.status === 'pending';
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 p-6">
        <div className="max-w-md w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-8 space-y-5">
          <div className="flex items-center justify-between">
            <span className="text-lg font-bold text-slate-900 dark:text-slate-50">{userOrg?.name || t.brand}</span>
            <LangSwitcher />
          </div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-50">
            {isPending ? t.pendingTitle : t.suspendedTitle}
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
            {isPending ? t.pendingBody : t.suspendedBody}
          </p>
          <div className="text-xs font-mono-num text-slate-500">{profile.email}</div>
          <div className="flex gap-2 pt-2">
            <button type="button" onClick={() => void hydrateUser(firebaseUser, userOrg?.id || null)} className={primaryBtnCls}>
              <RefreshCw className="w-4 h-4" />
              {t.refreshStatus}
            </button>
            <button type="button" onClick={handleSignOut} className={secondaryBtnCls}>
              <LogOut className="w-4 h-4" />
              {t.signOut}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const inPlatformMode = isPlatformOwner && !activeOrg;
  const effectiveModule: ModuleId = inPlatformMode
    ? 'platform_console'
    : canAccessModule(role, activeModule, isPlatformOwner)
      ? activeModule === 'platform_console' && activeOrg
        ? 'general_dashboard'
        : activeModule
      : isAdmin
        ? 'general_dashboard'
        : 'site_dashboard';

  const SidebarContent = (
    <div className="flex flex-col h-full bg-white dark:bg-slate-900 border-e border-slate-200 dark:border-slate-800">
      <div className="h-16 px-5 flex items-center justify-between border-b border-slate-200 dark:border-slate-800 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <img src="/icon.svg" alt="QHSE Pro" className="w-6 h-6 rounded-md shrink-0" />
          <span className="text-base font-bold tracking-tight text-slate-900 dark:text-slate-50 truncate">
            {activeOrg?.name || t.brand}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setDrawerOpen(false)}
          className="lg:hidden p-1.5 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100"
          aria-label={t.close}
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {isPlatformOwner && activeOrg && (
        <div className="px-3 pt-3">
          <button
            type="button"
            onClick={handleBackToPlatform}
            className="w-full flex items-center gap-2 px-3 py-2 text-xs font-medium rounded-lg border border-teal-200 dark:border-teal-800 bg-teal-50 dark:bg-teal-950/40 text-teal-800 dark:text-teal-300 hover:bg-teal-100 dark:hover:bg-teal-900/50 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{t.saas.backToPlatform}</span>
          </button>
        </div>
      )}

      <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-5">
        {NAV_GROUPS.map((group) => {
          const visibleItems = group.items.filter((item) => {
            if (inPlatformMode) return item.id === 'platform_console';
            if (item.id === 'platform_console') return isPlatformOwner;
            return canAccessModule(role, item.id, isPlatformOwner);
          });
          if (visibleItems.length === 0) return null;
          return (
            <div key={group.key} className="space-y-1">
              <div className="px-3 pb-1 text-[11px] font-medium text-slate-400 dark:text-slate-500">
                {t.navGroups[group.key]}
              </div>
              {visibleItems.map((item) => {
                const Icon = item.icon;
                const active = effectiveModule === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      if (item.id === 'platform_console') {
                        handleBackToPlatform();
                      } else {
                        setActiveModule(item.id);
                      }
                      setDrawerOpen(false);
                    }}
                    className={`w-full flex items-center gap-3 px-3 py-2 text-sm rounded-lg transition-colors whitespace-nowrap shrink-0 text-start cursor-pointer ${
                      active
                        ? 'bg-teal-50 dark:bg-teal-950/60 text-teal-800 dark:text-teal-300 font-semibold'
                        : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800/70 hover:text-slate-900 dark:hover:text-slate-100'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span className="truncate">{t.nav[item.id]}</span>
                  </button>
                );
              })}
            </div>
          );
        })}
      </nav>

      <div className="p-4 border-t border-slate-200 dark:border-slate-800 space-y-3 shrink-0">
        <div className="min-w-0">
          <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
            {profile?.displayName || firebaseUser.displayName || firebaseUser.email}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
            {isPlatformOwner ? t.saas.rolePlatformOwner : isAdmin ? t.saas.roleOrgAdmin : t.roleSiteManager} · {profile?.email || firebaseUser.email}
          </div>
        </div>
        <button
          type="button"
          onClick={handleSignOut}
          className="w-full inline-flex items-center justify-center gap-2 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
        >
          <LogOut className="w-3.5 h-3.5" />
          {t.signOut}
        </button>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:block w-64 shrink-0 sticky top-0 h-screen no-print">
        {SidebarContent}
      </aside>

      {/* Mobile Drawer */}
      {drawerOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="fixed inset-0 bg-slate-950/60" onClick={() => setDrawerOpen(false)} />
          <div className="relative w-72 max-w-[85vw] h-full z-10">{SidebarContent}</div>
        </div>
      )}

      {/* Main Column */}
      <div className="flex-1 min-w-0 flex flex-col">
        <OfflineIndicator lang={lang} />
        <header className="sticky top-0 z-30 h-16 px-4 sm:px-6 bg-white/95 dark:bg-slate-900/95 backdrop-blur border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4 no-print">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              aria-label="Open menu"
              className="lg:hidden p-2 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="text-sm font-medium text-slate-600 dark:text-slate-400 truncate">
              {activeOrg ? activeOrg.name : t.brand} / <span className="text-slate-900 dark:text-slate-100 font-semibold">{t.nav[effectiveModule]}</span>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
            {!inPlatformMode && bundle.sites.length > 0 && effectiveModule !== 'admin_portal' && (
              <select
                value={selectedSiteId}
                onChange={(e) => setSelectedSiteId(e.target.value)}
                aria-label={t.selectSite}
                className="hidden sm:block px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200 max-w-[200px]"
              >
                {isAdmin && <option value="all">{t.allSites}</option>}
                {bundle.sites.map((s) => (
                  <option key={s.id} value={s.id}>{s.code} · {s.name}</option>
                ))}
              </select>
            )}
            <PWAInstallButton lang={lang} compact />
            <button
              type="button"
              onClick={() => void (inPlatformMode ? refreshPlatform() : refreshData())}
              aria-label={t.refresh}
              className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <RefreshCw className={`w-4 h-4 ${dataLoading ? 'animate-spin' : ''}`} />
            </button>
            <LangSwitcher />
            <button
              type="button"
              onClick={() => setTheme(dark ? 'light' : 'dark')}
              aria-label={dark ? t.lightMode : t.darkMode}
              className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              {dark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-[1440px] w-full mx-auto">
          {dataError && (
            <div className="mb-5 px-4 py-3 rounded-lg border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-sm text-red-800 dark:text-red-300">
              {dataError}
            </div>
          )}

          {effectiveModule === 'platform_console' && isPlatformOwner && (
            <PlatformConsole
              organizations={platformOrgs}
              orgRequests={platformRequests}
              lang={lang}
              onRefresh={refreshPlatform}
              onOpenWorkspace={handleOpenTenantWorkspace}
            />
          )}
          {effectiveModule === 'general_dashboard' && activeOrgId && (
            <GeneralDashboard
              bundle={bundle}
              lang={lang}
              dark={dark}
              seeding={seeding}
              onSeedSample={isAdmin ? handleSeedSample : undefined}
              onDrillSite={(id) => {
                setSelectedSiteId(id);
                setActiveModule('site_dashboard');
              }}
            />
          )}
          {effectiveModule === 'site_dashboard' && activeOrgId && (
            <SiteDashboard bundle={bundle} siteId={selectedSiteId} lang={lang} dark={dark} />
          )}
          {effectiveModule === 'risks' && activeOrgId && (
            <RiskManagement orgId={activeOrgId} bundle={bundle} siteId={selectedSiteId} lang={lang} role={role} profile={profile} onRefresh={() => refreshData()} />
          )}
          {effectiveModule === 'fire_safety' && activeOrgId && (
            <FireSafety orgId={activeOrgId} bundle={bundle} siteId={selectedSiteId} lang={lang} profile={profile} onRefresh={() => refreshData()} />
          )}
          {effectiveModule === 'incidents' && activeOrgId && (
            <IncidentsModule orgId={activeOrgId} bundle={bundle} siteId={selectedSiteId} lang={lang} role={role} profile={profile} onRefresh={() => refreshData()} />
          )}
          {effectiveModule === 'audits' && activeOrgId && (
            <AuditsModule orgId={activeOrgId} bundle={bundle} siteId={selectedSiteId} lang={lang} profile={profile} onRefresh={() => refreshData()} />
          )}
          {effectiveModule === 'capa' && activeOrgId && (
            <CapaModule orgId={activeOrgId} bundle={bundle} siteId={selectedSiteId} lang={lang} role={role} profile={profile} onRefresh={() => refreshData()} />
          )}
          {effectiveModule === 'emergency' && activeOrgId && (
            <EmergencyModule orgId={activeOrgId} bundle={bundle} siteId={selectedSiteId} lang={lang} profile={profile} onRefresh={() => refreshData()} />
          )}
          {effectiveModule === 'quality' && activeOrgId && (
            <QualityModule orgId={activeOrgId} bundle={bundle} siteId={selectedSiteId} lang={lang} role={role} profile={profile} onRefresh={() => refreshData()} />
          )}
          {effectiveModule === 'environment' && activeOrgId && (
            <EnvironmentModule orgId={activeOrgId} bundle={bundle} siteId={selectedSiteId} lang={lang} dark={dark} onRefresh={() => refreshData()} />
          )}
          {effectiveModule === 'reports' && activeOrgId && (
            <ReportsModule bundle={bundle} siteId={selectedSiteId} lang={lang} />
          )}
          {effectiveModule === 'admin_portal' && activeOrgId && (
            <AdminPortal orgId={activeOrgId} organization={activeOrg || userOrg} bundle={bundle} lang={lang} profile={profile} onRefresh={() => refreshData()} />
          )}
        </main>
      </div>
    </div>
  );
}
