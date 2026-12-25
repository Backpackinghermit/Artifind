# Artifind

Artifind (`artifind.org`) is a focused search engine for cultural heritage preservation, conservation literature, and heritage science. It pairs open-discovery **Brave Search Goggles** with scholarly search via **OpenAlex**, hosted on **Cloudflare Workers with Static Assets**.

## Architecture

- **`public/`** — Static frontend (HTML, CSS, vanilla JS, PWA manifest, icons, minimal Service Worker, `robots.txt`, and security `_headers`). Served directly from Cloudflare's edge with `not_found_handling: "404-page"`.
- **`src/worker.js`** — Cloudflare Worker handling `/api/*` only (`run_worker_first: ["/api/*"]`):
  - `GET /api/search` — Proxies Brave Web Search API with modular Goggles (`all`, `blogs`, `treatments`, `fine-art`, `archaeology`, `materials`), optional strict field context, 6-hour edge caching, per-IP (IPv6 `/64` normalized) rate limiting, and per-IP (40/day) + global (150/day) daily quota caps via a SQLite Durable Object (`DailyQuota`). Failed upstream requests refund quota.
  - `GET /api/papers` — Proxies OpenAlex `/works` search with 6-hour edge caching and rate limiting.
- **`goggles/`** — Public Brave Search Goggles rules (`.goggle` files).
- **`scripts/benchmark_goggles.py`** — Offline Goggles syntax validator and live Brave benchmark script mirroring `src/worker.js`.

## Configuration & Secrets

Set the following **Runtime Secrets** in Cloudflare Dashboard → **Workers & Pages → `artifind` → Settings → Variables and Secrets** (Type: **Secret**, never committed to Git or `wrangler.jsonc`):

- `BRAVE_API_KEY` — Required for `/api/search` (set a monthly usage cap in the Brave Search API dashboard as an extra billing safeguard).
- `OPENALEX_API_KEY` — Recommended for `/api/papers` (free key from [openalex.org/settings/api](https://openalex.org/settings/api)).

For local development with `wrangler dev`, copy `.dev.vars.example` to `.dev.vars` and fill in your keys (`.dev.vars` is gitignored).

## Goggles

All Goggles files must be publicly accessible and registered at [search.brave.com/goggles/create](https://search.brave.com/goggles/create). When updating an existing Goggle, push to `main`, wait ~30–60 seconds for GitHub's raw CDN to update, and resubmit its URL to trigger an immediate refresh:

- `https://raw.githubusercontent.com/Backpackinghermit/Artifind/main/goggles/core-conservation.goggle`
- `https://raw.githubusercontent.com/Backpackinghermit/Artifind/main/goggles/noise-filter.goggle`
- `https://raw.githubusercontent.com/Backpackinghermit/Artifind/main/goggles/lens-blogs-labs.goggle`
- `https://raw.githubusercontent.com/Backpackinghermit/Artifind/main/goggles/lens-treatments.goggle`
- `https://raw.githubusercontent.com/Backpackinghermit/Artifind/main/goggles/lens-fine-art.goggle`
- `https://raw.githubusercontent.com/Backpackinghermit/Artifind/main/goggles/lens-archaeology.goggle`
- `https://raw.githubusercontent.com/Backpackinghermit/Artifind/main/goggles/lens-materials.goggle`

### Note on Precedence

In Brave Goggles, `$discard` overrides `$boost`, and `$boost` always overrides `$downrank` regardless of numeric strength. Unwanted subpaths on boosted domains (or ecology/property-damage slugs colliding with `.gov`/`.edu` boosts) therefore use `$discard` in `noise-filter.goggle`.

## Validation & Benchmarking

```bash
# Offline syntax, wildcard/caret, and metadata validation
python3 scripts/benchmark_goggles.py --validate

# Live comparison against Brave Search API (mirrors src/worker.js)
BRAVE_API_KEY="YOUR_KEY" python3 scripts/benchmark_goggles.py
BRAVE_API_KEY="YOUR_KEY" python3 scripts/benchmark_goggles.py --query="Paraloid B-72" --lens=blogs --no-hints
```
