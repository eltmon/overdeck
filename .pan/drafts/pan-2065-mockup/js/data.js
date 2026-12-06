/* Fake data for the usage mockup. Every figure on every surface derives from
   this file plus a fixed NOW, so the widget, popover, drill-in, Usage page,
   composer readout and banners can never disagree. */
(function () {
  const NOW = new Date(2026, 11, 5, 10, 24, 0); // Sat Dec 5 2026, 10:24 AM
  const H = 60, D = 24 * 60;

  // resetIn is minutes from NOW; mins is the window length.
  function baseProviders() {
    return [
      {
        id: 'claude', name: 'Claude', plan: 'Max 20x', planLong: 'Claude Max 20x', harness: 'Claude Code',
        status: 'ok', updatedMin: 2, source: 'Claude Code sign-in (OAuth usage)',
        windows: [
          { id: 'session', kind: 'session', short: '5h', label: 'Session', used: 42, resetIn: 3 * H + 54, mins: 5 * H },
          { id: 'weekly', kind: 'weekly', short: 'wk', label: 'Weekly', used: 18, resetIn: 4 * D + 2 * H + 36, mins: 7 * D },
          { id: 'fable', kind: 'other', short: 'Fable', label: 'Weekly · Fable', scoped: true, used: 7, resetIn: 4 * D + 2 * H + 36, mins: 7 * D },
        ],
        credits: { title: 'Usage credits', enabled: false, note: 'Off. Agents stop at the limit instead of spending credits.' },
        accounts: [
          { id: 'c1', label: 'Personal', email: 'dev@overdeck.local', detail: 'Claude Code sign-in · this machine', active: true, rank: 1, plan: 'Max 20x', session: 42, weekly: 18, sessionResetIn: 3 * H + 54 },
        ],
      },
      {
        id: 'codex', name: 'Codex', plan: 'Pro 200', planLong: 'ChatGPT Pro 200', harness: 'Codex',
        status: 'ok', updatedMin: 2, source: 'CLIProxy pool (chatgpt.com usage)',
        windows: [
          { id: 'session', kind: 'session', short: '5h', label: 'Session', used: 61, resetIn: 1 * H + 12, mins: 5 * H },
          { id: 'weekly', kind: 'weekly', short: 'wk', label: 'Weekly', used: 34, resetIn: 2 * D + 19 * H, mins: 7 * D },
        ],
        credits: { title: 'Credits', enabled: true, note: 'No purchased credits on this account.' },
        resetCredits: { count: 2, nextExpiresIn: 2 * D + 3 * H },
        accounts: [
          { id: 'x1', label: 'codex-primary', email: 'dev@overdeck.local', detail: 'CLIProxy pool · ~/.codex/auth.json', active: true, rank: 1, plan: 'Pro 200', session: 61, weekly: 34, sessionResetIn: 1 * H + 12, credits: 2 },
          { id: 'x2', label: 'work', email: 'ops@acme.dev', detail: 'CLIProxy pool · added in CLIProxy', active: false, rank: 2, plan: 'Pro 200', session: 23, weekly: 12, sessionResetIn: 3 * H + 30, credits: 0 },
        ],
      },
      {
        id: 'kimi', name: 'Kimi Code', plan: 'Allegretto', planLong: 'Kimi Allegretto', harness: 'Kimi Code',
        status: 'ok', updatedMin: 4, source: 'Kimi CLI credentials',
        windows: [
          { id: 'session', kind: 'session', short: '5h', label: 'Session', used: 12, resetIn: 4 * H + 41, mins: 5 * H },
          { id: 'weekly', kind: 'weekly', short: 'wk', label: 'Weekly', used: 47, resetIn: 5 * D + 6 * H, mins: 7 * D },
        ],
        accounts: [
          { id: 'k1', label: 'Kimi', email: 'dev@overdeck.local', detail: 'kimi CLI · this machine', active: true, rank: 1, plan: 'Allegretto', session: 12, weekly: 47, sessionResetIn: 4 * H + 41 },
        ],
      },
      {
        id: 'grok', name: 'Grok', plan: 'SuperGrok', planLong: 'SuperGrok', harness: 'Grok Build',
        status: 'ok', updatedMin: 9, source: '~/.grok/auth.json billing',
        windows: [
          { id: 'weekly', kind: 'weekly', short: 'wk', label: 'Weekly credits', used: 30, resetIn: 6 * D + 1 * H, mins: 7 * D },
        ],
        accounts: [
          { id: 'g1', label: 'Grok', email: 'dev@overdeck.local', detail: 'Grok CLI · this machine', active: true, rank: 1, plan: 'SuperGrok', session: null, weekly: 30, sessionResetIn: null },
        ],
      },
      { id: 'antigravity', name: 'Antigravity', plan: '', status: 'error', message: 'Sign-in expired', action: 'Sign in', updatedMin: 180 },
      { id: 'opencode', name: 'OpenCode Go', plan: '', status: 'notsetup', message: 'Not set up', action: 'Set up' },
    ];
  }

  // Scenario transforms applied to a fresh copy of the base data.
  const SCENARIOS = {
    normal: (p) => p,
    loading: (p) => p.map((x) => (x.status === 'ok' ? { ...x, status: 'loading' } : x)),
    refreshing: (p) => p,
    stale: (p) => p.map((x) => (x.id === 'codex' ? { ...x, stale: true, updatedMin: 42, staleNote: 'Refresh failed — showing cached data' } : x)),
    near: (p) => p.map((x) => {
      if (x.id === 'claude') return withWin(x, 'session', 86);
      if (x.id === 'codex') return withWin(x, 'session', 92);
      return x;
    }),
    exhausted: (p) => p.map((x) => (x.id === 'claude' ? withWin(x, 'session', 100, 4 * H + 36) : x)),
    fableout: (p) => p.map((x) => (x.id === 'claude' ? withWin(x, 'fable', 100) : x)),
    empty: () => [],
  };
  function withWin(x, id, used, resetIn) {
    const windows = x.windows.map((w) => (w.id === id ? { ...w, used, resetIn: resetIn ?? w.resetIn } : w));
    const accounts = x.accounts.map((a) => (a.active && id === 'session' ? { ...a, session: used, sessionResetIn: resetIn ?? a.sessionResetIn } : a));
    return { ...x, windows, accounts };
  }

  /* ---------- spend + token history (API-price estimate) ---------- */
  function rng(seed) { let s = seed; return () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; }; }
  const SERIES = [
    { id: 'claude', name: 'Claude', base: 172, tokBase: 268e6, models: [['claude-opus-5-5', 0.58], ['claude-fable-5', 0.27], ['claude-sonnet-5-5', 0.15]] },
    { id: 'codex', name: 'Codex', base: 88, tokBase: 141e6, models: [['gpt-5.5', 0.71], ['gpt-5.6-sol', 0.29]] },
    { id: 'kimi', name: 'Kimi Code', base: 11, tokBase: 46e6, models: [['kimi-k3', 1]] },
    { id: 'grok', name: 'Grok', base: 5, tokBase: 19e6, models: [['grok-4.2-code', 1]] },
  ];
  const DAYS = 90;
  const days = [];
  const r = rng(4242);
  for (let i = DAYS - 1; i >= 0; i--) {
    const d = new Date(NOW); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - i);
    const dow = d.getDay();
    const weekend = dow === 0 || dow === 6 ? 0.55 : 1;
    const trend = 0.72 + 0.28 * ((DAYS - i) / DAYS);
    const partial = i === 0 ? 0.43 : 1; // today is 10:24 AM
    const row = { date: d, byProvider: {} };
    for (const s of SERIES) {
      const k = (0.55 + 0.9 * r()) * weekend * trend * partial;
      row.byProvider[s.id] = { cost: s.base * k, tokens: s.tokBase * k * (0.9 + 0.2 * r()), sessions: Math.max(1, Math.round((s.id === 'claude' ? 14 : s.id === 'codex' ? 8 : 2) * k)) };
    }
    days.push(row);
  }
  // A big burst day so the heatmap has a clear "Best" day.
  days[DAYS - 18].byProvider.claude.cost *= 1.9; days[DAYS - 18].byProvider.claude.tokens *= 1.9;

  const TOKEN_MIX = { // share of processed tokens by type, per provider
    claude: { input: 0.035, cacheRead: 0.83, cacheWrite: 0.06, output: 0.075 },
    codex: { input: 0.09, cacheRead: 0.78, cacheWrite: 0, output: 0.13 },
    kimi: { input: 0.22, cacheRead: 0.66, cacheWrite: 0, output: 0.12 },
    grok: { input: 0.3, cacheRead: 0.55, cacheWrite: 0, output: 0.15 },
  };
  const COST_MIX = { input: 0.11, cacheRead: 0.29, cacheWrite: 0.17, output: 0.41, other: 0.02 };
  const PROJECTS = [['overdeck', 0.58], ['myn', 0.22], ['tindra', 0.09], ['okf', 0.06], ['eltmon-video', 0.05]];
  const ISSUES = [
    ['PAN-6034', 'Home composer: skills in the $ and / menus', 'overdeck', 0.071],
    ['PAN-5848', 'Resources page overhaul epic', 'overdeck', 0.064],
    ['PAN-6032', 'Home composer: the compact conversation composer', 'overdeck', 0.052],
    ['MIN-1163', 'Connect Mintlify to myn-public-docs', 'myn', 0.044],
    ['PAN-5986', 'Pending request_secret survives a dashboard restart', 'overdeck', 0.039],
    ['PAN-6033', 'Home one-sheet layout for Simple and Advanced', 'overdeck', 0.033],
    ['TIN-212', 'Lesson planner retrieval rewrite', 'tindra', 0.027],
    ['PAN-5754', 'Isolate agents from the operator credential', 'overdeck', 0.021],
  ];
  const MACHINES = [
    { name: 'eltmon-h3', note: 'this machine', today: 0.83, week: 0.79, month: 0.77 },
    { name: 'mac-studio', note: 'linked · online', today: 0.12, week: 0.15, month: 0.16 },
    { name: 'fly: pan-remote-1', note: 'remote workspace', today: 0.05, week: 0.06, month: 0.07 },
  ];
  const PRICES = [
    { model: 'claude-opus-5-5', mapTo: '', input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, source: 'auto' },
    { model: 'claude-fable-5', mapTo: '', input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5, source: 'auto' },
    { model: 'claude-sonnet-5-5', mapTo: '', input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, source: 'auto' },
    { model: 'gpt-5.5', mapTo: '', input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: null, source: 'auto' },
    { model: 'gpt-5.6-sol', mapTo: '', input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: null, source: 'override' },
    { model: 'kimi-k3', mapTo: '', input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: null, source: 'auto' },
    { model: 'grok-4.2-code', mapTo: 'grok-4.2', input: 3, output: 15, cacheRead: 0.75, cacheWrite: null, source: 'mapped' },
  ];

  window.USAGE_DATA = { NOW, baseProviders, SCENARIOS, SERIES, days, TOKEN_MIX, COST_MIX, PROJECTS, ISSUES, MACHINES, PRICES, UNPRICED_SHARE: 0.021 };
})();
