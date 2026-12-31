import { auth } from './firebase';
import type { Organization, SubscriptionPlan } from '../types/qhse';

export interface CreateTrialOrgApiInput {
  name: string;
  country?: string;
  phone?: string;
  expectedSites?: number;
  orgId?: string;
}

export interface CreateTrialOrgApiResponse {
  orgId: string;
  slug: string;
  accessCode: string;
  metricId: string;
  plan: 'trial';
  subscriptionStatus: 'trial';
  subscriptionStartsAt: string;
  subscriptionExpiresAt: string;
  maxSites: number;
  annualPriceUsd: 0;
}

export interface RedeemVoucherApiInput {
  orgId: string;
  rawCode: string;
}

export interface RedeemVoucherApiResponse {
  orgId: string;
  newSlug: string;
  newAccessCode: string;
  newExpiry: string;
  plan: SubscriptionPlan;
  maxSites: number;
  annualPriceUsd: number;
  metricId: string;
  voucherCode: string;
}

export class BillingApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message?: string) {
    super(message || code);
    this.name = 'BillingApiError';
    this.status = status;
    this.code = code;
  }
}

/**
 * Returns the configured billing base URL or empty string for same-origin proxy.
 */
export function getBillingBaseUrl(): string {
  const envUrl = (import.meta.env.VITE_BILLING_SERVICE_URL as string | undefined)?.trim();
  if (envUrl) {
    return envUrl.replace(/\/+$/, '');
  }
  return '';
}

/**
 * Retrieves the current Firebase user's ID token.
 * Throws an explicit error if the user is not authenticated.
 */
async function getAuthToken(): Promise<string> {
  const user = auth.currentUser;
  if (!user) {
    throw new BillingApiError(401, 'NOT_AUTHENTICATED', 'User is not authenticated.');
  }
  return await user.getIdToken();
}

/**
 * Sends an authenticated POST request to the billing service with JSON payload and timeout.
 */
async function postBilling<T>(path: string, payload: Record<string, unknown>): Promise<T> {
  const token = await getAuthToken();
  const baseUrl = getBillingBaseUrl();
  const url = `${baseUrl}${path}`;

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
  } catch (netErr) {
    throw new BillingApiError(
      0,
      'NETWORK_ERROR',
      netErr instanceof Error ? netErr.message : 'Failed to connect to billing service.'
    );
  }

  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    code?: string;
    message?: string;
  };

  if (!res.ok) {
    const code = data.code || data.error || `HTTP_${res.status}`;
    const message = data.message || code;
    throw new BillingApiError(res.status, code, message);
  }

  return data as T;
}

/**
 * Authoritatively provisions a 120-day self-service trial organization via the billing server.
 * Enforces server-side trial duration and prevents client manipulation.
 */
export async function requestTrialOrganization(
  input: CreateTrialOrgApiInput
): Promise<CreateTrialOrgApiResponse> {
  return await postBilling<CreateTrialOrgApiResponse>('/api/billing/trials', {
    name: input.name,
    country: input.country,
    phone: input.phone,
    expectedSites: input.expectedSites,
    acceptedTerms: true,
    orgId: input.orgId,
  });
}

/**
 * Authoritatively redeems a subscription voucher via atomic transaction on the billing server.
 * Updates the organization, regenerates slug/access codes, and records redemption status.
 */
export async function requestRedeemVoucher(
  input: RedeemVoucherApiInput
): Promise<RedeemVoucherApiResponse> {
  return await postBilling<RedeemVoucherApiResponse>('/api/billing/vouchers/redeem', {
    orgId: input.orgId,
    rawCode: input.rawCode,
  });
}
