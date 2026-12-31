import { useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import { doc, onSnapshot } from 'firebase/firestore';
import {
  Activity,
  AlertTriangle,
  Bell,
  Building2,
  Check,
  ClipboardCheck,
  Copy,
  FileBarChart2,
  Flame,
  KeyRound,
  LayoutDashboard,
  Leaf,
  Lock,
  LogOut,
  Menu,
  MessageSquareHeart,
  Moon,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Siren,
  Star,
  Sun,
  TrendingUp,
  Users,
  X,
} from 'lucide-react';
import { auth, db, googleProvider, isQuotaError, testConnection } from './lib/firebase';
import { broadcastAuthEvent, subscribeAuthEvents } from './lib/authSync';
import {
  buildOrgLink,
  createSelfServiceOrganization,
  ensureUserProfile,
  getOrgDirectoryEntry,
  loadActivePlatformPolls,
  loadPlatformData,
  loadPlatformUpdates,
  loadQhseBundle,
  normalizeSlug,
  redeemSubscriptionVoucher,
  seedSampleOperationalData,
  submitAnonymousPollResponse,
} from './lib/firestoreService';
import { getTranslations } from './lib/i18n';
import {
  getLocalizedPollOptions,
  getLocalizedPollQuestion,
  useAutoTranslatedPolls,
} from './lib/pollLocalization';
import { canAccessModule, getDaysUntilExpiry, isExpiringSoon, isSubscriptionActive } from './lib/rbac';
import type {
  Lang,
  ModuleId,
  Organization,
  OrgDirectoryEntry,
  PlatformPoll,
  PlatformPollResponse,
  PlatformUpdate,
  QhseDataBundle,
  SubscriptionVoucher,
  TenantMetric,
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

function isOwnerPortalUrl(): boolean {
  if (typeof window === 'undefined') return false;
  const path = window.location.pathname.toLowerCase();
  if (path === '/owner' || path === '/owner/' || path === '/platform-owner' || path === '/platform-owner/') {
    return true;
  }
  const params = new URLSearchParams(window.location.search);
  return params.get('portal') === 'owner';
}

function getInitialOrgSlugFromUrl(): string {
  if (typeof window === 'undefined' || isOwnerPortalUrl()) return '';
  const params = new URLSearchParams(window.location.search);
  return normalizeSlug(params.get('org') || '');
}

function detectInitialLang(): Lang {
  if (typeof window === 'undefined') return 'en';
  try {
    const saved = localStorage.getItem('qhse_lang');
    if (saved === 'ar' || saved === 'fr' || saved === 'en') return saved;
  } catch {
    // ignore storage access issues
  }
  const candidates =
    Array.isArray(window.navigator.languages) && window.navigator.languages.length > 0
      ? window.navigator.languages
      : window.navigator.language
        ? [window.navigator.language]
        : [];
  for (const tag of candidates) {
    const lower = (tag || '').toLowerCase();
    if (lower.startsWith('ar')) return 'ar';
    if (lower.startsWith('fr')) return 'fr';
    if (lower.startsWith('en')) return 'en';
  }
  return 'en';
}

export default function App() {
  const [lang, setLang] = useState<Lang>(() => detectInitialLang());
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem('qhse_theme');
    return saved === 'dark' ? 'dark' : 'light';
  });

  // Standalone Platform Owner portal mode (/owner or ?portal=owner)
  const [isOwnerRoute, setIsOwnerRoute] = useState<boolean>(() => isOwnerPortalUrl());

  // Dedicated org link context (/?org=<slug>) — never active on owner route
  const [urlSlug, setUrlSlug] = useState<string>(() => getInitialOrgSlugFromUrl());
  const [orgEntry, setOrgEntry] = useState<OrgDirectoryEntry | null>(null);
  const [orgLookupDone, setOrgLookupDone] = useState(false);
  const [orgLookupError, setOrgLookupError] = useState('');
  const [orgCodeInput, setOrgCodeInput] = useState('');

  // Self-service onboarding form (after Google sign-in for new org directors)
  const [onboardForm, setOnboardForm] = useState({
    name: '',
    country: '',
    phone: '',
    expectedSites: 5,
    acceptedTerms: false,
  });
  const [onboardBusy, setOnboardBusy] = useState(false);
  const [onboardError, setOnboardError] = useState('');

  // Lock-screen voucher redemption state
  const [lockVoucher, setLockVoucher] = useState('');
  const [lockBusy, setLockBusy] = useState(false);
  const [lockError, setLockError] = useState('');

  // Newly generated / rotated secret credentials modal
  const [newCreds, setNewCreds] = useState<{
    title: string;
    slug: string;
    accessCode?: string;
    expiresAt?: string;
  } | null>(null);
  const [credsCopied, setCredsCopied] = useState<'link' | 'code' | ''>('');

  // Platform Updates & Anonymous Opinion Polls broadcast feed modal
  const [platformUpdates, setPlatformUpdates] = useState<PlatformUpdate[]>([]);
  const [platformPolls, setPlatformPolls] = useState<PlatformPoll[]>([]);
  const {
    localizedPolls,
    translatingIds: translatingPollIds,
    translationError: pollTranslationError,
  } = useAutoTranslatedPolls(platformPolls, lang);
  const [platformPollResponses, setPlatformPollResponses] = useState<PlatformPollResponse[]>([]);
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [lastSeenUpdateId, setLastSeenUpdateId] = useState<string>(() => {
    try {
      return localStorage.getItem('qhse_last_update_id') || '';
    } catch {
      return '';
    }
  });
  const [votedPollIds, setVotedPollIds] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem('qhse_voted_polls');
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch {
      return [];
    }
  });
  const [pollDrafts, setPollDrafts] = useState<
    Record<string, { optionIndex: number; rating: number; comment: string }>
  >({});
  const [pollSubmittingId, setPollSubmittingId] = useState('');
  const [pollNotice, setPollNotice] = useState('');

  const [authReady, setAuthReady] = useState(false);
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [isPlatformOwner, setIsPlatformOwner] = useState(false);
  const [userOrg, setUserOrg] = useState<Organization | null>(null);
  const [activeOrg, setActiveOrg] = useState<Organization | null>(null);
  const [authError, setAuthError] = useState('');

  // Platform Owner zero-knowledge state (NO org names, emails, or links!)
  const [platformMetrics, setPlatformMetrics] = useState<TenantMetric[]>([]);
  const [platformVouchers, setPlatformVouchers] = useState<SubscriptionVoucher[]>([]);

  const [bundle, setBundle] = useState<QhseDataBundle>(EMPTY_BUNDLE);
  const [dataLoading, setDataLoading] = useState(false);
  const [dataError, setDataError] = useState('');
  const [seeding, setSeeding] = useState(false);

  const [activeModule, setActiveModule] = useState<ModuleId>('general_dashboard');
  const [selectedSiteId, setSelectedSiteId] = useState<string>('all');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const isSigningOutRef = useRef(false);

  const t = getTranslations(lang);
  const role: UserRole = isAdmin ? 'admin' : 'site_manager';
  const dark = theme === 'dark';
  const activeOrgId = activeOrg?.id || (profile?.orgId && profile.orgId !== 'platform' && profile.orgId !== 'unassigned' ? profile.orgId : '');

  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';

    const seoByLang: Record<Lang, { title: string; description: string; locale: string }> = {
      ar: {
        title: 'QHSE Pro — منصة إدارة الجودة والسلامة والبيئة',
        description:
          'منصة سحابية متكاملة لإدارة الجودة والصحة والسلامة والبيئة عبر جميع مواقع مؤسستك بخصوصية تامة. ابدأ تجربتك المجانية لمدة 120 يوماً الآن.',
        locale: 'ar_AR',
      },
      fr: {
        title: 'QHSE Pro — Plateforme Qualité, Hygiène, Sécurité et Environnement',
        description:
          'Plateforme cloud multi-sites pour gérer la qualité, la santé, la sécurité et l’environnement en toute confidentialité. Essai gratuit de 120 jours.',
        locale: 'fr_FR',
      },
      en: {
        title: 'QHSE Pro — Quality, Health, Safety & Environment Platform',
        description:
          'Multi-site cloud platform for quality, health, safety, and environmental management with zero-knowledge privacy. Start your 120-day free trial.',
        locale: 'en_US',
      },
    };

    const meta = seoByLang[lang];
    document.title = isOwnerRoute ? 'QHSE Pro' : meta.title;

    const setMeta = (attr: 'name' | 'property', key: string, content: string) => {
      const el = document.querySelector(`meta[${attr}="${key}"]`);
      if (el) el.setAttribute('content', content);
    };

    setMeta('name', 'robots', isOwnerRoute ? 'noindex, nofollow' : 'index, follow');
    setMeta('name', 'description', meta.description);
    setMeta('property', 'og:title', meta.title);
    setMeta('property', 'og:description', meta.description);
    setMeta('property', 'og:locale', meta.locale);
    setMeta('name', 'twitter:title', meta.title);
    setMeta('name', 'twitter:description', meta.description);

    if (typeof window !== 'undefined' && !isOwnerRoute) {
      const canonicalUrl = `${window.location.origin}${window.location.pathname}`;
      const ogImageUrl = `${window.location.origin}/og-image.jpg`;
      setMeta('property', 'og:url', canonicalUrl);
      setMeta('property', 'og:image', ogImageUrl);
      setMeta('property', 'og:image:secure_url', ogImageUrl);
      setMeta('name', 'twitter:image', ogImageUrl);
      const canonical = document.querySelector('link[rel="canonical"]');
      if (canonical) canonical.setAttribute('href', canonicalUrl);
    }
  }, [lang, isOwnerRoute]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    localStorage.setItem('qhse_theme', theme);
  }, [dark, theme]);

  useEffect(() => {
    testConnection();
  }, []);

  // Resolve ?org=<slug> directory entry (skipped completely on independent owner portal)
  useEffect(() => {
    let active = true;
    const resolve = async () => {
      if (isOwnerRoute || !urlSlug) {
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
  }, [isOwnerRoute, urlSlug, t.saas.orgNotFound]);

  const refreshPlatform = useCallback(async () => {
    setDataLoading(true);
    setDataError('');
    try {
      const data = await loadPlatformData();
      setPlatformMetrics(data.metrics);
      setPlatformVouchers(data.vouchers);
      setPlatformUpdates(data.updates);
      setPlatformPolls(data.polls);
      setPlatformPollResponses(data.pollResponses);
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
        setPlatformMetrics([]);
        setPlatformVouchers([]);
        setPlatformUpdates([]);
        setPlatformPolls([]);
        setPlatformPollResponses([]);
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
          setOrgEntry(null);
          setUrlSlug('');
          setIsOwnerRoute(true);
          if (typeof window !== 'undefined') {
            const p = window.location.pathname.toLowerCase();
            if (p === '/owner' || p === '/owner/' || p === '/platform-owner' || p === '/platform-owner/') {
              if (window.location.search) {
                window.history.replaceState({}, '', window.location.pathname);
              }
            } else {
              window.history.replaceState({}, '', '/?portal=owner');
            }
          }
          setActiveModule('platform_console');
          await refreshPlatform();
        } else if (!isOwnerRoute) {
          void loadPlatformUpdates().then(setPlatformUpdates);
          void loadActivePlatformPolls().then(setPlatformPolls);
          if (res.organization) {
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
        }
      } catch (err) {
        setAuthError(err instanceof Error ? err.message : String(err));
      } finally {
        setAuthReady(true);
      }
    },
    [refreshData, refreshPlatform, isOwnerRoute]
  );

  useEffect(() => {
    if (!orgLookupDone) return;
    const unsub = onAuthStateChanged(auth, (user) => {
      setFirebaseUser(user);
      if (user) setAuthError('');
      void hydrateUser(user, orgEntry?.orgId || null);
    });
    return unsub;
  }, [orgLookupDone]); // eslint-disable-line react-hooks/exhaustive-deps

  const forceSignOut = useCallback(async (reasonText: string, broadcast = true) => {
    if (isSigningOutRef.current) return;
    isSigningOutRef.current = true;
    try {
      if (broadcast) {
        broadcastAuthEvent('FORCE_SIGN_OUT', reasonText);
      }
      if (auth.currentUser) {
        await signOut(auth);
      }
      setAuthError(reasonText);
    } finally {
      isSigningOutRef.current = false;
    }
  }, []);

  // Synchronize manual or forced sign-out across open tabs
  useEffect(() => {
    return subscribeAuthEvents((reason) => {
      if (auth.currentUser) {
        void forceSignOut(reason, false);
      }
    });
  }, [forceSignOut]);

  // Real-time session revocation watcher on the signed-in user's profile
  useEffect(() => {
    if (!firebaseUser || !profile || profile.id !== firebaseUser.uid || isPlatformOwner) {
      return;
    }
    const currentRole = profile.role;
    const currentOrgId = profile.orgId;
    const userRef = doc(db, 'users', firebaseUser.uid);

    return onSnapshot(
      userRef,
      (snap) => {
        if (!snap.exists()) {
          const msg =
            lang === 'ar'
              ? 'انتهت صلاحية الجلسة أو تم حذف الحساب.'
              : lang === 'fr'
                ? 'Votre session a expiré ou votre compte a été supprimé.'
                : 'Your session expired or your account was removed.';
          void forceSignOut(msg, true);
          return;
        }
        const data = snap.data() as Partial<UserProfile>;
        if (data.status === 'suspended') {
          const msg =
            lang === 'ar'
              ? 'تم تعليق صلاحية هذا الحساب من الإدارة. تم تسجيل خروجك تلقائياً.'
              : lang === 'fr'
                ? 'Ce compte a été suspendu par l’administration. Déconnexion automatique.'
                : 'This account was suspended by an administrator. You were signed out.';
          void forceSignOut(msg, true);
          return;
        }
        if (
          currentOrgId !== 'unassigned' &&
          ((data.role && data.role !== currentRole) || (data.orgId && data.orgId !== currentOrgId))
        ) {
          const msg =
            lang === 'ar'
              ? 'تم تحديث صلاحيات الحساب. يرجى تسجيل الدخول مجدداً.'
              : lang === 'fr'
                ? 'Vos autorisations ont été modifiées. Veuillez vous reconnecter.'
                : 'Your account permissions were updated. Please sign in again.';
          void forceSignOut(msg, true);
        }
      },
      () => {
        // Ignore transient offline/permission snapshot errors; Firestore rules remain authoritative
      }
    );
  }, [firebaseUser, profile, isPlatformOwner, lang, forceSignOut]);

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

  const handleOrgUpdated = (updated: Organization) => {
    setUserOrg(updated);
    setActiveOrg(updated);
    const nextUrl = `${window.location.pathname}?org=${encodeURIComponent(updated.slug)}`;
    window.history.replaceState({}, '', nextUrl);
    setUrlSlug(updated.slug);
  };

  const handleSelfServiceCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onboardForm.name.trim() || !onboardForm.acceptedTerms) return;
    setOnboardBusy(true);
    setOnboardError('');
    try {
      const res = await createSelfServiceOrganization(
        {
          name: onboardForm.name,
          country: onboardForm.country,
          phone: onboardForm.phone,
          expectedSites: onboardForm.expectedSites,
        },
        profile
      );
      setProfile(res.profile);
      setIsAdmin(true);
      setUserOrg(res.organization);
      setActiveOrg(res.organization);
      setActiveModule('general_dashboard');
      const nextUrl = `${window.location.pathname}?org=${encodeURIComponent(res.organization.slug)}`;
      window.history.replaceState({}, '', nextUrl);
      setUrlSlug(res.organization.slug);
      setNewCreds({
        title: t.saas.secretCredentialsTitle,
        slug: res.organization.slug,
        accessCode: res.organization.accessCode,
        expiresAt: res.organization.subscriptionExpiresAt,
      });
      await refreshData(res.organization.id, true, []);
    } catch (err) {
      const code = err instanceof Error ? err.message : String(err);
      if (code === 'EMAIL_NOT_VERIFIED') {
        setOnboardError(lang === 'ar' ? 'يجب تأكيد البريد الإلكتروني للمتابعة.' : 'Email verification is required.');
      } else if (code.includes('RATE_LIMITED') || code.includes('429')) {
        setOnboardError(lang === 'ar' ? 'تم تجاوز حد الطلبات. يرجى المحاولة بعد قليل.' : 'Rate limit exceeded. Please wait a moment.');
      } else {
        setOnboardError(code);
      }
    } finally {
      setOnboardBusy(false);
    }
  };

  const handleLockRedeem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userOrg || !lockVoucher.trim()) return;
    setLockBusy(true);
    setLockError('');
    try {
      const res = await redeemSubscriptionVoucher(userOrg, lockVoucher);
      const updated: Organization = {
        ...userOrg,
        slug: res.newSlug,
        accessCode: res.newAccessCode,
        subscriptionExpiresAt: res.newExpiry,
        plan: res.plan,
        maxSites: res.maxSites,
        annualPriceUsd: res.annualPriceUsd,
        subscriptionStatus: 'active',
        metricId: res.metricId,
      };
      setLockVoucher('');
      handleOrgUpdated(updated);
      setNewCreds({
        title: t.saas.voucherSuccessTitle,
        slug: res.newSlug,
        accessCode: res.newAccessCode,
        expiresAt: res.newExpiry,
      });
      await refreshData(updated.id, true, []);
    } catch (err) {
      const code = err instanceof Error ? err.message : String(err);
      if (code === 'VOUCHER_NOT_FOUND') setLockError(t.saas.voucherNotFound);
      else if (code === 'VOUCHER_ALREADY_USED') setLockError(t.saas.voucherAlreadyUsed);
      else if (code === 'INVALID_VOUCHER') setLockError(t.saas.voucherInvalid);
      else if (code === 'EMAIL_NOT_VERIFIED') setLockError(lang === 'ar' ? 'يجب تأكيد البريد الإلكتروني للمتابعة.' : 'Email verification is required.');
      else if (code.includes('RATE_LIMITED') || code.includes('429')) setLockError(lang === 'ar' ? 'تم تجاوز حد المحاولات. يرجى الانتظار قليلاً.' : 'Rate limit exceeded. Please wait a moment.');
      else setLockError(code);
    } finally {
      setLockBusy(false);
    }
  };

  const handleOpenUpdates = () => {
    setUpdatesOpen(true);
    if (platformUpdates.length > 0) {
      const latestId = platformUpdates[0].id;
      setLastSeenUpdateId(latestId);
      try {
        localStorage.setItem('qhse_last_update_id', latestId);
      } catch {
        // ignore storage errors
      }
    }
  };

  const copyNewCred = async (field: 'link' | 'code', val: string) => {
    try {
      await navigator.clipboard.writeText(val);
      setCredsCopied(field);
      setTimeout(() => setCredsCopied(''), 2000);
    } catch {
      // ignore
    }
  };

  const handleVotePoll = async (poll: PlatformPoll) => {
    const draft = pollDrafts[poll.id];
    if (!draft || typeof draft.optionIndex !== 'number') return;
    setPollSubmittingId(poll.id);
    setPollNotice('');
    try {
      await submitAnonymousPollResponse({
        pollId: poll.id,
        optionIndex: draft.optionIndex,
        rating: poll.allowRating && draft.rating > 0 ? draft.rating : undefined,
        comment: poll.allowComment ? draft.comment : undefined,
      });
      const next = Array.from(new Set([...votedPollIds, poll.id]));
      setVotedPollIds(next);
      try {
        localStorage.setItem('qhse_voted_polls', JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      setPollNotice(
        lang === 'ar'
          ? 'تم إرسال رأيك بشكل مجهول تماماً. شكراً لمساهمتك!'
          : lang === 'fr'
            ? 'Merci ! Votre avis a été envoyé de façon totalement anonyme.'
            : 'Thank you! Your response was submitted completely anonymously.'
      );
    } catch (err) {
      setPollNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setPollSubmittingId('');
    }
  };

  const unvotedPollsCount = platformPolls.filter(
    (p) => p.active && !votedPollIds.includes(p.id)
  ).length;

  const unreadUpdatesCount =
    (platformUpdates.length > 0 && platformUpdates[0].id !== lastSeenUpdateId
      ? platformUpdates.findIndex((u) => u.id === lastSeenUpdateId) === -1
        ? platformUpdates.length
        : platformUpdates.findIndex((u) => u.id === lastSeenUpdateId)
      : 0) + unvotedPollsCount;

  const handleSignIn = async () => {
    setAuthError('');
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Sign-in failed');
    }
  };

  const handleSignOut = async () => {
    const reason =
      lang === 'ar'
        ? 'تم تسجيل الخروج من تبويب آخر.'
        : lang === 'fr'
          ? 'Vous avez été déconnecté depuis un autre onglet.'
          : 'Signed out from another tab.';
    await forceSignOut(reason, false);
    broadcastAuthEvent('MANUAL_SIGN_OUT', reason);
    setAuthError('');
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

  const handleSelectLang = (code: Lang) => {
    setLang(code);
    try {
      localStorage.setItem('qhse_lang', code);
    } catch {
      // ignore storage access issues
    }
  };

  const LangSwitcher = () => (
    <div className="inline-flex items-center p-0.5 bg-slate-100 dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700">
      {(['ar', 'fr', 'en'] as Lang[]).map((code) => (
        <button
          key={code}
          type="button"
          onClick={() => handleSelectLang(code)}
          className={`px-2 py-1 text-xs font-medium rounded-md whitespace-nowrap shrink-0 cursor-pointer ${
            lang === code
              ? 'bg-white dark:bg-slate-900 text-teal-700 dark:text-teal-400 border border-slate-200 dark:border-slate-700'
              : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
          }`}
        >
          {code.toUpperCase()}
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

  // Independent Platform Owner Portal — Signed-Out Screen (no install button, no org links)
  if (!firebaseUser && isOwnerRoute) {
    return (
      <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
        <header className="flex items-center justify-between gap-3 px-4 sm:px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
          <div className="flex items-center gap-2.5 min-w-0">
            <Lock className="w-5 h-5 text-teal-700 dark:text-teal-400 shrink-0" />
            <span className="text-base font-bold tracking-tight text-slate-900 dark:text-slate-50 truncate">
              {t.saas.ownerPortalTitle}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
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

        <main className="flex-1 flex items-center justify-center p-4 sm:p-6">
          <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-6 space-y-6">
            <div className="space-y-2">
              <div className="w-10 h-10 rounded-lg bg-teal-50 dark:bg-teal-950/60 border border-teal-200 dark:border-teal-900 flex items-center justify-center text-teal-700 dark:text-teal-400">
                <Lock className="w-5 h-5" />
              </div>
              <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-slate-50">
                {t.saas.ownerPortalTitle}
              </h1>
              <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                {t.saas.ownerPortalSubtitle}
              </p>
            </div>

            {authError && (
              <p className="text-xs text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 rounded-lg px-3 py-2">
                {authError}
              </p>
            )}

            <button type="button" onClick={handleSignIn} className={`${primaryBtnCls} w-full py-2.5`}>
              {t.signInWithGoogle}
            </button>

            <div className="pt-4 border-t border-slate-200 dark:border-slate-800 text-xs text-slate-500 leading-relaxed">
              {t.saas.confidentialOwnerNote}
            </div>
          </div>
        </main>
      </div>
    );
  }

  // Signed-out Screen (Tenant SaaS Landing OR Branded Org Portal /?org=<slug>)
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
          <div className="w-full max-w-4xl grid grid-cols-1 lg:grid-cols-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
            <div className="lg:col-span-3 p-6 flex flex-col justify-between gap-6">
              <div>
                <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-slate-50 text-balance leading-snug">
                  {orgEntry ? orgEntry.name : t.authTitle}
                </h1>
                <p className="mt-4 text-sm text-slate-600 dark:text-slate-400 leading-relaxed max-w-lg">
                  {t.authDescription}
                </p>
              </div>

              <div className="space-y-4 pt-6 border-t border-slate-200 dark:border-slate-800">
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-6 gap-y-2 text-xs text-slate-600 dark:text-slate-400">
                  <div>01 · {t.nav.risks}</div>
                  <div>02 · {t.nav.fire_safety}</div>
                  <div>03 · {t.nav.incidents}</div>
                  <div>04 · {t.nav.capa}</div>
                  <div>05 · {t.nav.audits}</div>
                  <div>06 · {t.nav.environment}</div>
                </div>
                <div className="flex flex-wrap items-center gap-4 pt-2">
                  <span className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400">
                    <Lock className="w-3.5 h-3.5 text-teal-700 dark:text-teal-400" />
                    {t.saas.confidentialBadge}
                  </span>
                  <PWAInstallButton lang={lang} variant="ghost" />
                </div>
              </div>
            </div>

            <div className="lg:col-span-2 p-6 bg-slate-50 dark:bg-slate-950 border-t lg:border-t-0 lg:border-s border-slate-200 dark:border-slate-800 flex flex-col justify-center gap-4">
              {orgEntry ? (
                <>
                  <div className="space-y-1.5">
                    <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                      {orgEntry.name}
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                      {lang === 'ar'
                        ? 'سجّل الدخول بحساب Google المرتبط بدعوة مؤسستك للوصول إلى مساحتك الخاصة.'
                        : lang === 'fr'
                          ? 'Connectez-vous avec le compte Google associé à l’invitation de votre organisation.'
                          : 'Sign in with the Google account linked to your organization invitation.'}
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

                  <button
                    type="button"
                    onClick={handleClearOrgLink}
                    className="text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 underline text-start cursor-pointer"
                  >
                    {t.saas.enterOrgCode}
                  </button>
                </>
              ) : (
                <>
                  <div className="space-y-1.5">
                    <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                      {lang === 'ar'
                        ? 'ابدأ تجربتك المجانية لمدة 120 يوماً'
                        : lang === 'fr'
                          ? 'Démarrez votre essai gratuit de 120 jours'
                          : 'Start your 120-day free trial'}
                    </h2>
                    <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                      {lang === 'ar'
                        ? 'أنشئ مساحة معزولة وسرية لمؤسستك في ثوانٍ باستخدام حساب Google — بدون كلمة سر أو بطاقة بنكية.'
                        : lang === 'fr'
                          ? 'Créez un espace isolé et confidentiel en quelques secondes via Google — sans mot de passe ni carte bancaire.'
                          : 'Create an isolated, private workspace in seconds with Google — no password or credit card required.'}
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

                  <div className="space-y-3">
                    <button type="button" onClick={handleSignIn} className={`${primaryBtnCls} w-full py-2.5 text-sm font-semibold`}>
                      {lang === 'ar'
                        ? 'إنشاء حساب ومساحة مجانية'
                        : lang === 'fr'
                          ? 'Créer un compte gratuit'
                          : 'Create Free Account & Workspace'}
                    </button>

                    <div className="flex items-center justify-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                      <span>
                        {lang === 'ar'
                          ? 'لديك حساب بالفعل؟'
                          : lang === 'fr'
                            ? 'Déjà inscrit ?'
                            : 'Already have an account?'}
                      </span>
                      <button
                        type="button"
                        onClick={handleSignIn}
                        className="font-semibold text-teal-700 dark:text-teal-400 hover:underline cursor-pointer"
                      >
                        {lang === 'ar'
                          ? 'تسجيل الدخول'
                          : lang === 'fr'
                            ? 'Se connecter'
                            : 'Sign in'}
                      </button>
                    </div>
                  </div>

                  <div className="flex items-start gap-2 pt-3 border-t border-slate-200 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                    <Check className="w-3.5 h-3.5 shrink-0 mt-0.5 text-teal-700 dark:text-teal-400" />
                    <span>
                      {lang === 'ar'
                        ? 'خصوصية تامة وعزل كامل لبيانات مؤسستك — لا يطّلع عليها أي طرف آخر.'
                        : lang === 'fr'
                          ? 'Confidentialité totale et isolation complète des données de chaque organisation.'
                          : 'Complete privacy and strict data isolation for every organization.'}
                    </span>
                  </div>

                  <details className="pt-3 border-t border-slate-200 dark:border-slate-800 group">
                    <summary className="text-xs font-medium text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 cursor-pointer list-none flex items-center justify-between gap-2">
                      <span>
                        {lang === 'ar'
                          ? 'مدعوّ من مؤسستك؟ الدخول برمز المؤسسة'
                          : lang === 'fr'
                            ? 'Invité par votre organisation ? Entrer le code'
                            : 'Invited by your organization? Enter code'}
                      </span>
                      <KeyRound className="w-3.5 h-3.5 shrink-0 text-slate-400" />
                    </summary>
                    <form onSubmit={handleOpenOrgByCode} className="pt-3 flex gap-2">
                      <input
                        value={orgCodeInput}
                        onChange={(e) => setOrgCodeInput(e.target.value)}
                        placeholder={t.saas.orgCodePlaceholder}
                        className={`${inputCls} font-mono-num text-xs`}
                      />
                      <button type="submit" className={secondaryBtnCls}>
                        {t.saas.openOrgLink}
                      </button>
                    </form>
                  </details>
                </>
              )}
            </div>
          </div>
        </main>

      </div>
    );
  }

  // Strict Access Denied Gate for Independent Platform Owner Portal
  if (isOwnerRoute && !isPlatformOwner) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 p-6 text-slate-900 dark:text-slate-100">
        <div className="max-w-md w-full bg-white dark:bg-slate-900 border border-red-200 dark:border-red-900/70 rounded-lg p-6 space-y-6">
          <div className="flex items-center justify-between">
            <div className="inline-flex items-center gap-2 text-red-700 dark:text-red-400 font-semibold text-sm">
              <ShieldAlert className="w-5 h-5" />
              <span>{t.saas.ownerAccessDeniedTitle}</span>
            </div>
            <LangSwitcher />
          </div>
          <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
            {t.saas.ownerAccessDeniedBody}
          </p>
          <div className="text-xs font-mono-num text-slate-500">
            {profile?.email || firebaseUser.email}
          </div>
          <div className="pt-2">
            <button type="button" onClick={handleSignOut} className={secondaryBtnCls}>
              <LogOut className="w-4 h-4" />
              {t.signOut}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Independent Standalone Shell for Verified Platform Owner (NO sidebar, NO install button, NO org links)
  if (isPlatformOwner) {
    return (
      <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
        <header className="sticky top-0 z-30 h-16 px-4 sm:px-6 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <Lock className="w-5 h-5 text-teal-700 dark:text-teal-400 shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-bold text-slate-900 dark:text-slate-50 truncate">
                {t.saas.ownerPortalTitle}
              </div>
              <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
                {t.saas.rolePlatformOwner} · {profile?.email || firebaseUser.email}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void refreshPlatform()}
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
            <button
              type="button"
              onClick={handleSignOut}
              className={`${secondaryBtnCls} px-3 py-1.5`}
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{t.signOut}</span>
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-[1280px] w-full mx-auto">
          {dataError && (
            <div className="mb-5 px-4 py-3 rounded-lg border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-sm text-red-800 dark:text-red-300">
              {dataError}
            </div>
          )}
          <PlatformConsole
            metrics={platformMetrics}
            vouchers={platformVouchers}
            updates={platformUpdates}
            polls={platformPolls}
            pollResponses={platformPollResponses}
            lang={lang}
            dark={dark}
            onRefresh={refreshPlatform}
          />
        </main>
      </div>
    );
  }

  // Self-Service Onboarding with Mandatory Terms & Privacy Policy (new Gmail accounts)
  if (!isPlatformOwner && (!profile?.orgId || profile.orgId === 'unassigned')) {
    return (
      <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
        <OfflineIndicator lang={lang} />
        <header className="flex items-center justify-between gap-3 px-4 sm:px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
          <div className="flex items-center gap-2.5">
            <img src="/icon.svg" alt="QHSE Pro" className="w-7 h-7 rounded-lg" />
            <span className="text-lg font-bold tracking-tight">{t.brand}</span>
          </div>
          <div className="flex items-center gap-2">
            <LangSwitcher />
            <button type="button" onClick={handleSignOut} className={secondaryBtnCls}>
              <LogOut className="w-3.5 h-3.5" />
              {t.signOut}
            </button>
          </div>
        </header>

        <main className="flex-1 flex items-center justify-center p-4 sm:p-6">
          <form
            onSubmit={handleSelfServiceCreate}
            className="w-full max-w-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-6 space-y-6"
          >
            <div className="space-y-2">
              <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-50">
                {t.saas.onboardingTitle}
              </h1>
              <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                {t.saas.onboardingSubtitle}
              </p>
              <div className="text-xs font-mono-num text-slate-500 pt-1">
                {profile?.email || firebaseUser.email}
              </div>
            </div>

            {onboardError && (
              <div className="text-xs text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 rounded-lg px-3 py-2">
                {onboardError}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field label={t.saas.orgName} required>
                <input
                  value={onboardForm.name}
                  onChange={(e) => setOnboardForm({ ...onboardForm, name: e.target.value })}
                  className={inputCls}
                  required
                />
              </Field>
              <Field label={t.saas.country}>
                <input
                  value={onboardForm.country}
                  onChange={(e) => setOnboardForm({ ...onboardForm, country: e.target.value })}
                  className={inputCls}
                />
              </Field>
              <Field label={t.saas.phone}>
                <input
                  value={onboardForm.phone}
                  onChange={(e) => setOnboardForm({ ...onboardForm, phone: e.target.value })}
                  className={inputCls}
                />
              </Field>
              <Field label={t.saas.expectedSites}>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={onboardForm.expectedSites}
                  onChange={(e) => setOnboardForm({ ...onboardForm, expectedSites: Number(e.target.value) })}
                  className={inputCls}
                />
              </Field>
            </div>

            {/* Terms of Use & Privacy Policy */}
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 p-4 space-y-2">
              <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                {t.saas.termsTitle}
              </div>
              <div className="space-y-1.5 text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                <p>{t.saas.termsP1}</p>
                <p>{t.saas.termsP2}</p>
                <p>{t.saas.termsP3}</p>
                <p>{t.saas.termsP4}</p>
              </div>
            </div>

            <label className="flex items-start gap-2.5 text-xs sm:text-sm text-slate-700 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={onboardForm.acceptedTerms}
                onChange={(e) => setOnboardForm({ ...onboardForm, acceptedTerms: e.target.checked })}
                className="w-4 h-4 mt-0.5 accent-teal-700 shrink-0"
                required
              />
              <span>{t.saas.termsAcceptLabel}</span>
            </label>

            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-2">
              <p className="text-xs text-slate-500 max-w-sm leading-relaxed">
                {t.saas.emailDeliveryNote}
              </p>
              <button
                type="submit"
                disabled={onboardBusy || !onboardForm.acceptedTerms || !onboardForm.name.trim()}
                className={`${primaryBtnCls} py-2.5 px-5`}
              >
                <Lock className="w-4 h-4" />
                {onboardBusy ? t.saving : t.saas.createWorkspaceBtn}
              </button>
            </div>
          </form>
        </main>
      </div>
    );
  }

  // Automatic Expiry / Suspended Gate (with direct anonymous voucher renewal + link rotation for org admin)
  if (!isPlatformOwner && userOrg && !isSubscriptionActive(userOrg)) {
    const canRedeemHere = isAdmin || userOrg.adminEmail.toLowerCase() === (firebaseUser.email || '').toLowerCase();
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 p-6">
        <div className="max-w-lg w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-6 space-y-6">
          <div className="flex items-center justify-between">
            <span className="text-lg font-bold text-slate-900 dark:text-slate-50">{userOrg.name}</span>
            <LangSwitcher />
          </div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-50">{t.saas.subscriptionBlockedTitle}</h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">{t.saas.subscriptionBlockedBody}</p>
          <div className="text-xs font-mono-num text-slate-500">
            {t.saas.expiresOn}: {userOrg.subscriptionExpiresAt} · {userOrg.subscriptionStatus}
          </div>

          {canRedeemHere ? (
            <form onSubmit={handleLockRedeem} className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-3">
              <div className="text-xs font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                <KeyRound className="w-3.5 h-3.5 text-teal-700 dark:text-teal-400" />
                {t.saas.voucherRedeemTitle}
              </div>
              <p className="text-xs text-slate-500 leading-relaxed">{t.saas.expiredAdminHint}</p>
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  value={lockVoucher}
                  onChange={(e) => setLockVoucher(e.target.value.toUpperCase())}
                  placeholder={t.saas.voucherPlaceholder}
                  className={`${inputCls} font-mono-num text-xs`}
                />
                <button type="submit" disabled={lockBusy || !lockVoucher.trim()} className={primaryBtnCls}>
                  {lockBusy ? t.saving : t.saas.redeemBtn}
                </button>
              </div>
              {lockError && <p className="text-xs text-red-700 dark:text-red-400">{lockError}</p>}
            </form>
          ) : (
            <p className="text-xs text-slate-500 pt-2 border-t border-slate-200 dark:border-slate-800">
              {t.saas.expiredMemberHint}
            </p>
          )}

          <div className="flex gap-2 pt-2">
            <button type="button" onClick={() => void hydrateUser(firebaseUser, userOrg.id)} className={secondaryBtnCls}>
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
        <div className="max-w-md w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-6 space-y-6">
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

      <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-5">
        {NAV_GROUPS.map((group) => {
          const visibleItems = group.items.filter((item) => {
            if (inPlatformMode) return item.id === 'platform_console';
            if (item.id === 'platform_console') return false;
            return canAccessModule(role, item.id, false);
          });
          if (visibleItems.length === 0) return null;
          return (
            <div key={group.key} className="space-y-1">
              <div className="px-3 pb-1 text-xs font-medium text-slate-500 dark:text-slate-400">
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
                      setActiveModule(item.id);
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
          <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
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
        <header className="sticky top-0 z-30 h-16 px-4 sm:px-6 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4 no-print">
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
              onClick={handleOpenUpdates}
              aria-label={t.saas.updatesFeedTitle}
              className="inline-flex items-center gap-1.5 p-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <Bell className="w-4 h-4" />
              {unreadUpdatesCount > 0 && (
                <span className="text-xs font-semibold text-teal-700 dark:text-teal-400 font-mono-num">
                  {unreadUpdatesCount}
                </span>
              )}
            </button>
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
          {!inPlatformMode && activeOrg && isExpiringSoon(activeOrg, 30) && (
            <div className="mb-6 px-4 py-4 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
              <div className="text-xs text-slate-700 dark:text-slate-300 space-y-1">
                <div className="font-semibold text-slate-900 dark:text-slate-100">
                  {t.saas.expiresOn}: <span className="font-mono-num">{activeOrg.subscriptionExpiresAt}</span> · {Math.max(0, getDaysUntilExpiry(activeOrg.subscriptionExpiresAt))} {t.saas.daysLeft}
                </div>
                <p>{t.saas.expiringBanner}</p>
              </div>
              {isAdmin && (
                <button
                  type="button"
                  onClick={() => setActiveModule('admin_portal')}
                  className="px-3 py-1.5 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {t.saas.renewNowBtn}
                </button>
              )}
            </div>
          )}

          {dataError && (
            <div className="mb-5 px-4 py-3 rounded-lg border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-sm text-red-800 dark:text-red-300">
              {dataError}
            </div>
          )}

          {effectiveModule === 'platform_console' && isPlatformOwner && (
            <PlatformConsole
              metrics={platformMetrics}
              vouchers={platformVouchers}
              updates={platformUpdates}
              polls={platformPolls}
              pollResponses={platformPollResponses}
              lang={lang}
              dark={dark}
              onRefresh={refreshPlatform}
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
            <AdminPortal
              orgId={activeOrgId}
              organization={activeOrg || userOrg}
              bundle={bundle}
              lang={lang}
              profile={profile}
              onRefresh={() => refreshData()}
              onOrgUpdated={handleOrgUpdated}
              onShowNewCredentials={setNewCreds}
            />
          )}
        </main>
      </div>

      {/* Automatic Platform Updates & Anonymous Opinion Polls Modal */}
      <Modal
        open={updatesOpen}
        onClose={() => {
          setUpdatesOpen(false);
          setPollNotice('');
        }}
        title={t.saas.updatesFeedTitle}
        size="lg"
      >
        <div className="space-y-6 max-h-[70vh] overflow-y-auto pe-1">
          {platformPolls.length > 0 && (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2 text-xs font-semibold text-teal-800 dark:text-teal-300">
                <span className="inline-flex items-center gap-1.5">
                  <MessageSquareHeart className="w-4 h-4" />
                  {lang === 'ar'
                    ? 'سبر الآراء المجهول حول المنصة'
                    : lang === 'fr'
                      ? 'Sondages anonymes sur la plateforme'
                      : 'Anonymous Platform Opinion Polls'}
                </span>
                <span className="inline-flex items-center gap-1 font-normal text-slate-500">
                  <Lock className="w-3 h-3" />
                  {lang === 'ar' ? 'سرية تامة 100%' : lang === 'fr' ? '100 % anonyme' : '100% Anonymous'}
                </span>
              </div>

              {pollNotice && (
                <div className="px-4 py-2 rounded-lg border border-teal-200 dark:border-teal-900 bg-teal-50 dark:bg-teal-950/40 text-xs text-teal-900 dark:text-teal-200">
                  {pollNotice}
                </div>
              )}

              {pollTranslationError && (
                <div className="px-4 py-2 rounded-lg border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/40 text-xs text-amber-900 dark:text-amber-200">
                  {pollTranslationError}
                </div>
              )}

              {localizedPolls.map((poll) => {
                const alreadyVoted = votedPollIds.includes(poll.id);
                const draft = pollDrafts[poll.id] || { optionIndex: -1, rating: 0, comment: '' };
                const localizedQuestion = getLocalizedPollQuestion(poll, lang);
                const localizedOptions = getLocalizedPollOptions(poll, lang);
                const isTranslating = translatingPollIds.has(poll.id);
                return (
                  <div
                    key={poll.id}
                    className="rounded-lg border border-teal-200 dark:border-teal-900/70 bg-teal-50/40 dark:bg-teal-950/20 p-4 space-y-4"
                  >
                    <div className="space-y-1">
                      <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {localizedQuestion}
                      </h4>
                      {isTranslating && (
                        <p className="text-[11px] text-teal-700 dark:text-teal-400">
                          {lang === 'fr'
                            ? 'Traduction automatique…'
                            : lang === 'en'
                              ? 'Translating automatically…'
                              : 'جاري الترجمة التلقائية…'}
                        </p>
                      )}
                      <p className="text-xs text-slate-500">
                        {lang === 'ar'
                          ? 'لا يُرسل اسم مؤسستك أو بريدك الإلكتروني أو رابطك أبداً.'
                          : lang === 'fr'
                            ? 'Aucun nom d’organisation, e-mail ni lien n’est transmis.'
                            : 'No organization name, email, or link is ever sent.'}
                      </p>
                    </div>

                    {alreadyVoted ? (
                      <div className="inline-flex items-center gap-1.5 text-xs font-medium text-teal-700 dark:text-teal-400">
                        <Check className="w-3.5 h-3.5" />
                        {lang === 'ar'
                          ? 'تم استلام رأيك بسرية تامة — شكراً لك!'
                          : lang === 'fr'
                            ? 'Réponse enregistrée de manière anonyme — merci !'
                            : 'Anonymous response recorded — thank you!'}
                      </div>
                    ) : (
                      <div className="space-y-3">
                        <div className="space-y-1.5">
                          {localizedOptions.map((opt, idx) => (
                            <label
                              key={idx}
                              className={`flex items-center gap-2.5 px-3 py-2 rounded-lg border text-xs cursor-pointer transition-colors ${
                                draft.optionIndex === idx
                                  ? 'border-teal-600 bg-white dark:bg-slate-900 text-teal-900 dark:text-teal-200 font-medium'
                                  : 'border-slate-200 dark:border-slate-800 bg-white/70 dark:bg-slate-900/50 text-slate-700 dark:text-slate-300'
                              }`}
                            >
                              <input
                                type="radio"
                                name={`poll-${poll.id}`}
                                checked={draft.optionIndex === idx}
                                onChange={() =>
                                  setPollDrafts((prev) => ({
                                    ...prev,
                                    [poll.id]: { ...draft, optionIndex: idx },
                                  }))
                                }
                                className="text-teal-700"
                              />
                              <span>{opt}</span>
                            </label>
                          ))}
                        </div>

                        {poll.allowRating && (
                          <div className="flex items-center gap-2">
                            <span className="text-xs text-slate-600 dark:text-slate-400">
                              {lang === 'ar' ? 'التقييم (اختياري):' : lang === 'fr' ? 'Note (optionnel) :' : 'Rating (optional):'}
                            </span>
                            <div className="flex items-center gap-1">
                              {[1, 2, 3, 4, 5].map((star) => (
                                <button
                                  key={star}
                                  type="button"
                                  onClick={() =>
                                    setPollDrafts((prev) => ({
                                      ...prev,
                                      [poll.id]: { ...draft, rating: star },
                                    }))
                                  }
                                  className="p-0.5 cursor-pointer"
                                  aria-label={`${star}/5`}
                                >
                                  <Star
                                    className={`w-4 h-4 ${
                                      star <= draft.rating
                                        ? 'text-amber-500 fill-amber-500'
                                        : 'text-slate-300 dark:text-slate-600'
                                    }`}
                                  />
                                </button>
                              ))}
                            </div>
                          </div>
                        )}

                        {poll.allowComment && (
                          <textarea
                            rows={2}
                            maxLength={400}
                            value={draft.comment}
                            onChange={(e) =>
                              setPollDrafts((prev) => ({
                                ...prev,
                                [poll.id]: { ...draft, comment: e.target.value },
                              }))
                            }
                            placeholder={
                              lang === 'ar'
                                ? 'ملاحظة أو اقتراح اختياري (لا تكتب اسم مؤسستك أو بريدك)...'
                                : lang === 'fr'
                                  ? 'Suggestion optionnelle (ne mentionnez pas votre organisation)...'
                                  : 'Optional suggestion (do not include your org name or email)...'
                            }
                            className={inputCls}
                          />
                        )}

                        <div className="flex justify-end">
                          <button
                            type="button"
                            disabled={draft.optionIndex < 0 || pollSubmittingId === poll.id}
                            onClick={() => void handleVotePoll(poll)}
                            className={primaryBtnCls}
                          >
                            <Lock className="w-3.5 h-3.5" />
                            {pollSubmittingId === poll.id
                              ? t.saving
                              : lang === 'ar'
                                ? 'إرسال رأيي بسرية'
                                : lang === 'fr'
                                  ? 'Envoyer anonymement'
                                  : 'Submit Anonymously'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {platformUpdates.length === 0 ? (
            platformPolls.length === 0 && (
              <p className="text-sm text-slate-500 py-4">{t.saas.updatesFeedEmpty}</p>
            )
          ) : (
            <div className="divide-y divide-slate-200 dark:divide-slate-800">
              {platformUpdates.map((upd) => (
                <div key={upd.id} className="py-3.5 space-y-1">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-mono-num font-semibold text-teal-700 dark:text-teal-400">v{upd.version}</span>
                    <span className="text-slate-300 dark:text-slate-700">·</span>
                    <span className="text-slate-500">
                      {upd.category === 'feature'
                        ? t.saas.catFeature
                        : upd.category === 'security'
                          ? t.saas.catSecurity
                          : upd.category === 'compliance'
                            ? t.saas.catCompliance
                            : t.saas.catMaintenance}
                    </span>
                    <span className="text-slate-300 dark:text-slate-700">·</span>
                    <span className="font-mono-num text-slate-500">{upd.publishedAt}</span>
                  </div>
                  <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{upd.title}</h4>
                  <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed whitespace-pre-line">{upd.summary}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      </Modal>

      {/* Newly Generated / Rotated Secret Link & Code Modal */}
      <Modal
        open={!!newCreds}
        onClose={() => setNewCreds(null)}
        title={newCreds?.title || t.saas.secretCredentialsTitle}
        size="md"
      >
        {newCreds && (
          <div className="space-y-4">
            <p className="text-xs text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 rounded-lg px-3 py-2.5 leading-relaxed">
              {t.saas.secretCredentialsWarning}
            </p>
            {newCreds.expiresAt && (
              <div className="text-xs font-mono-num text-slate-600 dark:text-slate-400">
                {t.saas.expiresOn}: {newCreds.expiresAt}
              </div>
            )}
            <div className="space-y-3">
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 p-3 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-slate-500">{t.saas.secretLinkLabel}</div>
                  <div className="text-xs font-mono-num text-teal-700 dark:text-teal-400 break-all mt-0.5">
                    {buildOrgLink(newCreds.slug)}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void copyNewCred('link', buildOrgLink(newCreds.slug))}
                  className={secondaryBtnCls}
                >
                  {credsCopied === 'link' ? <Check className="w-3.5 h-3.5 text-teal-700 dark:text-teal-400" /> : <Copy className="w-3.5 h-3.5" />}
                  {credsCopied === 'link' ? t.saas.copied : t.saas.copyLink}
                </button>
              </div>
              {newCreds.accessCode && (
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 p-3 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-slate-500">{t.saas.secretCodeLabel}</div>
                    <div className="text-xs font-mono-num text-slate-900 dark:text-slate-100 break-all mt-0.5">
                      {newCreds.accessCode}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void copyNewCred('code', newCreds.accessCode || '')}
                    className={secondaryBtnCls}
                  >
                    {credsCopied === 'code' ? <Check className="w-3.5 h-3.5 text-teal-700 dark:text-teal-400" /> : <Copy className="w-3.5 h-3.5" />}
                    {credsCopied === 'code' ? t.saas.copied : t.saas.copyCode}
                  </button>
                </div>
              )}
            </div>
            <p className="text-xs text-slate-500 leading-relaxed">{t.saas.emailDeliveryNote}</p>
            <div className="flex justify-end">
              <button type="button" onClick={() => setNewCreds(null)} className={primaryBtnCls}>
                {t.close}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
