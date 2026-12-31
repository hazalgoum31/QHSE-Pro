import {
  collection,
  deleteDoc,
  doc,
  documentId,
  getDoc,
  getDocs,
  limit,
  query,
  type QueryDocumentSnapshot,
  serverTimestamp,
  setDoc,
  startAfter,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { requestRedeemVoucher, requestTrialOrganization } from './billingApiClient';
import {
  BACKUP_COLLECTIONS,
  type ActivityLog,
  type AuditRecord,
  type BackupCollectionName,
  type BackupManifest,
  type CapaAction,
  type EmergencyDrill,
  type EmergencyPlan,
  type EnvMetric,
  type FireEquipment,
  type FireInspection,
  type Incident,
  type IshikawaAnalysis,
  type Organization,
  type OrgDirectoryEntry,
  type OrgRequestStatus,
  type PlatformPoll,
  type PlatformPollResponse,
  type PlatformUpdate,
  type QhseDataBundle,
  type QualityPdca,
  type Risk,
  type RiskHistory,
  type RiskHistoryAction,
  type Site,
  type SubscriptionPlan,
  type SubscriptionStatus,
  type SubscriptionVoucher,
  type SwotItem,
  type TenantMetric,
  type UpdateCategory,
  type UserInvitation,
  type UserProfile,
  type UserRole,
  type UserStatus,
} from '../types/qhse';
import { auth, db, generateDocId, handleFirestoreError, OperationType } from './firebase';
import { isPlatformOwnerEmail } from './rbac';
import { computeReductionPct, computeRiskScore, todayIso } from './riskUtils';

const MAX_LIST = 150;
const CHUNK_SIZE = 35;

export const CURRENT_TERMS_VERSION = '2026-1';

export function normalizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
}

function randomChars(length: number, alphabet: string): string {
  const bytes = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

export function generateSecretSlug(): string {
  return `ws-${randomChars(12, 'abcdefghjkmnpqrstuvwxyz23456789')}`;
}

export function generateAccessCode(): string {
  const alpha = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return `QHSE-${randomChars(4, alpha)}-${randomChars(4, alpha)}-${randomChars(4, alpha)}`;
}

export function generateVoucherCode(): string {
  const alpha = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return `KEY-${randomChars(4, alpha)}-${randomChars(4, alpha)}-${randomChars(4, alpha)}`;
}

export function buildOrgLink(slug: string): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return `${origin}/?org=${encodeURIComponent(normalizeSlug(slug))}`;
}

export function addDaysIso(days: number, baseDateIso?: string): string {
  const base = baseDateIso && baseDateIso >= todayIso() ? new Date(`${baseDateIso.slice(0, 10)}T00:00:00Z`) : new Date(`${todayIso()}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + Math.max(1, Math.round(days)));
  return base.toISOString().slice(0, 10);
}

export function addOneYearIso(baseDateIso?: string): string {
  return addDaysIso(365, baseDateIso);
}

function requireUid(): string {
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error('Not authenticated');
  return uid;
}

function actorLabel(profile?: UserProfile | null): string {
  return profile?.displayName || auth.currentUser?.displayName || auth.currentUser?.email || 'User';
}

// ---- Exact-Slug Organization Directory (no list allowed) ----
export async function getOrgDirectoryEntry(slug: string): Promise<OrgDirectoryEntry | null> {
  const clean = normalizeSlug(slug);
  if (!clean || clean.length < 2) return null;
  try {
    const snap = await getDoc(doc(db, 'orgDirectory', clean));
    if (!snap.exists()) return null;
    return { id: snap.id, ...(snap.data() as Omit<OrgDirectoryEntry, 'id'>) };
  } catch {
    return null;
  }
}

export async function getOrganizationById(orgId: string): Promise<Organization | null> {
  if (!orgId || orgId === 'platform' || orgId === 'unassigned') return null;
  try {
    const snap = await getDoc(doc(db, 'organizations', orgId));
    if (!snap.exists()) return null;
    return { id: snap.id, ...(snap.data() as Omit<Organization, 'id'>) };
  } catch {
    return null;
  }
}

export async function submitOrgRequest(input: {
  orgName: string;
  slugWanted: string;
  contactName: string;
  adminEmail: string;
  phone?: string;
  country?: string;
  expectedSites: number;
  message?: string;
}): Promise<string> {
  const id = generateDocId('req');
  const slugWanted = normalizeSlug(input.slugWanted);
  if (slugWanted.length < 2) {
    throw new Error('Organization slug must be at least 2 lowercase letters/numbers.');
  }
  try {
    await setDoc(doc(db, 'orgRequests', id), {
      orgName: input.orgName.trim().slice(0, 140),
      slugWanted,
      contactName: input.contactName.trim().slice(0, 120),
      adminEmail: input.adminEmail.trim().toLowerCase().slice(0, 160),
      phone: (input.phone || '').trim().slice(0, 40),
      country: (input.country || '').trim().slice(0, 80),
      expectedSites: Math.max(1, Math.min(500, Math.round(Number(input.expectedSites || 1)))),
      message: (input.message || '').trim().slice(0, 600),
      status: 'pending' as OrgRequestStatus,
      createdAt: serverTimestamp(),
    });
    return id;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `orgRequests/${id}`);
  }
}

// ---- Platform Owner Zero-Knowledge Console Operations ----
export async function loadPlatformData(): Promise<{
  metrics: TenantMetric[];
  vouchers: SubscriptionVoucher[];
  updates: PlatformUpdate[];
  polls: PlatformPoll[];
  pollResponses: PlatformPollResponse[];
}> {
  try {
    const [metricSnap, voucherSnap, updateSnap, pollSnap, responseSnap] = await Promise.all([
      getDocs(query(collection(db, 'tenantMetrics'), limit(MAX_LIST))),
      getDocs(query(collection(db, 'subscriptionVouchers'), limit(MAX_LIST))),
      getDocs(query(collection(db, 'platformUpdates'), limit(MAX_LIST))),
      getDocs(query(collection(db, 'platformPolls'), limit(50))),
      getDocs(query(collection(db, 'platformPollResponses'), limit(MAX_LIST))),
    ]);
    const metrics = metricSnap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<TenantMetric, 'id'>) }));
    const vouchers = voucherSnap.docs
      .map((d) => ({ id: d.id, ...(d.data() as Omit<SubscriptionVoucher, 'id'>) }))
      .sort((a, b) => (a.status === b.status ? b.id.localeCompare(a.id) : a.status === 'available' ? -1 : 1));
    const updates = updateSnap.docs
      .map((d) => ({ id: d.id, ...(d.data() as Omit<PlatformUpdate, 'id'>) }))
      .sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || '') || b.id.localeCompare(a.id));
    const polls = pollSnap.docs
      .map((d) => ({ id: d.id, ...(d.data() as Omit<PlatformPoll, 'id'>) }))
      .sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || '') || b.id.localeCompare(a.id));
    const pollResponses = responseSnap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<PlatformPollResponse, 'id'>),
    }));
    return { metrics, vouchers, updates, polls, pollResponses };
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'tenantMetrics');
  }
}

export async function createSubscriptionVouchers(input: {
  plan: SubscriptionPlan;
  maxSites: number;
  durationDays: number;
  annualPriceUsd: number;
  count: number;
}): Promise<string[]> {
  const qty = Math.max(1, Math.min(10, Math.round(Number(input.count || 1))));
  const maxSites = Math.max(1, Math.min(500, Math.round(Number(input.maxSites || 10))));
  const durationDays = Math.max(1, Math.min(1825, Math.round(Number(input.durationDays || 365))));
  const annualPriceUsd = Math.max(0, Number(input.annualPriceUsd || 0));

  const codes: string[] = [];
  const batch = writeBatch(db);
  for (let i = 0; i < qty; i++) {
    const code = generateVoucherCode();
    codes.push(code);
    batch.set(doc(db, 'subscriptionVouchers', code), {
      plan: input.plan,
      maxSites,
      durationDays,
      annualPriceUsd,
      status: 'available',
      createdAt: serverTimestamp(),
    });
  }
  try {
    await batch.commit();
    return codes;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'subscriptionVouchers');
  }
}

export async function deleteVoucher(code: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'subscriptionVouchers', code));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `subscriptionVouchers/${code}`);
  }
}

export async function loadPlatformUpdates(): Promise<PlatformUpdate[]> {
  try {
    const snap = await getDocs(query(collection(db, 'platformUpdates'), limit(50)));
    return snap.docs
      .map((d) => ({ id: d.id, ...(d.data() as Omit<PlatformUpdate, 'id'>) }))
      .sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || '') || b.id.localeCompare(a.id));
  } catch {
    return [];
  }
}

export async function publishPlatformUpdate(input: {
  version: string;
  title: string;
  summary: string;
  category: UpdateCategory;
}): Promise<string> {
  const uid = requireUid();
  const id = generateDocId('upd');
  try {
    await setDoc(doc(db, 'platformUpdates', id), {
      version: input.version.trim().slice(0, 30),
      title: input.title.trim().slice(0, 160),
      summary: input.summary.trim().slice(0, 800),
      category: input.category,
      publishedAt: todayIso(),
      ownerId: uid,
      createdAt: serverTimestamp(),
    });
    return id;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `platformUpdates/${id}`);
  }
}

export async function deletePlatformUpdate(id: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'platformUpdates', id));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `platformUpdates/${id}`);
  }
}

export async function loadActivePlatformPolls(): Promise<PlatformPoll[]> {
  try {
    const snap = await getDocs(query(collection(db, 'platformPolls'), limit(30)));
    return snap.docs
      .map((d) => ({ id: d.id, ...(d.data() as Omit<PlatformPoll, 'id'>) }))
      .filter((p) => p.active)
      .sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || '') || b.id.localeCompare(a.id));
  } catch {
    return [];
  }
}

function alignTranslatedOptions(raw: string[] | undefined, targetCount: number): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const aligned = Array.from({ length: targetCount }, (_, i) => (raw[i] ?? '').trim().slice(0, 80));
  return aligned.some((v) => v.length > 0) ? aligned : undefined;
}

export async function publishPlatformPoll(input: {
  question: string;
  options: string[];
  questionAr?: string;
  questionFr?: string;
  questionEn?: string;
  optionsAr?: string[];
  optionsFr?: string[];
  optionsEn?: string[];
  allowRating: boolean;
  allowComment: boolean;
}): Promise<string> {
  const uid = requireUid();
  const id = generateDocId('poll');
  const cleanOptions = input.options
    .map((o) => o.trim().slice(0, 80))
    .filter((o) => o.length > 0)
    .slice(0, 6);
  if (cleanOptions.length < 2) {
    throw new Error('At least 2 options are required.');
  }
  const payload: Record<string, unknown> = {
    question: input.question.trim().slice(0, 220),
    options: cleanOptions,
    allowRating: Boolean(input.allowRating),
    allowComment: Boolean(input.allowComment),
    active: true,
    publishedAt: todayIso(),
    ownerId: uid,
    createdAt: serverTimestamp(),
  };

  const qAr = (input.questionAr || '').trim().slice(0, 220);
  const qFr = (input.questionFr || '').trim().slice(0, 220);
  const qEn = (input.questionEn || '').trim().slice(0, 220);
  if (qAr) payload.questionAr = qAr;
  if (qFr) payload.questionFr = qFr;
  if (qEn) payload.questionEn = qEn;

  const optsAr = alignTranslatedOptions(input.optionsAr, cleanOptions.length);
  const optsFr = alignTranslatedOptions(input.optionsFr, cleanOptions.length);
  const optsEn = alignTranslatedOptions(input.optionsEn, cleanOptions.length);
  if (optsAr) payload.optionsAr = optsAr;
  if (optsFr) payload.optionsFr = optsFr;
  if (optsEn) payload.optionsEn = optsEn;

  try {
    await setDoc(doc(db, 'platformPolls', id), payload);
    return id;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `platformPolls/${id}`);
  }
}

export async function togglePlatformPollActive(poll: PlatformPoll, active: boolean): Promise<void> {
  try {
    await updateDoc(doc(db, 'platformPolls', poll.id), { active });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `platformPolls/${poll.id}`);
  }
}

export async function deletePlatformPoll(id: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'platformPolls', id));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `platformPolls/${id}`);
  }
}

/**
 * Submit a strictly anonymous poll response.
 * Stores ZERO user uid, email, orgId, orgName, or slug.
 */
export async function submitAnonymousPollResponse(input: {
  pollId: string;
  optionIndex: number;
  rating?: number;
  comment?: string;
}): Promise<void> {
  const user = auth.currentUser;
  if (!user) throw new Error('Not authenticated');
  const id = generateDocId('vote');
  const payload: Record<string, unknown> = {
    pollId: input.pollId,
    optionIndex: Math.round(input.optionIndex),
    createdAt: serverTimestamp(),
  };
  if (typeof input.rating === 'number' && input.rating >= 1 && input.rating <= 5) {
    payload.rating = Math.round(input.rating);
  }
  const cleanComment = (input.comment || '').trim().slice(0, 400);
  if (cleanComment.length > 0) {
    payload.comment = cleanComment;
  }
  const batch = writeBatch(db);
  batch.set(doc(db, 'platformPollResponses', id), payload);
  batch.set(doc(db, 'platformPollVotes', input.pollId, 'voters', user.uid), {
    createdAt: serverTimestamp(),
  });
  try {
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `platformPollResponses/${id}`);
  }
}

// ---- Self-Service Organization Onboarding & Secret Link Rotation ----
export async function createSelfServiceOrganization(
  input: {
    name: string;
    country?: string;
    phone?: string;
    expectedSites?: number;
  },
  existingProfile?: UserProfile | null
): Promise<{ organization: Organization; profile: UserProfile }> {
  const user = auth.currentUser;
  if (!user || !user.email) throw new Error('Not authenticated');
  const email = user.email.toLowerCase();

  const result = await requestTrialOrganization({
    name: input.name,
    country: input.country,
    phone: input.phone,
    expectedSites: input.expectedSites,
  });

  const displayName = (existingProfile?.displayName || user.displayName || email.split('@')[0] || 'Admin').slice(0, 120);

  const organization: Organization = {
    id: result.orgId,
    name: input.name.trim().slice(0, 140),
    slug: result.slug,
    accessCode: result.accessCode,
    metricId: result.metricId,
    adminEmail: email,
    country: (input.country || '').trim().slice(0, 80),
    phone: (input.phone || '').trim().slice(0, 40),
    plan: 'trial',
    subscriptionStatus: 'trial',
    subscriptionStartsAt: result.subscriptionStartsAt,
    subscriptionExpiresAt: result.subscriptionExpiresAt,
    maxSites: result.maxSites,
    annualPriceUsd: 0,
    termsAcceptedAt: todayIso(),
    termsVersion: CURRENT_TERMS_VERSION,
    ownerId: user.uid,
    createdAt: todayIso(),
    updatedAt: todayIso(),
  };

  const profile: UserProfile = {
    id: user.uid,
    orgId: result.orgId,
    email: email.slice(0, 160),
    displayName,
    jobTitle: 'QHSE Organization Admin',
    role: 'admin',
    status: 'active',
    siteIds: [],
    ownerId: user.uid,
    createdAt: existingProfile?.createdAt || todayIso(),
    updatedAt: todayIso(),
  };

  return { organization, profile };
}

export async function rotateOrgSecretLink(org: Organization): Promise<{
  newSlug: string;
  newAccessCode: string;
  metricId: string;
}> {
  const newSlug = generateSecretSlug();
  const newAccessCode = generateAccessCode();
  const metricId = org.metricId || generateDocId('mtr');

  let oldDirExists = false;
  if (org.slug && org.slug !== newSlug) {
    try {
      const oldSnap = await getDoc(doc(db, 'orgDirectory', org.slug));
      oldDirExists = oldSnap.exists();
    } catch {
      oldDirExists = false;
    }
  }

  const batch = writeBatch(db);
  if (oldDirExists) {
    batch.delete(doc(db, 'orgDirectory', org.slug));
  }
  batch.set(doc(db, 'orgDirectory', newSlug), {
    orgId: org.id,
    name: org.name,
    slug: newSlug,
    active: org.subscriptionStatus === 'active' || org.subscriptionStatus === 'trial',
    updatedAt: serverTimestamp(),
  });
  batch.update(doc(db, 'organizations', org.id), {
    slug: newSlug,
    accessCode: newAccessCode,
    metricId,
    updatedAt: serverTimestamp(),
  });

  try {
    await batch.commit();
    return { newSlug, newAccessCode, metricId };
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `organizations/${org.id}`);
  }
}

export async function redeemSubscriptionVoucher(
  org: Organization,
  rawCode: string
): Promise<{
  newSlug: string;
  newAccessCode: string;
  newExpiry: string;
  plan: SubscriptionPlan;
  maxSites: number;
  annualPriceUsd: number;
  metricId: string;
}> {
  const code = rawCode.trim().toUpperCase();
  if (!code || !/^[A-Z0-9-]+$/.test(code)) {
    throw new Error('INVALID_VOUCHER');
  }

  const result = await requestRedeemVoucher({
    orgId: org.id,
    rawCode: code,
  });

  return {
    newSlug: result.newSlug,
    newAccessCode: result.newAccessCode,
    newExpiry: result.newExpiry,
    plan: result.plan,
    maxSites: result.maxSites,
    annualPriceUsd: result.annualPriceUsd,
    metricId: result.metricId,
  };
}

// ---- Auth & Tenant Profile Bootstrap ----
export async function ensureUserProfile(targetOrgId?: string | null): Promise<{
  profile: UserProfile;
  isAdmin: boolean;
  isPlatformOwner: boolean;
  organization: Organization | null;
}> {
  const user = auth.currentUser;
  if (!user) throw new Error('Not authenticated');
  const email = (user.email || '').toLowerCase();
  const emailVerified = !!user.emailVerified;
  const userRef = doc(db, 'users', user.uid);

  let isPlatformOwner = isPlatformOwnerEmail(email, emailVerified);
  if (!isPlatformOwner) {
    try {
      const marker = await getDoc(doc(db, 'admins', user.uid));
      if (marker.exists()) isPlatformOwner = true;
    } catch {
      // Not platform owner
    }
  }

  let snap;
  try {
    snap = await getDoc(userRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${user.uid}`);
  }

  if (snap.exists()) {
    const data = snap.data() as Omit<UserProfile, 'id'>;
    const profile: UserProfile = { id: snap.id, ...data };
    const isAdminFlag = isPlatformOwner || (profile.role === 'admin' && profile.status === 'active');
    const org =
      !isPlatformOwner && profile.orgId && profile.orgId !== 'platform' && profile.orgId !== 'unassigned'
        ? await getOrganizationById(profile.orgId)
        : null;
    return { profile, isAdmin: isAdminFlag, isPlatformOwner, organization: org };
  }

  // New user onboarding
  let resolvedOrgId = isPlatformOwner ? 'platform' : (targetOrgId || 'unassigned');
  let role: UserRole = isPlatformOwner ? 'admin' : 'site_manager';
  let status: UserStatus = isPlatformOwner ? 'active' : 'pending';
  let org: Organization | null = null;

  if (!isPlatformOwner && targetOrgId && targetOrgId !== 'unassigned') {
    org = await getOrganizationById(targetOrgId);
    if (org) {
      resolvedOrgId = org.id;
      if (emailVerified && org.adminEmail.toLowerCase() === email) {
        role = 'admin';
        status = 'active';
      }
    } else {
      resolvedOrgId = 'unassigned';
    }
  }

  const newProfile: Omit<UserProfile, 'id'> = {
    orgId: resolvedOrgId,
    email: email.slice(0, 160),
    displayName: (user.displayName || email.split('@')[0] || 'User').slice(0, 120),
    jobTitle: isPlatformOwner
      ? 'Central Administration'
      : role === 'admin'
        ? 'QHSE Organization Admin'
        : 'Site Manager',
    role,
    status,
    siteIds: [],
    ownerId: user.uid,
    createdAt: serverTimestamp() as unknown as Timestamp,
    updatedAt: serverTimestamp() as unknown as Timestamp,
  };

  try {
    await setDoc(userRef, newProfile);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `users/${user.uid}`);
  }

  if (isPlatformOwner) {
    try {
      await setDoc(doc(db, 'admins', user.uid), {
        email: newProfile.email,
        displayName: newProfile.displayName,
        grantedBy: user.uid,
        createdAt: serverTimestamp(),
      });
    } catch {
      // Marker may already exist
    }
  }

  return {
    profile: { id: user.uid, ...newProfile, createdAt: todayIso(), updatedAt: todayIso() },
    isAdmin: isPlatformOwner || (role === 'admin' && status === 'active'),
    isPlatformOwner,
    organization: org,
  };
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

// ---- Tenant-Scoped Collection Fetching ----
async function fetchCollection<T extends { id: string }>(
  colName: string,
  orgId: string,
  isAdmin: boolean,
  siteIds: string[],
  scopeField: 'siteId' | 'id' | 'adminOnly' = 'siteId'
): Promise<T[]> {
  if (!orgId || orgId === 'platform' || orgId === 'unassigned') return [];
  if (scopeField === 'adminOnly' && !isAdmin) return [];
  if (!isAdmin && siteIds.length === 0) return [];

  const PAGE_SIZE = 150;
  const SAFETY_MAX = 2000;

  try {
    if (isAdmin) {
      const results: T[] = [];
      const seenIds = new Set<string>();
      let lastVisible: QueryDocumentSnapshot | undefined;
      let hasMore = true;

      while (hasMore && results.length < SAFETY_MAX) {
        const q = lastVisible
          ? query(collection(db, colName), where('orgId', '==', orgId), startAfter(lastVisible), limit(PAGE_SIZE))
          : query(collection(db, colName), where('orgId', '==', orgId), limit(PAGE_SIZE));

        const snap = await getDocs(q);
        if (snap.empty) break;

        for (const d of snap.docs) {
          if (!seenIds.has(d.id)) {
            seenIds.add(d.id);
            results.push({ id: d.id, ...(d.data() as object) } as T);
          }
        }

        if (snap.docs.length < PAGE_SIZE) {
          hasMore = false;
        } else {
          lastVisible = snap.docs[snap.docs.length - 1];
        }
      }
      return results;
    }

    // Site Manager / Site Inspector:
    // Support arbitrarily many sites by chunking siteIds into batches of <= 30
    const siteChunks = chunkArray(siteIds, 30);
    const resultsMap = new Map<string, T>();

    for (const chunk of siteChunks) {
      if (chunk.length === 0) continue;
      let lastVisible: QueryDocumentSnapshot | undefined;
      let hasMore = true;

      while (hasMore && resultsMap.size < SAFETY_MAX) {
        const q =
          scopeField === 'id'
            ? lastVisible
              ? query(
                  collection(db, colName),
                  where('orgId', '==', orgId),
                  where(documentId(), 'in', chunk),
                  startAfter(lastVisible),
                  limit(PAGE_SIZE)
                )
              : query(
                  collection(db, colName),
                  where('orgId', '==', orgId),
                  where(documentId(), 'in', chunk),
                  limit(PAGE_SIZE)
                )
            : lastVisible
              ? query(
                  collection(db, colName),
                  where('orgId', '==', orgId),
                  where('siteId', 'in', chunk),
                  startAfter(lastVisible),
                  limit(PAGE_SIZE)
                )
              : query(
                  collection(db, colName),
                  where('orgId', '==', orgId),
                  where('siteId', 'in', chunk),
                  limit(PAGE_SIZE)
                );

        const snap = await getDocs(q);
        if (snap.empty) break;

        for (const d of snap.docs) {
          resultsMap.set(d.id, { id: d.id, ...(d.data() as object) } as T);
        }

        if (snap.docs.length < PAGE_SIZE) {
          hasMore = false;
        } else {
          lastVisible = snap.docs[snap.docs.length - 1];
        }
      }
    }

    return Array.from(resultsMap.values());
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, colName);
  }
}

export async function loadQhseBundle(
  orgId: string,
  isAdmin: boolean,
  siteIds: string[]
): Promise<QhseDataBundle> {
  const [
    sites,
    users,
    invitations,
    risks,
    riskHistory,
    fireEquipment,
    fireInspections,
    actions,
    incidents,
    audits,
    plans,
    drills,
    qualityPdca,
    swot,
    ishikawa,
    envMetrics,
    backups,
    activityLog,
  ] = await Promise.all([
    fetchCollection<Site>('sites', orgId, isAdmin, siteIds, 'id'),
    fetchCollection<UserProfile>('users', orgId, isAdmin, siteIds, 'adminOnly'),
    fetchCollection<UserInvitation>('userInvitations', orgId, isAdmin, siteIds, 'adminOnly'),
    fetchCollection<Risk>('risks', orgId, isAdmin, siteIds),
    fetchCollection<RiskHistory>('riskHistory', orgId, isAdmin, siteIds),
    fetchCollection<FireEquipment>('fireEquipment', orgId, isAdmin, siteIds),
    fetchCollection<FireInspection>('fireInspections', orgId, isAdmin, siteIds),
    fetchCollection<CapaAction>('actions', orgId, isAdmin, siteIds),
    fetchCollection<Incident>('incidents', orgId, isAdmin, siteIds),
    fetchCollection<AuditRecord>('audits', orgId, isAdmin, siteIds, 'adminOnly'),
    fetchCollection<EmergencyPlan>('plans', orgId, isAdmin, siteIds),
    fetchCollection<EmergencyDrill>('drills', orgId, isAdmin, siteIds),
    fetchCollection<QualityPdca>('qualityPdca', orgId, isAdmin, siteIds, 'adminOnly'),
    fetchCollection<SwotItem>('swot', orgId, isAdmin, siteIds, 'adminOnly'),
    fetchCollection<IshikawaAnalysis>('ishikawa', orgId, isAdmin, siteIds, 'adminOnly'),
    fetchCollection<EnvMetric>('envMetrics', orgId, isAdmin, siteIds, 'adminOnly'),
    fetchCollection<BackupManifest>('backups', orgId, isAdmin, siteIds, 'adminOnly'),
    fetchCollection<ActivityLog>('activityLog', orgId, isAdmin, siteIds, 'adminOnly'),
  ]);

  return {
    sites,
    users,
    invitations,
    risks,
    riskHistory,
    fireEquipment,
    fireInspections,
    actions,
    incidents,
    audits,
    plans,
    drills,
    qualityPdca,
    swot,
    ishikawa,
    envMetrics,
    backups,
    activityLog,
  };
}

export async function logActivity(
  orgId: string,
  siteId: string,
  module: string,
  action: string,
  summary: string,
  profile: UserProfile | null,
  targetId?: string
): Promise<void> {
  if (!orgId || orgId === 'platform' || orgId === 'unassigned') return;
  const uid = requireUid();
  const id = generateDocId('log');
  try {
    await setDoc(doc(db, 'activityLog', id), {
      orgId,
      siteId: (siteId || 'global').slice(0, 128),
      module: module.slice(0, 40),
      action: action.slice(0, 60),
      ...(targetId ? { targetId: targetId.slice(0, 128) } : {}),
      summary: summary.slice(0, 400),
      ownerId: uid,
      actorName: actorLabel(profile).slice(0, 120),
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    console.warn('Activity log skipped:', err);
  }
}

// ---- Sites ----
export async function saveSite(
  orgId: string,
  input: {
    id?: string;
    code: string;
    name: string;
    region: string;
    managerName?: string;
    managerEmail?: string;
    workHoursMonth?: number;
    active: boolean;
  },
  profile: UserProfile | null
): Promise<string> {
  const uid = requireUid();
  const codePart = input.code.toLowerCase().replace(/[^a-z0-9_-]/g, '') || generateDocId('s');
  const orgPart = orgId.slice(0, 16);
  const id = input.id || `site-${orgPart}-${codePart}-${Date.now().toString(36).slice(-3)}`;
  const path = `sites/${id}`;
  try {
    if (input.id) {
      await updateDoc(doc(db, 'sites', id), {
        code: input.code.trim().slice(0, 32),
        name: input.name.trim().slice(0, 140),
        region: input.region.trim().slice(0, 120),
        managerName: (input.managerName || '').trim().slice(0, 120),
        managerEmail: (input.managerEmail || '').trim().slice(0, 160),
        workHoursMonth: Number(input.workHoursMonth || 0),
        active: Boolean(input.active),
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(doc(db, 'sites', id), {
        orgId,
        code: input.code.trim().slice(0, 32),
        name: input.name.trim().slice(0, 140),
        region: input.region.trim().slice(0, 120),
        managerName: (input.managerName || '').trim().slice(0, 120),
        managerEmail: (input.managerEmail || '').trim().slice(0, 160),
        workHoursMonth: Number(input.workHoursMonth || 16000),
        active: Boolean(input.active),
        ownerId: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    await logActivity(orgId, id, 'admin', input.id ? 'update_site' : 'create_site', `${input.code} - ${input.name}`, profile, id);
    return id;
  } catch (err) {
    handleFirestoreError(err, input.id ? OperationType.UPDATE : OperationType.CREATE, path);
  }
}

// ---- Risks & Dedicated Immutable History ----
export async function appendRiskHistory(params: {
  orgId: string;
  riskId: string;
  siteId: string;
  action: RiskHistoryAction;
  note: string;
  prevScore?: number;
  newScore: number;
  prevStatus?: string;
  newStatus: string;
  profile: UserProfile | null;
}): Promise<void> {
  const uid = requireUid();
  const id = generateDocId('rh');
  try {
    await setDoc(doc(db, 'riskHistory', id), {
      orgId: params.orgId,
      riskId: params.riskId,
      siteId: params.siteId,
      action: params.action,
      note: params.note.slice(0, 500),
      ...(params.prevScore !== undefined ? { prevScore: Math.round(params.prevScore) } : {}),
      newScore: Math.max(1, Math.min(25, Math.round(params.newScore))),
      ...(params.prevStatus ? { prevStatus: params.prevStatus.slice(0, 30) } : {}),
      newStatus: params.newStatus.slice(0, 30),
      ownerId: uid,
      actorName: actorLabel(params.profile).slice(0, 120),
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `riskHistory/${id}`);
  }
}

export async function saveRisk(
  orgId: string,
  input: Omit<Risk, 'id' | 'orgId' | 'ownerId' | 'createdAt' | 'updatedAt' | 'initialScore' | 'residualScore' | 'reductionPct'> & { id?: string },
  existing: Risk | null,
  profile: UserProfile | null
): Promise<string> {
  const uid = requireUid();
  const id = input.id || generateDocId('rsk');
  const initialScore = computeRiskScore(input.initialSeverity, input.initialProbability);
  const residualScore = computeRiskScore(input.residualSeverity, input.residualProbability);
  const reductionPct = computeReductionPct(initialScore, residualScore);

  const payload = {
    code: input.code.trim().slice(0, 40),
    process: input.process.trim().slice(0, 140),
    activity: input.activity.trim().slice(0, 160),
    hazardSource: input.hazardSource.trim().slice(0, 300),
    potentialHazard: input.potentialHazard.trim().slice(0, 300),
    consequences: input.consequences.trim().slice(0, 400),
    category: input.category,
    referenceType: input.referenceType,
    referenceSource: (input.referenceSource || '').trim().slice(0, 200),
    ownerName: input.ownerName.trim().slice(0, 120),
    initialSeverity: Math.round(input.initialSeverity),
    initialProbability: Math.round(input.initialProbability),
    initialScore,
    controlElimination: (input.controlElimination || '').trim().slice(0, 300),
    controlSubstitution: (input.controlSubstitution || '').trim().slice(0, 300),
    controlEngineering: (input.controlEngineering || '').trim().slice(0, 300),
    controlAdministrative: (input.controlAdministrative || '').trim().slice(0, 300),
    controlPpe: (input.controlPpe || '').trim().slice(0, 300),
    residualSeverity: Math.round(input.residualSeverity),
    residualProbability: Math.round(input.residualProbability),
    residualScore,
    reductionPct,
    reviewDate: (input.reviewDate || '').slice(0, 30),
    reviewNote: (input.reviewNote || '').trim().slice(0, 400),
  };

  try {
    if (existing && input.id) {
      await updateDoc(doc(db, 'risks', id), {
        ...payload,
        updatedAt: serverTimestamp(),
      });
      await appendRiskHistory({
        orgId: existing.orgId || orgId,
        riskId: id,
        siteId: existing.siteId,
        action: 'updated',
        note: `${payload.code}: R=${existing.initialScore}->${initialScore}, Res=${existing.residualScore}->${residualScore}`,
        prevScore: existing.residualScore,
        newScore: residualScore,
        prevStatus: existing.status,
        newStatus: existing.status,
        profile,
      });
    } else {
      await setDoc(doc(db, 'risks', id), {
        orgId,
        siteId: input.siteId,
        ...payload,
        status: 'active',
        archiveReason: '',
        ownerId: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await appendRiskHistory({
        orgId,
        riskId: id,
        siteId: input.siteId,
        action: 'created',
        note: `${payload.code} created (Initial R=${initialScore}, Residual=${residualScore})`,
        newScore: residualScore,
        newStatus: 'active',
        profile,
      });
    }
    await logActivity(orgId, input.siteId, 'risks', existing ? 'update_risk' : 'create_risk', `${payload.code} · ${payload.potentialHazard}`, profile, id);
    return id;
  } catch (err) {
    handleFirestoreError(err, existing ? OperationType.UPDATE : OperationType.CREATE, `risks/${id}`);
  }
}

export async function reviewRisk(risk: Risk, reviewNote: string, reviewDate: string, profile: UserProfile | null): Promise<void> {
  try {
    await updateDoc(doc(db, 'risks', risk.id), {
      reviewNote: reviewNote.trim().slice(0, 400),
      reviewDate: reviewDate.slice(0, 30),
      updatedAt: serverTimestamp(),
    });
    await appendRiskHistory({
      orgId: risk.orgId,
      riskId: risk.id,
      siteId: risk.siteId,
      action: 'reviewed',
      note: reviewNote.trim() || `Next review: ${reviewDate}`,
      prevScore: risk.residualScore,
      newScore: risk.residualScore,
      prevStatus: risk.status,
      newStatus: risk.status,
      profile,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `risks/${risk.id}`);
  }
}

export async function setRiskArchiveState(
  risk: Risk,
  status: 'active' | 'archived',
  reason: string,
  profile: UserProfile | null
): Promise<void> {
  try {
    await updateDoc(doc(db, 'risks', risk.id), {
      status,
      archiveReason: reason.trim().slice(0, 300),
      updatedAt: serverTimestamp(),
    });
    await appendRiskHistory({
      orgId: risk.orgId,
      riskId: risk.id,
      siteId: risk.siteId,
      action: status === 'archived' ? 'archived' : 'restored',
      note: reason.trim() || status,
      prevScore: risk.residualScore,
      newScore: risk.residualScore,
      prevStatus: risk.status,
      newStatus: status,
      profile,
    });
    await logActivity(risk.orgId, risk.siteId, 'risks', status === 'archived' ? 'archive_risk' : 'restore_risk', `${risk.code}: ${reason}`, profile, risk.id);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `risks/${risk.id}`);
  }
}

// ---- Fire Equipment & Inspections (with auto-CAPA) ----
export async function saveFireEquipment(
  orgId: string,
  input: Omit<FireEquipment, 'id' | 'orgId' | 'ownerId' | 'createdAt' | 'updatedAt'> & { id?: string },
  profile: UserProfile | null
): Promise<string> {
  const uid = requireUid();
  const id = input.id || generateDocId('feq');
  const fields = {
    zone: input.zone.trim().slice(0, 140),
    type: input.type,
    manufacturer: (input.manufacturer || '').trim().slice(0, 120),
    capacity: (input.capacity || '').trim().slice(0, 60),
    mfgDate: (input.mfgDate || '').slice(0, 30),
    nextInspectionDate: (input.nextInspectionDate || '').slice(0, 30),
    hydroTestDate: (input.hydroTestDate || '').slice(0, 30),
    status: input.status,
  };
  try {
    if (input.id) {
      await updateDoc(doc(db, 'fireEquipment', id), { ...fields, updatedAt: serverTimestamp() });
    } else {
      await setDoc(doc(db, 'fireEquipment', id), {
        orgId,
        siteId: input.siteId,
        code: input.code.trim().slice(0, 40),
        ...fields,
        ownerId: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    await logActivity(orgId, input.siteId, 'fire', input.id ? 'update_equipment' : 'create_equipment', `${input.code} (${input.zone})`, profile, id);
    return id;
  } catch (err) {
    handleFirestoreError(err, input.id ? OperationType.UPDATE : OperationType.CREATE, `fireEquipment/${id}`);
  }
}

export async function logFireInspection(
  equipment: FireEquipment,
  insp: {
    inspectorName: string;
    inspectedAt: string;
    pressureOk: boolean;
    sealOk: boolean;
    hoseOk: boolean;
    signageOk: boolean;
    accessOk: boolean;
    testValid: boolean;
    result: FireEquipment['status'];
    notes: string;
  },
  profile: UserProfile | null
): Promise<{ inspectionId: string; capaId?: string }> {
  const uid = requireUid();
  const inspId = generateDocId('finsp');
  let capaId: string | undefined;

  try {
    if (insp.result !== 'compliant') {
      capaId = generateDocId('capa');
      const due = new Date();
      due.setDate(due.getDate() + (insp.result === 'out_of_service' ? 3 : 14));
      await setDoc(doc(db, 'actions', capaId), {
        orgId: equipment.orgId,
        siteId: equipment.siteId,
        code: `CAPA-F-${equipment.code.slice(0, 8)}-${Date.now().toString().slice(-4)}`,
        sourceType: 'fire',
        sourceId: equipment.id,
        sourceRef: equipment.code,
        actionType: 'corrective',
        title: `Fire equipment ${equipment.code} (${insp.result.replace('_', ' ')})`,
        description: insp.notes.trim() || `Corrective maintenance required following inspection on ${insp.inspectedAt} in ${equipment.zone}.`,
        rootCause: 'Detected during periodic fire safety checklist inspection.',
        priority: insp.result === 'out_of_service' || insp.result === 'non_compliant' ? 'critical' : 'high',
        assigneeName: insp.inspectorName.trim().slice(0, 120),
        dueDate: due.toISOString().slice(0, 10),
        status: 'open',
        evidence: '',
        ownerId: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    await setDoc(doc(db, 'fireInspections', inspId), {
      orgId: equipment.orgId,
      equipmentId: equipment.id,
      equipmentCode: equipment.code,
      siteId: equipment.siteId,
      inspectorName: insp.inspectorName.trim().slice(0, 120),
      inspectedAt: insp.inspectedAt.slice(0, 30),
      pressureOk: insp.pressureOk,
      sealOk: insp.sealOk,
      hoseOk: insp.hoseOk,
      signageOk: insp.signageOk,
      accessOk: insp.accessOk,
      testValid: insp.testValid,
      result: insp.result,
      notes: insp.notes.trim().slice(0, 500),
      ...(capaId ? { linkedCapaId: capaId } : {}),
      ownerId: uid,
      createdAt: serverTimestamp(),
    });

    const nextDate = new Date(insp.inspectedAt || todayIso());
    nextDate.setMonth(nextDate.getMonth() + 6);
    await updateDoc(doc(db, 'fireEquipment', equipment.id), {
      status: insp.result,
      nextInspectionDate: nextDate.toISOString().slice(0, 10),
      updatedAt: serverTimestamp(),
    });

    await logActivity(equipment.orgId, equipment.siteId, 'fire', 'inspection', `${equipment.code}: ${insp.result}${capaId ? ' -> auto CAPA' : ''}`, profile, inspId);
    return { inspectionId: inspId, capaId };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `fireInspections/${inspId}`);
  }
}

// ---- CAPA ----
export async function saveCapa(
  orgId: string,
  input: Omit<CapaAction, 'id' | 'orgId' | 'ownerId' | 'createdAt' | 'updatedAt'> & { id?: string },
  existing: CapaAction | null,
  profile: UserProfile | null,
  isAdmin: boolean
): Promise<string> {
  const uid = requireUid();
  const id = input.id || generateDocId('capa');
  try {
    if (existing && input.id) {
      if (isAdmin) {
        await updateDoc(doc(db, 'actions', id), {
          title: input.title.trim().slice(0, 200),
          description: input.description.trim().slice(0, 600),
          rootCause: (input.rootCause || '').trim().slice(0, 400),
          priority: input.priority,
          assigneeName: input.assigneeName.trim().slice(0, 120),
          dueDate: input.dueDate.slice(0, 30),
          status: input.status,
          evidence: (input.evidence || '').trim().slice(0, 500),
          verificationNote: (input.verificationNote || '').trim().slice(0, 500),
          verifiedBy: input.status === 'verified' ? actorLabel(profile).slice(0, 120) : (input.verifiedBy || ''),
          effective: input.status === 'verified' ? Boolean(input.effective ?? true) : Boolean(input.effective ?? false),
          updatedAt: serverTimestamp(),
        });
      } else {
        await updateDoc(doc(db, 'actions', id), {
          title: input.title.trim().slice(0, 200),
          description: input.description.trim().slice(0, 600),
          rootCause: (input.rootCause || '').trim().slice(0, 400),
          priority: input.priority,
          assigneeName: input.assigneeName.trim().slice(0, 120),
          dueDate: input.dueDate.slice(0, 30),
          status: input.status === 'verified' ? 'completed' : input.status,
          evidence: (input.evidence || '').trim().slice(0, 500),
          updatedAt: serverTimestamp(),
        });
      }
    } else {
      await setDoc(doc(db, 'actions', id), {
        orgId,
        siteId: input.siteId,
        code: input.code.trim().slice(0, 40),
        sourceType: input.sourceType,
        ...(input.sourceId ? { sourceId: input.sourceId.slice(0, 128) } : {}),
        ...(input.sourceRef ? { sourceRef: input.sourceRef.slice(0, 120) } : {}),
        actionType: input.actionType,
        title: input.title.trim().slice(0, 200),
        description: input.description.trim().slice(0, 600),
        rootCause: (input.rootCause || '').trim().slice(0, 400),
        priority: input.priority,
        assigneeName: input.assigneeName.trim().slice(0, 120),
        dueDate: input.dueDate.slice(0, 30),
        status: isAdmin ? input.status : (input.status === 'verified' ? 'open' : input.status),
        evidence: (input.evidence || '').trim().slice(0, 500),
        ownerId: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    await logActivity(orgId, input.siteId, 'capa', existing ? 'update_capa' : 'create_capa', `${input.code}: ${input.title}`, profile, id);
    return id;
  } catch (err) {
    handleFirestoreError(err, existing ? OperationType.UPDATE : OperationType.CREATE, `actions/${id}`);
  }
}

// ---- Incidents ----
export async function saveIncident(
  orgId: string,
  input: Omit<Incident, 'id' | 'orgId' | 'ownerId' | 'createdAt' | 'updatedAt'> & { id?: string },
  profile: UserProfile | null
): Promise<string> {
  const uid = requireUid();
  const id = input.id || generateDocId('inc');
  const fields = {
    location: input.location.trim().slice(0, 160),
    type: input.type,
    title: input.title.trim().slice(0, 200),
    description: input.description.trim().slice(0, 800),
    lostWorkDays: Math.max(0, Math.round(Number(input.lostWorkDays || 0))),
    why1: (input.why1 || '').trim().slice(0, 240),
    why2: (input.why2 || '').trim().slice(0, 240),
    why3: (input.why3 || '').trim().slice(0, 240),
    why4: (input.why4 || '').trim().slice(0, 240),
    why5: (input.why5 || '').trim().slice(0, 240),
    rootCause: (input.rootCause || '').trim().slice(0, 400),
    immediateAction: (input.immediateAction || '').trim().slice(0, 400),
    status: input.status,
  };
  try {
    if (input.id) {
      await updateDoc(doc(db, 'incidents', id), { ...fields, updatedAt: serverTimestamp() });
    } else {
      await setDoc(doc(db, 'incidents', id), {
        orgId,
        siteId: input.siteId,
        code: input.code.trim().slice(0, 40),
        date: input.date.slice(0, 30),
        ...fields,
        ownerId: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    await logActivity(orgId, input.siteId, 'incidents', input.id ? 'update_incident' : 'create_incident', `${input.code}: ${input.title}`, profile, id);
    return id;
  } catch (err) {
    handleFirestoreError(err, input.id ? OperationType.UPDATE : OperationType.CREATE, `incidents/${id}`);
  }
}

// ---- Audits ----
export async function saveAudit(
  orgId: string,
  input: Omit<AuditRecord, 'id' | 'orgId' | 'ownerId' | 'createdAt' | 'updatedAt'> & { id?: string },
  profile: UserProfile | null
): Promise<string> {
  const uid = requireUid();
  const id = input.id || generateDocId('aud');
  const fields = {
    siteId: input.siteId,
    code: input.code.trim().slice(0, 40),
    standard: input.standard,
    standardVersion: (input.standardVersion || '').trim().slice(0, 40),
    auditorName: input.auditorName.trim().slice(0, 120),
    auditDate: input.auditDate.slice(0, 30),
    scope: input.scope.trim().slice(0, 300),
    findingsCount: Math.max(0, Math.round(Number(input.findingsCount || 0))),
    ncCount: Math.max(0, Math.round(Number(input.ncCount || 0))),
    scorePct: Math.max(0, Math.min(100, Number(input.scorePct || 0))),
    status: input.status,
    notes: (input.notes || '').trim().slice(0, 800),
  };
  try {
    if (input.id) {
      await updateDoc(doc(db, 'audits', id), { ...fields, updatedAt: serverTimestamp() });
    } else {
      await setDoc(doc(db, 'audits', id), { orgId, ...fields, ownerId: uid, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
    }
    await logActivity(orgId, input.siteId, 'audits', input.id ? 'update_audit' : 'create_audit', `${input.code} (${input.standard})`, profile, id);
    return id;
  } catch (err) {
    handleFirestoreError(err, input.id ? OperationType.UPDATE : OperationType.CREATE, `audits/${id}`);
  }
}

// ---- Emergency Plans & Drills ----
export async function saveEmergencyPlan(
  orgId: string,
  input: Omit<EmergencyPlan, 'id' | 'orgId' | 'ownerId' | 'createdAt' | 'updatedAt'> & { id?: string },
  profile: UserProfile | null
): Promise<string> {
  const uid = requireUid();
  const id = input.id || generateDocId('pln');
  const fields = {
    title: input.title.trim().slice(0, 200),
    planType: input.planType,
    scenarios: input.scenarios.trim().slice(0, 500),
    responseTeam: (input.responseTeam || '').trim().slice(0, 400),
    contactInfo: (input.contactInfo || '').trim().slice(0, 300),
    resources: (input.resources || '').trim().slice(0, 400),
    nextDrillDate: input.nextDrillDate.slice(0, 30),
    status: input.status,
  };
  try {
    if (input.id) {
      await updateDoc(doc(db, 'plans', id), { ...fields, updatedAt: serverTimestamp() });
    } else {
      await setDoc(doc(db, 'plans', id), {
        orgId,
        siteId: input.siteId,
        code: input.code.trim().slice(0, 40),
        ...fields,
        ownerId: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    await logActivity(orgId, input.siteId, 'emergency', input.id ? 'update_plan' : 'create_plan', `${input.code}: ${input.title}`, profile, id);
    return id;
  } catch (err) {
    handleFirestoreError(err, input.id ? OperationType.UPDATE : OperationType.CREATE, `plans/${id}`);
  }
}

export async function logEmergencyDrill(
  orgId: string,
  input: Omit<EmergencyDrill, 'id' | 'orgId' | 'ownerId' | 'createdAt'>,
  profile: UserProfile | null
): Promise<string> {
  const uid = requireUid();
  const id = generateDocId('drl');
  try {
    await setDoc(doc(db, 'drills', id), {
      orgId,
      planId: input.planId,
      planCode: input.planCode.slice(0, 40),
      siteId: input.siteId,
      scenario: input.scenario.trim().slice(0, 200),
      drillDate: input.drillDate.slice(0, 30),
      participantsCount: Math.max(0, Math.round(Number(input.participantsCount || 0))),
      responseTimeMin: Math.max(0, Number(input.responseTimeMin || 0)),
      outcome: input.outcome,
      positives: (input.positives || '').trim().slice(0, 500),
      improvements: (input.improvements || '').trim().slice(0, 500),
      ownerId: uid,
      createdAt: serverTimestamp(),
    });
    const nextDrill = new Date(input.drillDate || todayIso());
    nextDrill.setMonth(nextDrill.getMonth() + 6);
    await updateDoc(doc(db, 'plans', input.planId), {
      nextDrillDate: nextDrill.toISOString().slice(0, 10),
      status: 'active',
      updatedAt: serverTimestamp(),
    });
    await logActivity(orgId, input.siteId, 'emergency', 'log_drill', `${input.planCode}: ${input.outcome}`, profile, id);
    return id;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `drills/${id}`);
  }
}

// ---- Quality: PDCA, SWOT, Ishikawa ----
export async function savePdca(
  orgId: string,
  input: Omit<QualityPdca, 'id' | 'orgId' | 'ownerId' | 'createdAt' | 'updatedAt'> & { id?: string }
): Promise<string> {
  const uid = requireUid();
  const id = input.id || generateDocId('pdca');
  const fields = {
    siteId: input.siteId,
    code: input.code.trim().slice(0, 40),
    title: input.title.trim().slice(0, 200),
    phase: input.phase,
    planNote: (input.planNote || '').trim().slice(0, 500),
    doNote: (input.doNote || '').trim().slice(0, 500),
    checkNote: (input.checkNote || '').trim().slice(0, 500),
    actNote: (input.actNote || '').trim().slice(0, 500),
    targetMetric: (input.targetMetric || '').trim().slice(0, 160),
    status: input.status,
  };
  try {
    if (input.id) {
      await updateDoc(doc(db, 'qualityPdca', id), { ...fields, updatedAt: serverTimestamp() });
    } else {
      await setDoc(doc(db, 'qualityPdca', id), { orgId, ...fields, ownerId: uid, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
    }
    return id;
  } catch (err) {
    handleFirestoreError(err, input.id ? OperationType.UPDATE : OperationType.CREATE, `qualityPdca/${id}`);
  }
}

export async function saveSwot(
  orgId: string,
  input: Omit<SwotItem, 'id' | 'orgId' | 'ownerId' | 'createdAt' | 'updatedAt'> & { id?: string }
): Promise<string> {
  const uid = requireUid();
  const id = input.id || generateDocId('swot');
  const fields = {
    siteId: input.siteId,
    category: input.category,
    title: input.title.trim().slice(0, 200),
    description: (input.description || '').trim().slice(0, 500),
    impact: input.impact,
  };
  try {
    if (input.id) {
      await updateDoc(doc(db, 'swot', id), { ...fields, updatedAt: serverTimestamp() });
    } else {
      await setDoc(doc(db, 'swot', id), { orgId, ...fields, ownerId: uid, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
    }
    return id;
  } catch (err) {
    handleFirestoreError(err, input.id ? OperationType.UPDATE : OperationType.CREATE, `swot/${id}`);
  }
}

export async function deleteSwot(id: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'swot', id));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `swot/${id}`);
  }
}

export async function saveIshikawa(
  orgId: string,
  input: Omit<IshikawaAnalysis, 'id' | 'orgId' | 'ownerId' | 'createdAt' | 'updatedAt'> & { id?: string }
): Promise<string> {
  const uid = requireUid();
  const id = input.id || generateDocId('ish');
  const fields = {
    siteId: input.siteId,
    problemTitle: input.problemTitle.trim().slice(0, 200),
    man: (input.man || '').trim().slice(0, 400),
    machine: (input.machine || '').trim().slice(0, 400),
    method: (input.method || '').trim().slice(0, 400),
    material: (input.material || '').trim().slice(0, 400),
    environment: (input.environment || '').trim().slice(0, 400),
    measurement: (input.measurement || '').trim().slice(0, 400),
    conclusion: (input.conclusion || '').trim().slice(0, 500),
  };
  try {
    if (input.id) {
      await updateDoc(doc(db, 'ishikawa', id), { ...fields, updatedAt: serverTimestamp() });
    } else {
      await setDoc(doc(db, 'ishikawa', id), { orgId, ...fields, ownerId: uid, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
    }
    return id;
  } catch (err) {
    handleFirestoreError(err, input.id ? OperationType.UPDATE : OperationType.CREATE, `ishikawa/${id}`);
  }
}

// ---- Environment Metrics ----
export async function saveEnvMetric(
  orgId: string,
  input: Omit<EnvMetric, 'id' | 'orgId' | 'ownerId' | 'createdAt' | 'updatedAt'> & { id?: string }
): Promise<string> {
  const uid = requireUid();
  const id = input.id || generateDocId('env');
  const electricityKwh = Math.max(0, Number(input.electricityKwh || 0));
  const fields = {
    siteId: input.siteId,
    period: input.period.slice(0, 7),
    electricityKwh,
    waterM3: Math.max(0, Number(input.waterM3 || 0)),
    wasteTotalKg: Math.max(0, Number(input.wasteTotalKg || 0)),
    wasteRecycledKg: Math.max(0, Number(input.wasteRecycledKg || 0)),
    wasteHazardousKg: Math.max(0, Number(input.wasteHazardousKg || 0)),
    co2EstKg: input.co2EstKg !== undefined ? Number(input.co2EstKg) : Math.round(electricityKwh * 0.45),
    sourceNote: (input.sourceNote || '').trim().slice(0, 300),
  };
  try {
    if (input.id) {
      await updateDoc(doc(db, 'envMetrics', id), { ...fields, updatedAt: serverTimestamp() });
    } else {
      await setDoc(doc(db, 'envMetrics', id), { orgId, ...fields, ownerId: uid, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
    }
    return id;
  } catch (err) {
    handleFirestoreError(err, input.id ? OperationType.UPDATE : OperationType.CREATE, `envMetrics/${id}`);
  }
}

// ---- Organization Admin: Users & Invitations (tenant-scoped; never touches global /admins) ----
export async function updateUserAdmin(
  orgId: string,
  user: UserProfile,
  patch: { displayName: string; jobTitle: string; role: UserRole; status: UserStatus; siteIds: string[] },
  profile: UserProfile | null
): Promise<void> {
  try {
    await updateDoc(doc(db, 'users', user.id), {
      displayName: patch.displayName.trim().slice(0, 120),
      jobTitle: patch.jobTitle.trim().slice(0, 120),
      role: patch.role,
      status: patch.status,
      siteIds: patch.siteIds.slice(0, 25),
      updatedAt: serverTimestamp(),
    });
    await logActivity(orgId, 'global', 'admin', 'update_user', `${user.email} -> ${patch.role}/${patch.status}`, profile, user.id);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `users/${user.id}`);
  }
}

export async function createInvitation(
  orgId: string,
  input: { email: string; displayName: string; role: UserRole; siteIds: string[] },
  profile: UserProfile | null
): Promise<string> {
  const uid = requireUid();
  const id = generateDocId('inv');
  const exp = new Date();
  exp.setDate(exp.getDate() + 7);
  try {
    await setDoc(doc(db, 'userInvitations', id), {
      orgId,
      email: input.email.trim().toLowerCase().slice(0, 160),
      displayName: input.displayName.trim().slice(0, 120),
      role: input.role,
      siteIds: input.siteIds.slice(0, 25),
      status: 'pending',
      expiresAt: exp.toISOString(),
      ownerId: uid,
      createdAt: serverTimestamp(),
    });
    await logActivity(orgId, 'global', 'admin', 'create_invitation', `Invited ${input.email}`, profile, id);
    return id;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `userInvitations/${id}`);
  }
}

export async function revokeInvitation(orgId: string, inv: UserInvitation, profile: UserProfile | null): Promise<void> {
  try {
    await updateDoc(doc(db, 'userInvitations', inv.id), { status: 'revoked' });
    await logActivity(orgId, 'global', 'admin', 'revoke_invitation', `Revoked ${inv.email}`, profile, inv.id);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `userInvitations/${inv.id}`);
  }
}

// ---- Cloud & JSON Backups (Merge-Only Non-Destructive Restore) ----
function sanitizeForBackup(docObj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(docObj)) {
    if (k === 'id') continue;
    if (v && typeof v === 'object' && 'toDate' in v && typeof (v as { toDate: () => Date }).toDate === 'function') {
      out[k] = (v as { toDate: () => Date }).toDate().toISOString();
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function buildJsonBackupPayload(bundle: QhseDataBundle, label: string, orgId?: string) {
  const collections: Record<string, Array<{ id: string; data: Record<string, unknown> }>> = {};
  let totalDocs = 0;
  for (const colName of BACKUP_COLLECTIONS) {
    const items = (bundle[colName as keyof QhseDataBundle] as Array<{ id: string }>) || [];
    collections[colName] = items.map((item) => ({
      id: item.id,
      data: sanitizeForBackup(item as unknown as Record<string, unknown>),
    }));
    totalDocs += items.length;
  }
  return {
    formatVersion: '2.0',
    app: 'QHSE Pro',
    orgId: orgId || '',
    label,
    exportedAt: new Date().toISOString(),
    totalDocs,
    collections,
  };
}

export async function createCloudBackup(
  orgId: string,
  bundle: QhseDataBundle,
  label: string,
  profile: UserProfile | null
): Promise<string> {
  const uid = requireUid();
  const backupId = generateDocId('bkp');
  const payload = buildJsonBackupPayload(bundle, label, orgId);

  let totalChunks = 0;
  for (const colName of BACKUP_COLLECTIONS) {
    const items = payload.collections[colName] || [];
    totalChunks += Math.ceil(items.length / CHUNK_SIZE);
  }

  try {
    // 1. Initial record with status: 'creating'
    await setDoc(doc(db, 'backups', backupId), {
      orgId,
      label: label.trim().slice(0, 140) || `Backup ${todayIso()}`,
      ownerId: uid,
      createdByName: actorLabel(profile).slice(0, 120),
      totalDocs: payload.totalDocs,
      expectedDocsCount: payload.totalDocs,
      totalChunks,
      status: 'creating',
      collectionsCount: BACKUP_COLLECTIONS.length,
      formatVersion: '2.0',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    // 2. Write all subcollection chunks
    for (const colName of BACKUP_COLLECTIONS) {
      const items = payload.collections[colName] || [];
      for (let i = 0; i < items.length; i += CHUNK_SIZE) {
        const slice = items.slice(i, i + CHUNK_SIZE);
        const chunkIndex = Math.floor(i / CHUNK_SIZE);
        const chunkId = `${colName}-${chunkIndex}`;
        await setDoc(doc(db, 'backups', backupId, 'chunks', chunkId), {
          collectionName: colName,
          chunkIndex,
          docsCount: slice.length,
          docs: slice,
          createdAt: serverTimestamp(),
        });
      }
    }

    // 3. Mark completed authoritatively
    await updateDoc(doc(db, 'backups', backupId), {
      status: 'completed',
      updatedAt: serverTimestamp(),
    });

    await logActivity(
      orgId,
      'global',
      'backup',
      'create_backup',
      `${label} (${payload.totalDocs} docs, ${totalChunks} chunks)`,
      profile,
      backupId
    );
    return backupId;
  } catch (err) {
    try {
      await updateDoc(doc(db, 'backups', backupId), {
        status: 'failed',
        updatedAt: serverTimestamp(),
      });
    } catch {
      // Ignore secondary update error
    }
    handleFirestoreError(err, OperationType.CREATE, `backups/${backupId}`);
  }
}

/**
 * Validates the backup payload structure, schema, allowlisted collections,
 * and tenant org isolation before any write transactions occur.
 */
export function preflightValidateBackupPayload(
  targetOrgId: string,
  collectionsMap: Record<string, Array<{ id: string; data: Record<string, unknown> }>>
): void {
  if (!collectionsMap || typeof collectionsMap !== 'object') {
    throw new Error('INVALID_BACKUP_PAYLOAD: Root collections map missing or invalid.');
  }

  const allowedCollections = new Set<string>(BACKUP_COLLECTIONS);

  for (const [colName, items] of Object.entries(collectionsMap)) {
    if (!allowedCollections.has(colName)) {
      throw new Error(`INVALID_BACKUP_PAYLOAD: Unauthorized collection "${colName}".`);
    }
    if (!Array.isArray(items)) {
      throw new Error(`INVALID_BACKUP_PAYLOAD: Items in "${colName}" must be an array.`);
    }
    for (const item of items) {
      if (!item || typeof item !== 'object' || !item.id || typeof item.id !== 'string') {
        throw new Error(`INVALID_BACKUP_PAYLOAD: Invalid document entry in "${colName}".`);
      }
      if (!item.data || typeof item.data !== 'object') {
        throw new Error(`INVALID_BACKUP_PAYLOAD: Document data missing for "${item.id}" in "${colName}".`);
      }
      const docOrgId = item.data.orgId;
      if (docOrgId && docOrgId !== targetOrgId) {
        throw new Error(
          `BACKUP_ORG_MISMATCH: Document "${item.id}" belongs to "${docOrgId}", not target "${targetOrgId}".`
        );
      }
    }
  }
}

export async function restoreMergeFromPayload(
  orgId: string,
  collectionsMap: Record<string, Array<{ id: string; data: Record<string, unknown> }>>,
  profile: UserProfile | null
): Promise<{ merged: number; skipped: number }> {
  preflightValidateBackupPayload(orgId, collectionsMap);
  const uid = requireUid();
  let merged = 0;
  let skipped = 0;

  for (const colName of BACKUP_COLLECTIONS as readonly BackupCollectionName[]) {
    const items = collectionsMap[colName];
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (!item?.id || !item?.data) {
        skipped++;
        continue;
      }
      const ref = doc(db, colName, item.id);
      try {
        const existingSnap = await getDoc(ref);
        const isAppendOnly =
          colName === 'riskHistory' ||
          colName === 'activityLog' ||
          colName === 'fireInspections' ||
          colName === 'drills';

        if (existingSnap.exists()) {
          if (isAppendOnly) {
            skipped++;
            continue;
          }
          const existingData = existingSnap.data();
          if (existingData.orgId && existingData.orgId !== orgId) {
            skipped++;
            continue;
          }
          const mergeData: Record<string, unknown> = {
            ...item.data,
            orgId,
            ownerId: existingData.ownerId || uid,
            createdAt: existingData.createdAt || serverTimestamp(),
            updatedAt: serverTimestamp(),
          };
          await setDoc(ref, mergeData, { merge: true });
          merged++;
        } else {
          const createData: Record<string, unknown> = {
            ...item.data,
            orgId,
            ownerId: uid,
            createdAt: serverTimestamp(),
          };
          if (!isAppendOnly) {
            createData.updatedAt = serverTimestamp();
          }
          await setDoc(ref, createData);
          merged++;
        }
      } catch {
        skipped++;
      }
    }
  }

  await logActivity(
    orgId,
    'global',
    'backup',
    'restore_merge',
    `Merged ${merged} docs (${skipped} skipped)`,
    profile
  );
  return { merged, skipped };
}

export async function restoreFromCloudBackup(
  orgId: string,
  backupId: string,
  profile: UserProfile | null
): Promise<{ merged: number; skipped: number }> {
  try {
    // 1. Preflight parent backup document check
    const backupSnap = await getDoc(doc(db, 'backups', backupId));
    if (!backupSnap.exists()) {
      throw new Error('BACKUP_NOT_FOUND');
    }
    const manifest = backupSnap.data() as BackupManifest;
    if (manifest.status && manifest.status !== 'completed') {
      throw new Error(`CANNOT_RESTORE_UNCOMPLETED_BACKUP: Backup status is "${manifest.status}".`);
    }

    // 2. Un-capped chunk retrieval with cursor pagination
    const chunksCol = collection(db, 'backups', backupId, 'chunks');
    const PAGE_SIZE = 100;
    let lastVisible: QueryDocumentSnapshot | undefined;
    let hasMore = true;
    let chunksReadCount = 0;
    const collectionsMap: Record<string, Array<{ id: string; data: Record<string, unknown> }>> = {};

    while (hasMore) {
      const q = lastVisible
        ? query(chunksCol, startAfter(lastVisible), limit(PAGE_SIZE))
        : query(chunksCol, limit(PAGE_SIZE));

      const snap = await getDocs(q);
      if (snap.empty) {
        break;
      }

      chunksReadCount += snap.docs.length;
      snap.docs.forEach((d) => {
        const data = d.data();
        const colName = data.collectionName as string;
        const docs = (data.docs as Array<{ id: string; data: Record<string, unknown> }>) || [];
        if (!collectionsMap[colName]) collectionsMap[colName] = [];
        collectionsMap[colName].push(...docs);
      });

      if (snap.docs.length < PAGE_SIZE) {
        hasMore = false;
      } else {
        lastVisible = snap.docs[snap.docs.length - 1];
      }
    }

    if (manifest.totalChunks !== undefined && chunksReadCount !== manifest.totalChunks) {
      throw new Error(
        `CHUNK_COUNT_MISMATCH: Expected ${manifest.totalChunks} chunks but read ${chunksReadCount}.`
      );
    }

    return await restoreMergeFromPayload(orgId, collectionsMap, profile);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `backups/${backupId}/chunks`);
  }
}

/**
 * Cascading deletion of a cloud backup: purges all chunks in pages of 400 before
 * removing the parent backup document.
 */
export async function deleteCloudBackup(
  orgId: string,
  backupId: string,
  profile: UserProfile | null
): Promise<void> {
  try {
    const bkpRef = doc(db, 'backups', backupId);
    const bkpSnap = await getDoc(bkpRef);
    if (!bkpSnap.exists()) return;

    if (bkpSnap.data()?.orgId !== orgId) {
      throw new Error('PERMISSION_DENIED: Backup belongs to another organization.');
    }

    // Purge chunks in batches of 400
    const chunksCol = collection(db, 'backups', backupId, 'chunks');
    let hasMore = true;
    while (hasMore) {
      const snap = await getDocs(query(chunksCol, limit(400)));
      if (snap.empty) break;

      const batch = writeBatch(db);
      for (const d of snap.docs) {
        batch.delete(d.ref);
      }
      await batch.commit();

      if (snap.docs.length < 400) {
        hasMore = false;
      }
    }

    // Delete parent backup document
    await deleteDoc(bkpRef);
    await logActivity(
      orgId,
      'global',
      'backup',
      'delete_backup',
      `Deleted backup ${backupId}`,
      profile,
      backupId
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `backups/${backupId}`);
  }
}

// ---- Explicit One-Click Sample Data Seeder (Scoped to Tenant orgId) ----
export async function seedSampleOperationalData(orgId: string, profile: UserProfile | null): Promise<void> {
  const uid = requireUid();
  const batch = writeBatch(db);
  const now = serverTimestamp();
  const actor = actorLabel(profile);
  const p = orgId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 10) || 'org';

  const s1 = `site-${p}-alg`;
  const s2 = `site-${p}-orn`;
  const s3 = `site-${p}-hmd`;

  const sites = [
    { id: s1, code: 'ALG-01', name: 'Algiers Logistics Hub', region: 'Algiers', managerName: 'Karim Benali', managerEmail: 'k.benali@example.dz', workHoursMonth: 24000, active: true },
    { id: s2, code: 'ORN-02', name: 'Oran Manufacturing Plant', region: 'Oran', managerName: 'Amina Khelifi', managerEmail: 'a.khelifi@example.dz', workHoursMonth: 38000, active: true },
    { id: s3, code: 'HMD-03', name: 'Hassi Messaoud Energy Yard', region: 'Ouargla', managerName: 'Youssef Mansouri', managerEmail: 'y.mansouri@example.dz', workHoursMonth: 46000, active: true },
  ];
  for (const s of sites) {
    batch.set(doc(db, 'sites', s.id), { ...s, orgId, ownerId: uid, createdAt: now, updatedAt: now });
  }

  const risks = [
    {
      id: `risk-${p}-1`, siteId: s2, code: 'RSK-001', process: 'Production', activity: 'Press Operation',
      hazardSource: 'Unguarded hydraulic press', potentialHazard: 'Hand crush / amputation', consequences: 'Severe permanent injury',
      category: 'safety', referenceType: 'legal', referenceSource: 'Law 88-07 / ISO 45001', ownerName: 'Amina Khelifi',
      initialSeverity: 5, initialProbability: 4, initialScore: 20,
      controlElimination: '', controlSubstitution: '', controlEngineering: 'Light curtain & interlocked guard',
      controlAdministrative: 'Lockout-Tagout (LOTO) SOP', controlPpe: 'Cut-resistant gloves',
      residualSeverity: 4, residualProbability: 1, residualScore: 4, reductionPct: 80,
      reviewDate: '2027-03-15', reviewNote: 'Quarterly guard test verified.', status: 'active', archiveReason: '',
    },
    {
      id: `risk-${p}-2`, siteId: s3, code: 'RSK-002', process: 'Storage', activity: 'Flammable Drums Transfer',
      hazardSource: 'Static discharge near solvents', potentialHazard: 'Flash fire / explosion', consequences: 'Fatal injury & asset loss',
      category: 'fire', referenceType: 'legal', referenceSource: 'ATEX / Decree 98-339', ownerName: 'Youssef Mansouri',
      initialSeverity: 5, initialProbability: 3, initialScore: 15,
      controlElimination: '', controlSubstitution: 'Low-volatility cleaning agent', controlEngineering: 'Bonding & grounding cables',
      controlAdministrative: 'Hot work permit system', controlPpe: 'Anti-static FR coveralls',
      residualSeverity: 3, residualProbability: 2, residualScore: 6, reductionPct: 60,
      reviewDate: '2027-02-01', reviewNote: 'Ground continuity checked.', status: 'active', archiveReason: '',
    },
    {
      id: `risk-${p}-3`, siteId: s1, code: 'RSK-003', process: 'Warehousing', activity: 'Forklift Traffic',
      hazardSource: 'Mixed pedestrian/vehicle aisle', potentialHazard: 'Pedestrian collision', consequences: 'Hospitalization / LTI',
      category: 'safety', referenceType: 'recommendation', referenceSource: 'INRS ED 6146', ownerName: 'Karim Benali',
      initialSeverity: 4, initialProbability: 3, initialScore: 12,
      controlElimination: '', controlSubstitution: '', controlEngineering: 'Pedestrian barriers & convex mirrors',
      controlAdministrative: '10 km/h speed limit & signage', controlPpe: 'High-vis vest & safety shoes',
      residualSeverity: 3, residualProbability: 1, residualScore: 3, reductionPct: 75,
      reviewDate: '2027-04-10', reviewNote: 'Markings renewed.', status: 'active', archiveReason: '',
    },
    {
      id: `risk-${p}-4`, siteId: s2, code: 'RSK-004', process: 'Utilities', activity: 'Waste Oil Handling',
      hazardSource: 'Cracked containment bund', potentialHazard: 'Soil / groundwater contamination', consequences: 'Environmental fine & spill',
      category: 'environment', referenceType: 'legal', referenceSource: 'Law 03-10 / Law 01-19', ownerName: 'Amina Khelifi',
      initialSeverity: 4, initialProbability: 4, initialScore: 16,
      controlElimination: '', controlSubstitution: '', controlEngineering: 'Epoxy-lined secondary bund (110%)',
      controlAdministrative: 'Spill kit inspection log', controlPpe: 'Chemical splash goggles & nitrile gloves',
      residualSeverity: 3, residualProbability: 2, residualScore: 6, reductionPct: 62.5,
      reviewDate: '2027-01-20', reviewNote: 'Pending repair verification.', status: 'active', archiveReason: '',
    },
  ];
  for (const r of risks) {
    batch.set(doc(db, 'risks', r.id), { ...r, orgId, ownerId: uid, createdAt: now, updatedAt: now });
    batch.set(doc(db, 'riskHistory', `rh-${r.id}`), {
      orgId, riskId: r.id, siteId: r.siteId, action: 'created',
      note: `${r.code} registered (Initial R=${r.initialScore}, Residual=${r.residualScore})`,
      newScore: r.residualScore, newStatus: 'active', ownerId: uid, actorName: actor, createdAt: now,
    });
  }

  const fireAssets = [
    { id: `feq-${p}-1`, siteId: s1, code: 'EXT-ALG-01', zone: 'Main Warehouse', type: 'powder', manufacturer: 'SICLI', capacity: '9 kg', mfgDate: '2023-04-01', nextInspectionDate: '2027-03-01', hydroTestDate: '2028-04-01', status: 'compliant' },
    { id: `feq-${p}-2`, siteId: s1, code: 'EXT-ALG-02', zone: 'Server Room', type: 'co2', manufacturer: 'Eurofeu', capacity: '5 kg', mfgDate: '2022-06-15', nextInspectionDate: '2026-12-20', hydroTestDate: '2027-06-15', status: 'needs_maintenance' },
    { id: `feq-${p}-3`, siteId: s2, code: 'RIA-ORN-01', zone: 'Assembly Hall B', type: 'ria', manufacturer: 'Desautel', capacity: 'DN25 / 30m', mfgDate: '2021-01-10', nextInspectionDate: '2027-02-10', hydroTestDate: '2026-11-10', status: 'non_compliant' },
    { id: `feq-${p}-4`, siteId: s3, code: 'HYD-HMD-01', zone: 'Tank Farm North', type: 'hydrant', manufacturer: 'Bayard', capacity: 'DN100', mfgDate: '2020-09-01', nextInspectionDate: '2027-05-01', hydroTestDate: '2028-09-01', status: 'compliant' },
    { id: `feq-${p}-5`, siteId: s3, code: 'PNL-HMD-01', zone: 'Control Room', type: 'panel', manufacturer: 'Siemens', capacity: '128 zones', mfgDate: '2024-01-05', nextInspectionDate: '2027-01-15', hydroTestDate: '', status: 'compliant' },
  ];
  for (const f of fireAssets) {
    batch.set(doc(db, 'fireEquipment', f.id), { ...f, orgId, ownerId: uid, createdAt: now, updatedAt: now });
  }

  const actions = [
    {
      id: `capa-${p}-1`, siteId: s2, code: 'CAPA-2026-01', sourceType: 'fire', sourceId: `feq-${p}-3`, sourceRef: 'RIA-ORN-01',
      actionType: 'corrective', title: 'Replace leaking hose reel valve & re-test', description: 'Hydrostatic test overdue and minor seepage detected at DN25 valve.',
      rootCause: 'Seal degradation due to heat cycling', priority: 'critical', assigneeName: 'Amina Khelifi', dueDate: '2026-12-18', status: 'open', evidence: '',
    },
    {
      id: `capa-${p}-2`, siteId: s1, code: 'CAPA-2026-02', sourceType: 'risk', sourceId: `risk-${p}-3`, sourceRef: 'RSK-003',
      actionType: 'preventive', title: 'Install convex mirrors at loading dock', description: 'Eliminate blind spot at Dock 3 forklift exit.',
      rootCause: 'Layout obstruction from rack expansion', priority: 'high', assigneeName: 'Karim Benali', dueDate: '2027-01-25', status: 'in_progress', evidence: 'Mirrors ordered (PO-442).',
    },
    {
      id: `capa-${p}-3`, siteId: s3, code: 'CAPA-2026-03', sourceType: 'incident', sourceRef: 'INC-2026-02',
      actionType: 'corrective', title: 'Refresher grounding verification training', description: 'Train all yard operators on bonding clamp resistance check.',
      rootCause: 'Incomplete onboarding checklist', priority: 'medium', assigneeName: 'Youssef Mansouri', dueDate: '2027-01-10', status: 'completed', evidence: 'Attendance sheet signed (18 staff).',
    },
  ];
  for (const a of actions) {
    batch.set(doc(db, 'actions', a.id), { ...a, orgId, ownerId: uid, createdAt: now, updatedAt: now });
  }

  const incidents = [
    {
      id: `inc-${p}-1`, siteId: s2, code: 'INC-2026-01', date: '2026-11-12', location: 'Line 2 Press', type: 'lti',
      title: 'Finger laceration during die swap', description: 'Technician cut hand on sharp burr while adjusting fixture without cut-resistant gloves.',
      lostWorkDays: 4, why1: 'No cut-resistant gloves worn', why2: 'Gloves were out of stock in cabinet', why3: 'Min-stock alert not configured', why4: 'Manual monthly inventory', why5: 'No PPE tracking process',
      rootCause: 'Missing automated PPE replenishment threshold', immediateAction: 'First aid, clinic referral, emergency PPE batch ordered', status: 'investigating',
    },
    {
      id: `inc-${p}-2`, siteId: s3, code: 'INC-2026-02', date: '2026-12-03', location: 'Solvent Bay', type: 'near_miss',
      title: 'Missing bonding clamp during drum transfer', description: 'Supervisor halted transfer before static spark could occur.',
      lostWorkDays: 0, why1: 'Clamp detached', why2: 'Spring worn out', why3: 'No pre-use checklist', why4: '', why5: '',
      rootCause: 'Lack of daily pre-use bonding check', immediateAction: 'Transfer paused, spare clamp installed', status: 'open',
    },
    {
      id: `inc-${p}-3`, siteId: s1, code: 'INC-2026-03', date: '2026-12-10', location: 'Dock 2', type: 'stop_card',
      title: 'Stop Card: Blocked emergency exit door', description: 'Pallets temporarily stacked in front of East exit; removed immediately.',
      lostWorkDays: 0, immediateAction: 'Aisle cleared and floor hatched', status: 'closed',
    },
  ];
  for (const inc of incidents) {
    batch.set(doc(db, 'incidents', inc.id), { ...inc, orgId, ownerId: uid, createdAt: now, updatedAt: now });
  }

  batch.set(doc(db, 'audits', `aud-${p}-1`), {
    orgId, siteId: s2, code: 'AUD-2026-01', standard: 'ISO 45001', standardVersion: '2018 (Amd 2024)',
    auditorName: 'Lead Auditor DZ', auditDate: '2026-11-28', scope: 'Production & Fire Safety Readiness',
    findingsCount: 6, ncCount: 2, scorePct: 84, status: 'completed', notes: '2 minor NCs on RIA maintenance and PPE stock.',
    ownerId: uid, createdAt: now, updatedAt: now,
  });

  batch.set(doc(db, 'plans', `pln-${p}-1`), {
    orgId, siteId: s3, code: 'PII-HMD-01', title: 'Internal Intervention Plan — Hydrocarbon Yard',
    planType: 'PII', scenarios: 'Tank pool fire, H2S leak, medical evacuation', responseTeam: 'Chief Incident Commander + 12 ERT members',
    contactInfo: 'Civil Protection 14 · Control Room Ext 911', resources: 'Foam cannon, SCBA x8, ambulance standby',
    nextDrillDate: '2026-12-15', status: 'review_due', ownerId: uid, createdAt: now, updatedAt: now,
  });

  batch.set(doc(db, 'qualityPdca', `pdca-${p}-1`), {
    orgId, siteId: s2, code: 'PDCA-01', title: 'Reduce hydraulic oil leaks by 40%', phase: 'check',
    planNote: 'Audit all hoses & fittings on Lines 1–3', doNote: 'Replaced 14 aged seals during shutdown',
    checkNote: 'Leak incidents dropped 32% over 60 days', actNote: 'Standardize 6-month thermography check',
    targetMetric: 'Leaks / month <= 3', status: 'active', ownerId: uid, createdAt: now, updatedAt: now,
  });

  batch.set(doc(db, 'swot', `swot-${p}-1`), {
    orgId, siteId: s1, category: 'strength', title: 'Strong stop-card reporting culture',
    description: 'Operators actively report near misses without blame.', impact: 'high', ownerId: uid, createdAt: now, updatedAt: now,
  });
  batch.set(doc(db, 'swot', `swot-${p}-2`), {
    orgId, siteId: s2, category: 'weakness', title: 'Aging fire hose reels in Hall B',
    description: 'Requires budgeted valve modernization.', impact: 'medium', ownerId: uid, createdAt: now, updatedAt: now,
  });

  batch.set(doc(db, 'ishikawa', `ish-${p}-1`), {
    orgId, siteId: s2, problemTitle: 'Delayed CAPA closure on fire equipment',
    man: 'High workload during shutdown', machine: 'Spare valves not stocked',
    method: 'No escalation reminder before due date', material: 'Legacy fittings hard to source',
    environment: 'Heat accelerating seal wear', measurement: 'Monthly review only',
    conclusion: 'Implement automated due-date tracking and critical spares kit.',
    ownerId: uid, createdAt: now, updatedAt: now,
  });

  const envRows = [
    { id: `env-${p}-alg-10`, siteId: s1, period: '2026-10', electricityKwh: 18400, waterM3: 410, wasteTotalKg: 2400, wasteRecycledKg: 1440, wasteHazardousKg: 120, co2EstKg: 8280, sourceNote: 'Utility invoice #10' },
    { id: `env-${p}-alg-11`, siteId: s1, period: '2026-11', electricityKwh: 17200, waterM3: 390, wasteTotalKg: 2250, wasteRecycledKg: 1510, wasteHazardousKg: 95, co2EstKg: 7740, sourceNote: 'Utility invoice #11' },
    { id: `env-${p}-orn-11`, siteId: s2, period: '2026-11', electricityKwh: 42800, waterM3: 980, wasteTotalKg: 6800, wasteRecycledKg: 4200, wasteHazardousKg: 540, co2EstKg: 19260, sourceNote: 'Meter log Nov' },
    { id: `env-${p}-hmd-11`, siteId: s3, period: '2026-11', electricityKwh: 51200, waterM3: 1210, wasteTotalKg: 5100, wasteRecycledKg: 2700, wasteHazardousKg: 680, co2EstKg: 23040, sourceNote: 'Yard report Nov' },
  ];
  for (const e of envRows) {
    batch.set(doc(db, 'envMetrics', e.id), { ...e, orgId, ownerId: uid, createdAt: now, updatedAt: now });
  }

  batch.set(doc(db, 'activityLog', generateDocId('log')), {
    orgId, siteId: 'global', module: 'admin', action: 'seed_demo',
    summary: 'Loaded multi-site QHSE Pro operational sample data (3 sites).',
    ownerId: uid, actorName: actor, createdAt: now,
  });

  try {
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'batch_seed');
  }
}
