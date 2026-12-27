import type { ModuleId, Organization, UserProfile, UserRole } from '../types/qhse';
import { todayIso } from './riskUtils';

export const BOOTSTRAP_ADMIN_EMAIL = 'hamouda14250@gmail.com';

export function isPlatformOwnerEmail(authEmail?: string | null, emailVerified?: boolean): boolean {
  return Boolean(emailVerified && authEmail === BOOTSTRAP_ADMIN_EMAIL);
}

export function isUserAdmin(profile: UserProfile | null, authEmail?: string | null, emailVerified?: boolean): boolean {
  if (isPlatformOwnerEmail(authEmail, emailVerified)) return true;
  return profile?.role === 'admin' && profile?.status === 'active';
}

export function isSubscriptionActive(org: Organization | null): boolean {
  if (!org) return false;
  if (org.subscriptionStatus === 'suspended' || org.subscriptionStatus === 'expired') return false;
  if (org.subscriptionExpiresAt && org.subscriptionExpiresAt < todayIso()) return false;
  return true;
}

export function getDaysUntilExpiry(expiresAt?: string | null): number {
  if (!expiresAt) return 0;
  const now = new Date(`${todayIso()}T00:00:00Z`).getTime();
  const exp = new Date(`${expiresAt.slice(0, 10)}T00:00:00Z`).getTime();
  if (Number.isNaN(exp)) return 0;
  return Math.ceil((exp - now) / (1000 * 60 * 60 * 24));
}

export function isExpiringSoon(org: Organization | null, days = 30): boolean {
  if (!org) return false;
  if (!isSubscriptionActive(org)) return false;
  const left = getDaysUntilExpiry(org.subscriptionExpiresAt);
  return left >= 0 && left <= days;
}

export function getAccessibleModules(role: UserRole, isPlatformOwner = false): ModuleId[] {
  if (isPlatformOwner) {
    return ['platform_console'];
  }
  const baseAdmin: ModuleId[] = [
    'general_dashboard',
    'admin_portal',
    'site_dashboard',
    'risks',
    'fire_safety',
    'incidents',
    'audits',
    'capa',
    'emergency',
    'quality',
    'environment',
    'reports',
  ];
  if (role === 'admin') {
    return baseAdmin;
  }
  return [
    'site_dashboard',
    'risks',
    'fire_safety',
    'incidents',
    'capa',
    'emergency',
    'reports',
  ];
}

export function canAccessModule(role: UserRole, moduleId: ModuleId, isPlatformOwner = false): boolean {
  return getAccessibleModules(role, isPlatformOwner).includes(moduleId);
}

export function canArchiveRisk(role: UserRole): boolean {
  return role === 'admin';
}

export function canVerifyCapa(role: UserRole): boolean {
  return role === 'admin';
}

export function canManageSitesAndUsers(role: UserRole): boolean {
  return role === 'admin';
}

export function canManageBackups(role: UserRole): boolean {
  return role === 'admin';
}

export function canCloseIncident(role: UserRole): boolean {
  return role === 'admin';
}
