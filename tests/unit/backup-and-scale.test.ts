import { describe, expect, it } from 'vitest';
import { preflightValidateBackupPayload } from '../../src/lib/firestoreService';
import { getBillingBaseUrl } from '../../src/lib/billingApiClient';
import { getLocalizedPollQuestion, getLocalizedPollOptions } from '../../src/lib/pollLocalization';
import type { PlatformPoll } from '../../src/types/qhse';

describe('Backup Preflight Validation (STO-03)', () => {
  const validOrgId = 'org-tenant-123';

  it('passes validation for valid backup payload matching tenant orgId', () => {
    const payload = {
      sites: [
        { id: 'site-1', data: { name: 'Site 1', orgId: validOrgId } },
        { id: 'site-2', data: { name: 'Site 2', orgId: validOrgId } },
      ],
      risks: [
        { id: 'risk-1', data: { title: 'Risk 1', orgId: validOrgId } },
      ],
    };

    expect(() => preflightValidateBackupPayload(validOrgId, payload)).not.toThrow();
  });

  it('rejects payload with foreign orgId in document data (cross-tenant leak protection)', () => {
    const payload = {
      sites: [
        { id: 'site-1', data: { name: 'Site 1', orgId: 'org-attacker-999' } },
      ],
    };

    expect(() => preflightValidateBackupPayload(validOrgId, payload)).toThrow(
      /BACKUP_ORG_MISMATCH/
    );
  });

  it('rejects payload containing unallowlisted collection', () => {
    const payload = {
      users: [],
      injectedSecretCollection: [
        { id: 'evil-1', data: { secret: 'pwned', orgId: validOrgId } },
      ],
    };

    expect(() => preflightValidateBackupPayload(validOrgId, payload as any)).toThrow(
      /Unauthorized collection/
    );
  });

  it('rejects malformed items or missing id/data', () => {
    const payload = {
      sites: [{ id: '', data: {} }],
    };

    expect(() => preflightValidateBackupPayload(validOrgId, payload as any)).toThrow(
      /Invalid document entry/
    );
  });
});

describe('Billing API Client Config', () => {
  it('returns normalized base URL without trailing slashes', () => {
    const url = getBillingBaseUrl();
    expect(typeof url).toBe('string');
    expect(url.endsWith('/')).toBe(false);
  });
});

describe('Poll Localization & Safe Fallback', () => {
  const mockPoll: PlatformPoll = {
    id: 'poll-1',
    question: 'ما رأيك في بيئة العمل الحالية؟',
    options: ['ممتازة', 'جيدة', 'تحتاج تحسين'],
    questionEn: 'What do you think of the current work environment?',
    optionsEn: ['Excellent', 'Good', 'Needs improvement'],
    allowRating: true,
    allowComment: true,
    active: true,
    publishedAt: '2026-01-01',
    ownerId: 'owner-1',
    createdAt: '2026-01-01',
  };

  it('returns localized question when matching language is available', () => {
    expect(getLocalizedPollQuestion(mockPoll, 'en')).toBe('What do you think of the current work environment?');
    expect(getLocalizedPollQuestion(mockPoll, 'ar')).toBe('ما رأيك في بيئة العمل الحالية؟');
  });

  it('falls back to canonical question when French translation is absent', () => {
    expect(getLocalizedPollQuestion(mockPoll, 'fr')).toBe('ما رأيك في بيئة العمل الحالية؟');
  });

  it('returns localized options with index alignment', () => {
    const enOpts = getLocalizedPollOptions(mockPoll, 'en');
    expect(enOpts).toEqual(['Excellent', 'Good', 'Needs improvement']);
    expect(enOpts.length).toBe(mockPoll.options.length);

    const frOpts = getLocalizedPollOptions(mockPoll, 'fr');
    expect(frOpts).toEqual(['ممتازة', 'جيدة', 'تحتاج تحسين']);
  });
});
