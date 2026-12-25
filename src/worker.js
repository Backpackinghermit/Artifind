/**
 * Artifind Cloudflare Worker — Brave Search API + Goggles & OpenAlex Proxy
 *
 * Exposes:
 *  - GET /api/search?q=...&page=1&lens=all|blogs|treatments|fine-art|archaeology|materials&strict=0|1
 *  - GET /api/papers?q=...&page=1&oa=0|1&sort=relevance_score:desc|publication_date:desc|cited_by_count:desc
 * Static files in /public are served directly by Cloudflare Static Assets.
 *
 * Security & Cost Controls:
 *  - Per-IP (IPv6 /64 normalized) Worker Rate Limiting binding (SEARCH_RATE_LIMITER: 20 req / 60s)
 *  - Per-IP (40/day) & global (150/day) atomic Brave API caps via SQLite Durable Object (DAILY_QUOTA)
 *  - Refunds quota when Brave requests fail or return invalid JSON
 *  - Same-origin + X-Requested-With check (blocks bare scripts & third-party cross-site fetches)
 *  - 6-hour edge cache (cached queries do not count toward daily quota)
 *  - Strict http/https URL sanitization and single-pass HTML entity decoding
 */

import { DurableObject } from 'cloudflare:workers';

const BRAVE_WEB_ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';
const OPENALEX_WORKS_ENDPOINT = 'https://api.openalex.org/works';
const OPENALEX_SELECT =
  'id,doi,title,publication_year,cited_by_count,open_access,primary_location,best_oa_location,authorships,abstract_inverted_index';
const VALID_PAPER_SORTS = new Set(['relevance_score:desc', 'publication_date:desc', 'cited_by_count:desc']);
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
  treatments: {
    goggles: [CORE_GOGGLE, NOISE_GOGGLE, `${RAW_GOGGLES_BASE}/lens-treatments.goggle`],
    hint: ' (treatment OR "case study" OR cleaning OR consolidation OR repair OR stabilization)',
    skipHintRegex: /\b(treatment\w*|repair\w*|cleaning|consolidation|inpainting|retouching|lining|stabilization)\b/i,
  },
  'fine-art': {
    goggles: [CORE_GOGGLE, NOISE_GOGGLE, `${RAW_GOGGLES_BASE}/lens-fine-art.goggle`],
    hint: ' (painting OR sculpture OR "fine art" OR canvas OR artwork OR "works on paper")',
    skipHintRegex: /\b(painting\w*|sculpture\w*|canvas|fine art|artwork\w*|mural\w*|fresco\w*)\b/i,
  },
};

const STRICT_SUFFIX = ' (conservation OR heritage OR museum OR archival)';
const CACHE_VERSION = '5';
const RESULTS_PER_PAGE = 15;
const MAX_PAGE = 10; // Brave Search offset supports 0..9
const CACHE_TTL_SECONDS = 60 * 60 * 6; // 6 hours
const DAILY_QUOTA_LIMIT = 150; // Hard global cap on uncached Brave API calls per UTC day
const DAILY_IP_QUOTA_LIMIT = 40; // Per-IP daily cap so one noisy client cannot exhaust global quota

const ALLOWED_EXACT_HOSTS = new Set(['artifind.org', 'www.artifind.org', 'localhost', '127.0.0.1']);

const UPSTREAM_TIMEOUT_MS = 10_000;

function normalizeClientIp(ip) {
  if (!ip || typeof ip !== 'string') return 'unknown';
  const trimmed = ip.trim();
  if (!trimmed) return 'unknown';
  if (!trimmed.includes(':')) return trimmed;

  const lower = trimmed.toLowerCase();
  const v4Mapped = lower.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4Mapped) return v4Mapped[1];

  const halves = lower.split('::');
  if (halves.length > 2) return lower;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0) return lower;
  const full = [...left, ...Array(missing).fill('0'), ...right];
  if (full.length !== 8) return lower;
  const first4 = full.slice(0, 4).map((h) => {
    const val = Number.parseInt(h, 16);
    return Number.isFinite(val) ? val.toString(16) : h;
  });
  return `${first4.join(':')}::/64`;
}

export class DailyQuota extends DurableObject {
  async _loadTodayState() {
    const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
    const raw = await this.ctx.storage.get('state');
    if (raw && raw.day === today) {
      return { day: today, count: raw.count || 0, byIp: raw.byIp || {} };
    }
    return { day: today, count: 0, byIp: {} };
  }

  async consume(globalLimit, ipKey, ipLimit) {
    const state = await this._loadTodayState();
    const bucket = `ip:${ipKey || 'unknown'}`;
    const ipCount = Object.prototype.hasOwnProperty.call(state.byIp, bucket) ? state.byIp[bucket] : 0;

    if (ipLimit && ipCount >= ipLimit) {
      return { allowed: false, reason: 'ip', count: state.count, ipCount };
    }

    if (state.count >= globalLimit) {
      return { allowed: false, reason: 'global', count: state.count, ipCount };
    }

    state.count += 1;
    state.byIp[bucket] = ipCount + 1;
    await this.ctx.storage.put('state', state);
    return { allowed: true, reason: null, count: state.count, ipCount: state.byIp[bucket] };
  }

  async refund(ipKey) {
    const state = await this._loadTodayState();
    const bucket = `ip:${ipKey || 'unknown'}`;
    if (state.count > 0) state.count -= 1;
    if (Object.prototype.hasOwnProperty.call(state.byIp, bucket) && state.byIp[bucket] > 0) {
      state.byIp[bucket] -= 1;
    }
    await this.ctx.storage.put('state', state);
  }
}

function isAllowedHost(host, reqHost) {
  return host === reqHost || ALLOWED_EXACT_HOSTS.has(host);
}

function isAllowedRequest(request) {
  // Require the custom header set by public/app.js (triggers CORS preflight on cross-site browser requests)
  if (request.headers.get('X-Requested-With') !== 'Artifind') {
    return false;
  }

  // Block explicit cross-site browser requests immediately
  const fetchSite = request.headers.get('Sec-Fetch-Site');
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'same-site' && fetchSite !== 'none') {
    return false;
  }

  const reqHost = new URL(request.url).hostname;
  const origin = request.headers.get('Origin');
  const referer = request.headers.get('Referer');

  if (origin) {
    try {
      if (!isAllowedHost(new URL(origin).hostname, reqHost)) return false;
    } catch {
      return false;
    }
  }

  if (referer) {
    try {
      if (!isAllowedHost(new URL(referer).hostname, reqHost)) return false;
    } catch {
      return false;
    }
  }

  // Require at least one browser same-origin signal (Origin, Referer, or Sec-Fetch-Site: same-origin)
  if (!origin && !referer && fetchSite !== 'same-origin') {
    return false;
  }

  return true;
}

function safeHttpUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.href;
    }
    return '';
  } catch {
    return '';
  }
}

const NAMED_HTML_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '\u2014',
  ndash: '\u2013',
  rsquo: '\u2019',
  lsquo: '\u2018',
  ldquo: '\u201c',
  rdquo: '\u201d',
  hellip: '\u2026',
  middot: '\u00b7',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
};

function decodeHtmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/<[^>]*>/g, '')
    .replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (match, dec, hex, named) => {
      if (dec || hex) {
        const code = Number.parseInt(dec || hex, dec ? 10 : 16);
        if (code >= 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
          return String.fromCodePoint(code);
        }
        return match;
      }
      const key = named.toLowerCase();
      return Object.prototype.hasOwnProperty.call(NAMED_HTML_ENTITIES, key)
        ? NAMED_HTML_ENTITIES[key]
        : match;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function formatResult(item) {
  const safeUrl = safeHttpUrl(item.url) || '#';
  const safeFavicon = safeHttpUrl(
    (item.profile && item.profile.img) || (item.meta_url && item.meta_url.favicon) || ''
  );

  let hostname = '';
  let displayPath = '';
  if (safeUrl !== '#') {
    try {
      const parsed = new URL(safeUrl);
      hostname = parsed.hostname.replace(/^www\./, '');
      displayPath = parsed.pathname === '/' ? '' : parsed.pathname;
      if (displayPath.length > 52) {
        displayPath = `${displayPath.slice(0, 52)}\u2026`;
      }
    } catch {
      hostname = '';
    }
  }

  const extraSnippets = Array.isArray(item.extra_snippets)
    ? item.extra_snippets.map(decodeHtmlEntities).filter(Boolean).slice(0, 2)
    : [];

  return {
    title: decodeHtmlEntities(item.title || 'Untitled result'),
    url: safeUrl,
    hostname,
    displayPath,
    favicon: safeFavicon,
    siteName: decodeHtmlEntities((item.profile && item.profile.name) || hostname),
    description: decodeHtmlEntities(item.description || ''),
    extraSnippets,
    age: decodeHtmlEntities(item.age || item.page_age || ''),
  };
}

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  const defaultCache = status === 200 ? {} : { 'Cache-Control': 'no-store' };
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'X-Robots-Tag': 'noindex, nofollow',
      ...defaultCache,
      ...extraHeaders,
    },
  });
}

async function handleSearch(request, env, ctx) {
  if (request.method !== 'GET') {
    return jsonResponse({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  }

  if (!isAllowedRequest(request)) {
    return jsonResponse({ error: 'Forbidden request' }, 403);
  }

  const clientIp = normalizeClientIp(request.headers.get('CF-Connecting-IP'));

  // Per-IP Worker rate limiting (protects both artifind.org and *.workers.dev)
  if (env.SEARCH_RATE_LIMITER) {
    const { success } = await env.SEARCH_RATE_LIMITER.limit({ key: `ip:${clientIp}` });
    if (!success) {
      return jsonResponse(
        { error: 'Too many searches in a short period. Please wait a minute and try again.' },
        429,
        { 'Retry-After': '60' }
      );
    }
  }

  if (!env.BRAVE_API_KEY) {
    return jsonResponse({ error: 'Search service is not configured yet.' }, 503);
  }

  const reqUrl = new URL(request.url);
  const rawQuery = (reqUrl.searchParams.get('q') || '').replace(/\s+/g, ' ').trim();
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

  // Enforce per-IP and global daily caps on uncached Brave API calls (cost circuit breaker)
  let quotaStub = null;
  let quotaConsumed = false;
  if (env.DAILY_QUOTA) {
    quotaStub = env.DAILY_QUOTA.get(env.DAILY_QUOTA.idFromName('global'));
    const quota = await quotaStub.consume(DAILY_QUOTA_LIMIT, clientIp, DAILY_IP_QUOTA_LIMIT);
    if (!quota.allowed) {
      console.warn(
        JSON.stringify({ event: 'daily_quota_exceeded', reason: quota.reason, endpoint: '/api/search' })
      );
      if (quota.reason === 'ip') {
        return jsonResponse(
          {
            error:
              'You have reached the daily web search limit for this IP address. Please try again tomorrow (UTC) or use the Academic Papers tab.',
          },
          429
        );
      }
      return jsonResponse(
        {
          error:
            'Artifind has reached its daily web search budget to protect against automated traffic. Please try again tomorrow (UTC) or use the Academic Papers tab.',
        },
        503
      );
    }
    quotaConsumed = true;
  }

  const refundQuota = () => {
    if (quotaConsumed && quotaStub) {
      quotaConsumed = false;
      ctx.waitUntil(quotaStub.refund(clientIp).catch(() => {}));
    }
  };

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
  let data;
  try {
    braveResp = await fetch(braveUrl.toString(), {
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      headers: {
        Accept: 'application/json',
        'Accept-Encoding': 'gzip',
        'X-Subscription-Token': env.BRAVE_API_KEY,
      },
    });
  } catch (err) {
    refundQuota();
    console.error(
      JSON.stringify({
        event: 'upstream_fetch_error',
        endpoint: '/api/search',
        error: err && err.name ? err.name : 'Error',
      })
    );
    return jsonResponse({ error: 'Unable to reach Brave Search right now.' }, 502);
  }

  if (!braveResp.ok) {
    refundQuota();
    console.error(
      JSON.stringify({ event: 'upstream_http_error', endpoint: '/api/search', status: braveResp.status })
    );
    const status = braveResp.status === 429 ? 429 : 502;
    const message =
      braveResp.status === 429
        ? 'Search rate limit reached. Please wait a moment and try again.'
        : 'Search provider returned an error. Please try again.';
    return jsonResponse({ error: message }, status);
  }

  try {
    data = await braveResp.json();
  } catch (err) {
    refundQuota();
    console.error(
      JSON.stringify({
        event: 'upstream_parse_error',
        endpoint: '/api/search',
        error: err && err.name ? err.name : 'SyntaxError',
      })
    );
    return jsonResponse({ error: 'Search provider returned an invalid response. Please try again.' }, 502);
  }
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

async function handlePapers(request, env, ctx) {
  if (request.method !== 'GET') {
    return jsonResponse({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  }

  if (!isAllowedRequest(request)) {
    return jsonResponse({ error: 'Forbidden request' }, 403);
  }

  if (env.SEARCH_RATE_LIMITER) {
    const clientIp = normalizeClientIp(request.headers.get('CF-Connecting-IP'));
    const { success } = await env.SEARCH_RATE_LIMITER.limit({ key: `ip:${clientIp}` });
    if (!success) {
      return jsonResponse(
        { error: 'Too many searches in a short period. Please wait a minute and try again.' },
        429,
        { 'Retry-After': '60' }
      );
    }
  }

  const reqUrl = new URL(request.url);
  const rawQuery = (reqUrl.searchParams.get('q') || '').replace(/\s+/g, ' ').trim();
  if (!rawQuery) {
    return jsonResponse({ error: 'Missing search query parameter "q".' }, 400);
  }

  if (rawQuery.length > 400 || rawQuery.split(/\s+/).length > 50) {
    return jsonResponse({ error: 'Search query is too long (max 400 characters / 50 words).' }, 400);
  }

  const rawPage = Number.parseInt(reqUrl.searchParams.get('page') || '1', 10);
  const page = Number.isFinite(rawPage) ? Math.min(Math.max(rawPage, 1), 100) : 1;
  const oaOnly = reqUrl.searchParams.get('oa') === '1';
  const requestedSort = reqUrl.searchParams.get('sort') || 'relevance_score:desc';
  const sort = VALID_PAPER_SORTS.has(requestedSort) ? requestedSort : 'relevance_score:desc';

  const cacheUrl = new URL(reqUrl.origin + '/api/papers');
  cacheUrl.searchParams.set('v', CACHE_VERSION);
  cacheUrl.searchParams.set('q', rawQuery.toLowerCase());
  cacheUrl.searchParams.set('page', String(page));
  cacheUrl.searchParams.set('oa', oaOnly ? '1' : '0');
  cacheUrl.searchParams.set('sort', sort);
  const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });

  const cache = caches.default;
  const cachedResp = await cache.match(cacheKey);
  if (cachedResp) {
    const hit = new Response(cachedResp.body, cachedResp);
    hit.headers.set('X-Artifind-Cache', 'HIT');
    return hit;
  }

  const openAlexUrl = new URL(OPENALEX_WORKS_ENDPOINT);
  openAlexUrl.searchParams.set('search', rawQuery);
  openAlexUrl.searchParams.set('per-page', String(RESULTS_PER_PAGE));
  openAlexUrl.searchParams.set('page', String(page));
  openAlexUrl.searchParams.set('sort', sort);
  openAlexUrl.searchParams.set('select', OPENALEX_SELECT);
  if (oaOnly) {
    openAlexUrl.searchParams.set('filter', 'is_oa:true');
  }

  const headers = {
    Accept: 'application/json',
    'User-Agent': 'Artifind/2.0 (https://artifind.org)',
  };
  if (env.OPENALEX_API_KEY) {
    headers.Authorization = `Bearer ${env.OPENALEX_API_KEY}`;
  }

  let oaResp;
  let data;
  try {
    oaResp = await fetch(openAlexUrl.toString(), {
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      headers,
    });
  } catch (err) {
    console.error(
      JSON.stringify({
        event: 'upstream_fetch_error',
        endpoint: '/api/papers',
        error: err && err.name ? err.name : 'Error',
      })
    );
    return jsonResponse({ error: 'Unable to reach OpenAlex right now. Please try again.' }, 502);
  }

  if (!oaResp.ok) {
    console.error(
      JSON.stringify({ event: 'upstream_http_error', endpoint: '/api/papers', status: oaResp.status })
    );
    const status = oaResp.status === 429 ? 429 : 502;
    const message =
      oaResp.status === 429
        ? 'OpenAlex rate limit reached. Please wait a moment and try again.'
        : oaResp.status === 403
          ? 'OpenAlex API key is missing, invalid, or not activated yet.'
          : 'OpenAlex returned an error. Please try again.';
    return jsonResponse({ error: message }, status);
  }

  try {
    data = await oaResp.json();
  } catch (err) {
    console.error(
      JSON.stringify({
        event: 'upstream_parse_error',
        endpoint: '/api/papers',
        error: err && err.name ? err.name : 'SyntaxError',
      })
    );
    return jsonResponse({ error: 'OpenAlex returned an invalid response. Please try again.' }, 502);
  }
  const payload = {
    meta: { count: (data.meta && data.meta.count) || 0 },
    results: Array.isArray(data.results) ? data.results : [],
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
    if (url.pathname === '/api/papers') {
      return handlePapers(request, env, ctx);
    }
    return env.ASSETS.fetch(request);
  },
};
