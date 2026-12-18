/**
 * Artifind Cloudflare Worker — Brave Search API + Goggles Proxy
 *
 * Exposes GET /api/search?q=...&page=1&lens=all|blogs|archaeology|materials&strict=0|1
 * Static files in /public are served directly by Cloudflare Static Assets.
 */

const BRAVE_WEB_ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';
const RAW_GOGGLES_BASE = 'https://raw.githubusercontent.com/Backpackinghermit/Artifind/main/goggles';

const CORE_GOGGLE = `${RAW_GOGGLES_BASE}/core-conservation.goggle`;
const NOISE_GOGGLE = `${RAW_GOGGLES_BASE}/noise-filter.goggle`;

const LENS_CONFIG = {
  all: {
    goggles: [CORE_GOGGLE, NOISE_GOGGLE],
    hint: '',
    skipHintRegex: null,
  },
  blogs: {
    // Omit CORE_GOGGLE so Tier 1 wikis/journals don't overpower small blogs ($boost beats $downrank)
    goggles: [NOISE_GOGGLE, `${RAW_GOGGLES_BASE}/lens-blogs-labs.goggle`],
    hint: ' (blog OR "conservation lab" OR "behind the scenes" OR "collections care")',
    skipHintRegex: /\bblog\b/i,
  },
  archaeology: {
    goggles: [CORE_GOGGLE, NOISE_GOGGLE, `${RAW_GOGGLES_BASE}/lens-archaeology.goggle`],
    hint: ' (archaeology OR archaeological OR excavation OR artifact OR artefact)',
    skipHintRegex: /\b(archaeolog\w*|archeolog\w*|excavat\w*)\b/i,
  },
  materials: {
    goggles: [CORE_GOGGLE, NOISE_GOGGLE, `${RAW_GOGGLES_BASE}/lens-materials.goggle`],
    hint: ' (spectroscopy OR analysis OR chemistry OR polymer OR solubility OR pigment)',
    skipHintRegex: /\b(spectroscop\w*|xrf|ftir|raman|chemistr\w*|polymer\w*)\b/i,
  },
};

const STRICT_SUFFIX = ' (conservation OR heritage OR museum OR archival)';
const CACHE_VERSION = '2';
const RESULTS_PER_PAGE = 15;
const MAX_PAGE = 10; // Brave Search offset supports 0..9
const CACHE_TTL_SECONDS = 60 * 60 * 6; // 6 hours

const ALLOWED_HOST_SUFFIXES = ['artifind.org', '.workers.dev'];
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

function isAllowedOrigin(request) {
  const origin = request.headers.get('Origin') || request.headers.get('Referer');
  if (!origin) return true; // Same-origin navigations or direct requests

  try {
    const reqHost = new URL(request.url).hostname;
    const originHost = new URL(origin).hostname;
    if (originHost === reqHost || LOCAL_HOSTS.has(originHost)) return true;
    return ALLOWED_HOST_SUFFIXES.some(
      (suffix) => originHost === suffix || originHost.endsWith(suffix.startsWith('.') ? suffix : `.${suffix}`)
    );
  } catch {
    return false;
  }
}

function decodeHtmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatResult(item) {
  let hostname = '';
  let displayPath = '';
  try {
    const parsed = new URL(item.url);
    hostname = parsed.hostname.replace(/^www\./, '');
    displayPath = parsed.pathname === '/' ? '' : parsed.pathname;
    if (displayPath.length > 52) {
      displayPath = `${displayPath.slice(0, 52)}\u2026`;
    }
  } catch {
    hostname = item.url || '';
  }

  const extraSnippets = Array.isArray(item.extra_snippets)
    ? item.extra_snippets.map(decodeHtmlEntities).filter(Boolean).slice(0, 2)
    : [];

  return {
    title: decodeHtmlEntities(item.title || 'Untitled result'),
    url: item.url || '#',
    hostname,
    displayPath,
    favicon: (item.profile && item.profile.img) || (item.meta_url && item.meta_url.favicon) || '',
    siteName: (item.profile && item.profile.name) || hostname,
    description: decodeHtmlEntities(item.description || ''),
    extraSnippets,
    age: item.age || item.page_age || '',
  };
}

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}

async function handleSearch(request, env, ctx) {
  if (request.method !== 'GET') {
    return jsonResponse({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  }

  if (!isAllowedOrigin(request)) {
    return jsonResponse({ error: 'Forbidden origin' }, 403);
  }

  if (!env.BRAVE_API_KEY) {
    return jsonResponse({ error: 'Search service is not configured yet.' }, 503);
  }

  const reqUrl = new URL(request.url);
  const rawQuery = (reqUrl.searchParams.get('q') || '').trim();
  if (!rawQuery) {
    return jsonResponse({ error: 'Missing search query parameter "q".' }, 400);
  }

  if (rawQuery.length > 400 || rawQuery.split(/\s+/).length > 50) {
    return jsonResponse({ error: 'Search query is too long (max 400 characters / 50 words).' }, 400);
  }

  const rawPage = Number.parseInt(reqUrl.searchParams.get('page') || '1', 10);
  const page = Number.isFinite(rawPage) ? Math.min(Math.max(rawPage, 1), MAX_PAGE) : 1;
  const offset = page - 1;

  const requestedLens = (reqUrl.searchParams.get('lens') || 'all').toLowerCase();
  const lens = Object.prototype.hasOwnProperty.call(LENS_CONFIG, requestedLens) ? requestedLens : 'all';
  const lensCfg = LENS_CONFIG[lens];
  const strict = reqUrl.searchParams.get('strict') === '1';

  // Build normalized edge cache key
  const cacheUrl = new URL(reqUrl.origin + '/api/search');
  cacheUrl.searchParams.set('v', CACHE_VERSION);
  cacheUrl.searchParams.set('q', rawQuery.toLowerCase());
  cacheUrl.searchParams.set('page', String(page));
  cacheUrl.searchParams.set('lens', lens);
  cacheUrl.searchParams.set('strict', strict ? '1' : '0');
  const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });

  const cache = caches.default;
  const cachedResp = await cache.match(cacheKey);
  if (cachedResp) {
    const hit = new Response(cachedResp.body, cachedResp);
    hit.headers.set('X-Artifind-Cache', 'HIT');
    return hit;
  }

  // Apply lens-specific retrieval bias and optional strict conservation context
  let effectiveQuery = rawQuery;
  const tryAppend = (suffix) => {
    if (!suffix) return;
    const candidate = `${effectiveQuery}${suffix}`;
    if (candidate.length <= 400 && candidate.split(/\s+/).length <= 50) {
      effectiveQuery = candidate;
    }
  };

  if (lensCfg.hint && (!lensCfg.skipHintRegex || !lensCfg.skipHintRegex.test(rawQuery))) {
    tryAppend(lensCfg.hint);
  }
  if (strict) {
    tryAppend(STRICT_SUFFIX);
  }

  const braveUrl = new URL(BRAVE_WEB_ENDPOINT);
  braveUrl.searchParams.set('q', effectiveQuery);
  braveUrl.searchParams.set('count', String(RESULTS_PER_PAGE));
  braveUrl.searchParams.set('offset', String(offset));
  braveUrl.searchParams.set('result_filter', 'web');
  braveUrl.searchParams.set('extra_snippets', 'true');

  for (const goggleUrl of lensCfg.goggles) {
    braveUrl.searchParams.append('goggles', goggleUrl);
  }

  let braveResp;
  try {
    braveResp = await fetch(braveUrl.toString(), {
      headers: {
        Accept: 'application/json',
        'Accept-Encoding': 'gzip',
        'X-Subscription-Token': env.BRAVE_API_KEY,
      },
    });
  } catch {
    return jsonResponse({ error: 'Unable to reach Brave Search right now.' }, 502);
  }

  if (!braveResp.ok) {
    const status = braveResp.status === 429 ? 429 : 502;
    const message =
      braveResp.status === 429
        ? 'Search rate limit reached. Please wait a moment and try again.'
        : 'Search provider returned an error. Please try again.';
    return jsonResponse({ error: message }, status);
  }

  const data = await braveResp.json();
  const rawResults = (data.web && Array.isArray(data.web.results) && data.web.results) || [];
  const results = rawResults.map(formatResult);
  const moreAvailable = Boolean(
    data.query && data.query.more_results_available && page < MAX_PAGE && results.length > 0
  );

  const payload = {
    query: rawQuery,
    page,
    lens,
    strict,
    results,
    hasMore: moreAvailable,
  };

  const response = jsonResponse(payload, 200, {
    'Cache-Control': `public, max-age=${CACHE_TTL_SECONDS}`,
    'X-Artifind-Cache': 'MISS',
  });

  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/search') {
      return handleSearch(request, env, ctx);
    }
    return env.ASSETS.fetch(request);
  },
};
