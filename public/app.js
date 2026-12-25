const storageGet = (key) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

const storageSet = (key, value) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore when browser storage is blocked
  }
};

(() => {
  // Default to crisp light mode unless the user explicitly chose dark mode
  const saved = storageGet('artifind-theme');
  const theme = saved === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', theme);
})();

document.addEventListener('DOMContentLoaded', () => {
  const SEARCH_API = '/api/search';
  const PAPERS_API = '/api/papers';
  const PER_PAGE = 15;
  const VALID_LENSES = new Set(['all', 'blogs', 'treatments', 'fine-art', 'archaeology', 'materials']);
  const VALID_PAPER_SORTS = new Set(['relevance_score:desc', 'publication_date:desc', 'cited_by_count:desc']);

  const safeHttpUrl = (raw) => {
    if (!raw || typeof raw !== 'string') return '';
    try {
      const parsed = new URL(raw);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : '';
    } catch {
      return '';
    }
  };

  // Theme toggle
  const themeBtn = document.getElementById('themeToggle');
  if (themeBtn) {
    const syncLabel = () => {
      const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
      themeBtn.setAttribute('aria-label', isDark ? 'Switch to light mode' : 'Switch to dark mode');
      themeBtn.setAttribute('title', isDark ? 'Switch to light mode' : 'Switch to dark mode');
    };
    syncLabel();

    themeBtn.addEventListener('click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      storageSet('artifind-theme', next);
      syncLabel();
    });
  }

  // Sources modal (<dialog>)
  const sourcesDialog = document.getElementById('sourcesDialog');
  if (sourcesDialog) {
    document.querySelectorAll('[data-open-sources]').forEach((trigger) => {
      trigger.addEventListener('click', () => {
        if (typeof sourcesDialog.showModal === 'function') {
          sourcesDialog.showModal();
        }
      });
    });

    const closeBtn = sourcesDialog.querySelector('[data-close-sources]');
    if (closeBtn) {
      closeBtn.addEventListener('click', () => sourcesDialog.close());
    }

    sourcesDialog.addEventListener('click', (event) => {
      if (event.target === sourcesDialog) {
        sourcesDialog.close();
      }
    });
  }

  // Search mode switching on index.html
  const parseUrlState = () => {
    const p = new URLSearchParams(window.location.search);
    const lensParam = (p.get('lens') || 'all').toLowerCase();
    const sortParam = p.get('sort') || 'relevance_score:desc';
    return {
      query: (p.get('q') || '').trim(),
      tab: p.get('tab') === 'papers' ? 'papers' : 'web',
      lens: VALID_LENSES.has(lensParam) ? lensParam : 'all',
      strict: p.get('strict') === '1',
      webPage: Math.min(Math.max(Number.parseInt(p.get('page') || '1', 10) || 1, 1), 10),
      papersPage: Math.min(Math.max(Number.parseInt(p.get('ppage') || '1', 10) || 1, 1), 100),
      oaOnly: p.get('oa') === '1',
      sort: VALID_PAPER_SORTS.has(sortParam) ? sortParam : 'relevance_score:desc',
    };
  };

  const initialState = parseUrlState();
  const query = initialState.query;
  const initialTab = initialState.tab;
  const isSearchPage = document.body.classList.contains('mode-home');

  let activeTab = initialTab;

  // Brave Web Search state & helpers
  const webState = {
    page: initialState.webPage,
    lens: initialState.lens,
    strict: initialState.strict,
    loadedKey: '',
    abortController: null,
  };

  const buildWebCard = (item) => {
    const article = document.createElement('article');
    article.className = 'web-card';

    const sourceRow = document.createElement('div');
    sourceRow.className = 'web-source';

    const safeFavicon = safeHttpUrl(item.favicon);
    if (safeFavicon) {
      const img = document.createElement('img');
      img.className = 'web-favicon';
      img.src = safeFavicon;
      img.alt = '';
      img.width = 16;
      img.height = 16;
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', () => {
        img.hidden = true;
      });
      sourceRow.appendChild(img);
    }

    const hostSpan = document.createElement('span');
    hostSpan.className = 'web-host';
    hostSpan.textContent = item.hostname || item.siteName || '';
    sourceRow.appendChild(hostSpan);

    if (item.displayPath) {
      const pathSpan = document.createElement('span');
      pathSpan.className = 'web-path';
      pathSpan.textContent = item.displayPath;
      sourceRow.appendChild(pathSpan);
    }

    if (item.age) {
      const sep = document.createElement('span');
      sep.className = 'paper-meta-sep';
      sep.textContent = '\u00b7';
      sep.setAttribute('aria-hidden', 'true');
      sourceRow.appendChild(sep);

      const ageSpan = document.createElement('span');
      ageSpan.className = 'web-age';
      ageSpan.textContent = item.age;
      sourceRow.appendChild(ageSpan);
    }

    article.appendChild(sourceRow);

    const h3 = document.createElement('h3');
    h3.className = 'web-title';
    const titleUrl = safeHttpUrl(item.url);
    const titleText = item.title || 'Untitled result';
    if (titleUrl) {
      const link = document.createElement('a');
      link.href = titleUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = titleText;
      h3.appendChild(link);
    } else {
      const span = document.createElement('span');
      span.textContent = titleText;
      h3.appendChild(span);
    }
    article.appendChild(h3);

    if (item.description) {
      const p = document.createElement('p');
      p.className = 'web-snippet';
      p.textContent = item.description;
      article.appendChild(p);
    }

    if (Array.isArray(item.extraSnippets) && item.extraSnippets.length > 0) {
      const extra = document.createElement('p');
      extra.className = 'web-extra-snippet';
      extra.textContent = item.extraSnippets[0];
      article.appendChild(extra);
    }

    return article;
  };

  const syncHistoryUrl = (push = false) => {
    const nextUrl = new URL(window.location.href);
    if (activeTab === 'papers') {
      nextUrl.searchParams.set('tab', 'papers');
    } else {
      nextUrl.searchParams.delete('tab');
    }
    if (webState.lens !== 'all') {
      nextUrl.searchParams.set('lens', webState.lens);
    } else {
      nextUrl.searchParams.delete('lens');
    }
    if (webState.strict) {
      nextUrl.searchParams.set('strict', '1');
    } else {
      nextUrl.searchParams.delete('strict');
    }
    if (webState.page > 1) {
      nextUrl.searchParams.set('page', String(webState.page));
    } else {
      nextUrl.searchParams.delete('page');
    }
    if (papersState.page > 1) {
      nextUrl.searchParams.set('ppage', String(papersState.page));
    } else {
      nextUrl.searchParams.delete('ppage');
    }
    if (papersState.oaOnly) {
      nextUrl.searchParams.set('oa', '1');
    } else {
      nextUrl.searchParams.delete('oa');
    }
    if (papersState.sort !== 'relevance_score:desc') {
      nextUrl.searchParams.set('sort', papersState.sort);
    } else {
      nextUrl.searchParams.delete('sort');
    }

    const nextHref = nextUrl.toString();
    if (nextHref !== window.location.href) {
      if (push) {
        window.history.pushState(null, '', nextHref);
      } else {
        window.history.replaceState(null, '', nextHref);
      }
    }

    const topTabInput = document.getElementById('topTabInput');
    const topLensInput = document.getElementById('topLensInput');
    const topStrictInput = document.getElementById('topStrictInput');
    if (topTabInput) {
      topTabInput.disabled = activeTab !== 'papers';
      topTabInput.value = activeTab === 'papers' ? 'papers' : '';
    }
    if (topLensInput) {
      topLensInput.disabled = webState.lens === 'all';
      topLensInput.value = webState.lens === 'all' ? '' : webState.lens;
    }
    if (topStrictInput) {
      topStrictInput.disabled = !webState.strict;
      topStrictInput.value = webState.strict ? '1' : '';
    }
  };

  const fetchWebResults = async () => {
    const listEl = document.getElementById('webResultsList');
    const countEl = document.getElementById('webCount');
    const pagEl = document.getElementById('webPagination');
    const prevBtn = document.getElementById('webPrev');
    const nextBtn = document.getElementById('webNext');
    const pageInfo = document.getElementById('webPageInfo');

    if (!listEl || !countEl || !query) return;

    const requestKey = `${query}|${webState.page}|${webState.lens}|${webState.strict}`;
    if (webState.loadedKey === requestKey) return;
    webState.loadedKey = '';

    if (webState.abortController) {
      webState.abortController.abort();
    }
    const controller = new AbortController();
    webState.abortController = controller;

    countEl.textContent = 'Searching conservation sources\u2026';
    listEl.innerHTML = '<div class="papers-state">Loading web results\u2026</div>';
    if (pagEl) pagEl.hidden = true;

    const url = new URL(SEARCH_API, window.location.origin);
    url.searchParams.set('q', query);
    url.searchParams.set('page', String(webState.page));
    if (webState.lens !== 'all') url.searchParams.set('lens', webState.lens);
    if (webState.strict) url.searchParams.set('strict', '1');

    try {
      const response = await fetch(url.toString(), {
        signal: controller.signal,
        headers: { 'X-Requested-With': 'Artifind' },
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.error || `Search responded with status ${response.status}`);
      }

      webState.loadedKey = requestKey;
      const results = Array.isArray(data.results) ? data.results : [];
      const lensLabels = {
        all: 'All conservation sources',
        blogs: 'Blogs & Labs lens',
        treatments: 'Treatments lens',
        'fine-art': 'Fine Art lens',
        archaeology: 'Archaeology lens',
        materials: 'Materials Science lens',
      };
      const lensLabel = lensLabels[webState.lens] || lensLabels.all;

      countEl.textContent =
        results.length > 0
          ? `Page ${webState.page} \u00b7 ${results.length} ${results.length === 1 ? 'result' : 'results'} (${lensLabel})`
          : `No results (${lensLabel})`;

      listEl.innerHTML = '';

      if (results.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'papers-state';
        empty.textContent = webState.strict
          ? 'No results matched with Strict field context enabled. Try turning it off or broadening your terms.'
          : 'No web results matched your search. Try different or broader terms.';
        listEl.appendChild(empty);
        if (pagEl && webState.page > 1) {
          pagEl.hidden = false;
          if (prevBtn) prevBtn.disabled = false;
          if (nextBtn) nextBtn.disabled = true;
          if (pageInfo) pageInfo.textContent = `Page ${webState.page}`;
        }
        return;
      }

      const fragment = document.createDocumentFragment();
      results.forEach((item) => fragment.appendChild(buildWebCard(item)));
      listEl.appendChild(fragment);

      if (pagEl && (webState.page > 1 || data.hasMore)) {
        pagEl.hidden = false;
        if (prevBtn) prevBtn.disabled = webState.page <= 1;
        if (nextBtn) nextBtn.disabled = !data.hasMore;
        if (pageInfo) pageInfo.textContent = `Page ${webState.page}`;
      }
    } catch (err) {
      if (err.name === 'AbortError') return;
      countEl.textContent = 'Could not load web results';
      listEl.innerHTML = '';

      const box = document.createElement('div');
      box.className = 'papers-state';
      const msg = document.createElement('p');
      msg.textContent = err.message || 'Unable to reach search right now. Please try again.';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'pill-link';
      retry.textContent = 'Retry';
      retry.addEventListener('click', () => {
        webState.loadedKey = '';
        fetchWebResults();
      });
      box.appendChild(msg);
      box.appendChild(retry);
      listEl.appendChild(box);
    }
  };

  // OpenAlex Academic Papers state & helpers
  const papersState = {
    page: initialState.papersPage,
    oaOnly: initialState.oaOnly,
    sort: initialState.sort,
    loadedKey: '',
    abortController: null,
  };

  const reconstructAbstract = (invertedIndex, maxWords = 42) => {
    if (!invertedIndex || typeof invertedIndex !== 'object') return '';
    const words = [];
    let truncated = false;
    for (const [word, positions] of Object.entries(invertedIndex)) {
      if (!Array.isArray(positions)) continue;
      for (const pos of positions) {
        if (pos < maxWords) {
          words[pos] = word;
        } else {
          truncated = true;
        }
      }
    }
    const text = words.filter(Boolean).join(' ').trim();
    if (!text) return '';
    return truncated ? `${text}\u2026` : text;
  };

  const formatAuthors = (authorships) => {
    if (!Array.isArray(authorships) || authorships.length === 0) return '';
    const names = authorships
      .slice(0, 3)
      .map((a) => a.author && a.author.display_name)
      .filter(Boolean);
    if (names.length === 0) return '';
    return authorships.length > 3 ? `${names.join(', ')} et al.` : names.join(', ');
  };

  const buildPaperCard = (work) => {
    const article = document.createElement('article');
    article.className = 'paper-card';

    const titleUrl =
      safeHttpUrl(work.doi) ||
      safeHttpUrl(work.primary_location && work.primary_location.landing_page_url) ||
      safeHttpUrl(work.id);

    const h3 = document.createElement('h3');
    h3.className = 'paper-title';
    const titleText = work.title || 'Untitled work';
    if (titleUrl) {
      const titleLink = document.createElement('a');
      titleLink.href = titleUrl;
      titleLink.target = '_blank';
      titleLink.rel = 'noopener noreferrer';
      titleLink.textContent = titleText;
      h3.appendChild(titleLink);
    } else {
      const span = document.createElement('span');
      span.textContent = titleText;
      h3.appendChild(span);
    }
    article.appendChild(h3);

    // Metadata line: Authors · Venue · Year
    const authors = formatAuthors(work.authorships);
    const venue =
      work.primary_location &&
      work.primary_location.source &&
      work.primary_location.source.display_name;
    const year = work.publication_year ? String(work.publication_year) : '';
    const metaParts = [authors, venue, year].filter(Boolean);

    if (metaParts.length > 0) {
      const meta = document.createElement('div');
      meta.className = 'paper-meta';
      metaParts.forEach((part, idx) => {
        if (idx > 0) {
          const sep = document.createElement('span');
          sep.className = 'paper-meta-sep';
          sep.textContent = '\u00b7';
          sep.setAttribute('aria-hidden', 'true');
          meta.appendChild(sep);
        }
        const span = document.createElement('span');
        span.textContent = part;
        meta.appendChild(span);
      });
      article.appendChild(meta);
    }

    // Abstract snippet
    const snippet = reconstructAbstract(work.abstract_inverted_index);
    if (snippet) {
      const p = document.createElement('p');
      p.className = 'paper-abstract';
      p.textContent = snippet;
      article.appendChild(p);
    }

    // Footer row: Open Access PDF badge, citation count, DOI
    const footer = document.createElement('div');
    footer.className = 'paper-footer';

    const pdfUrl =
      safeHttpUrl(work.best_oa_location && work.best_oa_location.pdf_url) ||
      safeHttpUrl(work.open_access && work.open_access.oa_url);
    const isOa = Boolean(work.open_access && work.open_access.is_oa && pdfUrl);

    if (isOa) {
      const oaBadge = document.createElement('a');
      oaBadge.className = 'paper-badge-oa';
      oaBadge.href = pdfUrl;
      oaBadge.target = '_blank';
      oaBadge.rel = 'noopener noreferrer';
      oaBadge.textContent =
        work.best_oa_location && work.best_oa_location.pdf_url ? 'Open Access PDF' : 'Open Access';
      footer.appendChild(oaBadge);
    }

    if (typeof work.cited_by_count === 'number') {
      const cites = document.createElement('span');
      cites.className = 'paper-stat';
      cites.textContent = `${work.cited_by_count.toLocaleString()} ${
        work.cited_by_count === 1 ? 'citation' : 'citations'
      }`;
      footer.appendChild(cites);
    }

    const safeDoi = safeHttpUrl(work.doi);
    if (safeDoi) {
      const doiLink = document.createElement('a');
      doiLink.className = 'paper-link';
      doiLink.href = safeDoi;
      doiLink.target = '_blank';
      doiLink.rel = 'noopener noreferrer';
      doiLink.textContent = safeDoi.replace(/^https?:\/\/(dx\.)?doi\.org\//i, 'DOI: ');
      footer.appendChild(doiLink);
    }

    if (footer.childNodes.length > 0) {
      article.appendChild(footer);
    }

    return article;
  };

  const fetchPapers = async () => {
    const listEl = document.getElementById('papersList');
    const countEl = document.getElementById('papersCount');
    const pagEl = document.getElementById('papersPagination');
    const prevBtn = document.getElementById('papersPrev');
    const nextBtn = document.getElementById('papersNext');
    const pageInfo = document.getElementById('papersPageInfo');

    if (!listEl || !countEl || !query) return;

    const requestKey = `${query}|${papersState.page}|${papersState.oaOnly}|${papersState.sort}`;
    if (papersState.loadedKey === requestKey) return;
    papersState.loadedKey = '';

    if (papersState.abortController) {
      papersState.abortController.abort();
    }
    const controller = new AbortController();
    papersState.abortController = controller;

    countEl.textContent = 'Searching OpenAlex\u2026';
    listEl.innerHTML = '<div class="papers-state">Loading academic papers\u2026</div>';
    if (pagEl) pagEl.hidden = true;

    const url = new URL(PAPERS_API, window.location.origin);
    url.searchParams.set('q', query);
    url.searchParams.set('page', String(papersState.page));
    url.searchParams.set('sort', papersState.sort);
    if (papersState.oaOnly) {
      url.searchParams.set('oa', '1');
    }

    try {
      const response = await fetch(url.toString(), {
        signal: controller.signal,
        headers: { 'X-Requested-With': 'Artifind' },
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.error || `OpenAlex responded with status ${response.status}`);
      }
      papersState.loadedKey = requestKey;

      const total = (data.meta && data.meta.count) || 0;
      const results = Array.isArray(data.results) ? data.results : [];

      countEl.textContent = `${total.toLocaleString()} ${total === 1 ? 'paper' : 'papers'} found`;
      listEl.innerHTML = '';

      if (results.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'papers-state';
        empty.textContent = papersState.oaOnly
          ? 'No open-access papers matched your search. Try turning off "Open Access only".'
          : 'No academic papers matched your search. Try broader terms.';
        listEl.appendChild(empty);
        if (pagEl && papersState.page > 1) {
          pagEl.hidden = false;
          if (prevBtn) prevBtn.disabled = false;
          if (nextBtn) nextBtn.disabled = true;
          if (pageInfo) pageInfo.textContent = `Page ${papersState.page}`;
        }
        return;
      }

      const fragment = document.createDocumentFragment();
      results.forEach((work) => fragment.appendChild(buildPaperCard(work)));
      listEl.appendChild(fragment);

      // Pagination
      const totalPages = Math.min(Math.ceil(total / PER_PAGE), 100);
      if (pagEl && totalPages > 1) {
        pagEl.hidden = false;
        if (prevBtn) prevBtn.disabled = papersState.page <= 1;
        if (nextBtn) nextBtn.disabled = papersState.page >= totalPages;
        if (pageInfo) {
          pageInfo.textContent = `Page ${papersState.page} of ${totalPages.toLocaleString()}`;
        }
      }
    } catch (err) {
      if (err.name === 'AbortError') return;
      countEl.textContent = 'Could not load papers';
      listEl.innerHTML = '';

      const box = document.createElement('div');
      box.className = 'papers-state';
      const msg = document.createElement('p');
      msg.textContent = err.message || 'Unable to reach OpenAlex right now. Please try again.';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'pill-link';
      retry.textContent = 'Retry';
      retry.addEventListener('click', () => {
        papersState.loadedKey = '';
        fetchPapers();
      });
      box.appendChild(msg);
      box.appendChild(retry);
      listEl.appendChild(box);
    }
  };

  if (isSearchPage && query) {
    document.body.classList.remove('mode-home');
    document.body.classList.add('mode-results');
    document.title = `${query} — Artifind`;

    const topInput = document.getElementById('topSearchInput');
    if (topInput) topInput.value = query;

    const tabButtons = document.querySelectorAll('.source-tab');
    const panelWeb = document.getElementById('panelWeb');
    const panelPapers = document.getElementById('panelPapers');
    const lensPills = document.querySelectorAll('.lens-pill');
    const strictCheckbox = document.getElementById('webStrictContext');
    const webPrevBtn = document.getElementById('webPrev');
    const webNextBtn = document.getElementById('webNext');
    const oaCheckbox = document.getElementById('papersOaOnly');
    const sortSelect = document.getElementById('papersSort');
    const prevBtn = document.getElementById('papersPrev');
    const nextBtn = document.getElementById('papersNext');

    const syncLensPills = () => {
      lensPills.forEach((pill) => {
        const active = pill.dataset.lens === webState.lens;
        pill.classList.toggle('is-active', active);
        pill.setAttribute('aria-pressed', String(active));
      });
    };

    const syncControlsFromState = () => {
      syncLensPills();
      if (strictCheckbox) strictCheckbox.checked = webState.strict;
      if (oaCheckbox) oaCheckbox.checked = papersState.oaOnly;
      if (sortSelect) sortSelect.value = papersState.sort;
    };

    const setActiveTab = (tab, pushUrl = true) => {
      activeTab = tab === 'papers' ? 'papers' : 'web';
      const isPapers = activeTab === 'papers';

      tabButtons.forEach((btn) => {
        const active = btn.dataset.tab === activeTab;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-selected', String(active));
      });

      if (panelWeb) panelWeb.hidden = isPapers;
      if (panelPapers) panelPapers.hidden = !isPapers;

      syncHistoryUrl(pushUrl);

      if (isPapers) {
        fetchPapers();
      } else {
        fetchWebResults();
      }
    };

    tabButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.tab === activeTab) return;
        setActiveTab(btn.dataset.tab, true);
      });
    });

    syncControlsFromState();

    lensPills.forEach((pill) => {
      pill.addEventListener('click', () => {
        const nextLens = pill.dataset.lens || 'all';
        if (nextLens === webState.lens) return;
        webState.lens = nextLens;
        webState.page = 1;
        syncLensPills();
        syncHistoryUrl(true);
        fetchWebResults();
      });
    });

    if (strictCheckbox) {
      strictCheckbox.addEventListener('change', () => {
        webState.strict = strictCheckbox.checked;
        webState.page = 1;
        syncHistoryUrl(true);
        fetchWebResults();
      });
    }

    if (webPrevBtn) {
      webPrevBtn.addEventListener('click', () => {
        if (webState.page > 1) {
          webState.page -= 1;
          syncHistoryUrl(true);
          fetchWebResults();
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
      });
    }

    if (webNextBtn) {
      webNextBtn.addEventListener('click', () => {
        if (webState.page < 10) {
          webState.page += 1;
          syncHistoryUrl(true);
          fetchWebResults();
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
      });
    }

    if (oaCheckbox) {
      oaCheckbox.addEventListener('change', () => {
        papersState.oaOnly = oaCheckbox.checked;
        papersState.page = 1;
        syncHistoryUrl(true);
        fetchPapers();
      });
    }

    if (sortSelect) {
      sortSelect.addEventListener('change', () => {
        papersState.sort = sortSelect.value;
        papersState.page = 1;
        syncHistoryUrl(true);
        fetchPapers();
      });
    }

    if (prevBtn) {
      prevBtn.addEventListener('click', () => {
        if (papersState.page > 1) {
          papersState.page -= 1;
          syncHistoryUrl(true);
          fetchPapers();
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
      });
    }

    if (nextBtn) {
      nextBtn.addEventListener('click', () => {
        papersState.page += 1;
        syncHistoryUrl(true);
        fetchPapers();
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    }

    window.addEventListener('popstate', () => {
      const next = parseUrlState();
      if (next.query !== query) {
        window.location.reload();
        return;
      }
      webState.lens = next.lens;
      webState.strict = next.strict;
      webState.page = next.webPage;
      papersState.page = next.papersPage;
      papersState.oaOnly = next.oaOnly;
      papersState.sort = next.sort;
      syncControlsFromState();
      setActiveTab(next.tab, false);
    });

    setActiveTab(initialTab, false);
  }

  // Rotate suggested example searches on the home screen (each visit + every 3 minutes)
  const EXAMPLE_SEARCHES = [
    { label: 'Paraloid B-72', query: 'Paraloid B-72 solubility' },
    { label: 'XRF pigment analysis', query: 'XRF pigment analysis' },
    { label: 'Iron gall ink', query: 'iron gall ink conservation' },
    { label: 'Parchment humidity', query: 'parchment relative humidity' },
    { label: 'BEVA 371 lining', query: 'BEVA 371 lining paintings' },
    { label: 'Wheat starch paste', query: 'wheat starch paste paper repair' },
    { label: 'Bronze disease', query: 'bronze disease treatment' },
    { label: 'Waterlogged wood PEG', query: 'waterlogged wood PEG conservation' },
    { label: 'Smalt discoloration', query: 'smalt discoloration blue pigment' },
    { label: 'FTIR paint binders', query: 'FTIR binder identification oil paint' },
    { label: 'Cellulose nitrate', query: 'cellulose nitrate deterioration storage' },
    { label: 'Varnish yellowing', query: 'natural resin varnish yellowing' },
    { label: 'Ceramic desalination', query: 'desalination archaeological ceramics' },
    { label: 'Textile humidification', query: 'textile conservation humidification' },
    { label: 'Lead white pigment', query: 'lead white pigment degradation' },
    { label: 'Silica gel microclimate', query: 'silica gel display case microclimate' },
  ];

  const exampleChips = document.querySelectorAll('.examples .example-chip');
  if (isSearchPage && !query && exampleChips.length > 0) {
    const renderRandomExamples = () => {
      const pool = EXAMPLE_SEARCHES.slice();
      for (let i = pool.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [pool[i], pool[j]] = [pool[j], pool[i]];
      }
      exampleChips.forEach((chip, idx) => {
        const item = pool[idx];
        if (!item) return;
        const nextHref = `./?q=${encodeURIComponent(item.query).replace(/%20/g, '+')}`;
        chip.setAttribute('href', nextHref);
        chip.textContent = item.label;
      });
    };

    renderRandomExamples();
    window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        renderRandomExamples();
      }
    }, 3 * 60 * 1000);
  }

  // Wire up all search forms (home + topbar)
  document.querySelectorAll('.search-form').forEach((form) => {
    const input = form.querySelector('.search-input');
    const clearBtn = form.querySelector('.search-clear');
    if (!input) return;

    const syncClear = () => {
      if (clearBtn) {
        clearBtn.classList.toggle('visible', input.value.length > 0);
      }
    };

    syncClear();
    input.addEventListener('input', syncClear);

    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        input.value = '';
        syncClear();
        input.focus();
      });
    }

    form.addEventListener('submit', (event) => {
      const trimmed = input.value.trim();
      if (!trimmed) {
        event.preventDefault();
        input.focus();
        return;
      }
      input.value = trimmed;
    });
  });

  // Keyboard shortcut: "/" focuses the visible search input
  document.addEventListener('keydown', (event) => {
    const active = document.activeElement;
    const isTyping =
      active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable);

    if (event.key === '/' && !isTyping && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const target = document.body.classList.contains('mode-results')
        ? document.getElementById('topSearchInput')
        : document.getElementById('homeSearchInput');
      if (target) {
        event.preventDefault();
        target.focus();
        target.select();
      }
    } else if (event.key === 'Escape' && active && active.classList.contains('search-input')) {
      active.blur();
    }
  });

  // PWA Service Worker & Unobtrusive "Add to Home Screen" Install Prompt
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  const installToast = document.getElementById('installToast');
  const installToastAction = document.getElementById('installToastAction');
  const installToastClose = document.getElementById('installToastClose');
  const installIosHint = document.getElementById('installIosHint');
  const installTopBtn = document.getElementById('installTopBtn');

  if (installToast && installTopBtn) {
    const DISMISS_KEY = 'artifind-install-dismissed';
    const INSTALLED_KEY = 'artifind-pwa-installed';

    let deferredPrompt = null;
    let isInstalled =
      window.matchMedia('(display-mode: standalone)').matches ||
      window.navigator.standalone === true ||
      storageGet(INSTALLED_KEY) === '1';

    const ua = navigator.userAgent || '';
    const isIos = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isIosSafari = isIos && /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua);

    const hideAllInstallUi = () => {
      installToast.hidden = true;
      installTopBtn.hidden = true;
      if (installIosHint) installIosHint.hidden = true;
    };

    const showInstallUi = () => {
      if (isInstalled) {
        hideAllInstallUi();
        return;
      }
      const dismissed = storageGet(DISMISS_KEY) === '1';
      if (dismissed) {
        installToast.hidden = true;
        installTopBtn.hidden = false;
      } else {
        installTopBtn.hidden = true;
        installToast.hidden = false;
      }
    };

    const dismissToast = () => {
      storageSet(DISMISS_KEY, '1');
      installToast.hidden = true;
      if (installIosHint) installIosHint.hidden = true;
      if (!isInstalled && (deferredPrompt || isIosSafari)) {
        installTopBtn.hidden = false;
      }
    };

    const triggerInstall = async () => {
      if (deferredPrompt) {
        const promptEvent = deferredPrompt;
        deferredPrompt = null;
        try {
          await promptEvent.prompt();
          const { outcome } = await promptEvent.userChoice;
          if (outcome === 'accepted') {
            isInstalled = true;
            storageSet(INSTALLED_KEY, '1');
            hideAllInstallUi();
          } else {
            dismissToast();
          }
        } catch {
          dismissToast();
        }
        return;
      }

      if (isIosSafari && installIosHint) {
        installToast.hidden = false;
        installIosHint.hidden = false;
      }
    };

    if (installToastAction) installToastAction.addEventListener('click', triggerInstall);
    installTopBtn.addEventListener('click', triggerInstall);
    if (installToastClose) installToastClose.addEventListener('click', dismissToast);

    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault();
      deferredPrompt = event;
      if (isInstalled) {
        hideAllInstallUi();
        return;
      }
      // Slight delay on first visit so the toast feels calm and unobtrusive
      const delay = storageGet(DISMISS_KEY) === '1' ? 0 : 1200;
      window.setTimeout(showInstallUi, delay);
    });

    window.addEventListener('appinstalled', () => {
      isInstalled = true;
      deferredPrompt = null;
      storageSet(INSTALLED_KEY, '1');
      hideAllInstallUi();
    });

    // Check installed related apps on supporting Chromium browsers
    if (!isInstalled && typeof navigator.getInstalledRelatedApps === 'function') {
      navigator
        .getInstalledRelatedApps()
        .then((apps) => {
          if (Array.isArray(apps) && apps.length > 0) {
            isInstalled = true;
            storageSet(INSTALLED_KEY, '1');
            hideAllInstallUi();
          }
        })
        .catch(() => {});
    }

    // iOS Safari has no beforeinstallprompt event; show the prompt directly
    if (isIosSafari && !isInstalled) {
      const delay = storageGet(DISMISS_KEY) === '1' ? 0 : 1200;
      window.setTimeout(showInstallUi, delay);
    }
  }
});
