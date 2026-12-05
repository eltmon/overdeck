/* The /usage page: Limits | Cost | Tokens, filters, chart, heatmap, breakdowns, dialogs. */
(function () {
  const M = window.M;
  const { icon, logo, esc, dur, dayClock, shown, unitWord, pace, paceTick, health, money, tok, pct } = M;
  const D = window.USAGE_DATA;
  const U = {};
  const COLORS = { claude: 'var(--brand-claude)', codex: 'var(--brand-codex)', kimi: 'var(--brand-kimi)', grok: 'var(--brand-grok)' };

  function header(S) {
    const u = S.usage;
    const menu = (id, html) => (u.menu === id ? `<div class="menu">${html}</div>` : '');
    const machineMenu = menu('machine', `
      <label class="menu-item"><input type="checkbox" checked> All machines</label>
      <label class="menu-item"><input type="checkbox" checked> eltmon-h3 <span class="muted small ml-auto">Ready</span></label>
      <label class="menu-item"><input type="checkbox" checked> mac-studio <span class="muted small ml-auto">Ready</span></label>
      <label class="menu-item"><input type="checkbox" checked> fly: pan-remote-1 <span class="muted small ml-auto">Scanning…</span></label>
      <div class="menu-note muted small">Totals are partial while selected machines scan.</div>
      <div class="menu-sep"></div>
      <button class="menu-item" data-action="dialog" data-v="prices">${icon('dollar-sign', 'ic ic-sm')} Model prices</button>`);
    const ids = ['all', 'claude', 'codex', 'kimi', 'grok'];
    const provMenu = menu('provider', ['All providers', 'Claude', 'Codex', 'Kimi Code', 'Grok'].map((n, i) => `<label class="menu-item"><input type="checkbox" data-action="prov-filter" data-v="${ids[i]}" ${i === 0 ? (u.hidden.length ? '' : 'checked') : (u.hidden.includes(ids[i]) ? '' : 'checked')}> ${i ? logo(ids[i], 'logo logo-12') : ''}${n}</label>`).join(''));
    const provLabel = u.hidden.length ? `${4 - u.hidden.length} of 4 providers` : 'All providers';
    const seg = (key, opts, val) => `<span class="seg">${opts.map(([v, l]) => `<button class="${val === v ? 'is-on' : ''}" data-action="usage-set" data-k="${key}" data-v="${v}">${l}</button>`).join('')}</span>`;
    return `<div class="u-head">
      <div class="u-crumbs">
        <h1 class="u-title">Usage</h1>${icon('chevron-right', 'ic ic-sm faint')}
        <span class="dd-wrap"><button class="dd" data-action="usage-menu" data-v="machine">All machines ${icon('chevron-down', 'ic ic-xs')}</button>${machineMenu}</span>${icon('chevron-right', 'ic ic-sm faint')}
        <span class="dd-wrap"><button class="dd" data-action="usage-menu" data-v="provider">${provLabel} ${icon('chevron-down', 'ic ic-xs')}</button>${provMenu}</span>
      </div>
      <div class="u-ctl">
        ${u.metric === 'limits' ? '' : seg('period', [['24h', 'Past 24h'], ['7d', '7 days'], ['30d', '30 days'], ['90d', '90 days']], u.period)}
        ${seg('metric', [['limits', 'Limits'], ['cost', 'Cost'], ['tokens', 'Tokens']], u.metric)}
        <button class="btn btn-icon ${S.wstate === 'refreshing' ? 'is-spinning' : ''}" data-action="refresh" title="${u.metric === 'limits' ? 'Refresh limits' : 'Refresh usage'}">${icon('refresh-cw', 'ic ic-sm')}</button>
      </div>
    </div>`;
  }

  /* ---------------- Limits ---------------- */
  function pooledBar(S, p, w, pool) {
    const unit = S.unit;
    const segs = pool.segs.map((sg, i) => {
      const used = sg.used; const v = shown(used, unit);
      const isNext = sg.resetIn === pool.refillIn;
      // Hatched region = what the next reset gives back, in the bar's own terms.
      const hatch = isNext && used > 0 && pool.segs.length > 1 ? (unit === 'left'
        ? `<i class="hatch" style="left:${v}%;width:${Math.min(100 - v, used)}%"></i>`
        : `<i class="hatch" style="left:0;width:${v}%"></i>`) : '';
      const hoverId = `${p.id}:${w.id}:${i}`;
      return `<div class="pseg" data-hover="seg" data-id="${hoverId}">
        <div class="pseg-bar"><i class="pfill pfill-${health(used)}" style="width:${v}%"></i>${hatch}<b class="ptick" style="left:${paceTick({ ...w, resetIn: sg.resetIn ?? w.resetIn }, unit)}%"></b></div>
        ${pool.segs.length > 1 ? `<div class="pseg-meta"><span>${sg.a.label}</span><span class="mono-ui">${v}%</span><span class="pseg-chip mono-ui">↻ ${dur(sg.resetIn)}${sg.a.credits ? ` · ${icon('ticket', 'ic ic-10')} ${sg.a.credits}` : ''}</span></div>` : ''}
      </div>`;
    }).join('');
    return `<div class="pbar" style="grid-template-columns:repeat(${pool.segs.length},1fr)">${segs}</div>`;
  }

  function limitCard(S, p, w) {
    const pool = M.pool(p, w);
    const poolW = { ...w, used: pool.used };
    const v = shown(pool.used, S.unit);
    const pc = pace(poolW);
    const h = health(pool.used);
    return `<div class="lcard">
      <div class="lcard-left">
        <div class="lcard-lab">${w.label}${w.kind === 'session' ? ' <span class="muted">· 5h</span>' : ''}</div>
        <div class="lcard-big"><span class="big mono-ui ${h !== 'ok' ? 't-' + h : ''}">${Math.round(v)}%</span><span class="muted"> ${unitWord(S.unit)}</span><span class="pace pace-${pc.key}" title="${pc.tip}">${icon(pc.icon, 'ic ic-sm')}</span></div>
        <div class="lcard-sub muted small">${pool.segs.length > 1 ? `↻ +<span class="mono-ui">${Math.round(pool.refill)}%</span> in <span class="mono-ui">${dur(pool.refillIn)}</span> · ${pool.segs.length} accounts pooled` : `Resets ${dayClock(w.resetIn)} · in <span class="mono-ui">${dur(w.resetIn)}</span>`}</div>
      </div>
      ${pooledBar(S, p, w, pool)}
    </div>`;
  }

  function limitsView(S, providers) {
    const ok = providers.filter((p) => p.status === 'ok' && !S.usage.hidden.includes(p.id));
    const notices = providers.filter((p) => p.status !== 'ok' && p.status !== 'loading');
    return `
      ${notices.length ? `<div class="notice notice-warn">${icon('triangle-alert', 'ic ic-sm')}<span>${notices.map((p) => `${p.name}: ${p.message === 'Not set up' ? 'not set up, nothing to read.' : p.message + '.'}`).join(' ')}</span><button class="text-link small ml-auto" data-action="settings-section" data-v="usage">Usage settings</button></div>` : ''}
      ${ok.map((p) => `<section class="lsec" id="u-lsec-${p.id}">
        <div class="lsec-head">${logo(p.id, 'logo logo-16')}<span class="lsec-name">${p.name}</span><span class="muted">${p.planLong}${p.accounts.length > 1 ? ` · ${p.accounts.length} accounts` : ''}</span>
          <span class="ml-auto muted small">${p.stale ? `${icon('triangle-alert', 'ic ic-11')} Refresh failed · ` : ''}Updated <span class="mono-ui">${p.updatedMin}m</span> ago</span></div>
        ${p.resetCredits ? `<div class="credit-line">${icon('ticket', 'ic ic-sm muted')}<span><span class="mono-ui">${p.resetCredits.count}</span> reset credits banked · next expires in <span class="mono-ui">${dur(p.resetCredits.nextExpiresIn)}</span></span><button class="btn btn-sm" data-action="reset-confirm">Use a credit</button></div>` : ''}
        <div class="lgrid">${p.windows.map((w) => limitCard(S, p, w)).join('')}</div>
      </section>`).join('')}
      <div class="u-foot muted small">Limits have no period. Bars show ${unitWord(S.unit)} %; the gap is even pace; hatching on a pooled bar is what the next reset gives back. Hover a segment for its account.</div>`;
  }

  U.segCard = (S, providers, id) => {
    const [pid, wid, idx] = id.split(':');
    const p = providers.find((x) => x.id === pid); if (!p) return '';
    const w = p.windows.find((x) => x.id === wid);
    const pool = M.pool(p, w); const sg = pool.segs[+idx];
    const v = shown(sg.used, S.unit);
    const ww = { ...w, used: sg.used, resetIn: sg.resetIn ?? w.resetIn };
    return `<div class="segcard">
      <div class="segcard-head"><span class="avatar">${sg.a.label.slice(0, 1).toUpperCase()}</span><div><div class="w500">${sg.a.label}</div><div class="muted small mono-ui">${S.revealEmail ? sg.a.email : 'Click to reveal email'}</div></div></div>
      <div class="kv"><span>Plan</span><span>${sg.a.plan}</span></div>
      <div class="kv"><span>${sg.a.detail.startsWith('CLIProxy') ? 'Via' : 'Signed in'}</span><span>${sg.a.detail.split(' · ')[0]}</span></div>
      <div class="kv"><span>${S.unit === 'left' ? 'Left' : 'Used'}</span><span class="mono-ui">${v}%</span></div>
      <div class="kv"><span>Resets</span><span>${dayClock(ww.resetIn)} · in <span class="mono-ui">${dur(ww.resetIn)}</span></span></div>
      <div class="kv"><span>Even pace</span><span><span class="mono-ui">${M.evenPaceLeft(ww)}%</span> left by now</span></div>
      ${pool.segs.length > 1 ? `<div class="kv"><span>Restores</span><span>+<span class="mono-ui">${Math.round(sg.used / pool.segs.length)}%</span> of pool</span></div>` : ''}
      ${sg.a.credits ? `<div class="kv kv-credit"><span>${icon('ticket', 'ic ic-11')} ${sg.a.credits} reset credits</span><button class="btn btn-sm" data-action="reset-confirm">Use</button></div>` : ''}
    </div>`;
  };

  /* ---------------- Cost / Tokens ---------------- */
  function chart(S, rows, metric) {
    const W = 1060, H = 200, padL = 44, padB = 22, padT = 8;
    const ids = Object.keys(rows[0].byProvider);
    const val = (r, id) => (metric === 'cost' ? r.byProvider[id].cost : r.byProvider[id].tokens);
    const max = Math.max(...rows.flatMap((r) => ids.map((id) => val(r, id)))) * 1.1;
    const x = (i) => padL + (rows.length === 1 ? (W - padL) / 2 : (i * (W - padL - 8)) / (rows.length - 1));
    const y = (v) => padT + (H - padT - padB) * (1 - v / max);
    const smooth = (pts) => pts.reduce((d, [px, py], i) => {
      if (i === 0) return `M${px},${py}`;
      const [qx, qy] = pts[i - 1]; const cx = (qx + px) / 2;
      return d + ` C${cx},${qy} ${cx},${py} ${px},${py}`;
    }, '');
    const order = [...ids].sort((a, b) => rows.reduce((s, r) => s + val(r, b), 0) - rows.reduce((s, r) => s + val(r, a), 0));
    const areas = order.map((id) => {
      const pts = rows.map((r, i) => [x(i), y(val(r, id))]);
      const line = smooth(pts);
      return `<path d="${line} L${x(rows.length - 1)},${y(0)} L${x(0)},${y(0)} Z" fill="${COLORS[id]}" fill-opacity="0.14"/><path d="${line}" fill="none" stroke="${COLORS[id]}" stroke-width="1.5"/>`;
    }).join('');
    const ticks = [0, 0.5, 1].map((f) => { const v = (max / 1.1) * f; return `<line x1="${padL}" x2="${W}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${padL - 6}" y="${y(v) + 3}" class="axis" text-anchor="end">${metric === 'cost' ? '$' + Math.round(v) : tok(v)}</text>`; }).join('');
    const step = Math.ceil(rows.length / 7);
    const xl = rows.map((r, i) => (i % step === 0 || i === rows.length - 1 ? `<text x="${x(i)}" y="${H - 6}" class="axis" text-anchor="middle">${r.label || M.shortDate(r.date)}</text>` : '')).join('');
    let tip = '';
    if (S.chartTip != null && rows[S.chartTip]) {
      const i = S.chartTip; const r = rows[i];
      const tot = ids.reduce((s, id) => s + val(r, id), 0);
      const fmt = (v) => (metric === 'cost' ? `<span class="money">${money(v)}</span>` : tok(v));
      tip = `<line x1="${x(i)}" x2="${x(i)}" y1="${padT}" y2="${H - padB}" class="vline"/>`;
      U._tipHtml = `<div class="ctip" style="left:${(Math.min(x(i) + 12, W - 180) / W) * 100}%"><div class="w500">${M.dayName(r.date)} ${M.shortDate(r.date)}${r.label ? ' · ' + r.label : ''}</div>${order.map((id) => `<div class="ctip-row"><span class="sw" style="background:${COLORS[id]}"></span>${D.SERIES.find((s) => s.id === id).name}<span class="mono-ui ml-auto">${fmt(val(r, id))}</span></div>`).join('')}<div class="ctip-row ctip-total">Total<span class="mono-ui ml-auto">${fmt(tot)}</span></div></div>`;
    } else U._tipHtml = '';
    return `<div class="chart-wrap" data-rows="${rows.length}" data-padl="${padL}" data-w="${W}">
      <svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Daily ${metric}">${ticks}${areas}${xl}${tip}<rect class="chart-hit" x="${padL}" y="0" width="${W - padL}" height="${H - padB}" fill="transparent"/></svg>${U._tipHtml}</div>`;
  }

  function shareBar(title, parts, fmt) {
    const tot = parts.reduce((s, [, v]) => s + v, 0);
    const tones = ['var(--foreground)', 'color-mix(in srgb, var(--foreground) 55%, transparent)', 'color-mix(in srgb, var(--foreground) 32%, transparent)', 'color-mix(in srgb, var(--foreground) 16%, transparent)', 'color-mix(in srgb, var(--foreground) 8%, transparent)'];
    return `<div class="share"><div class="share-title">${title}</div><div class="share-bar">${parts.map(([, v], i) => `<i style="width:${(v / tot) * 100}%;background:${tones[i]}"></i>`).join('')}</div>
      <div class="share-legend">${parts.map(([l, v], i) => `<span><span class="sw" style="background:${tones[i]}"></span>${l} <span class="mono-ui muted">${fmt(v)} · ${pct((v / tot) * 100)}</span></span>`).join('')}</div></div>`;
  }

  function heatmap(metric) {
    const days = D.days.slice(-42);
    const vals = days.map((d) => Object.values(d.byProvider).reduce((s, v) => s + (metric === 'cost' ? v.cost : v.tokens), 0));
    const max = Math.max(...vals); const best = days[vals.indexOf(max)];
    const lvl = (v) => (v === 0 ? 0 : v <= max * 0.25 ? 1 : v <= max * 0.5 ? 2 : v <= max * 0.75 ? 3 : 4);
    const first = days[0].date.getDay();
    const cells = [];
    for (let i = 0; i < first; i++) cells.push('<i class="hm-pad"></i>');
    days.forEach((d, i) => cells.push(`<i class="hm hm-${lvl(vals[i])} ${metric === 'cost' ? 'hm-cost' : ''}" title="${M.dayName(d.date)} ${M.shortDate(d.date)} · ${metric === 'cost' ? money(vals[i]) : tok(vals[i]) + ' tokens'}"></i>`));
    return `<div class="hm-card"><div class="hm-head"><span class="share-title">Daily intensity · last 42 days</span><span class="badge badge-neutral">Best: ${M.shortDate(best.date)}</span></div>
      <div class="hm-grid">${cells.join('')}</div>
      <div class="hm-legend muted small">Less <i class="hm hm-0 ${metric === 'cost' ? 'hm-cost' : ''}"></i><i class="hm hm-1 ${metric === 'cost' ? 'hm-cost' : ''}"></i><i class="hm hm-2 ${metric === 'cost' ? 'hm-cost' : ''}"></i><i class="hm hm-3 ${metric === 'cost' ? 'hm-cost' : ''}"></i><i class="hm hm-4 ${metric === 'cost' ? 'hm-cost' : ''}"></i> More</div></div>`;
  }

  function breakdown(S, rows, t, metric) {
    const bd = S.usage.breakdown;
    const isCost = metric === 'cost';
    const fmtV = (c, k) => (isCost ? `<span class="money">${money(c)}</span>` : tok(k));
    const tabs = `<span class="seg seg-sm">${[['model', 'Model'], ['project', 'Project'], ['issue', 'Issue'], ['day', S.usage.period === '24h' ? 'Hour' : 'Day']].map(([v, l]) => `<button class="${bd === v ? 'is-on' : ''}" data-action="usage-set" data-k="breakdown" data-v="${v}">${l}</button>`).join('')}</span>`;
    let table = '';
    if (bd === 'model') {
      const models = D.SERIES.filter((s) => t.by[s.id]).flatMap((s) => s.models.map(([m, share]) => ({ m, s, cost: (t.by[s.id]?.cost || 0) * share, tokens: (t.by[s.id]?.tokens || 0) * share })))
        .sort((a, b) => (isCost ? b.cost - a.cost : b.tokens - a.tokens));
      const top = isCost ? models[0].cost : models[0].tokens;
      table = `<div class="btable"><div class="bt-head"><span class="w30">#</span><span class="flex-1">Model</span><span class="w110 tr">${isCost ? 'Cost' : 'Tokens'}</span><span class="w70 tr">Share</span><span class="w90 tr">${isCost ? 'Tokens' : 'Cost'}</span></div>
        ${models.map((r, i) => { const v = isCost ? r.cost : r.tokens; const unpriced = r.m === 'grok-4.2-code'; return `<button class="bt-row list-row" data-action="model-dialog" data-v="${r.m}"><span class="w30 muted mono-ui">${i + 1}</span><span class="flex-1 bt-model"><span class="mono-ui">${r.m}</span><span class="mini" style="width:${(v / top) * 120}px;background:${COLORS[r.s.id]}"></span></span><span class="w110 tr mono-ui">${isCost ? fmtV(r.cost) + (unpriced ? '<span class="muted" title="40% of this model\'s tokens have no known price">*</span>' : '') : tok(r.tokens)}</span><span class="w70 tr mono-ui muted">${pct((v / (isCost ? t.cost : t.tokens)) * 100)}</span><span class="w90 tr mono-ui muted">${isCost ? tok(r.tokens) : money(r.cost) + (unpriced ? '*' : '')}</span></button>`; }).join('')}</div>`;
    } else if (bd === 'project') {
      const wk = M.weekToDate();
      table = `<div class="btable"><div class="bt-head"><span class="flex-1">Project</span><span class="w110 tr">${isCost ? 'Cost' : 'Tokens'}</span><span class="w70 tr">Share</span><span class="w120 tr">This week</span></div>
        ${D.PROJECTS.map(([n, sh]) => `<div class="bt-row list-row"><span class="flex-1"><span class="mono-ui">${n}</span>${n === 'overdeck' ? '<span class="muted small"> · same figure as Project home "Spend this week"</span>' : ''}</span><span class="w110 tr mono-ui">${fmtV(t.cost * sh, t.tokens * sh)}</span><span class="w70 tr mono-ui muted">${pct(sh * 100)}</span><span class="w120 tr mono-ui">${isCost ? `<span class="money">${money(wk * sh, 2)}</span>` : tok(t.tokens * sh * 7 / M.periodDays(S.usage.period))}</span></div>`).join('')}</div>`;
    } else if (bd === 'issue') {
      table = `<div class="btable"><div class="bt-head"><span class="w90">Issue</span><span class="flex-1">Title</span><span class="w90">Project</span><span class="w110 tr">${isCost ? 'Cost' : 'Tokens'}</span><span class="w30"></span></div>
        ${D.ISSUES.map(([id, title, proj, sh]) => `<button class="bt-row list-row" data-action="toast" data-v="Opens the ${id} issue view (its Costs tab reads /api/issues/${id}/costs)"><span class="w90 mono-ui">${id}</span><span class="flex-1 trunc">${esc(title)}</span><span class="w90 mono-ui muted">${proj}</span><span class="w110 tr mono-ui">${fmtV(t.cost * sh, t.tokens * sh)}</span><span class="w30 tr">${icon('chevron-right', 'ic ic-sm faint')}</span></button>`).join('')}
        <div class="bt-note muted small">From Overdeck's per-issue cost events, the same numbers as each issue's Costs tab and the board's cost badge. Conversations not linked to an issue fall under "Unattributed" (<span class="mono-ui">${pct(100 - D.ISSUES.reduce((s, i) => s + i[3], 0) * 100)}</span>).</div></div>`;
    } else {
      const last = rows.slice(-10).reverse();
      table = `<div class="btable"><div class="bt-head"><span class="w110">${S.usage.period === '24h' ? 'Hour' : 'Day'}</span>${D.SERIES.filter((s) => t.by[s.id]).map((s) => `<span class="flex-1 tr">${s.name}</span>`).join('')}<span class="w110 tr">Total</span></div>
        ${last.map((r) => { const tt = M.totals([r]); return `<div class="bt-row"><span class="w110">${r.label ? r.label : M.dayName(r.date) + ' ' + M.shortDate(r.date)}</span>${D.SERIES.filter((s) => t.by[s.id]).map((s) => `<span class="flex-1 tr mono-ui">${fmtV(r.byProvider[s.id].cost, r.byProvider[s.id].tokens)}</span>`).join('')}<span class="w110 tr mono-ui w500">${fmtV(tt.cost, tt.tokens)}</span></div>`; }).join('')}</div>`;
    }
    return `<div class="u-card" id="u-breakdown"><div class="u-card-head"><span class="u-card-title">Breakdown</span>${tabs}</div>${table}</div>`;
  }

  function machines(S) {
    const wk = M.weekToDate(), today = M.todayCost(), month = M.totals(D.days.slice(-30)).cost;
    return `<div class="u-card"><div class="u-card-head"><span class="u-card-title">Machines</span><span class="muted small">Fleet usage from linked machines, duplicates removed</span></div>
      <div class="btable"><div class="bt-head"><span class="flex-1">Machine</span><span class="w110 tr">Today</span><span class="w110 tr">This week</span><span class="w110 tr">30 days</span></div>
      ${D.MACHINES.map((m) => `<div class="bt-row"><span class="flex-1"><span class="mono-ui">${m.name}</span><span class="muted small"> · ${m.note}</span></span><span class="w110 tr mono-ui money">${money(today * m.today)}</span><span class="w110 tr mono-ui money">${money(wk * m.week)}</span><span class="w110 tr mono-ui money">${money(month * m.month)}</span></div>`).join('')}
      <div class="bt-row bt-total"><span class="flex-1 w500">All machines</span><span class="w110 tr mono-ui money">${money(today)}</span><span class="w110 tr mono-ui money">${money(wk)}</span><span class="w110 tr mono-ui money">${money(month)}</span></div></div></div>`;
  }

  function spendView(S, metric) {
    const shownIds = D.SERIES.map((s) => s.id).filter((id) => !S.usage.hidden.includes(id));
    const rows = M.slice(S.usage.period, shownIds);
    const t = M.totals(rows);
    const isCost = metric === 'cost';
    const ranked = D.SERIES.filter((s) => t.by[s.id]).map((s) => ({ s, ...t.by[s.id] })).sort((a, b) => (isCost ? b.cost - a.cost : b.tokens - a.tokens));
    const mixT = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
    for (const s of D.SERIES) for (const k of Object.keys(mixT)) mixT[k] += (t.by[s.id]?.tokens || 0) * D.TOKEN_MIX[s.id][k];
    const savings = mixT.cacheRead * 3.2 / 1e6;
    const periodLabel = { '24h': 'past 24 hours', '7d': 'past 7 days', '30d': 'past 30 days', '90d': 'past 90 days' }[S.usage.period];
    return `
      <div class="u-top">
        <div class="u-total">
          <div class="eyebrow">${isCost ? 'API-price estimate' : 'Processed tokens'} · ${periodLabel}</div>
          <div class="display-lg ${isCost ? 'money' : ''} mono-ui-num">${isCost ? money(t.cost, 2) : tok(t.tokens)}</div>
          <div class="muted"><span class="mono-ui">${Math.round(t.sessions).toLocaleString()}</span> sessions${isCost ? ' · API estimate' : ''} ${isCost ? `<span class="info-pop" title="API estimate excludes 2.1% unpriced records (grok-4.2-code before its price mapping).">${icon('info', 'ic ic-11')}</span>` : ''}</div>
          <div class="u-kpis">
            <div><div class="muted small">Spend this week · all projects</div><div class="mono-ui money">${money(M.weekToDate(), 2)}</div></div>
            <div><div class="muted small">Today</div><div class="mono-ui money">${money(M.todayCost(), 2)}</div></div>
            <div><div class="muted small">Cache savings</div><div class="mono-ui money">${money(savings, 2)}</div></div>
          </div>
          <div class="connect-note small">${icon('info', 'ic ic-11')} Same cost events as Costs, Project home and issue cost cards. List API prices, not your plan bill.</div>
        </div>
        <div class="u-ranked">${ranked.map((r) => `<div class="rk-row"><span class="sw" style="background:${COLORS[r.s.id]}"></span>${logo(r.s.id, 'logo logo-14')}<span class="rk-name">${r.s.name}</span><span class="muted small"><span class="mono-ui">${Math.max(1, Math.round(r.sessions))}</span> sessions</span>
          <span class="ml-auto mono-ui ${isCost ? 'money' : ''}">${isCost ? money(r.cost, 2) : tok(r.tokens)}</span><span class="muted small rk-sub">${isCost ? `${pct((r.cost / t.cost) * 100)} of cost · <span class="mono-ui">${tok(r.tokens)}</span> tokens` : `${pct((r.tokens / t.tokens) * 100)} of tokens · <span class="mono-ui money">${money(r.cost)}</span>`}</span></div>`).join('')}</div>
      </div>
      <div class="u-card"><div class="u-card-head"><span class="u-card-title">${S.usage.period === '24h' ? 'Hourly' : 'Daily'} ${isCost ? 'cost' : 'processed tokens'}</span><span class="legend">${D.SERIES.filter((s) => shownIds.includes(s.id)).map((s) => `<span><span class="sw" style="background:${COLORS[s.id]}"></span>${s.name}</span>`).join('')}</span></div>${chart(S, rows, metric)}</div>
      <div class="u-totals">
        <div><div class="muted small">Processed</div><div class="mono-ui">${tok(t.tokens)}</div></div>
        <div><div class="muted small">Cached input</div><div class="mono-ui">${tok(mixT.cacheRead)}</div></div>
        <div><div class="muted small">Uncached input</div><div class="mono-ui">${tok(mixT.input + mixT.cacheWrite)}</div></div>
        <div><div class="muted small">Output</div><div class="mono-ui">${tok(mixT.output)}</div></div>
        <div><div class="muted small">Cache savings</div><div class="mono-ui money">${money(savings)}</div></div>
      </div>
      <div class="u-two" id="u-shares">
        <div class="u-card">${shareBar('Tokens by type', [['Input', mixT.input], ['Cache read', mixT.cacheRead], ['Cache write', mixT.cacheWrite], ['Output', mixT.output]], tok)}
          ${isCost ? shareBar('Cost by type', Object.entries(D.COST_MIX).map(([k, v]) => [{ input: 'Input', cacheRead: 'Cache read', cacheWrite: 'Cache write', output: 'Output', other: 'Other' }[k], v * t.cost]), (v) => money(v)) : ''}</div>
        <div class="u-card">${heatmap(metric)}</div>
      </div>
      ${breakdown(S, rows, t, metric)}
      ${machines(S)}`;
  }

  U.page = (S, providers) => `<div class="page page-usage">${header(S)}${S.usage.metric === 'limits' ? limitsView(S, providers) : spendView(S, S.usage.metric)}</div>`;

  /* ---------------- dialogs ---------------- */
  U.modelDialog = (S) => {
    if (!S.modelDialog) return '';
    const m = S.modelDialog;
    const s = D.SERIES.find((x) => x.models.some(([n]) => n === m));
    const share = s.models.find(([n]) => n === m)[1];
    const t = M.totals(M.slice(S.usage.period, [s.id]));
    const cost = t.cost * share, tokens = t.tokens * share;
    const mix = D.TOKEN_MIX[s.id];
    const unpriced = m === 'grok-4.2-code';
    const rows = M.slice(S.usage.period, [s.id]);
    const max = Math.max(...rows.map((r) => r.byProvider[s.id].cost));
    const spark = rows.map((r, i) => `${(i / Math.max(1, rows.length - 1)) * 520},${70 - (r.byProvider[s.id].cost / max) * 64}`).join(' ');
    return `<div class="scrim" data-action="dialog-close"></div>
      <div class="modal modal-lg" role="dialog" aria-label="${m}">
        <div class="modal-title-row">${logo(s.id, 'logo logo-16')}<span class="modal-title mono-ui">${m}</span><button class="icon-btn icon-btn-sm ml-auto" data-action="dialog-close" aria-label="Close">${icon('x', 'ic ic-sm')}</button></div>
        <div class="md-stats">
          <div><div class="muted small">Cost</div><div class="mono-ui money md-big">${money(cost, 2)}${unpriced ? '<span class="muted">*</span>' : ''}</div></div>
          <div><div class="muted small">Tokens</div><div class="mono-ui md-big">${tok(tokens)}</div></div>
          <div><div class="muted small">Per 1M tokens</div><div class="mono-ui money md-big">${money((cost / (tokens * (unpriced ? 0.6 : 1))) * 1e6, 2)}</div></div>
          <div><div class="muted small">Cache hit</div><div class="mono-ui md-big">${pct((mix.cacheRead / (mix.input + mix.cacheRead + mix.cacheWrite)) * 100)}</div></div>
        </div>
        <svg class="md-spark" viewBox="0 0 520 72" preserveAspectRatio="none"><polyline points="${spark}" fill="none" stroke="${COLORS[s.id]}" stroke-width="1.5"/></svg>
        ${shareBar('Tokens by type', [['Input', mix.input], ['Cache read', mix.cacheRead], ['Cache write', mix.cacheWrite], ['Output', mix.output]], (v) => tok(v * tokens))}
        ${unpriced ? `<div class="notice notice-warn">${icon('triangle-alert', 'ic ic-sm')}<span><span class="mono-ui">${tok(tokens * 0.4)}</span> tokens have no known price</span><button class="btn btn-sm ml-auto" data-action="dialog" data-v="prices">Set price</button></div>` : ''}
      </div>`;
  };

  U.pricesDialog = (S) => {
    if (S.dialog !== 'prices') return '';
    const cell = (v) => `<input class="input input-num mono-ui" value="${v == null ? '' : v}" placeholder="input">`;
    return `<div class="scrim" data-action="dialog-close"></div>
      <div class="modal modal-xl" role="dialog" aria-label="Model prices">
        <div class="modal-title-row"><span class="modal-title">Model prices</span><button class="icon-btn icon-btn-sm ml-auto" data-action="dialog-close" aria-label="Close">${icon('x', 'ic ic-sm')}</button></div>
        <p class="modal-body">Prices and mappings apply to all past and future usage on the selected machines. USD per million tokens.</p>
        <div class="field-inline"><span class="muted small">Apply to</span><span class="select">All machines ${icon('chevron-down', 'ic ic-xs')}</span></div>
        <div class="ptable">
          <div class="pt-head"><span>Model ID</span><span>Map to</span><span>Input</span><span>Output</span><span>Cache read</span><span>Cache write</span><span></span></div>
          ${D.PRICES.map((p) => `<div class="pt-row"><span class="mono-ui">${p.model}${p.source !== 'auto' ? ` <span class="badge badge-neutral">${p.source}</span>` : ''}</span><span>${`<input class="input mono-ui" value="${p.mapTo}" placeholder="—">`}</span>${cell(p.input)}${cell(p.output)}${cell(p.cacheRead)}${cell(p.cacheWrite)}<span>${p.source === 'auto' ? '' : `<button class="text-link small" title="Reset to automatic">${icon('undo-2', 'ic ic-sm')}</button>`}</span></div>`).join('')}
        </div>
        <p class="muted small">Blank cache rates use the input price. Enter 0 for free tokens. Saved · eltmon-h3, mac-studio · <span class="t-warn">Not saved · fly: pan-remote-1 is offline</span></p>
        <div class="modal-actions"><button class="btn" data-action="dialog-close">Close</button></div>
      </div>`;
  };

  window.U = U;
})();
