import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI } from '@google/genai';
import { getApp, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

type SupportedLang = 'ar' | 'fr' | 'en';

interface TranslatedPollPayload {
  question: string;
  options: string[];
}

type TranslationResultMap = Partial<Record<SupportedLang, TranslatedPollPayload>>;

const SUPPORTED_LANGS = new Set<SupportedLang>(['ar', 'fr', 'en']);
const MAX_CACHE_ENTRIES = 500;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 30;

const translationCache = new Map<string, TranslationResultMap>();
const ipBuckets = new Map<string, { count: number; resetAt: number }>();

// API-01: translation is a paid Gemini call, so every request must carry a
// verified Firebase ID token. Token verification is skipped only when no
// Firebase credentials exist (local emulator/dev without admin init).
async function requireVerifiedUser(req: Request): Promise<{ uid: string } | null> {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  if (!token) return null;
  try {
    if (getApps().length === 0) {
      const projectId = process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT;
      if (!projectId || process.env.NODE_ENV === 'production') {
        initializeApp();
      } else {
        initializeApp({ projectId });
      }
    }
    const decoded = await getAuth(getApp()).verifyIdToken(token, true);
    if (decoded.email_verified !== true) return null;
    return { uid: decoded.uid };
  } catch {
    return null;
  }
}

// OPS-01: Periodic TTL cleanup prevents unbounded memory growth from expired IP entries
const IP_BUCKET_CLEANUP_MS = 5 * 60_000;
const ipPruneInterval = setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of ipBuckets.entries()) {
    if (entry.resetAt <= now) {
      ipBuckets.delete(ip);
    }
  }
}, IP_BUCKET_CLEANUP_MS);
if (typeof ipPruneInterval.unref === 'function') {
  ipPruneInterval.unref();
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isProd = process.env.NODE_ENV === 'production';

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = ipBuckets.get(ip);
  if (!entry || entry.resetAt <= now) {
    ipBuckets.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return true;
  }
  if (entry.count >= RATE_MAX_REQUESTS) {
    return false;
  }
  entry.count += 1;
  return true;
}

function buildCacheKey(question: string, options: string[], targetLangs: SupportedLang[]): string {
  const sorted = [...targetLangs].sort();
  return JSON.stringify({ q: question, o: options, l: sorted });
}

function rememberCache(key: string, value: TranslationResultMap): void {
  if (translationCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = translationCache.keys().next().value;
    if (oldestKey !== undefined) {
      translationCache.delete(oldestKey);
    }
  }
  translationCache.set(key, value);
}

function parsePollTranslationOutput(
  rawText: string,
  targetLangs: SupportedLang[],
  expectedOptionCount: number
): TranslationResultMap {
  const parsed = JSON.parse(rawText) as Record<string, unknown>;
  const result: TranslationResultMap = {};

  for (const code of targetLangs) {
    const block = parsed[code];
    if (!block || typeof block !== 'object' || Array.isArray(block)) {
      throw new Error(`Missing translation block for ${code}`);
    }
    const candidate = block as { question?: unknown; options?: unknown };
    if (typeof candidate.question !== 'string' || !candidate.question.trim()) {
      throw new Error(`Invalid translated question for ${code}`);
    }
    if (!Array.isArray(candidate.options) || candidate.options.length !== expectedOptionCount) {
      throw new Error(`Invalid translated options length for ${code}`);
    }
    const cleanOptions = candidate.options.map((opt) => {
      if (typeof opt !== 'string' || !opt.trim()) {
        throw new Error(`Invalid translated option item for ${code}`);
      }
      return opt.trim().slice(0, 80);
    });
    result[code] = {
      question: candidate.question.trim().slice(0, 220),
      options: cleanOptions,
    };
  }
  return result;
}

async function createApp() {
  const app = express();
  app.disable('x-powered-by');

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });

  app.use('/api', express.json({ limit: '16kb' }));

  app.post('/api/polls/translate', async (req: Request, res: Response) => {
    // API-01: authenticated callers only — protect the paid Gemini quota.
    const caller = await requireVerifiedUser(req);
    if (!caller) {
      res.status(401).json({
        error: 'UNAUTHENTICATED',
        message: 'Sign in with a verified account to use automatic translation.',
      });
      return;
    }

    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    if (!checkRateLimit(clientIp)) {
      res.status(429).json({
        error: 'RATE_LIMITED',
        message: 'Too many translation requests. Please wait a moment and try again.',
      });
      return;
    }

    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'INVALID_INPUT', message: 'Request body must be a JSON object.' });
      return;
    }

    const question = typeof body.question === 'string' ? body.question.trim() : '';
    const rawOptions = body.options;
    const rawTargetLangs = body.targetLangs;

    if (!question || question.length > 220) {
      res.status(400).json({ error: 'INVALID_INPUT', message: 'Question must be between 1 and 220 characters.' });
      return;
    }
    if (
      !Array.isArray(rawOptions) ||
      rawOptions.length < 2 ||
      rawOptions.length > 6 ||
      !rawOptions.every((o) => typeof o === 'string' && o.trim().length > 0 && o.trim().length <= 80)
    ) {
      res.status(400).json({ error: 'INVALID_INPUT', message: 'Options must be 2 to 6 non-empty strings (max 80 chars).' });
      return;
    }
    const options = rawOptions.map((o) => (o as string).trim());

    const targetLangs: SupportedLang[] = Array.isArray(rawTargetLangs)
      ? Array.from(
          new Set(
            rawTargetLangs.filter(
              (l): l is SupportedLang => typeof l === 'string' && SUPPORTED_LANGS.has(l as SupportedLang)
            )
          )
        )
      : ['ar', 'fr', 'en'];

    if (targetLangs.length === 0) {
      res.status(400).json({ error: 'INVALID_INPUT', message: 'At least one target language (ar, fr, en) is required.' });
      return;
    }

    const cacheKey = buildCacheKey(question, options, targetLangs);
    const cached = translationCache.get(cacheKey);
    if (cached) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ translations: cached });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error: 'GEMINI_API_KEY_MISSING',
        message: 'Automatic translation service is not configured yet.',
      });
      return;
    }

    const langNames: Record<SupportedLang, string> = {
      ar: 'Modern Standard Arabic',
      fr: 'French',
      en: 'English',
    };

    const properties: Record<string, unknown> = {};
    for (const code of targetLangs) {
      properties[code] = {
        type: 'object',
        properties: {
          question: {
            type: 'string',
            description: `The poll question in ${langNames[code]} (max 220 characters).`,
          },
          options: {
            type: 'array',
            items: { type: 'string' },
            description: `Exactly ${options.length} translated answer options in ${langNames[code]}, in the exact same order (each max 80 characters).`,
          },
        },
        required: ['question', 'options'],
      };
    }

    try {
      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        store: false,
        system_instruction:
          'You are a professional QHSE (Quality, Health, Safety, and Environment) translator. ' +
          'Translate the provided opinion poll question and its answer options naturally and accurately ' +
          'into every requested target language. If the source is already written in one of the target languages, ' +
          'keep that language text natural and faithful. Preserve exact option count and order. Keep brand names like QHSE Pro unchanged.',
        input: JSON.stringify({
          sourceQuestion: question,
          sourceOptions: options,
          targetLanguages: targetLangs,
        }),
        generation_config: {
          thinking_level: 'low',
        },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties,
            required: targetLangs,
          },
        },
      });

      const outputText = interaction.output_text?.trim();
      if (!outputText) {
        throw new Error('Empty translation output from model.');
      }

      const translations = parsePollTranslationOutput(outputText, targetLangs, options.length);
      rememberCache(cacheKey, translations);

      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ translations });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown translation error';
      console.error('[api/polls/translate] error:', msg);
      res.status(502).json({
        error: 'TRANSLATION_FAILED',
        message: 'Failed to translate poll automatically. Please check the API key or try again.',
      });
    }
  });

  try {
    const { createBillingServer } = await import('./server/server.ts');
    const billingApp = createBillingServer({
      storeMode: 'memory',
    });
    app.use((req, res, next) => {
      if (req.path === '/healthz' || req.path.startsWith('/api/billing')) {
        return billingApp(req, res, next);
      }
      next();
    });
    console.log('[qhse-pro] billing routes mounted successfully');
  } catch (billingErr) {
    console.warn(
      '[qhse-pro] billing routes skipped:',
      billingErr instanceof Error ? billingErr.message : String(billingErr)
    );
  }

  app.all('/api/*', (_req, res) => {
    res.status(404).json({ error: 'NOT_FOUND' });
  });

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const rawPort = Number(process.env.PORT || 3000);
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 3000;

  app.listen(port, '0.0.0.0', () => {
    console.log(`[qhse-pro] server listening on http://0.0.0.0:${port}`);
  });
}

createApp().catch((err) => {
  console.error('[qhse-pro] failed to start server:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
