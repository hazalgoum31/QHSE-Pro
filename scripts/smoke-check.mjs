#!/usr/bin/env node

const rawBillingUrl = process.argv[2] || process.env.BILLING_SERVICE_URL || '';
const rawAppUrl = process.env.APP_URL || process.env.APP_BASE_URL || '';
const parsedTimeout = Number(process.env.SMOKE_TIMEOUT_MS || 10_000);
const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 10_000;
const disallowedOrigin = (process.env.SMOKE_DISALLOWED_ORIGIN || 'https://evil.example.com').trim().replace(/\/+$/, '');
const skipAppChecks = process.env.SMOKE_SKIP_APP_ASSETS === 'true';

function validateBaseUrl(label, raw) {
  let parsed;
  try {
    parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Only http: and https: URLs are supported.');
    }
  } catch (err) {
    console.error(`[smoke-check] ERROR: Invalid ${label} (${err instanceof Error ? err.message : String(err)}).`);
    process.exit(1);
  }
  return parsed.toString().replace(/\/+$/, '');
}

if (!rawBillingUrl) {
  console.error('[smoke-check] ERROR: Provide service URL as an argument or via BILLING_SERVICE_URL.');
  process.exit(1);
}

const billingBaseUrl = validateBaseUrl('BILLING_SERVICE_URL', rawBillingUrl);
const appBaseUrl = rawAppUrl ? validateBaseUrl('APP_URL', rawAppUrl) : billingBaseUrl;

async function requestBase(base, path, options = {}) {
  const url = `${base}${path}`;
  const res = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = options.binary ? '' : await res.text().catch(() => '');
  const byteLength = options.binary ? (await res.arrayBuffer().catch(() => new ArrayBuffer(0))).byteLength : Buffer.byteLength(body);
  return {
    url,
    status: res.status,
    headers: res.headers,
    body,
    byteLength,
  };
}

async function run() {
  console.log(`[smoke-check] Billing target: ${billingBaseUrl} (timeout: ${timeoutMs}ms)`);
  if (!skipAppChecks) {
    console.log(`[smoke-check] App target: ${appBaseUrl}`);
  }

  // 1) Health check
  const health = await requestBase(billingBaseUrl, '/healthz', { method: 'GET' });
  console.log(`[smoke-check] GET /healthz -> ${health.status}`);
  if (health.status !== 200) {
    console.error(`[smoke-check] ERROR: Expected 200 from /healthz, got ${health.status}`);
    if (health.body) console.error(health.body.slice(0, 500));
    process.exit(1);
  }

  // 2) Auth guard check on billing endpoint
  const billing = await requestBase(billingBaseUrl, '/api/billing/trial', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  console.log(`[smoke-check] POST /api/billing/trial (unauth) -> ${billing.status}`);
  if (billing.status !== 401 && billing.status !== 403) {
    console.error(`[smoke-check] ERROR: Expected 401 or 403 from /api/billing/trial, got ${billing.status}`);
    if (billing.body) console.error(billing.body.slice(0, 500));
    process.exit(1);
  }

  // 3) Disallowed Origin check (OPTIONS preflight)
  const corsPreflight = await requestBase(billingBaseUrl, '/api/billing/trial', {
    method: 'OPTIONS',
    headers: {
      Origin: disallowedOrigin,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'Authorization, Content-Type',
    },
  });
  const preflightAllowOrigin = corsPreflight.headers.get('access-control-allow-origin');
  console.log(
    `[smoke-check] OPTIONS /api/billing/trial (Origin: ${disallowedOrigin}) -> ${corsPreflight.status} (ACAO: ${preflightAllowOrigin ?? 'none'})`
  );
  if (preflightAllowOrigin === '*' || preflightAllowOrigin === disallowedOrigin) {
    console.error(`[smoke-check] ERROR: Disallowed Origin was reflected/allowed on preflight (${preflightAllowOrigin}).`);
    process.exit(1);
  }

  // 4) Disallowed Origin check (POST)
  const corsPost = await requestBase(billingBaseUrl, '/api/billing/trial', {
    method: 'POST',
    headers: {
      Origin: disallowedOrigin,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  const postAllowOrigin = corsPost.headers.get('access-control-allow-origin');
  console.log(
    `[smoke-check] POST /api/billing/trial (Origin: ${disallowedOrigin}) -> ${corsPost.status} (ACAO: ${postAllowOrigin ?? 'none'})`
  );
  if (postAllowOrigin === '*' || postAllowOrigin === disallowedOrigin) {
    console.error(`[smoke-check] ERROR: Disallowed Origin was reflected/allowed on POST (${postAllowOrigin}).`);
    process.exit(1);
  }
  if (corsPost.status !== 401 && corsPost.status !== 403) {
    console.error(`[smoke-check] ERROR: Expected 401 or 403 for disallowed Origin POST, got ${corsPost.status}`);
    if (corsPost.body) console.error(corsPost.body.slice(0, 500));
    process.exit(1);
  }

  if (skipAppChecks) {
    console.log('[smoke-check] OK: /healthz, auth guard, and CORS rejection verified (app asset checks skipped).');
    return;
  }

  // 5) Web app manifest check
  const manifestRes = await requestBase(appBaseUrl, '/manifest.webmanifest', { method: 'GET' });
  console.log(`[smoke-check] GET /manifest.webmanifest -> ${manifestRes.status}`);
  if (manifestRes.status !== 200) {
    console.error(`[smoke-check] ERROR: Expected 200 from /manifest.webmanifest, got ${manifestRes.status}`);
    if (manifestRes.body) console.error(manifestRes.body.slice(0, 500));
    process.exit(1);
  }

  let manifest;
  try {
    manifest = JSON.parse(manifestRes.body);
  } catch {
    console.error('[smoke-check] ERROR: /manifest.webmanifest did not return valid JSON.');
    process.exit(1);
  }

  if (!Array.isArray(manifest.icons) || manifest.icons.length === 0) {
    console.error('[smoke-check] ERROR: /manifest.webmanifest has no icons array.');
    process.exit(1);
  }

  // 6) PWA icon check (prefers explicit SMOKE_ICON_PATH, otherwise 192x192 icon from manifest)
  const manifest192 = manifest.icons.find((icon) => icon && typeof icon.src === 'string' && icon.sizes === '192x192');
  const iconPath = (process.env.SMOKE_ICON_PATH || manifest192?.src || '/pwa-192x192.png').trim();
  const normalizedIconPath = iconPath.startsWith('/') ? iconPath : `/${iconPath}`;
  const iconRes = await requestBase(appBaseUrl, normalizedIconPath, { method: 'GET', binary: true });
  const iconType = iconRes.headers.get('content-type') || '';
  console.log(
    `[smoke-check] GET ${normalizedIconPath} -> ${iconRes.status} (${iconType || 'unknown'}, ${iconRes.byteLength}B)`
  );
  if (iconRes.status !== 200 || !iconType.startsWith('image/') || iconRes.byteLength === 0) {
    console.error(`[smoke-check] ERROR: Expected valid image (200) from ${normalizedIconPath}.`);
    process.exit(1);
  }

  console.log('[smoke-check] OK: /healthz, auth guard, CORS rejection, manifest, and PWA icon verified.');
}

run().catch((err) => {
  console.error(`[smoke-check] FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
