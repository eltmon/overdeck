/* Main-area pages other than /usage: Project home, a conversation, Settings. */
(function () {
  const { icon, logo, esc, dur, dayClock, shown, unitWord, pace, paceTick, evenPaceLeft, health, money } = window.M;
  const P = {};

  P.overdeckWeek = () => window.M.weekToDate() * window.USAGE_DATA.PROJECTS[0][1];
  P.overdeckToday = () => window.M.todayCost() * window.USAGE_DATA.PROJECTS[0][1];

  function deckTabs(S) {
    return `<div class="deck-tabs">
      <button class="deck-tab ${S.route === 'project' ? 'is-on' : ''}" data-action="route" data-route="project">${icon('house', 'ic ic-sm')}Home</button>
      <button class="deck-tab ${S.route === 'conv' ? 'is-on' : ''}" data-action="route" data-route="conv">${icon('bot', 'ic ic-sm')}AI plan token usage…${S.route === 'conv' ? icon('x', 'ic ic-xs muted') : ''}</button>
      <button class="icon-btn icon-btn-sm">${icon('plus', 'ic ic-sm')}</button>
      <span class="ml-auto muted small">2 tabs ${icon('chevron-down', 'ic ic-xs')}</span>
    </div>`;
  }

  /* ---------------- Project home ---------------- */
  P.project = (S) => {
    const pipeline = [
      ['PAN-6034', 'Home composer: skills in the $ and / menus, scoped to the chosen project', 'opus-5-5', '0 m'],
      ['PAN-6032', 'Home composer: the compact conversation composer, adapted for Home', 'opus-5-5', '1 m'],
      ['PAN-6033', 'Home one-sheet layout for Simple and Advanced, and the Feature registry', 'opus-5-5', '18 m'],
      ['PAN-5986', 'Pending request_secret and link_machine requests should survive a restart', 'opus-5-5', '24 h'],
    ];
    return `${deckTabs(S)}
    <div class="page page-home">
      <div class="home-head">
        <h1 class="display-xl">overdeck</h1><span class="muted home-repo">eltmon/overdeck</span>
        <button class="ml-auto text-btn">${icon('settings', 'ic ic-sm')} Settings</button>
      </div>
      <div class="dot-line mono-ui">~/Projects/overdeck<span class="sep">·</span>main<span class="sep">·</span><span class="t-destructive">v0.93.0 release failed</span><span class="sep">·</span><span class="t-success">CI passing</span><span class="sep">·</span>eltmon<span class="sep">·</span>overdeck-agent[bot]</div>
      <div class="home-actions">
        <span class="btn-split"><button class="btn btn-primary">${icon('message-square', 'ic ic-sm')} New conversation <span class="keycap keycap-on-primary">N</span></button><button class="btn btn-primary btn-caret">${icon('chevron-down', 'ic ic-sm')}</button></span>
        <button class="btn">${icon('file-text', 'ic ic-sm')} Files <span class="keycap">Ctrl Shift E</span></button>
        <button class="btn">${icon('git-branch', 'ic ic-sm')} Changes on main</button>
        <button class="btn">${icon('terminal', 'ic ic-sm')} Terminal</button>
        <button class="btn">Start an issue…</button>
        <button class="btn">More ${icon('chevron-down', 'ic ic-sm')}</button>
      </div>
      <div class="kpis">
        <div class="kpi"><div class="kpi-lab"><span class="dot dot-live"></span>Agents working</div><div class="kpi-val">7</div><div class="kpi-sub">1 planning · 2 building · 1 reviewing</div></div>
        <div class="kpi"><div class="kpi-lab"><span class="dot dot-needs"></span>Needs you</div><div class="kpi-val">2</div><div class="kpi-sub">accept and close epic PAN-5848…</div></div>
        <div class="kpi"><div class="kpi-lab">In review</div><div class="kpi-val">0</div><div class="kpi-sub">—</div></div>
        <div class="kpi"><div class="kpi-lab">Landed this week</div><div class="kpi-val">328</div><div class="kpi-sub">139 via PRs</div></div>
        <button class="kpi kpi-link" data-action="usage-cost" title="Open Usage → Cost (same cost events)">
          <div class="kpi-lab">Spend this week</div><div class="kpi-val money">${money(P.overdeckWeek(), 2)}</div>
          <div class="kpi-sub">today <span class="money">${money(P.overdeckToday(), 2)}</span><span class="sep">·</span><span class="kpi-more">Usage ${icon('chevron-right', 'ic ic-xs')}</span></div></button>
      </div>
      <div class="sec-title"><span class="dot dot-needs"></span>Needs you</div>
      <div class="tbl">
        <div class="tbl-row"><span class="mono-ui muted w90">PAN-5848</span><span class="w90">PAN-5848</span><span class="badge badge-needs">flywheel</span><span class="muted flex-1 trunc">accept and close epic PAN-5848 (Resources page overhaul)</span><button class="btn btn-sm">Open link</button></div>
        <div class="tbl-row"><span class="mono-ui muted w90">PAN-5754</span><span class="w90">PAN-5754</span><span class="badge badge-needs">flywheel</span><span class="muted flex-1 trunc">install socat before PAN-5754 (agent isolation)</span><button class="btn btn-sm">Open</button></div>
      </div>
      <div class="sec-title">Pipeline <span class="muted small">5 issues</span><span class="ml-auto muted small">Open the board</span></div>
      <div class="tbl">
        <div class="tbl-group">Building · 4</div>
        ${pipeline.map(([id, t, m, a]) => `<div class="tbl-row"><span class="mono-ui muted w90">${id}</span><span class="flex-1 trunc">${t}</span><span class="badge badge-live">building</span><span class="mono-ui muted w120">${m}</span><span class="mono-ui muted w40 tr">${a}</span></div>`).join('')}
      </div>
    </div>`;
  };

  /* ---------------- Conversation ---------------- */
  function limitsReadout(S, p) {
    if (!p || p.status !== 'ok' || !S.composerReadout) return '';
    const s = p.windows[0], w = p.windows[1];
    return `<button class="limits-readout list-row ${S.readoutOpen ? 'is-open' : ''}" data-action="readout" title="Claude plan limits for this conversation">
      ${icon('gauge', 'ic ic-sm muted')}<span class="muted">5h</span><span class="mono-ui ${s.used >= 100 ? 'out-text' : ''}">${shown(s.used, S.unit)}%</span><span class="muted">wk</span><span class="mono-ui">${shown(w.used, S.unit)}%</span>
    </button>`;
  }
  function readoutPanel(S, p) {
    if (!S.readoutOpen || !p) return '';
    const row = (w) => {
      const v = shown(w.used, S.unit); const pc = pace(w);
      return `<button class="lrow list-row" data-action="route" data-route="usage" title="${esc(`${w.label}: ${v}% ${unitWord(S.unit)} · ${pc.word} · Resets in ${dur(w.resetIn)} · ${dayClock(w.resetIn)} · Open usage`)}">
        <span class="lrow-lab">${w.label}</span><span class="hair hbar-${health(w.used)}"><i style="width:${v}%"></i><b class="tick" style="left:${paceTick(w, S.unit)}%"></b></span><span class="mono-ui lrow-val">${v}%</span></button>`;
    };
    return `<div class="readout-panel" role="dialog" aria-label="Usage limits">
      <div class="rp-head"><span class="w500">Usage limits</span><span class="muted"> · Claude · ${p.plan}</span></div>
      ${p.windows.map(row).join('')}
      <div class="lrow lrow-ctx"><span class="lrow-lab">Context</span><span class="hair hbar-ok"><i style="width:31%"></i><b class="tick" style="left:67%"></b></span><span class="mono-ui lrow-val">123k / 400k</span></div>
      <div class="rp-foot muted small">${pace(p.windows[0]).word} on the 5h window · resets ${dayClock(p.windows[0].resetIn)} · click a row to open Usage</div>
    </div>`;
  }

  P.conv = (S, providers) => {
    const p = providers.find((x) => x.id === 'claude');
    const s = p && p.windows ? p.windows[0] : null;
    let banner = '';
    if (S.convBanner === 'fallback') {
      const fable = p.windows.find((w) => w.scoped);
      banner = `<div class="cbanner">
        ${icon('info', 'ic ic-sm muted')}<div class="cb-text"><div class="w500">Using Sonnet 5</div><div class="muted">Claude is out of usage for Fable 5 (Weekly · Fable) · resets ${dayClock(fable.resetIn)}</div></div>
        <button class="btn btn-sm">Use Fable 5</button><button class="icon-btn icon-btn-sm" data-action="conv-banner" data-v="none" aria-label="Dismiss">${icon('x', 'ic ic-sm')}</button></div>`;
    }
    if (S.convBanner === 'slash') {
      banner = `<div class="cbanner cbanner-col">
        <div class="cb-row">${icon('gauge', 'ic ic-sm muted')}<div class="cb-text"><div class="w500">Usage limits <span class="keycap">/usage-limits</span></div><div class="muted">Claude · <button class="email-reveal" data-action="reveal-email">${S.revealEmail ? 'dev@overdeck.local' : 'd•••@overdeck.local'}</button> · ${p.planLong}</div></div><button class="icon-btn icon-btn-sm ml-auto" data-action="conv-banner" data-v="none" aria-label="Dismiss usage limits">${icon('x', 'ic ic-sm')}</button></div>
        ${p.windows.map((w) => { const v = shown(w.used, S.unit); const pc = pace(w); return `<div class="ul-row"><span class="ul-lab">${w.label}</span><span class="mono-ui ul-val">${v}% ${unitWord(S.unit)}</span><span class="hbar hbar-${health(w.used)} ul-bar"><i style="width:${v}%"></i><b class="tick" style="left:${paceTick(w, S.unit)}%"></b></span><span class="ul-meta muted"><span class="pace pace-${pc.key}" title="${pc.tip}">${icon(pc.icon, 'ic ic-11')}</span>resets in <span class="mono-ui">${dur(w.resetIn)}</span></span></div>`; }).join('')}
        <div class="cb-foot"><button class="text-link small" data-action="route" data-route="usage">Open Usage</button><span class="sep">·</span><button class="text-link small">Manage usage credits in Claude ${icon('external-link', 'ic ic-11')}</button></div>
      </div>`;
    }
    const limitCard = S.convBanner === 'limit' ? `
      <div class="msg-row"><div class="limit-card">
        <div class="lc-head">${icon('gauge', 'ic ic-sm')}<span>Usage limit reached</span></div>
        <div class="lc-body">Claude ${p.plan} · 5-hour limit · Resets at <span class="mono-ui">${dayClock(s.resetIn)}</span> <span class="muted">(in <span class="mono-ui">${dur(s.resetIn)}</span>)</span></div>
        <div class="lc-actions"><button class="btn btn-sm">Resume at reset</button><button class="btn btn-sm">Switch model ${icon('chevron-down', 'ic ic-xs')}</button><button class="btn btn-sm">Send when limits reset</button></div>
        <div class="lc-status muted small">${icon('clock', 'ic ic-11')} Auto-continue is on · Overdeck will continue this conversation at <span class="mono-ui">${dayClock(s.resetIn)}</span> · <button class="text-link small">Cancel</button></div>
      </div></div>` : '';
    return `${deckTabs(S)}
    <div class="conv">
      <div class="conv-head">
        <div class="conv-title-row"><span class="w500">AI plan token usage tracking widget</span>${icon('square-pen', 'ic ic-xs muted')}
          <span class="ml-auto seg seg-sm"><button class="is-on">Conversation</button><button>Terminal</button></span><button class="btn btn-sm">Changes</button><button class="btn btn-sm">Files</button></div>
        <div class="dot-line mono-ui"><span class="dot dot-live"></span> active<span class="sep">·</span>~/Projects/overdeck<span class="sep">·</span>main<span class="sep">·</span><span class="money">$18.40</span></div>
      </div>
      <div class="conv-body">
        <div class="msg-row msg-row-user"><div class="msg-user">Can you build an interactive mockup for plan usage tracking? It has to look like the real dashboard.</div></div>
        <div class="msg-ai">${icon('bot', 'ic ic-sm muted')}<div>I read the three research reports and the shell code. The widget sits directly above the footer icon row, so it shows on every route. I'll build the popover, the drill-in and the Usage page next.</div></div>
        ${limitCard}
      </div>
      <div class="composer-wrap">
        ${banner}
        <div class="composer">
          <div class="composer-input muted">Ask anything. @ files, $ skills, / commands</div>
          <div class="composer-bar">
            <button class="icon-btn icon-btn-round">${icon('plus', 'ic ic-sm')}</button>
            <span class="cmp-model">${logo('claude', 'logo logo-12')}${S.convBanner === 'fallback' ? 'Claude Sonnet 5' : 'Claude Opus 5.5 (1M context)'} ${icon('chevron-down', 'ic ic-xs')}</span>
            <span class="cmp-opt">Thinking: high ${icon('chevron-down', 'ic ic-xs')}</span>
            <span class="cmp-opt">Send: normally ${icon('chevron-down', 'ic ic-xs')}</span>
            <span class="ml-auto cmp-right">
              ${limitsReadout(S, p)}
              <span class="ctx-ring" title="Context 123k of 400k tokens · 31% used"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9.75" class="ring-track" stroke-width="3"/><circle cx="12" cy="12" r="9.75" class="ring-fill" stroke-width="3" stroke-dasharray="${2 * Math.PI * 9.75 * 0.31} 100" transform="rotate(-90 12 12)"/></svg><span class="ctx-pct mono-ui">31</span></span>
              <button class="icon-btn icon-btn-round">${icon('mic', 'ic ic-sm')}</button>
              <button class="send-btn">${icon('send', 'ic ic-sm')}</button>
            </span>
          </div>
          ${readoutPanel(S, p)}
        </div>
      </div>
    </div>`;
  };

  /* ---------------- Settings ---------------- */
  const SETTINGS_NAV = [['routing', 'Model Routing', 'sliders-horizontal'], ['providers', 'Providers', 'key-round'], ['usage', 'Usage', 'gauge'], ['permissions', 'Permissions', 'shield'], ['agents', 'Coding Agents', 'terminal'], ['cloister', 'Cloister', 'heart-pulse'], ['anywhere', 'Anywhere', 'cloud'], ['conversations', 'Conversations', 'message-square'], ['bg', 'Background AI', 'sparkles']];
  const sw = (on, action, v) => `<button class="switch ${on ? 'switch-track-on' : ''}" role="switch" aria-checked="${on}" data-action="${action}" ${v ? `data-v="${v}"` : ''}><i></i></button>`;
  const setRow = (title, desc, control) => `<div class="set-row"><div class="set-text"><div class="set-title">${title}</div>${desc ? `<div class="set-desc">${desc}</div>` : ''}</div><div class="set-ctl">${control}</div></div>`;

  P.settings = (S, providers) => {
    const sec = S.settingsSection;
    const navHtml = SETTINGS_NAV.map(([id, label, ic]) => `<button class="set-nav ${sec === id ? 'is-on' : ''}" data-action="settings-section" data-v="${id}">${icon(ic, 'ic ic-sm')}${label}${id === 'usage' ? '<span class="new-mark">new</span>' : ''}</button>`).join('');
    let body;
    if (sec === 'providers') body = P.settingsProviders(S, providers);
    else body = P.settingsUsage(S, providers);
    return `<div class="page page-settings">
      <div class="set-top"><h2 class="set-h">Settings</h2><span class="ml-auto small">Changes save automatically</span></div>
      <div class="set-grid"><nav class="set-navcol">${navHtml}</nav><div class="set-body">${body}</div></div>
    </div>`;
  };

  P.settingsUsage = (S, providers) => {
    const all = window.USAGE_DATA.baseProviders();
    const provRows = all.map((p) => `<label class="check-row"><input type="checkbox" ${S.widgetProviders[p.id] !== false && p.status !== 'notsetup' ? 'checked' : ''} ${p.status === 'notsetup' ? 'disabled' : ''} data-action="widget-provider" data-v="${p.id}">${logo(p.id, 'logo logo-14')}<span>${p.name}</span><span class="muted small ml-auto">${p.status === 'ok' ? (p.planLong || '') + ' · ' + p.source : p.message}</span></label>`).join('');
    const access = [['Claude Code', 'Session history and sign-in', 'allow'], ['Codex', 'Session history and sign-in (through CLIProxy)', 'allow'], ['Kimi Code', 'Session history', 'allow'], ['Grok Build', 'Session history and sign-in', 'allow'], ['Pi', 'Session history', 'ask'], ['OpenCode', 'Usage database and Go key', 'deny']];
    return `
      <h3 class="set-sec-title">Usage</h3>
      <p class="set-lead">Plan limits and API-price spend for every agent. The sidebar widget, the Usage page and the conversation readout all read these settings.</p>
      <div class="set-card">
        <div class="set-card-title">Display</div>
        ${setRow('Show percentages as', 'Color always follows the used amount, whichever you pick.', `<span class="seg seg-sm"><button class="${S.unit === 'used' ? 'is-on' : ''}" data-action="unit-set" data-v="used">Used</button><button class="${S.unit === 'left' ? 'is-on' : ''}" data-action="unit-set" data-v="left">Remaining</button></span>`)}
        ${setRow('Sidebar widget', 'Compact shows one headline per provider. Detailed shows every window with its reset time.', `<span class="seg seg-sm"><button class="${S.wmode === 'compact' ? 'is-on' : ''}" data-action="wmode" data-v="compact">Compact</button><button class="${S.wmode === 'detailed' ? 'is-on' : ''}" data-action="wmode" data-v="detailed">Detailed</button></span>`)}
        <div class="set-row set-row-col"><div class="set-text"><div class="set-title">Providers in the widget</div><div class="set-desc">Not-set-up providers stay in the Usage popover only.</div></div><div class="check-list">${provRows}</div></div>
        ${setRow('Limits readout in the composer', 'A small 5h · weekly readout next to the context meter for the conversation\'s provider.', sw(S.composerReadout, 'toggle', 'composerReadout'))}
      </div>
      <div class="set-card" id="set-reading">
        <div class="set-card-title">Reading usage</div>
        ${setRow('Claude usage polling', 'Uses your Claude Code sign-in to check usage, the Fable window and credits. Turn off to use live terminal readings only.', sw(S.claudePolling, 'toggle', 'claudePolling'))}
        ${setRow('Refresh interval', 'Polling pauses while the dashboard is hidden. A failed check retries after 30 s.', `<span class="seg seg-sm">${[['1', 'Performance · 1 min'], ['5', 'Balanced · 5 min'], ['15', 'Battery saver · 15 min']].map(([v, l]) => `<button class="${S.interval === v ? 'is-on' : ''}" data-action="interval" data-v="${v}">${l}</button>`).join('')}</span>`)}
        <div class="set-row set-row-col"><div class="set-text"><div class="set-title">Usage access per agent</div><div class="set-desc">Overdeck reads these from each agent, system-wide. Pick which agents to allow.</div></div>
          <div class="access-list">${access.map(([n, what, st]) => `<div class="access-row"><span>${n}</span><span class="muted small">${what}</span><span class="seg seg-xs ml-auto"><button class="${st === 'allow' ? 'is-on' : ''}">Allow</button><button class="${st === 'deny' ? 'is-on' : ''}">Don't allow</button></span></div>`).join('')}</div></div>
        <div class="set-row set-row-col"><div class="set-text"><div class="set-title">Usage-limit sources</div><div class="set-desc">A CLIProxy hub reports the quota of every Codex, Claude and Grok account it pools. An HTTP source returns quota JSON.</div></div>
          <div class="src-list">
            <div class="src-row">${icon('cable', 'ic ic-sm muted')}<span>Local CLIProxy</span><span class="mono-ui muted small">http://127.0.0.1:8317</span><span class="muted small">CLI Proxy · 3 accounts</span><button class="text-link small ml-auto">Remove</button></div>
            <div class="src-actions"><button class="btn btn-sm" data-action="dialog" data-v="add-hub">${icon('plus', 'ic ic-sm')} Add hub</button><button class="btn btn-sm" data-action="dialog" data-v="add-http">${icon('plus', 'ic ic-sm')} Add HTTP source</button></div>
          </div></div>
      </div>
      <div class="set-card" id="set-limits">
        <div class="set-card-title">When a limit is near or reached</div>
        ${setRow('Near-limit warning', 'Detail bars turn amber at this share used and red at 90%.', `<span class="num-field mono-ui">80</span><span class="muted">% used</span>`)}
        ${setRow('Notify me near a limit', 'One desktop notification per window when it crosses the warning threshold.', sw(S.notifyNear, 'toggle', 'notifyNear'))}
        ${setRow('Continue after a limit resets', 'At the reset, Overdeck sends "Continue where you left off." to every conversation and agent that stopped on the limit.', sw(S.autoContinue, 'toggle', 'autoContinue'))}
        ${setRow('Fallback model', 'Used for new conversations when the default model\'s plan is out of usage.', `<span class="select">${logo('claude', 'logo logo-12')} Claude Sonnet 5 ${icon('chevron-down', 'ic ic-xs')}</span>`)}
      </div>`;
  };

  P.settingsProviders = (S, providers) => {
    const rows = providers.filter((p) => p.accounts).flatMap((p) => p.accounts.map((a) => `<div class="acct-row">${logo(p.id, 'logo logo-14')}<span class="w500">${a.label}</span><span class="mono-ui muted small">${a.email}</span><span class="muted small">${a.plan}</span><span class="muted small">${a.session != null ? `5h <span class="mono-ui">${shown(a.session, S.unit)}%</span> · ` : ''}weekly <span class="mono-ui">${shown(a.weekly, S.unit)}%</span></span><span class="muted small ml-auto">rank <span class="mono-ui">${a.rank}</span>${a.active ? ' · active' : ''}</span></div>`)).join('');
    return `<h3 class="set-sec-title">Providers</h3><p class="set-lead">Existing section. "Manage accounts" from the usage popover lands here, on the account list (today's CLIProxy accounts panel, now covering native sign-ins too).</p>
      <div class="set-card"><div class="set-card-title">Accounts</div>${rows}
      <div class="src-actions"><button class="btn btn-sm">${icon('plus', 'ic ic-sm')} Add account</button><button class="btn btn-sm">${icon('refresh-cw', 'ic ic-sm')} Refresh</button></div></div>`;
  };

  P.addHubDialog = (S) => {
    if (S.dialog === 'add-http') return `<div class="scrim" data-action="dialog-close"></div>
      <div class="modal" role="dialog" aria-label="Add an HTTP quota source">
        <div class="modal-title">Add an HTTP quota source</div>
        <p class="modal-body">Overdeck polls the URL and reads quota JSON (<span class="mono-ui">version: 1</span>, accounts with windows).</p>
        <label class="field"><span>Endpoint URL</span><input class="input mono-ui" placeholder="https://quota.example.dev/v1/limits"></label>
        <label class="field"><span>Bearer token <span class="muted">(optional)</span></span><input class="input mono-ui" type="password"></label>
        <label class="field"><span>Label <span class="muted">(optional)</span></span><input class="input" placeholder="Team quota"></label>
        <div class="modal-actions"><button class="btn" data-action="dialog-close">Cancel</button><button class="btn btn-primary" data-action="dialog-close">Add source</button></div>
      </div>`;
    if (S.dialog !== 'add-hub') return '';
    return `<div class="scrim" data-action="dialog-close"></div>
      <div class="modal" role="dialog" aria-label="Add a CLIProxy hub">
        <div class="modal-title">Add a CLIProxy hub</div>
        <p class="modal-body">Show the quota of every Codex, Claude, and Grok account the hub pools.</p>
        <label class="field"><span>Hub URL</span><input class="input mono-ui" placeholder="https://hub.example.ts.net:8318"></label>
        <label class="field"><span>Management key</span><input class="input mono-ui" type="password" value="xxxxxxxxxxxx"></label>
        <label class="field"><span>Label <span class="muted">(optional)</span></span><input class="input" placeholder="Home hub"></label>
        <div class="modal-actions"><button class="btn" data-action="dialog-close">Cancel</button><button class="btn btn-primary" data-action="dialog-close">Add hub</button></div>
      </div>`;
  };

  window.P = P;
})();
