/* State, hash deep-links, event wiring and the "Mockup states" panel. */
(function () {
  const D = window.USAGE_DATA;
  const DEFAULTS = {
    route: 'project', wmode: 'compact', unit: 'used', wstate: 'normal', col: 'expanded', colWidth: 264,
    sim: false, drawerOpen: false, pop: false, drill: null, dialog: null, modelDialog: null,
    metric: 'limits', period: '30d', breakdown: 'model', menu: null,
    convBanner: 'none', readoutOpen: false, settingsSection: 'usage', emptyCard: false,
    seg: null, chartTip: null, switchedFrom: null, codexActive: 'x1', codexReset: false, revealEmail: false,
    shots: false, panel: false, railTip: false, provHidden: '',
  };
  const KEYS = { route: 'r', wmode: 'wm', unit: 'u', wstate: 'ws', col: 'col', colWidth: 'cw', sim: 'sim', drawerOpen: 'dr', pop: 'pop', drill: 'drill', dialog: 'dlg', modelDialog: 'md', metric: 'm', period: 'per', breakdown: 'bd', menu: 'menu', convBanner: 'cb', readoutOpen: 'ro', settingsSection: 'ss', emptyCard: 'ec', seg: 'seg', chartTip: 'tip', switchedFrom: 'sw', codexActive: 'ca', codexReset: 'rst', revealEmail: 'em', shots: 'shots', panel: 'panel', railTip: 'rt', provHidden: 'ph' };
  const SETTINGS_DEFAULTS = { widgetProviders: {}, composerReadout: true, claudePolling: true, interval: '5', notifyNear: true, autoContinue: true };

  const S = Object.assign({}, DEFAULTS, SETTINGS_DEFAULTS);
  // Usage-page fields live under S.usage for the renderers.
  Object.defineProperty(S, 'usage', { get: () => ({ metric: S.metric, period: S.period, breakdown: S.breakdown, menu: S.menu, hidden: S.provHidden ? S.provHidden.split(',') : [] }) });
  window.S = S;

  function fromHash() {
    const q = new URLSearchParams(location.hash.slice(1));
    for (const [k, short] of Object.entries(KEYS)) {
      if (!q.has(short)) { S[k] = DEFAULTS[k]; continue; }
      const raw = q.get(short); const def = DEFAULTS[k];
      S[k] = typeof def === 'boolean' ? raw === '1' : typeof def === 'number' ? Number(raw) : (k === 'chartTip' ? Number(raw) : raw);
    }
  }
  function toHash() {
    const q = new URLSearchParams();
    for (const [k, short] of Object.entries(KEYS)) {
      const v = S[k];
      if (v === DEFAULTS[k] || v == null) continue;
      q.set(short, typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
    }
    const h = '#' + q.toString();
    if (location.hash !== h) history.replaceState(null, '', h === '#' ? location.pathname : h);
  }

  function providers() {
    let list = D.baseProviders();
    list = list.map((p) => {
      if (p.id !== 'codex') return p;
      const accounts = p.accounts.map((a) => ({ ...a, active: a.id === S.codexActive }));
      const act = accounts.find((a) => a.active);
      if (S.codexReset) { act.session = 0; act.weekly = 0; }
      const windows = p.windows.map((w) => (w.id === 'session' ? { ...w, used: act.session, resetIn: S.codexReset ? w.mins : act.sessionResetIn } : w.id === 'weekly' ? { ...w, used: act.weekly, resetIn: S.codexReset ? w.mins : w.resetIn } : w));
      const resetCredits = { ...p.resetCredits, count: S.codexReset ? 1 : (act.credits ?? 0) };
      return { ...p, accounts, windows, resetCredits };
    });
    return (D.SCENARIOS[S.wstate] || D.SCENARIOS.normal)(list);
  }

  /* ---------------- render ---------------- */
  const root = document.getElementById('app');
  let toastMsg = null, toastTimer = null;
  function render() {
    S.isDrawer = S.sim || window.innerWidth < 900;
    if (!S.isDrawer) S.drawerOpen = false;
    const prov = providers();
    const mainEl = document.getElementById('main');
    const lists = document.querySelector('.lc-lists');
    const scroll = [mainEl ? mainEl.scrollTop : 0, lists ? lists.scrollTop : 0];
    const page = { project: window.P.project, conv: window.P.conv, usage: window.U.page, settings: window.P.settings }[S.route] || window.P.project;
    root.className = `app ${S.sim ? 'is-sim-narrow' : ''}`;
    root.innerHTML = `
      ${window.R.topbar(S)}
      <div class="body-row">
        ${window.R.leftColumn(S, prov)}
        <main class="main" id="main">${page(S, prov)}</main>
      </div>
      ${window.R.popover(S, prov)}
      ${window.R.resetDialog(S, prov)}
      ${window.U.modelDialog(S)}
      ${window.U.pricesDialog(S)}
      ${window.P.addHubDialog(S)}
      ${toastMsg ? `<div class="toast" role="status">${window.M.icon('check', 'ic ic-sm')}${toastMsg}</div>` : ''}
      <div id="float"></div>`;
    document.getElementById('main').scrollTop = scroll[0];
    const l2 = document.querySelector('.lc-lists'); if (l2) l2.scrollTop = scroll[1];
    panel();
    fitChips();
    placePopover();
    if (S.seg) showSegCard(S.seg, prov);
    toHash();
  }

  // Compact chips, Orca-style tiers: full → no countdowns → fold chips into "+N".
  // Calm chips fold first (from the end); chips at ≥80% fold last, lowest usage first.
  function fitChips() {
    const row = document.querySelector('.uw-chips'); if (!row) return;
    const more = row.querySelector('.uchip-more');
    const chips = [...row.querySelectorAll('.uchip')];
    const fits = () => row.scrollWidth <= row.clientWidth + 1;
    if (fits()) return;
    row.classList.add('is-tight');
    const order = [...chips].reverse().sort((a, b) => Number(b.dataset.calm) - Number(a.dataset.calm) || Number(a.dataset.used || 0) - Number(b.dataset.used || 0));
    const hidden = [];
    for (const c of order) {
      if (fits()) break;
      c.hidden = true; hidden.push(c);
      more.hidden = false; more.textContent = '+' + hidden.length;
    }
    if (hidden.length) more.title = 'Also: ' + hidden.map((c) => c.dataset.tip || c.getAttribute('title')).join(', ');
  }

  function placePopover() {
    const pop = document.getElementById('usage-popover'); if (!pop) return;
    const collapsed = S.col === 'collapsed' && !S.isDrawer;
    const anchor = document.querySelector(collapsed ? '.rail-usage' : '.uw') || document.querySelector('.lc-footer');
    const r = anchor.getBoundingClientRect();
    const appRect = root.getBoundingClientRect();
    const vh = window.innerHeight;
    if (collapsed) {
      pop.style.left = (r.right + 8 - appRect.left) + 'px';
      pop.style.bottom = Math.max(8, vh - r.bottom) + 'px';
      pop.style.maxHeight = (r.bottom - 56) + 'px';
    } else {
      pop.style.left = (r.left + 8 - appRect.left) + 'px';
      pop.style.bottom = (vh - r.top + 6) + 'px';
      pop.style.maxHeight = (r.top - 6 - 56) + 'px';
    }
  }

  function showSegCard(id, prov) {
    const el = document.querySelector(`[data-hover="seg"][data-id="${id}"]`); const f = document.getElementById('float');
    if (!el || !f) return;
    f.innerHTML = window.U.segCard(S, prov || providers(), id);
    const r = el.getBoundingClientRect(); const appRect = root.getBoundingClientRect();
    const card = f.firstElementChild; if (!card) return;
    card.style.left = Math.min(r.left - appRect.left, root.clientWidth - 290) + 'px';
    const h = card.offsetHeight;
    card.style.top = (r.bottom + 6 + h > window.innerHeight - 8 ? r.top - h - 6 : r.bottom + 6) + 'px';
  }

  /* ---------------- mockup panel ---------------- */
  const PRESETS = [
    ['Shell & widget', [
      ['shell', 'Default · compact widget', {}],
      ['detailed', 'Detailed widget', { wmode: 'detailed' }],
      ['left', 'Remaining (% left)', { unit: 'left' }],
      ['loading', 'Loading ···', { wstate: 'loading' }],
      ['refreshing', 'Refreshing (spinner)', { wstate: 'refreshing' }],
      ['stale', 'Stale reading (Codex ⚠)', { wstate: 'stale' }],
      ['near', 'Near limit ≥80%', { wstate: 'near' }],
      ['exhausted', 'Exhausted 100% + reset', { wstate: 'exhausted' }],
      ['fableout', 'Model-scoped window out (Fable)', { wstate: 'fableout' }],
      ['narrow', 'Narrow column → +N', { colWidth: 240, wstate: 'near' }],
      ['empty', 'Empty: Configure usage', { wstate: 'empty' }],
      ['empty-card', 'Empty + hover card', { wstate: 'empty', emptyCard: true }],
    ]],
    ['Rail & drawer', [
      ['rail', 'Collapsed rail (48px)', { col: 'collapsed' }],
      ['rail-tip', 'Rail · ring tooltip', { col: 'collapsed', railTip: true }],
      ['rail-pop', 'Rail + popover', { col: 'collapsed', pop: true }],
      ['drawer', 'Drawer <900px (simulated)', { sim: true, drawerOpen: true }],
      ['drawer-pop', 'Drawer + popover', { sim: true, drawerOpen: true, pop: true }],
    ]],
    ['Popover & drill-in', [
      ['pop', 'Popover · detailed', { pop: true, wmode: 'detailed' }],
      ['pop-compact', 'Popover · compact', { pop: true }],
      ['drill-claude', 'Drill-in · Claude', { pop: true, drill: 'claude' }],
      ['drill-codex', 'Drill-in · Codex (pool, credits)', { pop: true, drill: 'codex' }],
      ['drill-stale', 'Drill-in · Codex stale', { pop: true, drill: 'codex', wstate: 'stale' }],
      ['drill-near', 'Drill-in · Codex near limit (92%)', { pop: true, drill: 'codex', wstate: 'near' }],
      ['drill-exhausted', 'Drill-in · Claude exhausted', { pop: true, drill: 'claude', wstate: 'exhausted' }],
      ['pop-near', 'Popover · near limit', { pop: true, wmode: 'detailed', wstate: 'near' }],
      ['reset-confirm', 'Codex reset confirm', { pop: true, drill: 'codex', dialog: 'codex-reset' }],
      ['switched', 'Codex account switched', { pop: true, drill: 'codex', codexActive: 'x2', switchedFrom: 'codex-primary' }],
    ]],
    ['Usage page', [
      ['u-limits', 'Limits', { route: 'usage' }],
      ['u-limits-left', 'Limits · % left', { route: 'usage', unit: 'left', _scroll: '#u-lsec-codex' }],
      ['u-limits-hover', 'Limits · account hover', { route: 'usage', seg: 'codex:session:0' }],
      ['u-limits-near', 'Limits · near limit', { route: 'usage', wstate: 'near' }],
      ['u-cost', 'Cost · 30 days', { route: 'usage', metric: 'cost' }],
      ['u-cost-tip', 'Cost · chart tooltip', { route: 'usage', metric: 'cost', chartTip: 17 }],
      ['u-tokens', 'Tokens · 7 days', { route: 'usage', metric: 'tokens', period: '7d' }],
      ['u-24h', 'Cost · past 24h (hourly)', { route: 'usage', metric: 'cost', period: '24h' }],
      ['u-issue', 'Breakdown by issue', { route: 'usage', metric: 'cost', breakdown: 'issue', _scroll: '#u-breakdown' }],
      ['u-project', 'Breakdown by project', { route: 'usage', metric: 'cost', breakdown: 'project', _scroll: '#u-breakdown' }],
      ['u-machines', 'Machines (fleet)', { route: 'usage', metric: 'cost', _scroll: '#u-breakdown' }],
      ['u-model-table', 'Breakdown by model', { route: 'usage', metric: 'cost', period: '7d', _scroll: '#u-shares' }],
      ['u-model', 'Model dialog', { route: 'usage', metric: 'cost', modelDialog: 'claude-opus-5-5' }],
      ['u-prices', 'Model prices dialog', { route: 'usage', metric: 'cost', dialog: 'prices' }],
      ['u-machine', 'Machine filter menu', { route: 'usage', metric: 'cost', menu: 'machine' }],
      ['u-provider', 'Provider filter (Codex hidden)', { route: 'usage', metric: 'cost', menu: 'provider', provHidden: 'codex' }],
    ]],
    ['Conversation', [
      ['c-readout', 'Composer limits readout', { route: 'conv' }],
      ['c-readout-open', 'Readout expanded', { route: 'conv', readoutOpen: true }],
      ['c-limit', 'Usage limit reached card', { route: 'conv', convBanner: 'limit', wstate: 'exhausted' }],
      ['c-fallback', 'Fallback-model banner', { route: 'conv', convBanner: 'fallback', wstate: 'fableout' }],
      ['c-slash', '/usage-limits banner', { route: 'conv', convBanner: 'slash' }],
    ]],
    ['Settings', [
      ['s-usage', 'Settings → Usage', { route: 'settings' }],
      ['s-usage-reading', 'Settings → Usage · sources', { route: 'settings', _scroll: '#set-reading' }],
      ['s-usage-limits', 'Settings → Usage · limits', { route: 'settings', _scroll: '#set-limits' }],
      ['s-hub', 'Add CLIProxy hub', { route: 'settings', dialog: 'add-hub' }],
      ['s-http', 'Add HTTP quota source', { route: 'settings', dialog: 'add-http' }],
      ['s-providers', 'Settings → Providers', { route: 'settings', settingsSection: 'providers' }],
    ]],
  ];
  window.PRESETS = PRESETS;
  let activePreset = null;
  function applyPreset(id) {
    for (const [, items] of PRESETS) for (const [pid, , patch] of items) if (pid === id) {
      const keep = { shots: S.shots, panel: S.panel };
      const { _scroll, ...rest } = patch;
      Object.assign(S, DEFAULTS, keep, rest);
      activePreset = id;
      render();
      const main = document.getElementById('main');
      main.scrollTop = 0;
      if (_scroll) { const el = document.querySelector(_scroll); if (el) main.scrollTop = el.getBoundingClientRect().top - main.getBoundingClientRect().top - 12; }
      if (S.seg) showSegCard(S.seg);
      return;
    }
    render();
  }
  window.applyPreset = applyPreset;

  function panel() {
    let el = document.getElementById('mock-panel');
    if (S.shots) { if (el) el.remove(); return; }
    if (!el) { el = document.createElement('div'); el.id = 'mock-panel'; document.body.appendChild(el); }
    el.className = `mock-panel ${S.panel ? 'is-open' : ''}`;
    el.innerHTML = `<button class="mp-tab" data-action="panel-toggle">Mockup states ${S.panel ? '▾' : '▸'}</button>
      ${S.panel ? `<div class="mp-body"><div class="mp-note">Reviewer controls. Not product UI. Every state is also a URL hash.</div>
      ${PRESETS.map(([g, items]) => `<div class="mp-group"><div class="mp-g">${g}</div>${items.map(([id, label]) => `<button class="mp-btn ${activePreset === id ? 'is-on' : ''}" data-action="preset" data-v="${id}">${label}</button>`).join('')}</div>`).join('')}</div>` : ''}`;
  }

  /* ---------------- events ---------------- */
  function toast(msg) { toastMsg = msg; clearTimeout(toastTimer); toastTimer = setTimeout(() => { toastMsg = null; render(); }, 2600); }
  let refreshTimer = null;
  const ACTIONS = {
    route: (d) => { S.route = d.route; S.pop = false; S.drill = null; S.drawerOpen = false; S.menu = null; S.seg = null; S.chartTip = null; if (d.route === 'settings' && !d.keepSection) S.settingsSection = 'usage'; },
    nav: (d) => {
      if (d.nav === 'home') ACTIONS.route({ route: 'project' });
      else if (d.nav === 'usage') ACTIONS.route({ route: 'usage' });
      else toast('Not part of this mockup');
    },
    'usage-cost': () => { ACTIONS.route({ route: 'usage' }); S.metric = 'cost'; S.period = '7d'; S.breakdown = 'project'; },
    'drawer-open': () => { S.drawerOpen = true; },
    'drawer-close': () => { S.drawerOpen = false; S.pop = false; },
    'pop-toggle': () => { S.pop = !S.pop; S.drill = null; },
    refresh: () => {
      if (S.wstate === 'refreshing') return;
      const prev = S.wstate; S.wstate = 'refreshing';
      clearTimeout(refreshTimer); refreshTimer = setTimeout(() => { S.wstate = prev; render(); }, 1400);
    },
    unit: () => { S.unit = S.unit === 'used' ? 'left' : 'used'; },
    'unit-set': (d) => { S.unit = d.v; },
    wmode: (d) => { S.wmode = d.v; },
    drill: (d) => { S.drill = d.id; },
    'drill-back': () => { S.drill = null; },
    'reveal-email': () => { S.revealEmail = !S.revealEmail; },
    'reset-confirm': () => { S.dialog = 'codex-reset'; },
    'reset-do': () => { S.dialog = null; S.codexReset = true; toast('Reset applied. Your windows have cleared.'); },
    'dialog-close': () => { S.dialog = null; S.modelDialog = null; },
    'switch-account': (d) => {
      const [pid, aid] = d.id.split(':');
      if (pid !== 'codex') { toast('Only one Claude account is signed in. Add another in Settings → Providers.'); return; }
      if (aid === S.codexActive) return;
      const prev = D.baseProviders().find((p) => p.id === 'codex').accounts.find((a) => a.id === S.codexActive);
      S.switchedFrom = prev.label; S.codexActive = aid; S.codexReset = false;
    },
    'settings-section': (d) => { ACTIONS.route({ route: 'settings', keepSection: true }); S.settingsSection = d.v; },
    'empty-card': () => { S.emptyCard = !S.emptyCard; },
    'usage-set': (d) => { S[d.k] = d.v; S.chartTip = null; S.menu = null; },
    'usage-menu': (d) => { S.menu = S.menu === d.v ? null : d.v; },
    dialog: (d) => { S.modelDialog = null; S.menu = null; S.dialog = d.v; },
    'model-dialog': (d) => { S.modelDialog = d.v; },
    toast: (d) => toast(d.v),
    'conv-banner': (d) => { S.convBanner = d.v; },
    readout: () => { S.readoutOpen = !S.readoutOpen; },
    toggle: (d) => { S[d.v] = !S[d.v]; },
    interval: (d) => { S.interval = d.v; },
    preset: (d) => { applyPreset(d.v); return 'skip'; },
    'panel-toggle': () => { S.panel = !S.panel; },
  };

  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-action]');
    if (t && (t.dataset.action === 'widget-provider' || t.dataset.action === 'prov-filter')) return; // handled on change
    if (S.pop && !e.target.closest('#usage-popover, [data-action="pop-toggle"], .modal, .scrim, .mock-panel, .uw-refresh')) { S.pop = false; S.drill = null; if (!t) { render(); return; } }
    if (S.menu && !e.target.closest('.dd-wrap, .menu')) { S.menu = null; if (!t) { render(); return; } }
    if (S.readoutOpen && !e.target.closest('.readout-panel, [data-action="readout"]')) { S.readoutOpen = false; if (!t) { render(); return; } }
    if (!t) return;
    const fn = ACTIONS[t.dataset.action];
    if (!fn) return;
    e.preventDefault();
    activePreset = t.dataset.action === 'preset' ? activePreset : null;
    if (fn({ ...t.dataset }) !== 'skip') render();
  });
  document.addEventListener('change', (e) => {
    const pf = e.target.closest('[data-action="prov-filter"]');
    if (pf) {
      const ids = ['claude', 'codex', 'kimi', 'grok'];
      let hidden = S.provHidden ? S.provHidden.split(',') : [];
      if (pf.dataset.v === 'all') hidden = pf.checked ? [] : ids.slice(1);
      else hidden = pf.checked ? hidden.filter((h) => h !== pf.dataset.v) : [...new Set([...hidden, pf.dataset.v])];
      if (hidden.length >= ids.length) hidden = hidden.slice(0, ids.length - 1);
      S.provHidden = hidden.join(','); S.chartTip = null; render(); return;
    }
    const t = e.target.closest('[data-action="widget-provider"]'); if (!t) return;
    S.widgetProviders = { ...S.widgetProviders, [t.dataset.v]: t.checked }; render();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (S.dialog || S.modelDialog) { S.dialog = null; S.modelDialog = null; }
    else if (S.drill) S.drill = null;
    else S.pop = false;
    render();
  });
  // Limits-page segment hover card.
  document.addEventListener('mouseover', (e) => {
    const seg = e.target.closest('[data-hover="seg"]');
    if (seg) { clearTimeout(segTimer); if (S.seg !== seg.dataset.id) { S.seg = seg.dataset.id; showSegCard(S.seg); } return; }
    if (e.target.closest('.segcard')) { clearTimeout(segTimer); return; }
    if (S.seg) {
      clearTimeout(segTimer);
      segTimer = setTimeout(() => { S.seg = null; const f = document.getElementById('float'); if (f) f.innerHTML = ''; toHash(); }, 220);
    }
    if (S.chartTip != null && !e.target.closest('.chart-wrap')) { S.chartTip = null; render(); }
  });
  let segTimer = 0;
  // Chart hover → tooltip.
  let raf = 0;
  document.addEventListener('mousemove', (e) => {
    const hit = e.target.closest('.chart-hit'); if (!hit) return;
    const wrap = hit.closest('.chart-wrap'); const svg = hit.ownerSVGElement;
    const n = Number(wrap.dataset.rows), padL = Number(wrap.dataset.padl), W = Number(wrap.dataset.w);
    const r = svg.getBoundingClientRect();
    const xv = ((e.clientX - r.left) / r.width) * W;
    const i = Math.max(0, Math.min(n - 1, Math.round(((xv - padL) / (W - padL - 8)) * (n - 1))));
    if (i === S.chartTip) return;
    cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { S.chartTip = i; render(); });
  });
  document.addEventListener('mouseleave', () => {}, true);
  window.addEventListener('resize', render);
  window.addEventListener('hashchange', () => { fromHash(); render(); });

  fromHash();
  render();
})();
