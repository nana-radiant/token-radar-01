(function () {
  'use strict';

  const root = document.getElementById('board');
  if (!root) return;
  const DATA = window.RADAR;

  // --- DOM & general helpers ---
  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class' || k === 'className') node.className = String(v);
        else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === 'hidden' || k === 'disabled' || k === 'selected') node[k] = Boolean(v);
        else if (k === 'value') node.value = String(v);
        else node.setAttribute(k, v === true ? '' : String(v));
      }
    }
    const flat = children.flat(Infinity);
    if (flat.length === 1 && (typeof flat[0] === 'string' || typeof flat[0] === 'number')) {
      node.textContent = String(flat[0]);
      return node;
    }
    for (const c of flat) {
      if (c === null || c === undefined || c === false) continue;
      node.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const catLabel = (cat) => cat || 'Uncategorised';

  // --- Formatting helpers ---
  const fmtInt = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n).toLocaleString('en-US') : 'n/a');
  const fmtUsdFull = (n) => (typeof n === 'number' && Number.isFinite(n) ? `${n < 0 ? '-' : ''}$${Math.round(Math.abs(n)).toLocaleString('en-US')}` : 'n/a');
  const fmtMult = (v, d = 2) => (typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(d)}x` : 'n/a');
  const fmtAge = (days) => (typeof days !== 'number' || !Number.isFinite(days) ? 'unknown' : days >= 365 ? `${(days / 365).toFixed(1)}y` : `${Math.round(days)}d`);

  function fmtUsd(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return 'n/a';
    const sign = n < 0 ? '-' : '';
    const abs = Math.abs(n);
    if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(1)}M`;
    if (abs >= 1e3) {
      const k = abs >= 1e5 ? String(Math.round(abs / 1e3)) : (abs / 1e3).toFixed(1).replace(/\.0$/, '');
      return `${sign}$${k}K`;
    }
    return `${sign}$${Math.round(abs).toLocaleString('en-US')}`;
  }

  function fmtFloor(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '$50M';
    if (n >= 1e9 && n % 1e9 === 0) return `$${n / 1e9}B`;
    if (n >= 1e6 && n % 1e6 === 0) return `$${n / 1e6}M`;
    return fmtUsd(n);
  }

  function fmtPct(v) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return 'n/a';
    if (Math.abs(v) < 0.005) return '0.00%';
    return `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
  }

  if (!DATA || !Array.isArray(DATA.rows)) {
    root.replaceChildren(
      el('div', { class: 'shell' },
        el('div', { class: 'panel' },
          el('div', { class: 'empty' }, el('p', null, 'Radar snapshot data did not load. Ensure data.js is generated beside dashboard/.'))
        )
      )
    );
    root.setAttribute('aria-busy', 'false');
    return;
  }

  // --- Client-side valuation recomputation (matches lib/model.ts) ---
  function impliedOf(row) {
    const m = DATA.model;
    const gPct = clamp(row.change_7d ?? 0, m.growth_floor, m.growth_cap);
    const gMult = 1 + (gPct / 100) * m.growth_weight;
    const boundedAge = Math.min(Math.max(row.age_days ?? m.unknown_age_days, 0), m.maturity_days);
    const mMult = m.maturity_floor + (boundedAge / m.maturity_days) * m.maturity_range;
    return Math.max(1, Math.round(row.tvl_usd * row.peer_multiple * gMult * mMult));
  }

  // --- Indexes, constants & state ---
  const rowBySlug = new Map(DATA.rows.map((r) => [r.slug, r]));
  const categories = [...new Set(DATA.rows.map((r) => catLabel(r.category)))].sort(cmpStr);
  const chains = [...new Set(DATA.rows.flatMap((r) => (Array.isArray(r.chains) ? r.chains : [])))].sort(cmpStr);
  const totalLivePeers = DATA.category_multiples.reduce((sum, c) => sum + c.peers, 0);

  const TVL_OPTIONS = [
    ['Any TVL', 0],
    ['$10M+', 1e7],
    ['$50M+', 5e7],
    ['$250M+', 2.5e8],
    ['$1B+', 1e9],
  ];

  const COLUMNS = [
    { key: 'rank', label: 'Rank', num: true, defaultDir: 'asc' },
    { key: 'name', label: 'Protocol', num: false, defaultDir: 'asc' },
    { key: 'tvl_usd', label: 'TVL', num: true, defaultDir: 'desc' },
    { key: 'change_7d', label: '7d %', num: true, defaultDir: 'desc' },
    { key: 'age_days', label: 'Age', num: true, defaultDir: 'desc' },
    { key: 'peer_multiple', label: 'Peer x', num: true, defaultDir: 'desc' },
    { key: 'implied_value_usd', label: 'Implied value', num: true, defaultDir: 'desc' },
    { key: 'tier', label: 'Tier', num: false, defaultDir: 'asc' },
  ];

  const state = {
    q: '', category: '', chain: '', tier: '', minTvl: 0,
    sortKey: 'implied_value_usd', sortDir: 'desc', selected: '',
  };

  let searchInput, categorySelect, chainSelect, tvlSelect, countEl, tablePanelEl, detailEl;
  const tierButtons = {};

  // --- URL hash persistence ---
  function readHash() {
    const p = new URLSearchParams(location.hash ? location.hash.slice(1) : '');
    state.q = p.get('q') || '';
    state.category = p.get('category') || '';
    state.chain = p.get('chain') || '';
    const t = p.get('tier') || '';
    state.tier = t === 'watchlist' || t === 'early' ? t : '';
    const tvl = Number(p.get('tvl') || '0');
    state.minTvl = Number.isFinite(tvl) && tvl > 0 ? tvl : 0;
    state.selected = p.get('p') || '';
  }

  function writeHash() {
    const p = new URLSearchParams();
    if (state.q) p.set('q', state.q);
    if (state.category) p.set('category', state.category);
    if (state.chain) p.set('chain', state.chain);
    if (state.tier) p.set('tier', state.tier);
    if (state.minTvl > 0) p.set('tvl', String(state.minTvl));
    if (state.selected) p.set('p', state.selected);
    const qs = p.toString();
    const target = qs ? `#${qs}` : location.pathname + location.search;
    const current = location.hash || (location.pathname + location.search);
    if (current !== target) {
      try { history.replaceState(null, '', target); } catch (_) { /* ignore */ }
    }
  }

  function syncControlsFromState() {
    searchInput.value = state.q;
    categorySelect.value = state.category;
    chainSelect.value = state.chain;
    tvlSelect.value = String(state.minTvl);
    for (const [val, btn] of Object.entries(tierButtons)) {
      btn.setAttribute('aria-pressed', state.tier === val ? 'true' : 'false');
    }
  }

  // --- Filtering & sorting ---
  function matchesFilters(row) {
    if (state.tier && row.tier !== state.tier) return false;
    if (state.category && catLabel(row.category) !== state.category) return false;
    if (state.chain && (!Array.isArray(row.chains) || !row.chains.includes(state.chain))) return false;
    if (state.minTvl > 0 && row.tvl_usd < state.minTvl) return false;
    const needle = state.q.trim().toLowerCase();
    if (needle) {
      const hay = `${row.name} ${row.slug} ${catLabel(row.category)} ${(row.chains || []).join(' ')}`.toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  }

  function compareRows(a, b) {
    const { sortKey: key, sortDir } = state;
    const dir = sortDir === 'asc' ? 1 : -1;
    if (key === 'name') {
      const c = cmpStr(a.name.toLowerCase(), b.name.toLowerCase());
      return c !== 0 ? c * dir : a.rank - b.rank;
    }
    if (key === 'tier') {
      const diff = (a.tier === 'watchlist' ? 0 : 1) - (b.tier === 'watchlist' ? 0 : 1);
      return diff !== 0 ? diff * dir : a.rank - b.rank;
    }
    const va = a[key], vb = b[key];
    const aNull = va === null || va === undefined || !Number.isFinite(va);
    const bNull = vb === null || vb === undefined || !Number.isFinite(vb);
    if (aNull && bNull) return a.rank - b.rank;
    if (aNull) return 1;
    if (bNull) return -1;
    return va !== vb ? (va - vb) * dir : a.rank - b.rank;
  }

  // --- Section builders ---
  function makeBadge(tier) {
    const watch = tier === 'watchlist';
    return el('span', { class: watch ? 'badge watch' : 'badge early' }, watch ? 'watchlist' : 'early');
  }

  function buildHeader() {
    return el('header', { class: 'top' },
      el('div', { class: 'brand' },
        el('span', { class: 'mark', 'aria-hidden': 'true' }),
        el('span', { class: 'brand-name' }, 'Token Radar')
      ),
      el('div', { class: 'top-meta' },
        el('span', null, `Snapshot ${DATA.as_of}`),
        el('span', null, 'DefiLlama protocol index'),
        el('span', null, `${DATA.model_version} model`)
      )
    );
  }

  function buildLede() {
    const s = DATA.stats;
    const floorText = fmtFloor(DATA.floor_usd);
    return el('section', { class: 'lede' },
      el('div', null,
        el('h1', null, `${fmtInt(s.watchlist_size)} watchlist protocols, ranked by what their token would be worth`),
        el('p', null,
          `The watchlist is every protocol with at least ${floorText} TVL that records no token. ` +
          `The radar adds ${fmtInt(s.early_size)} more pre-token protocols below that floor found by the same screen. ` +
          'Implied value is this board\'s own model claim, not a price or a promise.'
        )
      ),
      el('div', { class: 'facts' },
        el('div', { class: 'fact' }, el('span', null, 'Watchlist floor'), el('b', null, `${floorText} TVL`)),
        el('div', { class: 'fact' }, el('span', null, 'Snapshot date'), el('b', null, DATA.as_of)),
        el('div', { class: 'fact' }, el('span', null, 'Scoring model'), el('b', null, DATA.model_version)),
        el('div', { class: 'fact' }, el('span', null, 'Live-token yardstick'), el('b', null, `${fmtInt(s.live_size)} peers set aside`))
      )
    );
  }

  function buildStats() {
    const s = DATA.stats;
    return el('section', { class: 'stats-strip', 'aria-label': 'Snapshot summary' },
      el('div', { class: 'stat' }, el('span', null, 'Protocols scanned'), el('b', null, fmtInt(s.protocols_scanned))),
      el('div', { class: 'stat' }, el('span', null, 'Pre-token found'), el('b', null, fmtInt(s.pre_token_found))),
      el('div', { class: 'stat' },
        el('span', null, 'Board rows'),
        el('b', null, fmtInt(s.board_size)),
        el('span', { class: 'sub' }, `watchlist ${fmtInt(s.watchlist_size)} + early ${fmtInt(s.early_size)}`)
      ),
      el('div', { class: 'stat' }, el('span', null, 'Median peer multiple'), el('b', null, fmtMult(s.global_median_multiple)))
    );
  }

  function onFilterChange() {
    writeHash();
    renderTable();
  }

  function clearFilters() {
    state.q = ''; state.category = ''; state.chain = ''; state.tier = ''; state.minTvl = 0;
    syncControlsFromState();
    onFilterChange();
  }

  function buildControls() {
    searchInput = el('input', {
      id: 'filter-q', type: 'search', placeholder: 'Name, slug, category, chain...',
      onInput: () => { state.q = searchInput.value; onFilterChange(); },
    });
    categorySelect = el('select', {
      id: 'filter-category',
      onChange: () => { state.category = categorySelect.value; onFilterChange(); },
    }, el('option', { value: '' }, 'All categories'), categories.map((c) => el('option', { value: c }, c)));

    chainSelect = el('select', {
      id: 'filter-chain',
      onChange: () => { state.chain = chainSelect.value; onFilterChange(); },
    }, el('option', { value: '' }, 'All chains'), chains.map((c) => el('option', { value: c }, c)));

    tvlSelect = el('select', {
      id: 'filter-tvl',
      onChange: () => { state.minTvl = Number(tvlSelect.value) || 0; onFilterChange(); },
    }, TVL_OPTIONS.map(([label, val]) => el('option', { value: String(val) }, label)));

    const tabsEl = el('div', { class: 'tabs', role: 'group', 'aria-label': 'Tier filter' },
      [['', 'All'], ['watchlist', 'Watchlist'], ['early', 'Early']].map(([val, label]) => {
        const btn = el('button', {
          type: 'button', 'aria-pressed': 'false',
          onClick: () => { state.tier = val; syncControlsFromState(); onFilterChange(); },
        }, label);
        tierButtons[val] = btn;
        return btn;
      })
    );

    countEl = el('div', { class: 'count', 'aria-live': 'polite' });

    return el('section', { class: 'controls', 'aria-label': 'Board filters' },
      el('div', { class: 'field' }, el('label', { for: 'filter-q' }, 'Search'), searchInput),
      el('div', { class: 'field' }, el('label', { for: 'filter-category' }, 'Category'), categorySelect),
      el('div', { class: 'field' }, el('label', { for: 'filter-chain' }, 'Chain'), chainSelect),
      el('div', { class: 'field' }, el('label', null, 'Tier'), tabsEl),
      el('div', { class: 'field' }, el('label', { for: 'filter-tvl' }, 'Min TVL'), tvlSelect),
      countEl
    );
  }

  // --- Board table ---
  function toggleSort(col) {
    if (state.sortKey === col.key) state.sortDir = state.sortDir === 'desc' ? 'asc' : 'desc';
    else { state.sortKey = col.key; state.sortDir = col.defaultDir; }
    renderTable();
  }

  function renderTable() {
    const rows = DATA.rows.filter(matchesFilters).sort(compareRows);
    countEl.textContent = rows.length === 1 ? '1 row shown' : `${fmtInt(rows.length)} rows shown`;

    if (rows.length === 0) {
      tablePanelEl.replaceChildren(
        el('div', { class: 'empty' },
          el('p', null, 'No pre-token protocols match the current filters.'),
          el('button', { type: 'button', class: 'button primary', onClick: clearFilters }, 'Clear filters')
        )
      );
      return;
    }

    const maxImplied = rows.reduce((m, r) => (r.implied_value_usd > m ? r.implied_value_usd : m), 0);

    const headRow = el('tr', null, COLUMNS.map((col) => {
      const active = state.sortKey === col.key;
      const arrow = active ? (state.sortDir === 'desc' ? ' \u2193' : ' \u2191') : '';
      const ariaSort = active ? (state.sortDir === 'desc' ? 'descending' : 'ascending') : 'none';
      return el('th', { class: col.num ? 'num' : null, scope: 'col', 'aria-sort': ariaSort },
        el('button', { type: 'button', onClick: () => toggleSort(col) }, col.label + arrow)
      );
    }));

    const tbody = el('tbody', null, rows.map((row) => {
      const topChains = Array.isArray(row.chains) ? row.chains.slice(0, 2).join(', ') : '';
      const subText = topChains ? `${catLabel(row.category)} \u00b7 ${topChains}` : catLabel(row.category);
      const pctClass = row.change_7d == null || row.change_7d === 0 ? 'num' : row.change_7d > 0 ? 'num pos' : 'num neg';
      const barPct = maxImplied > 0 ? Math.max(3, Math.round((row.implied_value_usd / maxImplied) * 100)) : 3;

      return el('tr', {
        tabindex: '0',
        'data-slug': row.slug,
        'data-selected': state.selected === row.slug ? 'true' : null,
        onClick: () => openDetail(row.slug),
        onKeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(row.slug); } },
      },
        el('td', { class: 'num' }, String(row.rank)),
        el('td', null, el('div', { class: 'name' }, el('b', null, row.name), el('span', { class: 'sub' }, subText))),
        el('td', { class: 'num' }, fmtUsd(row.tvl_usd)),
        el('td', { class: pctClass }, fmtPct(row.change_7d)),
        el('td', { class: 'num' }, fmtAge(row.age_days)),
        el('td', { class: 'num' }, fmtMult(row.peer_multiple)),
        el('td', { class: 'num' },
          el('div', { class: 'implied' },
            el('span', { class: 'bar', 'aria-hidden': 'true' }, el('i', { style: { width: `${barPct}%` } })),
            el('span', null, fmtUsd(row.implied_value_usd))
          )
        ),
        el('td', null, makeBadge(row.tier))
      );
    }));

    tablePanelEl.replaceChildren(
      el('div', { class: 'table-wrap' }, el('table', { id: 'radar-table' }, el('thead', null, headRow), tbody))
    );
  }

  // --- Model panel & footer ---
  function buildModelPanel() {
    const m = DATA.model;
    const formulaText =
      `implied = round( TVL \u00d7 peer_multiple \u00d7 (1 + clamp(change_7d, ${m.growth_floor}, ${m.growth_cap})/100 \u00d7 ${m.growth_weight})` +
      ` \u00d7 (${m.maturity_floor} + min(age_days, ${m.maturity_days})/${m.maturity_days} \u00d7 ${m.maturity_range}) )`;

    return el('section', { class: 'panel model', 'aria-labelledby': 'model-heading' },
      el('h2', { id: 'model-heading' }, 'How implied value is computed'),
      el('p', null,
        'Every row is scored by one function of the snapshot\'s own figures; no protocol name is special-cased. ' +
        `Protocols with no recorded listing date default to ${fmtInt(m.unknown_age_days)} days of age.`
      ),
      el('pre', { class: 'formula' }, formulaText),
      el('p', null,
        `peer_multiple is the median market-cap / TVL of the ${fmtInt(totalLivePeers)} tokenised protocols ` +
        `in the same category in this snapshot, shrunk toward the global median (${fmtMult(DATA.stats.global_median_multiple)}) ` +
        `by ${m.shrink_k} phantom peers and clamped to [${m.multiple_min}, ${m.multiple_max}] \u2014 ` +
        'the market\'s own pricing of comparable launches, recomputed from the snapshot on every run.'
      ),
      el('div', { class: 'table-wrap' },
        el('table', { class: 'mult-table' },
          el('thead', null, el('tr', null,
            el('th', { scope: 'col' }, 'Category'),
            el('th', { scope: 'col', class: 'num' }, 'Live peers'),
            el('th', { scope: 'col', class: 'num' }, 'Median mcap/TVL'),
            el('th', { scope: 'col', class: 'num' }, 'Applied x')
          )),
          el('tbody', null, DATA.category_multiples.map((cm) => el('tr', null,
            el('td', null, cm.category),
            el('td', { class: 'num' }, fmtInt(cm.peers)),
            el('td', { class: 'num' }, fmtMult(cm.median_multiple, 3)),
            el('td', { class: 'num' }, fmtMult(cm.applied_multiple, 3))
          )))
        )
      ),
      el('p', { style: { marginTop: '16px', marginBottom: '0' } },
        'Protocols whose token already trades are set aside as the yardstick and never ranked. ' +
        `The snapshot carries ${fmtInt(DATA.stats.live_size)} tokenised peers separately in the live set.`
      )
    );
  }

  function buildFooter() {
    return el('footer', { class: 'sub', style: { paddingTop: '8px', maxWidth: '78ch' } },
      'Implied values are this board\'s model claims about a launch that may never happen. ' +
      'A protocol listed here records no token in the snapshot; that is DefiLlama\'s record, not proof none exists.'
    );
  }

  // --- Detail drawer ---
  function updateRowSelection() {
    for (const tr of tablePanelEl.querySelectorAll('tbody tr[data-slug]')) {
      if (state.selected && tr.getAttribute('data-slug') === state.selected) tr.setAttribute('data-selected', 'true');
      else tr.removeAttribute('data-selected');
    }
  }

  function equationRow(label, sub, value, valueClass) {
    const left = sub ? el('div', null, el('span', null, label), el('div', { class: 'sub' }, sub)) : el('span', null, label);
    return el('div', null, left, el('b', { class: valueClass || null }, value));
  }

  function renderStepItem(stepText) {
    const marker = ' Cost: ';
    const idx = stepText.indexOf(marker);
    if (idx === -1) return el('li', null, el('b', null, stepText));
    return el('li', null,
      el('b', null, stepText.slice(0, idx)),
      el('span', { class: 'cost' }, `Cost: ${stepText.slice(idx + marker.length)}`)
    );
  }

  function openDetail(slug) {
    const row = rowBySlug.get(slug);
    if (!row) return;
    state.selected = slug;
    updateRowSelection();
    writeHash();

    const cat = catLabel(row.category);
    const allChains = Array.isArray(row.chains) && row.chains.length > 0 ? `${cat} \u00b7 ${row.chains.join(', ')}` : cat;
    const pctClass = row.change_7d == null || row.change_7d === 0 ? null : row.change_7d > 0 ? 'pos' : 'neg';
    const ageSub = row.listed_at ? `Listed ${row.listed_at}` : `No listing date; assumes ${DATA.model.unknown_age_days}d`;
    const peerSub = `${fmtInt(row.peer_count)} live ${row.peer_count === 1 ? 'peer' : 'peers'} in ${cat}`;
    const recomputed = impliedOf(row);

    detailEl.replaceChildren(
      el('div', { class: 'detail-head' },
        el('div', null,
          el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' } },
            el('span', { class: 'sub' }, `Rank ${row.rank} of ${fmtInt(DATA.stats.board_size)}`),
            makeBadge(row.tier)
          ),
          el('h2', null, row.name),
          el('div', { class: 'sub' }, allChains)
        ),
        el('button', { type: 'button', class: 'close', 'aria-label': 'Close detail', onClick: closeDetail }, 'Close')
      ),
      el('section', { class: 'detail-section' },
        el('h3', null, 'Implied value'),
        el('div', { class: 'equation' },
          equationRow('TVL', null, fmtUsd(row.tvl_usd)),
          equationRow('Seven-day growth', null, fmtPct(row.change_7d), pctClass),
          equationRow('Age with no token on record', ageSub, fmtAge(row.age_days)),
          equationRow('Peer multiple', peerSub, fmtMult(row.peer_multiple, 3)),
          equationRow('Growth multiplier', null, fmtMult(row.growth_multiplier, 3)),
          equationRow('Maturity multiplier', null, fmtMult(row.maturity_multiplier, 3)),
          equationRow('Implied value', null, fmtUsd(row.implied_value_usd), 'pos')
        ),
        el('p', { class: 'sub', style: { marginTop: '12px', marginBottom: '0' } },
          `The page recomputes this row from the snapshot figures and gets ${fmtUsdFull(recomputed)} \u2014 the same number board.json carries.`
        )
      ),
      el('section', { class: 'detail-section' },
        el('h3', null, 'Farm plan'),
        el('div', { class: 'totals' },
          el('div', { class: 'mini' }, el('span', null, 'Capital'), el('b', null, fmtUsdFull(row.farm_capital_usd))),
          el('div', { class: 'mini' }, el('span', null, 'Est. total cost'), el('b', null, fmtUsdFull(row.farm_est_cost_usd))),
          el('div', { class: 'mini' }, el('span', null, 'Horizon'), el('b', null, `${row.farm_weeks} ${row.farm_weeks === 1 ? 'week' : 'weeks'}`))
        ),
        el('ol', { class: 'steps', style: { marginTop: '16px' } }, row.farm_steps.map(renderStepItem))
      )
    );
    detailEl.hidden = false;
    detailEl.scrollTop = 0;
  }

  function closeDetail() {
    const prevSlug = state.selected;
    state.selected = '';
    detailEl.hidden = true;
    updateRowSelection();
    writeHash();
    if (prevSlug) {
      for (const tr of tablePanelEl.querySelectorAll('tbody tr[data-slug]')) {
        if (tr.getAttribute('data-slug') === prevSlug) { tr.focus(); break; }
      }
    }
  }

  // --- Mount & global listeners ---
  readHash();
  tablePanelEl = el('section', { class: 'panel', 'aria-label': 'Pre-token protocol rankings' });
  detailEl = el('div', { class: 'detail', hidden: true, role: 'region', 'aria-label': 'Protocol detail' });

  root.replaceChildren(
    el('div', { class: 'shell' },
      el('a', { class: 'skip', href: '#radar-table' }, 'Skip to table'),
      buildHeader(),
      buildLede(),
      buildStats(),
      buildControls(),
      tablePanelEl,
      buildModelPanel(),
      buildFooter()
    ),
    detailEl
  );

  syncControlsFromState();
  renderTable();

  if (state.selected && rowBySlug.has(state.selected)) openDetail(state.selected);
  else if (state.selected) { state.selected = ''; writeHash(); }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !detailEl.hidden) closeDetail();
  });

  window.addEventListener('hashchange', () => {
    readHash();
    syncControlsFromState();
    renderTable();
    if (state.selected && rowBySlug.has(state.selected)) openDetail(state.selected);
    else if (!detailEl.hidden) { detailEl.hidden = true; updateRowSelection(); }
  });

  root.setAttribute('aria-busy', 'false');
})();
