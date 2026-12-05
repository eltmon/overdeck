/* Derivations and formatting. Pure functions over USAGE_DATA + the UI state. */
(function () {
  const { NOW } = window.USAGE_DATA;
  const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  const M = {};
  M.icon = (name, cls = 'ic') => `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${window.ICON_PATHS[name] || ''}</svg>`;
  M.logo = (id, cls = 'logo') => {
    const l = window.PROVIDER_LOGOS[id];
    if (!l) return '';
    return `<span class="${cls}" style="color:${l.color}">${l.svg}</span>`;
  };
  M.esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

  M.dur = (min) => {
    if (min == null) return '';
    if (min < 1) return 'now';
    const d = Math.floor(min / 1440), h = Math.floor((min % 1440) / 60), m = Math.round(min % 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  };
  M.at = (min) => new Date(NOW.getTime() + min * 60000);
  M.clock = (date) => {
    let h = date.getHours(); const m = date.getMinutes();
    const ap = h >= 12 ? 'PM' : 'AM'; h = h % 12 || 12;
    return `${h}:${String(m).padStart(2, '0')} ${ap}`;
  };
  M.dayClock = (min) => {
    const d = M.at(min);
    const sameDay = d.toDateString() === NOW.toDateString();
    return sameDay ? M.clock(d) : `${DAY_NAMES[d.getDay()]} ${M.clock(d)}`;
  };
  M.shortDate = (d) => `${MON[d.getMonth()]} ${d.getDate()}`;
  M.dayName = (d) => DAY_NAMES[d.getDay()];

  M.money = (n, digits) => {
    const dg = digits ?? (n >= 1000 ? 0 : 2);
    return '$' + n.toLocaleString('en-US', { minimumFractionDigits: dg, maximumFractionDigits: dg });
  };
  M.tok = (n) => {
    if (n >= 1e12) return (n / 1e12).toFixed(2) + 'T';
    if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e8 ? 0 : 1) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
    return String(Math.round(n));
  };
  M.pct = (n) => (n > 0 && n < 0.1 ? '<0.1%' : (n >= 10 ? Math.round(n) : n.toFixed(1)) + '%');

  // Used is rounded first; remaining = 100 - rounded used (Orca rule).
  M.shown = (used, unit) => { const u = Math.round(used); return unit === 'left' ? 100 - u : u; };
  M.unitWord = (unit) => (unit === 'left' ? 'left' : 'used');
  M.elapsed = (w) => Math.max(0, Math.min(100, ((w.mins - w.resetIn) / w.mins) * 100));
  M.pace = (w) => {
    const diff = w.used - M.elapsed(w);
    if (diff > 5) return { key: 'ahead', icon: 'trending-up', word: 'Ahead of pace', tip: 'Ahead of pace: spending faster than the window elapses' };
    if (diff < -5) return { key: 'under', icon: 'trending-down', word: 'Under pace', tip: 'Under pace: headroom left for the rest of the window' };
    return { key: 'on', icon: 'gauge', word: 'On pace', tip: 'On pace with the window' };
  };
  // Tick position in the bar's own terms (fill = shown value).
  M.paceTick = (w, unit) => (unit === 'left' ? 100 - M.elapsed(w) : M.elapsed(w));
  M.evenPaceLeft = (w) => Math.round(100 - M.elapsed(w));
  // Health always follows USED, whatever the display unit.
  M.health = (used) => (used >= 90 ? 'crit' : used >= 80 ? 'warn' : 'ok');

  M.headline = (p) => (p.windows || []).reduce((a, w) => (!a || w.used > a.used ? w : a), null);
  M.primaryMax = (p) => Math.max(0, ...(p.windows || []).filter((w) => !w.scoped).map((w) => w.used));
  M.soonestReset = (p) => Math.min(...(p.windows || []).filter((w) => w.used > 0).map((w) => w.resetIn));
  M.byTightest = (list) => {
    const rank = (p) => (p.status === 'ok' ? 0 : p.status === 'loading' ? 1 : p.status === 'error' ? 2 : 3);
    return [...list].sort((a, b) => rank(a) - rank(b) || M.primaryMax(b) - M.primaryMax(a));
  };
  M.isExhausted = (p) => (p.windows || []).some((w) => w.used >= 100);

  // Pool math for the Limits page (equal plan weights: both Codex accounts are Pro 200).
  M.pool = (p, w) => {
    const accts = p.accounts.filter((a) => (w.kind === 'session' ? a.session != null : a.weekly != null));
    const vals = accts.map((a) => ({ a, used: w.kind === 'session' ? a.session : (w.id === 'weekly' ? a.weekly : w.used), resetIn: w.kind === 'session' ? a.sessionResetIn : w.resetIn }));
    if (w.scoped || accts.length === 0) return { segs: [{ a: p.accounts[0], used: w.used, resetIn: w.resetIn }], used: w.used, refill: w.used, refillIn: w.resetIn };
    const used = vals.reduce((s, v) => s + v.used, 0) / vals.length;
    const soonest = Math.min(...vals.map((v) => v.resetIn));
    const refill = vals.filter((v) => v.resetIn === soonest).reduce((s, v) => s + v.used, 0) / vals.length;
    return { segs: vals, used, refill, refillIn: soonest };
  };

  /* ---------- spend aggregation ---------- */
  M.periodDays = (period) => ({ '24h': 1, '7d': 7, '30d': 30, '90d': 90 })[period];
  M.slice = (period, providerFilter) => {
    const { days } = window.USAGE_DATA;
    if (period === '24h') return M.hourly(providerFilter);
    const n = M.periodDays(period);
    return days.slice(days.length - n).map((d) => {
      const by = {};
      for (const [k, v] of Object.entries(d.byProvider)) if (!providerFilter || providerFilter.includes(k)) by[k] = v;
      return { date: d.date, byProvider: by };
    });
  };
  // Past 24h in hourly buckets: yesterday after 10:00 + today until 10:00, shaped by a work-hours profile.
  M.hourly = (providerFilter) => {
    const { days } = window.USAGE_DATA;
    const prof = [0.2, 0.15, 0.1, 0.1, 0.1, 0.15, 0.3, 0.6, 1.1, 1.4, 1.5, 1.5, 1.3, 1.4, 1.5, 1.5, 1.4, 1.2, 1.0, 0.9, 0.8, 0.7, 0.5, 0.3];
    const ps = prof.reduce((a, b) => a + b, 0);
    const out = [];
    for (let k = 23; k >= 0; k--) {
      const d = new Date(NOW); d.setMinutes(0, 0, 0); d.setHours(d.getHours() - k);
      const src = d.getDate() === NOW.getDate() ? days[days.length - 1] : days[days.length - 2];
      const scale = d.getDate() === NOW.getDate() ? 1 / 0.43 : 1;
      const w = prof[d.getHours()] / ps;
      const by = {};
      for (const [id, v] of Object.entries(src.byProvider)) if (!providerFilter || providerFilter.includes(id)) by[id] = { cost: v.cost * scale * w, tokens: v.tokens * scale * w, sessions: v.sessions * scale * w };
      out.push({ date: d, label: M.clock(d).replace(':00', ''), byProvider: by });
    }
    return out;
  };
  M.totals = (rows) => {
    const t = { cost: 0, tokens: 0, sessions: 0, by: {} };
    for (const r of rows) for (const [k, v] of Object.entries(r.byProvider)) {
      t.cost += v.cost; t.tokens += v.tokens; t.sessions += v.sessions;
      const b = (t.by[k] = t.by[k] || { cost: 0, tokens: 0, sessions: 0 });
      b.cost += v.cost; b.tokens += v.tokens; b.sessions += v.sessions;
    }
    return t;
  };
  // Week-to-date (Mon Nov 30 → today), all providers — "Spend this week".
  M.weekToDate = () => {
    const { days } = window.USAGE_DATA;
    const wd = (NOW.getDay() + 6) % 7; // days since Monday
    return M.totals(days.slice(days.length - (wd + 1))).cost;
  };
  M.todayCost = () => { const { days } = window.USAGE_DATA; return M.totals(days.slice(-1)).cost; };

  window.M = M;
})();
