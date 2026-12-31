#!/usr/bin/env node

const rawUrl = process.argv[2] || process.env.BILLING_SERVICE_URL || '';
const parsedTimeout = Number(process.env.SMOKE_TIMEOUT_MS || 10_000);
const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 10_000;
const disallowedOrigin = (process.env.SMOKE_DISALLOWED_ORIGIN || 'https://evil.example.com').trim().replace(/\/+$/, '');

if (!rawUrl) {
  console.error('[smoke-check] ERROR: Provide service URL as an argument or via BILLING_SERVICE_URL.');
  process.exit(1);
}

let parsedUrl;
try {
  parsedUrl = new URL(rawUrl);
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('Only http: and https: URLs are supported.');
  }
} catch (err) {
  console.error(`[smoke-check] ERROR: Invalid URL (${err instanceof Error ? err.message : String(err)}).`);
  process.exit(1);
}

const baseUrl = parsedUrl.toString().replace(/\/+$/, '');

async function request(path, options = {}) {
  const url = `${baseUrl}${path}`;
  const res = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.text().catch(() => '');
  return {
    url,
    status: res.status,
    headers: res.headers,
    body,
  };
}

async function run() {
  console.log(`[smoke-check] Target: ${baseUrl} (timeout: ${timeoutMs}ms)`);

  // 1) Health check
  const health = await request('/healthz', { method: 'GET' });
  console.log(`[smoke-check] GET /healthz -> ${health.status}`);
  if (health.status !== 200) {
    console.error(`[smoke-check] ERROR: Expected 200 from /healthz, got ${health.status}`);
    if (health.body) console.error(health.body.slice(0, 500));
    process.exit(1);
  }

  // 2) Auth guard check on billing endpoint
  const billing = await request('/api/billing/trial', {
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
  const corsPreflight = await request('/api/billing/trial', {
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
  const corsPost = await request('/api/billing/trial', {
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

  console.log('[smoke-check] OK: /healthz, auth guard, and CORS rejection verified.');
}

run().catch((err) => {
  console.error(`[smoke-check] FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
