/* App shell: top bar, left column (+ the NEW usage widget), rail variant,
   usage popover and provider drill-in. */
(function () {
  const { icon, logo, esc, dur, dayClock, shown, unitWord, pace, paceTick, evenPaceLeft, health, headline, byTightest, soonestReset } = window.M;

  const R = {};

  /* ---------------- top bar ---------------- */
  R.topbar = (S) => {
    const crumbs = {
      project: '<span class="crumb-strong">overdeck</span><span class="crumb-sep">/</span><span class="crumb">Home</span>',
      conv: '<span class="crumb-strong">overdeck</span><span class="crumb-sep">/</span><span class="crumb">AI plan token usage tracking widget</span>',
      usage: '<span class="crumb-strong">Usage</span>',
      settings: '<span class="crumb-strong">Settings</span>',
    }[S.route];
    return `
    <header class="topbar" data-testid="topbar">
      <button class="icon-btn nav-burger" data-action="drawer-open" aria-label="Open navigation">${icon('menu')}</button>
      <button class="brand" data-action="route" data-route="project" title="Go to Home"><img src="favicon.svg" alt="" class="brand-mark"><span class="brand-word">Overdeck</span></button>
      <nav class="crumbs">${crumbs}</nav>
      <button class="search" title="Search">${icon('search')}<span class="search-ph">Search issues, conversations, commands…</span><kbd class="kbd">Ctrl K</kbd></button>
      <div class="topbar-right">
        <button class="tb-chip"><span class="dot dot-live"></span>13 agents working ${icon('chevron-down', 'ic ic-xs')}</button>
        <button class="tb-chip tb-chip-needs"><span class="dot dot-needs"></span>Needs you · <span class="mono-ui">5</span></button>
        <span class="health-dot" title="Healthy · 35.5 GB available"></span>
        <button class="icon-btn" aria-label="Switch to dark mode">${icon('moon')}</button>
      </div>
    </header>`;
  };

  /* ---------------- left column ---------------- */
  const CONVS = [
    ['Home redesign mockups, Simple and Advanced', 'Working', 'no file changes', null, 'term'],
    ['AI plan token usage tracking widget', 'Working', 'no file changes', null, 'term'],
    ['Flywheel', 'Idle 3m ago', '+449 −249', '$648.38', 'dot'],
    ['Browser feature parity for Overdeck', 'Working', 'no file changes', null, 'term'],
    ['sequencer-runner', 'Idle 22m ago', 'no file changes', '$13.11', 'dot'],
    ['Overdeck tutorial video series production', 'Idle 1h ago', '+60 −7', '$10.55', 'dot'],
    ['Screen and close Overdeck backlog', 'Idle 9h ago', 'no file changes', '$10.50', 'dot'],
    ['Resources page overhaul and agent providers', 'Idle 9h ago', 'no file changes', '$12.07', 'dot'],
    ['God View orb animation replay fix', 'Idle 9h ago', '+52 −3', '$6.82', 'dot'],
  ];

  function navBtn(S, id, label, ic, active, trailing = '', collapsed) {
    return `<button class="nav-btn list-row ${active ? 'is-active' : ''} ${collapsed ? 'is-collapsed' : ''}" data-action="nav" data-nav="${id}" title="${collapsed ? label : ''}" ${active ? 'aria-current="page"' : ''}>
      ${icon(ic, 'ic nav-ic')}${collapsed ? '' : `<span class="nav-label">${label}</span>${trailing}`}</button>`;
  }

  R.leftColumn = (S, providers) => {
    const collapsed = S.col === 'collapsed' && !S.isDrawer;
    const width = collapsed ? 48 : S.colWidth;
    const hidden = S.isDrawer && !S.drawerOpen;
    const navActive = (id) => (id === 'home' && S.route === 'project') || (id === 'usage' && S.route === 'usage');
    const nav = `
      <nav class="left-nav" aria-label="Primary">
        ${navBtn(S, 'home', 'Project home', 'house', navActive('home'), '', collapsed)}
        ${navBtn(S, 'files', 'Files', 'folder-tree', false, '<span class="keycap nav-trail">Ctrl Shift E</span>', collapsed)}
        ${navBtn(S, 'flywheel', 'Flywheel', 'activity', false, '<span class="nav-trail nav-trail-text">running</span>', collapsed)}
        ${navBtn(S, 'orders', 'Order books', 'book-open', false, '', collapsed)}
        ${navBtn(S, 'usage', 'Usage', 'gauge', navActive('usage'), '<span class="nav-trail new-mark" title="New in this mockup">new</span>', collapsed)}
        ${navBtn(S, 'more', 'More', 'ellipsis', false, '<span class="nav-trail nav-caret">▾</span>', collapsed)}
      </nav>`;
    const project = collapsed
      ? `<button class="proj-switch is-collapsed" title="overdeck"><span class="proj-mark">OV</span></button>`
      : `<button class="proj-switch list-row"><span class="proj-mark">OV</span><span class="proj-text"><span class="proj-name">overdeck</span><span class="proj-path mono-ui">~/Projects/overdeck</span></span>${icon('chevrons-up-down', 'ic ic-sm muted')}</button>`;
    const newConv = collapsed
      ? `<button class="newconv is-collapsed" title="New conversation">${icon('plus')}</button>`
      : `<div class="newconv"><button class="newconv-main list-row">${icon('plus', 'ic ic-sm')}<span class="newconv-text"><span>New conversation</span><span class="newconv-model">${logo('claude', 'logo logo-10')}Fable 5 · High</span></span><span class="keycap">N</span></button><button class="newconv-caret list-row">${icon('chevron-down', 'ic ic-sm muted')}</button></div>`;

    const lists = collapsed ? '<div class="flex-1"></div>' : `
      <div class="lc-lists" data-testid="left-column-lists">
        <div class="lc-sec-head"><span class="eyebrow">Conversations</span><span class="seg-mini"><span class="is-on">Active</span><span>All <span class="mono-ui">68</span></span></span></div>
        <div class="lc-filter"><span class="seg-mini seg-wide"><span class="is-on">This project</span><span>All projects</span></span></div>
        <div class="lc-filter lc-filter-row"><span class="seg-mini"><span class="is-on">All</span><span>Favorites <span class="count-badge">9</span></span></span><span class="select-mini">Last activity ${icon('chevron-down', 'ic ic-xs')}</span></div>
        ${CONVS.map(([t, st, ch, cost, kind], i) => `
          <button class="conv-row list-row ${S.route === 'conv' && i === 1 ? 'is-active' : ''}" data-action="route" data-route="conv">
            <span class="cb"></span>
            ${kind === 'term' ? `<span class="conv-glyph">${icon('terminal', 'ic ic-xs')}</span>` : '<span class="dot dot-done conv-dot"></span>'}
            <span class="conv-main"><span class="conv-title">${esc(t)}</span>
            <span class="conv-meta">${st}<span class="sep">·</span>${ch.startsWith('+') ? `<span class="add">${ch.split(' ')[0]}</span> <span class="del">${ch.split(' ')[1]}</span>` : ch}${cost ? `<span class="sep">·</span><span class="mono-ui">${cost}</span>` : ''}</span></span>
          </button>`).join('')}
        <div class="lc-sec-head lc-sec-issues"><span class="eyebrow">Issues <span class="mono-ui">6</span></span><span class="muted small">Filter: All</span></div>
        <div class="issue-row list-row"><span class="mono-ui issue-id">PAN-6034</span><span class="issue-title">Home composer: skills in the $ and / menus</span></div>
        <div class="issue-row list-row"><span class="mono-ui issue-id">PAN-6032</span><span class="issue-title">Home composer: the compact conversation composer</span></div>
      </div>`;

    return `
      ${S.isDrawer && S.drawerOpen ? '<div class="lc-overlay" data-action="drawer-close"></div>' : ''}
      <aside class="left-column ${collapsed ? 'is-collapsed' : ''} ${S.isDrawer ? 'is-drawer' : ''} ${hidden ? 'is-hidden' : ''}" style="width:${width}px;min-width:${width}px" data-testid="left-column" aria-label="Navigation">
        <div class="lc-top">${project}${nav}${newConv}</div>
        ${lists}
        ${collapsed ? R.railWidget(S, providers) : R.widget(S, providers)}
        ${R.footer(S, collapsed)}
        ${!collapsed && !S.isDrawer ? '<div class="lc-resize" title="Resize navigation"></div>' : ''}
      </aside>`;
  };

  R.footer = (S, collapsed) => `
    <div class="lc-footer ${collapsed ? 'is-collapsed' : ''}" data-testid="left-column-footer">
      <button class="foot-btn list-row ${S.route === 'settings' ? 'is-active' : ''}" data-action="route" data-route="settings" title="Settings">${icon('settings')}</button>
      <button class="foot-btn list-row" title="Machines · 2 online">${icon('network')}</button>
      <button class="foot-btn foot-ver list-row mono-ui" title="Click to check for updates">${collapsed ? icon('circle-help') : 'v0.93.0'}</button>
      <button class="foot-btn list-row" title="Rebuild Overdeck (npm run build)">${icon('hammer')}</button>
      <span class="foot-fresh ${collapsed ? '' : 'ml-auto'}" title="Live · updated just now">${collapsed ? '<span class="dot dot-faint"></span>' : 'Just now'}</span>
      <button class="foot-btn list-row mono-ui" title="Keyboard shortcuts (?)">?</button>
    </div>`;

  /* ---------------- the NEW widget (expanded column) ---------------- */
  function chip(S, p) {
    const tipBase = (txt) => `title="${esc(txt)}"`;
    if (p.status === 'loading') return `<span class="uchip" ${tipBase(p.name + ': loading usage…')}>${logo(p.id, 'logo logo-12')}<span class="uchip-val muted">···</span></span>`;
    if (p.status === 'error') return `<span class="uchip uchip-err" data-calm="1" ${tipBase(p.name + ': ' + p.message)} aria-label="${p.name}: ${p.message}">${icon('triangle-alert', 'ic ic-12 muted')}${logo(p.id, 'logo logo-12')}</span>`;
    const w = headline(p);
    const val = shown(w.used, S.unit);
    const exhausted = w.used >= 100;
    const near = w.used >= 80;
    const label = w.scoped && S.unit ? ` ${w.short}` : '';
    const count = near ? `<span class="uchip-cd">${exhausted ? '' : '· '}${dur(w.resetIn)}</span>` : '';
    const tip = `${p.name}${w.scoped ? ' ' + w.short : ''} ${val}% ${unitWord(S.unit)}${near ? ' · resets in ' + dur(w.resetIn) : ''}`;
    return `<span class="uchip ${exhausted ? 'uchip-out' : ''}" data-calm="${near ? 0 : 1}" data-used="${w.used}" data-tip="${esc(tip)}" ${tipBase(tip)}>${logo(p.id, 'logo logo-12')}<span class="uchip-val mono-ui">${val}<span class="pct">%</span>${label}</span>${count}${p.stale ? `<span class="stale-ic" title="Stale: refresh failed ${p.updatedMin}m ago">${icon('triangle-alert', 'ic ic-11')}</span>` : ''}</span>`;
  }

  function detailRow(S, p) {
    if (p.status === 'loading') return `<div class="ud-row"><div class="ud-l1">${logo(p.id, 'logo logo-12')}<span class="ud-name">${p.name}</span><span class="ud-bar"><i style="width:0"></i></span></div><div class="ud-l2 muted mono-ui">···</div></div>`;
    if (p.status === 'error') return `<div class="ud-row"><div class="ud-l1">${logo(p.id, 'logo logo-12')}<span class="ud-name">${p.name}</span></div><div class="ud-l2 muted">${icon('triangle-alert', 'ic ic-11')} ${p.message}</div></div>`;
    const w = headline(p);
    const text = p.windows.map((x) => {
      const v = shown(x.used, S.unit);
      const lab = x.scoped ? x.short : (x.resetIn != null ? dur(x.resetIn) : x.short);
      return `<span class="${x.used >= 100 ? 'out-text' : ''}">${v}%<span class="ud-lab"> ${lab}</span></span>`;
    }).join('<span class="sep">·</span>');
    return `<div class="ud-row" title="${esc(p.name + ' · ' + p.plan)}">
      <div class="ud-l1">${logo(p.id, 'logo logo-12')}<span class="ud-name">${p.name}</span>${p.stale ? `<span class="stale-ic" title="Stale">${icon('triangle-alert', 'ic ic-11')}</span>` : ''}<span class="ud-bar"><i style="width:${shown(w.used, S.unit)}%"></i></span></div>
      <div class="ud-l2 mono-ui">${text}</div></div>`;
  }

  R.widget = (S, providers) => {
    const visible = providers.filter((p) => p.status !== 'notsetup' && S.widgetProviders[p.id] !== false);
    if (S.wstate === 'empty') {
      return `<div class="uw uw-empty" data-testid="usage-widget">
        <div class="uw-cta-wrap ${S.emptyCard ? 'is-pinned' : ''}">
          <button class="uw-cta list-row" data-action="empty-card">${icon('bar-chart-3', 'ic ic-sm')}<span>Configure usage tracking</span></button>
          ${R.emptyCard()}
        </div></div>`;
    }
    const spinning = S.wstate === 'refreshing';
    const head = `<div class="uw-head">
        <button class="uw-title" data-action="pop-toggle">Plan usage</button>
        <span class="uw-unit" title="Percentages show what is ${unitWord(S.unit)}">${S.unit === 'left' ? 'Left' : 'Used'}</span>
        <button class="uw-refresh list-row ${spinning ? 'is-spinning' : ''}" data-action="refresh" title="Refresh usage data" aria-label="Refresh rate limits" ${spinning ? 'disabled' : ''}>${icon('refresh-cw', 'ic ic-12')}</button>
      </div>`;
    const body = S.wmode === 'detailed'
      ? `<button class="uw-detailed" data-action="pop-toggle" aria-label="Usage">${visible.map((p) => detailRow(S, p)).join('')}</button>`
      : `<button class="uw-chips" data-action="pop-toggle" aria-label="Usage">${visible.map((p) => chip(S, p)).join('')}<span class="uchip-more" hidden></span></button>`;
    return `<div class="uw ${S.pop ? 'is-open' : ''}" data-testid="usage-widget">${head}${body}</div>`;
  };

  R.emptyCard = () => `
    <div class="hovercard" role="dialog" aria-label="Agent usage limits">
      <div class="hc-title">Agent usage limits</div>
      <p class="hc-body">Connect your AI provider accounts to see their usage in real time and switch between accounts.</p>
      <div class="hc-supports"><span class="muted">Supports:</span>${['claude', 'codex', 'kimi', 'grok', 'opencode'].map((id) => logo(id, 'logo logo-14')).join('')}</div>
      <div class="hc-actions"><button class="btn btn-primary btn-sm" data-action="route" data-route="settings">Connect an account</button><button class="btn-ghost btn-sm" title="Hide from sidebar">${icon('eye-off', 'ic ic-sm')} Hide</button></div>
    </div>`;

  /* ---------------- rail (48 px) variant ---------------- */
  R.railWidget = (S, providers) => {
    if (S.wstate === 'empty') return `<div class="rail-usage"><button class="rail-ring-btn list-row" data-action="route" data-route="settings" title="Configure usage tracking">${icon('bar-chart-3', 'ic ic-sm muted')}</button></div>`;
    const visible = providers.filter((p) => p.status !== 'notsetup' && S.widgetProviders[p.id] !== false);
    const C = 2 * Math.PI * 9;
    return `<div class="rail-usage" data-testid="usage-widget-rail">${visible.map((p) => {
      if (p.status !== 'ok') {
        const tip = p.status === 'loading' ? `${p.name}: loading usage…` : `${p.name}: ${p.message}`;
        return `<button class="rail-ring-btn list-row" data-action="pop-toggle" data-tip="${esc(tip)}"><svg class="ring" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" class="ring-track" stroke-dasharray="2 2"/></svg>${logo(p.id, 'logo logo-10 ring-logo')}${p.status === 'error' ? '<span class="ring-warn">!</span>' : ''}</button>`;
      }
      const w = headline(p);
      const v = shown(w.used, S.unit);
      const tip = `${p.name} · ${v}% ${unitWord(S.unit)} · ${w.label} resets in ${dur(w.resetIn)}`;
      return `<button class="rail-ring-btn list-row ${w.used >= 100 ? 'is-out' : ''} ${S.railTip && p.id === 'codex' ? 'is-tip' : ''}" data-action="pop-toggle" data-tip="${esc(tip)}" aria-label="${esc(tip)}">
        <svg class="ring" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" class="ring-track"/><circle cx="12" cy="12" r="9" class="ring-fill" stroke-dasharray="${(C * v) / 100} ${C}" transform="rotate(-90 12 12)"/></svg>
        ${logo(p.id, 'logo logo-10 ring-logo')}</button>`;
    }).join('')}</div>`;
  };

  /* ---------------- popover ---------------- */
  function miniBar(S, w, width, withTick = true) {
    const v = shown(w.used, S.unit);
    const tick = withTick && w.resetIn != null ? `<b class="tick" style="left:${paceTick(w, S.unit)}%"></b>` : '';
    return `<span class="mbar" style="width:${width}px"><i style="width:${v}%"></i>${tick}</span>`;
  }

  function popRow(S, p) {
    const planLabel = p.plan ? `<span class="muted"> · ${p.plan}</span>` : '';
    const tile = `<span class="tile">${logo(p.id, 'logo logo-14')}</span>`;
    if (p.status === 'error' || p.status === 'notsetup') {
      return `<div class="prow prow-status">
        ${tile}<span class="prow-name">${p.name}</span>
        <span class="prow-right"><span class="muted">${p.status === 'error' ? icon('triangle-alert', 'ic ic-11') + ' ' : ''}${p.message}</span>
        <button class="badge-btn ${p.status === 'notsetup' ? 'badge-btn-neutral' : ''}" data-action="settings-section" data-v="usage">${p.action}</button></span></div>`;
    }
    if (p.status === 'loading') return `<div class="prow">${tile}<span class="prow-name">${p.name}${planLabel}</span><span class="prow-right muted">Loading usage…</span></div>`;
    const soon = soonestReset(p);
    const out = p.windows.find((w) => w.used >= 100);
    const accounts = p.accounts.length > 1 ? `<span class="muted"> · ${p.accounts.length} accounts</span>` : '';
    let right;
    if (out) right = `<span class="out-text">Limit reached · back at ${dayClock(out.resetIn)}</span>`;
    else if (p.stale) right = `<span class="muted">${icon('triangle-alert', 'ic ic-11')} Refresh failed · ${p.updatedMin}m old</span>`;
    else right = `<span class="muted">Resets in <span class="mono-ui">${dur(soon)}</span></span>`;
    if (S.wmode === 'compact') {
      const h = headline(p);
      const flag = p.windows.find((w) => w.scoped && w.used >= 90 && h !== w);
      return `<button class="prow list-row" data-action="drill" data-id="${p.id}">${tile}<span class="prow-name">${p.name}${planLabel}${accounts}</span>
        <span class="prow-right">${out ? right : `<span class="muted mono-ui">${flag ? flag.short + ' ' + shown(flag.used, S.unit) + '%' : dur(h.resetIn)}</span>`}${miniBar(S, h, 30, false)}<span class="mono-ui val">${shown(h.used, S.unit)}%</span>${icon('chevron-right', 'ic ic-sm faint')}</span></button>`;
    }
    const metrics = p.windows.map((w) => {
      const pc = pace(w);
      const tip = w.scoped ? `Fable weekly limit: ${shown(w.used, S.unit)}% ${unitWord(S.unit)}` : `${w.label}: ${shown(w.used, S.unit)}% ${unitWord(S.unit)} · ${pc.word}`;
      return `<span class="metric" title="${esc(tip)}"><span class="metric-lab">${w.short}</span>${miniBar(S, w, 40)}<span class="mono-ui val">${shown(w.used, S.unit)}%</span><span class="pace pace-${pc.key}" title="${pc.tip}">${icon(pc.icon, 'ic ic-11')}</span></span>`;
    }).join('');
    return `<button class="prow prow-detailed list-row" data-action="drill" data-id="${p.id}">
      <span class="prow-top">${tile}<span class="prow-name">${p.name}${planLabel}${accounts}</span><span class="prow-right">${right}${icon('chevron-right', 'ic ic-sm faint')}</span></span>
      <span class="prow-metrics">${metrics}</span></button>`;
  }

  R.popover = (S, providers) => {
    if (!S.pop) return '';
    const p = S.drill && providers.find((x) => x.id === S.drill);
    const inner = p ? R.drill(S, p) : `
      <div class="pop-head">
        <span class="pop-title">Usage<span class="muted"> · all agents</span></span>
        <button class="icon-btn icon-btn-sm ${S.wstate === 'refreshing' ? 'is-spinning' : ''}" data-action="refresh" title="Refresh usage data">${icon('refresh-cw', 'ic ic-12')}</button>
        <button class="unit-toggle" data-action="unit" title="Show % used or % left">${S.unit === 'left' ? 'Left' : 'Used'} ${icon('arrow-up-down', 'ic ic-11')}</button>
      </div>
      <div class="seg seg-full" role="radiogroup" aria-label="Widget style">
        <button class="${S.wmode === 'detailed' ? 'is-on' : ''}" data-action="wmode" data-v="detailed" title="Full usage with bars, labels, and percentages">Detailed</button>
        <button class="${S.wmode === 'compact' ? 'is-on' : ''}" data-action="wmode" data-v="compact" title="Condensed usage: one summary per provider">Compact</button>
      </div>
      <div class="pop-rows">${S.wstate === 'empty'
        ? `<div class="pop-empty muted">No provider accounts are connected yet.</div>`
        : byTightest(providers).map((x) => popRow(S, x)).join('')}</div>
      <div class="pop-foot">
        <button class="foot-link list-row" data-action="route" data-route="usage">Usage details &amp; history ${icon('chevron-right', 'ic ic-sm')}</button>
        <button class="foot-link list-row" data-action="settings-section" data-v="providers">Manage accounts ${icon('chevron-right', 'ic ic-sm')}</button>
      </div>`;
    return `<div class="pop ${p ? 'is-drill' : ''}" id="usage-popover" role="dialog" aria-label="Usage">${inner}</div>`;
  };

  /* ---------------- provider drill-in ---------------- */
  R.drill = (S, p) => {
    const unit = S.unit;
    const active = p.accounts.find((a) => a.active);
    const email = S.revealEmail ? active.email : active.email.replace(/^(.).*?(@.*)$/, '$1•••$2');
    const wins = p.windows.map((w) => {
      const v = shown(w.used, unit);
      const pc = pace(w);
      const h = health(w.used);
      return `<div class="dwin">
        <div class="dwin-line"><span><b class="dwin-lab">${w.scoped ? 'Fable' : w.kind === 'session' ? '5h' : w.label}</b><span class="muted"> · resets in <span class="mono-ui">${dur(w.resetIn)}</span> · ${dayClock(w.resetIn)}</span></span><span class="mono-ui dwin-val">${v}% ${unitWord(unit)}</span></div>
        <div class="hbar hbar-${h}"><i style="width:${v}%"></i><b class="tick" style="left:${paceTick(w, unit)}%" title="Even pace"></b></div>
        <div class="dwin-pace"><span class="pace pace-${pc.key}">${icon(pc.icon, 'ic ic-11')}</span>${pc.word}<span class="sep">·</span>Even pace: <span class="mono-ui">${evenPaceLeft(w)}%</span> left by now</div>
      </div>`;
    }).join('');
    const credits = p.credits ? `<div class="dblock">
        <div class="dblock-head"><span class="dblock-title">${p.credits.title}</span><span class="mono-ui ${p.credits.enabled ? '' : 'muted'}">${p.id === 'codex' ? '0 available' : 'Off'}</span></div>
        <div class="muted small">${p.credits.note}</div>
        <button class="text-link small">${p.id === 'codex' ? 'Manage usage in ChatGPT' : 'Manage usage credits in Claude'} ${icon('external-link', 'ic ic-11')}</button>
      </div>` : '';
    const stale = p.stale ? `<div class="notice notice-warn">${icon('triangle-alert', 'ic ic-sm')}<span>${p.staleNote} · last good reading <span class="mono-ui">${p.updatedMin}m</span> ago</span></div>` : '';
    const reset = p.resetCredits ? `<div class="dblock dreset">
        <span class="dreset-ic">${icon('ticket', 'ic ic-sm')}</span>
        <span class="dreset-text"><span>${p.resetCredits.count} rate-limit reset${p.resetCredits.count === 1 ? '' : 's'} available</span><span class="muted small">${p.resetCredits.count ? `Next expires in <span class="mono-ui">${dur(p.resetCredits.nextExpiresIn)}</span>` : 'None left on this account'}</span></span>
        <button class="btn btn-sm" data-action="reset-confirm" ${p.resetCredits.count ? '' : 'disabled'}>Reset now</button>
      </div>` : '';
    const acctRows = p.accounts.map((a) => {
      const tight = Math.max(a.session ?? 0, a.weekly ?? 0);
      const v = shown(tight, unit);
      return `<button class="arow list-row" data-action="switch-account" data-id="${p.id}:${a.id}">
        <span class="arow-check">${a.active ? icon('check', 'ic ic-sm') : ''}</span>
        <span class="arow-text"><span>${a.label}<span class="muted"> · ${a.plan}</span></span><span class="muted small">${a.detail} · routing rank <span class="mono-ui">${a.rank}</span></span></span>
        <span class="gauge"><span class="gbar hbar-${health(tight)}"><i style="width:${v}%"></i></span><span class="mono-ui">${v}%</span></span></button>`;
    }).join('');
    const restart = S.switchedFrom && p.id === 'codex' ? `<div class="notice notice-needs">${icon('circle-alert', 'ic ic-sm')}<span>3 Codex conversations are still on <b class="w500">${S.switchedFrom}</b>.</span><button class="btn btn-sm">Restart 3 conversations</button></div>` : '';
    return `
      <div class="pop-head">
        <button class="icon-btn icon-btn-sm" data-action="drill-back" aria-label="Back to all providers">${icon('chevron-left', 'ic ic-sm')}</button>
        <span class="tile">${logo(p.id, 'logo logo-14')}</span>
        <span class="pop-title">${p.name}<span class="muted"> · ${p.planLong}</span></span>
        <span class="muted small ml-auto">Updated <span class="mono-ui">${p.updatedMin}m</span> ago</span>
      </div>
      <div class="dcard">
        <div class="dcard-acct"><button class="email-reveal" data-action="reveal-email" title="Click to reveal email">${active.label} · <span class="mono-ui">${email}</span></button>
          <button class="unit-toggle" data-action="unit">${unit === 'left' ? 'Left' : 'Used'} ${icon('arrow-up-down', 'ic ic-11')}</button></div>
        ${stale}${wins}${credits}
      </div>
      ${reset}
      ${restart}
      <div class="dsection"><div class="dsection-head"><span class="eyebrow">Accounts</span><span class="muted small">${unit === 'left' ? 'Left' : 'Used'}</span></div>${acctRows}</div>
      <div class="pop-foot">
        ${p.accounts.length < 2 ? `<button class="foot-link foot-link-start list-row" data-action="settings-section" data-v="providers">${icon('plus', 'ic ic-sm')}Add another account…</button>` : ''}
        <button class="foot-link list-row" data-action="settings-section" data-v="providers">Manage accounts ${icon('chevron-right', 'ic ic-sm')}</button>
      </div>`;
  };

  R.resetDialog = (S, providers) => {
    if (S.dialog !== 'codex-reset') return '';
    const p = providers.find((x) => x.id === 'codex');
    const a = p.accounts.find((x) => x.active);
    return `<div class="scrim" data-action="dialog-close"></div>
      <div class="modal modal-sm" role="dialog" aria-label="Reset Codex limits?">
        <div class="modal-title">Reset Codex limits?</div>
        <p class="modal-body">This uses one Codex rate-limit reset credit for <b class="w500">${a.label}</b> (<span class="mono-ui">${a.email}</span>) and resets any eligible usage windows immediately. You have <span class="mono-ui">${p.resetCredits.count}</span>; the next one expires in <span class="mono-ui">${dur(p.resetCredits.nextExpiresIn)}</span>.</p>
        <label class="check"><input type="checkbox"> Don't ask again</label>
        <div class="modal-actions"><button class="btn" data-action="dialog-close">Cancel</button><button class="btn btn-primary" data-action="reset-do">Reset now</button></div>
      </div>`;
  };

  window.R = R;
})();
