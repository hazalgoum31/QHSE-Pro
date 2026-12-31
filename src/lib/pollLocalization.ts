import type { Lang, PlatformPoll } from '../types/qhse';

function pickNonEmpty(value: string | undefined): string {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : '';
}

function getLangQuestionField(poll: PlatformPoll, lang: Lang): string {
  if (lang === 'ar') return pickNonEmpty(poll.questionAr);
  if (lang === 'fr') return pickNonEmpty(poll.questionFr);
  return pickNonEmpty(poll.questionEn);
}

function getLangOptionsField(poll: PlatformPoll, lang: Lang): string[] | undefined {
  if (lang === 'ar') return poll.optionsAr;
  if (lang === 'fr') return poll.optionsFr;
  return poll.optionsEn;
}

/**
 * Returns the poll question localized for the active UI language,
 * falling back cleanly to the canonical `question` (and any other available language).
 */
export function getLocalizedPollQuestion(poll: PlatformPoll, lang: Lang): string {
  const direct = getLangQuestionField(poll, lang);
  if (direct) return direct;
  return (
    pickNonEmpty(poll.question) ||
    pickNonEmpty(poll.questionAr) ||
    pickNonEmpty(poll.questionFr) ||
    pickNonEmpty(poll.questionEn)
  );
}

/**
 * Returns the poll options localized for the active UI language while preserving
 * exact index alignment with canonical `poll.options` (required for anonymous voting).
 */
export function getLocalizedPollOptions(poll: PlatformPoll, lang: Lang): string[] {
  const localized = getLangOptionsField(poll, lang);
  return poll.options.map((fallback, idx) => {
    const candidate = Array.isArray(localized) ? pickNonEmpty(localized[idx]) : '';
    return candidate || fallback;
  });
}

/**
 * Detects whether a poll has an explicit translation stored for the requested language.
 * Also recognizes legacy single-language polls whose text matches Arabic/Latin script heuristics.
 */
export function hasPollTranslation(poll: PlatformPoll, lang: Lang): boolean {
  if (getLangQuestionField(poll, lang)) return true;
  const fallback = pickNonEmpty(poll.question);
  if (!fallback) return false;
  const hasArabicScript = /[\u0600-\u06FF]/.test(fallback);
  if (lang === 'ar') return hasArabicScript;
  // Legacy polls without questionFr/questionEn are only treated as translated when not Arabic script
  return !hasArabicScript;
}

export function getAvailablePollLanguages(poll: PlatformPoll): Lang[] {
  const langs: Lang[] = [];
  if (poll.questionAr?.trim() || (hasPollTranslation(poll, 'ar') && !poll.questionFr && !poll.questionEn)) {
    langs.push('ar');
  }
  if (poll.questionFr?.trim()) langs.push('fr');
  if (poll.questionEn?.trim()) langs.push('en');
  if (langs.length === 0) {
    langs.push(/[\u0600-\u06FF]/.test(poll.question || '') ? 'ar' : 'en');
  }
  return langs;
}
