import { useEffect, useMemo, useState } from 'react';
import { auth } from './firebase';
import type { Lang, PlatformPoll } from '../types/qhse';

export interface TranslatedPollContent {
  question: string;
  options: string[];
}

export type PollTranslationsMap = Partial<Record<Lang, TranslatedPollContent>>;

const STORAGE_PREFIX = 'qhse_poll_tr_v1:';
const memoryCache = new Map<string, TranslatedPollContent>();
const inFlightRequests = new Map<string, Promise<PollTranslationsMap>>();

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

function detectScriptLang(text: string): Lang | null {
  if (/[\u0600-\u06FF]/.test(text)) return 'ar';
  if (/[éèêëàâùûôîïçœæ]/i.test(text)) return 'fr';
  return null;
}

function buildContentKey(poll: PlatformPoll, lang: Lang): string {
  const signature = `${poll.question}||${poll.options.join('|')}`;
  return `${STORAGE_PREFIX}${poll.id}:${lang}:${signature}`;
}

function readCachedTranslation(poll: PlatformPoll, lang: Lang): TranslatedPollContent | null {
  const key = buildContentKey(poll, lang);
  const mem = memoryCache.get(key);
  if (mem) return mem;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as TranslatedPollContent;
    if (
      typeof parsed?.question === 'string' &&
      parsed.question.trim() &&
      Array.isArray(parsed.options) &&
      parsed.options.length === poll.options.length
    ) {
      memoryCache.set(key, parsed);
      return parsed;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function writeCachedTranslation(poll: PlatformPoll, lang: Lang, content: TranslatedPollContent): void {
  const key = buildContentKey(poll, lang);
  memoryCache.set(key, content);
  try {
    localStorage.setItem(key, JSON.stringify(content));
  } catch {
    // ignore quota/storage errors
  }
}

/**
 * Returns the poll question localized for the active UI language,
 * falling back cleanly to the canonical `question`.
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
 * True when the poll already carries stored text matching the requested language.
 */
export function hasPollTranslation(poll: PlatformPoll, lang: Lang): boolean {
  if (getLangQuestionField(poll, lang)) return true;
  const fallback = pickNonEmpty(poll.question);
  if (!fallback) return false;
  const script = detectScriptLang(fallback);
  if (lang === 'ar') return script === 'ar';
  // For Latin-script legacy polls without explicit translations, trigger auto-translation
  // so French and English users always receive accurate translations.
  return false;
}

/**
 * Calls the server-side automatic translation endpoint backed by Gemini.
 */
export async function translatePollContent(input: {
  question: string;
  options: string[];
  targetLangs: Lang[];
}): Promise<PollTranslationsMap> {
  const dedupeKey = JSON.stringify({
    q: input.question.trim(),
    o: input.options.map((o) => o.trim()),
    l: [...input.targetLangs].sort(),
  });

  const existing = inFlightRequests.get(dedupeKey);
  if (existing) return existing;

  const task = (async () => {
    const token = await auth.currentUser?.getIdToken();
    const res = await fetch('/api/polls/translate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        question: input.question.trim(),
        options: input.options.map((o) => o.trim()),
        targetLangs: input.targetLangs,
      }),
    });

    const data = (await res.json().catch(() => ({}))) as {
      translations?: PollTranslationsMap;
      message?: string;
      error?: string;
    };

    if (!res.ok || !data.translations) {
      throw new Error(data.message || data.error || 'Automatic translation failed.');
    }

    return data.translations;
  })();

  inFlightRequests.set(dedupeKey, task);
  try {
    return await task;
  } finally {
    inFlightRequests.delete(dedupeKey);
  }
}

/**
 * Automatically translates any polls missing the user's active UI language
 * with zero manual buttons and persistent local caching.
 */
export function useAutoTranslatedPolls(
  polls: PlatformPoll[],
  lang: Lang
): {
  localizedPolls: PlatformPoll[];
  translatingIds: Set<string>;
  translationError: string;
} {
  const [dynamicMap, setDynamicMap] = useState<Record<string, TranslatedPollContent>>({});
  const [translatingIds, setTranslatingIds] = useState<Set<string>>(() => new Set());
  const [translationError, setTranslationError] = useState('');

  const missingPolls = useMemo(() => {
    return polls.filter((poll) => {
      if (hasPollTranslation(poll, lang)) return false;
      const cacheKey = `${poll.id}:${lang}`;
      if (dynamicMap[cacheKey]) return false;
      if (readCachedTranslation(poll, lang)) return false;
      return poll.question.trim().length > 0 && poll.options.length >= 2;
    });
  }, [polls, lang, dynamicMap]);

  useEffect(() => {
    let cancelled = false;

    // Hydrate any locally cached translations immediately
    const hydrated: Record<string, TranslatedPollContent> = {};
    for (const poll of polls) {
      if (hasPollTranslation(poll, lang)) continue;
      const cacheKey = `${poll.id}:${lang}`;
      if (dynamicMap[cacheKey]) continue;
      const cached = readCachedTranslation(poll, lang);
      if (cached) hydrated[cacheKey] = cached;
    }
    if (Object.keys(hydrated).length > 0) {
      setDynamicMap((prev) => ({ ...prev, ...hydrated }));
    }

    if (missingPolls.length === 0) return;

    setTranslationError('');
    setTranslatingIds((prev) => {
      const next = new Set(prev);
      for (const p of missingPolls) next.add(p.id);
      return next;
    });

    for (const poll of missingPolls) {
      void translatePollContent({
        question: poll.question,
        options: poll.options,
        targetLangs: [lang],
      })
        .then((translations) => {
          const entry = translations[lang];
          if (!entry) return;
          writeCachedTranslation(poll, lang, entry);
          if (!cancelled) {
            setDynamicMap((prev) => ({
              ...prev,
              [`${poll.id}:${lang}`]: entry,
            }));
          }
        })
        .catch((err) => {
          if (!cancelled) {
            const rawMsg = err instanceof Error ? err.message : String(err);
            const isUnconfigured =
              rawMsg.includes('not configured') ||
              rawMsg.includes('GEMINI_API_KEY') ||
              rawMsg.includes('503') ||
              rawMsg.includes('Failed to fetch');
            if (!isUnconfigured) {
              setTranslationError(rawMsg);
            }
          }
        })
        .finally(() => {
          if (!cancelled) {
            setTranslatingIds((prev) => {
              const next = new Set(prev);
              next.delete(poll.id);
              return next;
            });
          }
        });
    }

    return () => {
      cancelled = true;
    };
  }, [polls, lang, missingPolls, dynamicMap]);

  const localizedPolls = useMemo(() => {
    return polls.map((poll) => {
      const dynamic = dynamicMap[`${poll.id}:${lang}`] || readCachedTranslation(poll, lang);
      if (!dynamic) return poll;
      if (lang === 'ar') {
        return {
          ...poll,
          questionAr: poll.questionAr || dynamic.question,
          optionsAr: poll.optionsAr || dynamic.options,
        };
      }
      if (lang === 'fr') {
        return {
          ...poll,
          questionFr: poll.questionFr || dynamic.question,
          optionsFr: poll.optionsFr || dynamic.options,
        };
      }
      return {
        ...poll,
        questionEn: poll.questionEn || dynamic.question,
        optionsEn: poll.optionsEn || dynamic.options,
      };
    });
  }, [polls, lang, dynamicMap]);

  return { localizedPolls, translatingIds, translationError };
}
