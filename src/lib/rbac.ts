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

export function getAccessibleModules(role: UserRole, isPlatformOwner = false): ModuleId[] {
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
  if (isPlatformOwner) {
    return ['platform_console', ...baseAdmin];
  }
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
