#!/usr/bin/env python3
"""
Artifind Goggles Validator & Live Benchmark Runner

Mirrors the exact Goggles stacks, lens retrieval hints, count=15, and extra_snippets
used in src/worker.js so benchmark results match what live users see.

Usage:
  1. Validate all .goggle files offline (no API key needed):
       python3 scripts/benchmark_goggles.py --validate

  2. Benchmark live against Brave Search API (after pushing & registering Goggles):
       BRAVE_API_KEY=your_key python3 scripts/benchmark_goggles.py
       BRAVE_API_KEY=your_key python3 scripts/benchmark_goggles.py --lens=blogs
       BRAVE_API_KEY=your_key python3 scripts/benchmark_goggles.py --query="Paraloid B-72 solubility"
       BRAVE_API_KEY=your_key python3 scripts/benchmark_goggles.py --query="consolidation" --strict
       BRAVE_API_KEY=your_key python3 scripts/benchmark_goggles.py --query="Paraloid B-72" --lens=blogs --no-hints
"""

import argparse
import gzip
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
GOGGLES_DIR = ROOT / "goggles"
RAW_BASE = "https://raw.githubusercontent.com/Backpackinghermit/Artifind/main/goggles"

CORE_GOGGLE = f"{RAW_BASE}/core-conservation.goggle"
NOISE_GOGGLE = f"{RAW_BASE}/noise-filter.goggle"

# Kept in sync with LENS_CONFIG in src/worker.js
LENS_CONFIG = {
    "all": {
        "goggles": [CORE_GOGGLE, NOISE_GOGGLE],
        "hint": "",
        "skip_re": None,
    },
    "blogs": {
        "goggles": [NOISE_GOGGLE, f"{RAW_BASE}/lens-blogs-labs.goggle"],
        "hint": ' (blog OR "conservation lab" OR "behind the scenes" OR "collections care")',
        "skip_re": re.compile(r"\bblog\b", re.IGNORECASE),
    },
    "treatments": {
        "goggles": [CORE_GOGGLE, NOISE_GOGGLE, f"{RAW_BASE}/lens-treatments.goggle"],
        "hint": ' (treatment OR "case study" OR cleaning OR consolidation OR repair OR stabilization)',
        "skip_re": re.compile(
            r"\b(treatment\w*|repair\w*|cleaning|consolidation|inpainting|retouching|lining|stabilization)\b",
            re.IGNORECASE,
        ),
    },
    "fine-art": {
        "goggles": [CORE_GOGGLE, NOISE_GOGGLE, f"{RAW_BASE}/lens-fine-art.goggle"],
        "hint": ' (painting OR sculpture OR "fine art" OR canvas OR artwork OR "works on paper")',
        "skip_re": re.compile(
            r"\b(painting\w*|sculpture\w*|canvas|fine art|artwork\w*|mural\w*|fresco\w*)\b",
            re.IGNORECASE,
        ),
    },
    "archaeology": {
        "goggles": [CORE_GOGGLE, NOISE_GOGGLE, f"{RAW_BASE}/lens-archaeology.goggle"],
        "hint": " (archaeology OR archaeological OR excavation OR artifact OR artefact)",
        "skip_re": re.compile(r"\b(archaeolog\w*|archeolog\w*|excavat\w*)\b", re.IGNORECASE),
    },
    "materials": {
        "goggles": [CORE_GOGGLE, NOISE_GOGGLE, f"{RAW_BASE}/lens-materials.goggle"],
        "hint": " (spectroscopy OR analysis OR chemistry OR polymer OR solubility OR pigment)",
        "skip_re": re.compile(r"\b(spectroscop\w*|xrf|ftir|raman|chemistr\w*|polymer\w*)\b", re.IGNORECASE),
    },
}

STRICT_SUFFIX = " (conservation OR heritage OR museum OR archival)"
RESULTS_PER_PAGE = 15

BENCHMARK_QUERIES = [
    # Specific conservation treatments & materials
    {"q": "Paraloid B-72 solubility", "category": "treatment", "lens": "all"},
    {"q": "iron gall ink conservation", "category": "treatment", "lens": "treatments"},
    {"q": "parchment relative humidity", "category": "preventive", "lens": "all"},
    {"q": "wheat starch paste paper repair", "category": "treatment", "lens": "blogs"},
    {"q": "beva 371 lining paintings", "category": "fine-art", "lens": "fine-art"},
    # Analytical & materials science
    {"q": "XRF pigment analysis", "category": "materials", "lens": "materials"},
    {"q": "FTIR binder identification oil paint", "category": "materials", "lens": "materials"},
    {"q": "smalt discoloration blue pigment", "category": "materials", "lens": "materials"},
    # Small institutional blogs & behind-the-scenes lab notes
    {"q": "textile conservation humidification", "category": "blogs", "lens": "blogs"},
    {"q": "bronze disease treatment museum", "category": "blogs", "lens": "blogs"},
    {"q": "molded leather bookbinding repair", "category": "blogs", "lens": "blogs"},
    # Archaeology & field conservation
    {"q": "waterlogged wood PEG conservation", "category": "archaeology", "lens": "archaeology"},
    {"q": "desalination archaeological ceramics", "category": "archaeology", "lens": "archaeology"},
    # Ambiguous / collision-prone queries (stress-tests noise-filter.goggle)
    {"q": "consolidation", "category": "ambiguous", "lens": "all"},
    {"q": "varnish yellowing", "category": "ambiguous", "lens": "all"},
]

META_RE = re.compile(r"^!\s*(name|description|public|author|homepage|issues|avatar|license)\s*:\s*(.+)$")
ACTION_RE = re.compile(r"^(boost|downrank)(=(10|[1-9]))?$")
SITE_RE = re.compile(r"^site=[a-z0-9.-]+\.[a-z]{2,}$", re.IGNORECASE)


def validate_goggle_file(file_path: Path):
    raw = file_path.read_text(encoding="utf-8")
    byte_size = len(raw.encode("utf-8"))
    errors = []
    warnings = []
    meta = set()
    seen_rules = set()
    rule_count = 0

    if byte_size > 2 * 1024 * 1024:
        errors.append(f"File exceeds 2MB limit ({byte_size} bytes)")

    for line_num, raw_line in enumerate(raw.splitlines(), start=1):
        line = raw_line.strip()
        if not line:
            continue

        if line.startswith("!"):
            m = META_RE.match(line)
            if m:
                meta.add(m.group(1))
            continue

        rule_count += 1
        if len(line) > 500:
            errors.append(f"Line {line_num}: exceeds 500 chars ({len(line)})")

        if "$" not in line:
            errors.append(f"Line {line_num}: missing '$' option separator -> {line}")
            continue

        pattern, options_str = line.split("$", 1)
        if pattern.count("*") > 2:
            errors.append(f"Line {line_num}: >2 wildcards (*) in pattern -> {pattern}")
        if pattern.count("^") > 2:
            errors.append(f"Line {line_num}: >2 carets (^) in pattern -> {pattern}")

        options = [o for o in options_str.split(",") if o]
        if not options:
            errors.append(f"Line {line_num}: empty options after '$' -> {line}")
            continue

        has_action = False
        for opt in options:
            if opt == "discard" or ACTION_RE.match(opt):
                has_action = True
            elif SITE_RE.match(opt):
                pass
            else:
                errors.append(f"Line {line_num}: unrecognized or malformed option '{opt}' -> {line}")

        if not has_action:
            warnings.append(f"Line {line_num}: no explicit action ($boost/$downrank/$discard) -> {line}")

        if line in seen_rules:
            warnings.append(f"Line {line_num}: duplicate rule -> {line}")
        seen_rules.add(line)

    for req in ("name", "description", "public", "author"):
        if req not in meta:
            errors.append(f"Missing required metadata header: '! {req}: ...'")

    if rule_count > 100_000:
        errors.append(f"Rule count ({rule_count}) exceeds 100,000 limit")

    return {
        "name": file_path.name,
        "rule_count": rule_count,
        "byte_size": byte_size,
        "errors": errors,
        "warnings": warnings,
    }


def run_validation() -> int:
    files = sorted(GOGGLES_DIR.glob("*.goggle"))
    has_errors = False
    print(f"Validating {len(files)} Goggles files in {GOGGLES_DIR}\n")

    for file_path in files:
        res = validate_goggle_file(file_path)
        status = "PASS" if not res["errors"] else "FAIL"
        print(f"[{status}] {res['name']} — {res['rule_count']} rules ({res['byte_size']} bytes)")
        for w in res["warnings"]:
            print(f"  WARN:  {w}")
        for e in res["errors"]:
            has_errors = True
            print(f"  ERROR: {e}")

    if has_errors:
        return 1

    print("\nAll Goggles files passed syntax and metadata checks.")
    print("\nRaw URLs to register/refresh at https://search.brave.com/goggles/create :")
    for file_path in files:
        print(f"  {RAW_BASE}/{file_path.name}")
    return 0


def build_effective_query(raw_query: str, lens: str, strict: bool, use_hints: bool) -> str:
    effective = raw_query
    cfg = LENS_CONFIG[lens]

    def try_append(suffix: str):
        nonlocal effective
        if not suffix:
            return
        candidate = f"{effective}{suffix}"
        if len(candidate) <= 400 and len(candidate.split()) <= 50:
            effective = candidate

    if use_hints and cfg["hint"] and (not cfg["skip_re"] or not cfg["skip_re"].search(raw_query)):
        try_append(cfg["hint"])
    if strict:
        try_append(STRICT_SUFFIX)
    return effective


def brave_search(api_key: str, query: str, goggles: list[str], count: int = RESULTS_PER_PAGE) -> list[dict]:
    params = [
        ("q", query),
        ("count", str(count)),
        ("result_filter", "web"),
        ("extra_snippets", "true"),
    ]
    for g in goggles:
        params.append(("goggles", g))

    url = f"https://api.search.brave.com/res/v1/web/search?{urllib.parse.urlencode(params)}"
    req = urllib.request.Request(
        url,
        headers={
            "Accept": "application/json",
            "Accept-Encoding": "gzip",
            "X-Subscription-Token": api_key,
        },
    )

    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            raw = resp.read()
            if resp.headers.get("Content-Encoding") == "gzip":
                raw = gzip.decompress(raw)
            data = json.loads(raw.decode("utf-8"))
            return data.get("web", {}).get("results", [])
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Brave API {exc.code}: {body[:250]}") from exc


def summarize_url(url_str: str) -> str:
    parsed = urllib.parse.urlparse(url_str)
    host = parsed.netloc.removeprefix("www.")
    p = parsed.path
    if len(p) > 36:
        p = p[:36] + "…"
    return f"{host}{p}"


def run_benchmark(lens_override: str | None, single_query: str | None, strict: bool, use_hints: bool, show: int) -> int:
    api_key = os.environ.get("BRAVE_API_KEY")
    if not api_key:
        print("Error: BRAVE_API_KEY environment variable is required for live benchmarking.", file=sys.stderr)
        print("Run with --validate for offline syntax validation.", file=sys.stderr)
        return 1

    queries = (
        [{"q": single_query, "category": "custom", "lens": lens_override or "all"}]
        if single_query
        else BENCHMARK_QUERIES
    )

    for item in queries:
        active_lens = lens_override or item["lens"] or "all"
        goggles = LENS_CONFIG[active_lens]["goggles"]
        effective_q = build_effective_query(item["q"], active_lens, strict, use_hints)

        print("\n" + "=" * 72)
        print(f'QUERY: "{item["q"]}"  [{item["category"]} | lens={active_lens} | strict={strict}]')
        if effective_q != item["q"]:
            print(f'SENT:  "{effective_q}"')
        print("=" * 72)

        baseline = brave_search(api_key, item["q"], [], count=RESULTS_PER_PAGE)
        time.sleep(1.1)
        reranked = brave_search(api_key, effective_q, goggles, count=RESULTS_PER_PAGE)

        print(f"--- Baseline (no Goggles, {len(baseline)} returned, showing top {show}) ---")
        for i, r in enumerate(baseline[:show], start=1):
            print(f"  {i}. {summarize_url(r.get('url', ''))} — {r.get('title', '')}")

        print(f"--- Artifind Live Equivalent ({len(reranked)} returned, showing top {show}) ---")
        for i, r in enumerate(reranked[:show], start=1):
            print(f"  {i}. {summarize_url(r.get('url', ''))} — {r.get('title', '')}")

        time.sleep(1.1)

    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate or benchmark Artifind Brave Goggles.")
    parser.add_argument("--validate", action="store_true", help="Validate .goggle files offline")
    parser.add_argument("--lens", choices=list(LENS_CONFIG.keys()), help="Override lens for live benchmark")
    parser.add_argument("--query", help="Run a single custom query instead of the 15-query suite")
    parser.add_argument("--strict", action="store_true", help="Enable strict conservation context suffix")
    parser.add_argument("--no-hints", action="store_true", help="Disable lens retrieval hints for A/B comparison")
    parser.add_argument("--show", type=int, default=5, help="Number of top results to display (default: 5)")
    args = parser.parse_args()

    if args.validate:
        return run_validation()
    return run_benchmark(args.lens, args.query, args.strict, not args.no_hints, args.show)


if __name__ == "__main__":
    sys.exit(main())
