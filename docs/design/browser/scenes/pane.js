// The browser pane chrome (PRD §6 rows 5–12 and 50, §5 D-9): the pane beside
// the conversation with its owner-scope header, tab strip (tabs=inpane) or one
// Stage pane per tab (tabs=stage), toolbar, omnibox, control strip and the
// new-tab page, plus the omnibox, ⋯ menu, device toolbar, find bar, history
// and downloads states.
//
// Mock.pane.render(root, opts) draws the dashboard frame on its browser stage
// and the pane inside it, and returns handles for other scenes:
//   opts.tab      'orders' (default) | 'checkout' | 'signin' | 'newtab'
//   opts.body     'page' (default: the tab's sample page) | 'newtab' | 'empty'
//   opts.url      omnibox URL override (error pages)
//   opts.design   true: Design Mode on (data-design="on" on the viewport, the
//                 page's links go inert, the toolbar button reads pressed)
//   opts.control  'you' (default) | 'agent': the agent strip sits under the
//                 toolbar, uses --info and offers Take control
//   opts.menuOpen / opts.omniFocused / opts.device {w, h, preset}
//   opts.title    title override for the active tab (error pages)
//   opts.bare     true: header and viewport only, no tabs, toolbar or strip
//                 (the engine-missing state has no browser to show)
// Returns { frame, pane, header, tabstrip, toolbar, omnibox, menuButton,
//   stage, viewport, page, overlay, strip }. `overlay` is an absolutely
//   positioned layer over the viewport for prompts, outlines and pins; its
//   children get pointer events, the layer itself does not.
(function () {
  'use strict';

  var ui = Mock.ui;
  var esc = ui.esc;
  var icon = ui.icon;

  var CSS = [
    '.browser-pane { flex: 1 1 auto; min-height: 0; min-width: 0; display: flex; flex-direction: column; overflow: hidden; background: var(--card); }',
    '.browser-head { display: flex; align-items: center; gap: 8px; height: 32px; padding: 0 8px 0 12px; border-bottom: 1px solid var(--border); font-size: 12px; color: var(--muted-foreground); }',
    '.browser-head-title { color: var(--foreground); font-weight: 500; }',
    '.browser-head-scope { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.browser-head .btn-icon { margin-left: auto; width: 24px; height: 24px; }',

    /* Tab strip (tabs=inpane) */
    '.browser-tabstrip { display: flex; align-items: flex-end; gap: 2px; height: 36px; padding: 4px 8px 0; background: var(--muted); border-bottom: 1px solid var(--border); overflow: hidden; }',
    '.browser-tab { position: relative; display: flex; align-items: center; gap: 7px; min-width: 0; flex: 0 1 200px; height: 32px; padding: 0 6px 0 10px; border: 1px solid transparent; border-bottom: 0; border-radius: 7px 7px 0 0; color: var(--muted-foreground); font-size: 12.5px; text-decoration: none; }',
    '.browser-tab:hover { background: color-mix(in srgb, var(--card) 60%, transparent); color: var(--foreground); }',
    '.browser-tab.is-active { top: 1px; background: var(--card); border-color: var(--border); color: var(--foreground); }',
    '.browser-tab-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.browser-tab-close { display: inline-flex; flex: 0 0 auto; width: 18px; height: 18px; align-items: center; justify-content: center; border: 0; border-radius: 4px; background: transparent; color: var(--muted-foreground); cursor: pointer; }',
    '.browser-tab-close:hover { background: var(--accent); color: var(--foreground); }',
    '.browser-tab-agent { display: inline-flex; color: var(--state-live-foreground); }',
    '.browser-tab-new { display: inline-flex; align-items: center; justify-content: center; flex: 0 0 28px; height: 28px; margin-bottom: 2px; border-radius: var(--radius-md); color: var(--muted-foreground); }',
    '.browser-tab-new:hover { background: var(--accent); color: var(--foreground); }',
    '.favicon { display: inline-flex; flex: 0 0 14px; width: 14px; height: 14px; align-items: center; justify-content: center; border-radius: 3px; background: var(--site-brand); color: var(--site-brand-ink); font-family: var(--site-font); font-size: 9.5px; line-height: 1; }',
    '.favicon-globe { background: transparent; color: var(--muted-foreground); }',
    '.spinner { display: inline-block; flex: 0 0 12px; width: 12px; height: 12px; border: 1.5px solid color-mix(in srgb, var(--foreground) 20%, transparent); border-top-color: var(--muted-foreground); border-radius: 50%; animation: pane-spin 0.9s linear infinite; }',
    '@keyframes pane-spin { to { transform: rotate(360deg); } }',
    '.tab-menu { min-width: 220px; }',

    /* Toolbar */
    '.browser-toolbar { position: relative; display: flex; align-items: center; gap: 2px; height: 40px; padding: 0 6px; border-bottom: 1px solid var(--border); background: var(--card); }',
    '.browser-toolbar .btn-icon { flex: 0 0 auto; }',
    '.browser-toolbar .btn-icon[aria-pressed="true"] { background: var(--accent); color: var(--foreground); }',
    '.omnibox { flex: 1 1 auto; min-width: 0; display: flex; align-items: center; gap: 4px; height: 28px; margin: 0 4px; padding: 0 3px 0 0; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--background); }',
    '.omnibox.is-focused { border-color: var(--ring); box-shadow: 0 0 0 1px var(--ring); }',
    '.omnibox-field { flex: 1 1 auto; min-width: 0; display: flex; align-items: center; gap: 6px; height: 100%; padding: 0 8px; color: var(--foreground); text-decoration: none; overflow: hidden; white-space: nowrap; }',
    '.omnibox-field .icon { color: var(--muted-foreground); }',
    '.omnibox-host { font-family: var(--font-mono); font-size: 12px; color: var(--foreground); }',
    '.omnibox-url { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.omnibox-path { font-family: var(--font-mono); font-size: 12px; color: var(--muted-foreground); overflow: hidden; text-overflow: ellipsis; }',
    '.omnibox-query { font-size: 13px; color: var(--foreground); }',
    '.omnibox-caret { display: inline-block; width: 1px; height: 15px; margin-left: -4px; background: var(--foreground); }',
    '.profile-chip { display: inline-flex; flex: 0 0 auto; align-items: center; gap: 4px; height: 22px; padding: 0 7px; border: 1px solid var(--border); border-radius: var(--radius-sm); color: var(--body-foreground); font-size: 11.5px; font-weight: 500; text-decoration: none; }',
    '.profile-chip:hover, .profile-chip[aria-expanded="true"] { background: var(--accent); color: var(--foreground); }',
    '.toolbar-text-btn { display: inline-flex; flex: 0 0 auto; align-items: center; gap: 5px; height: 28px; padding: 0 8px; border: 0; border-radius: var(--radius-md); background: transparent; color: var(--body-foreground); font-size: 12px; text-decoration: none; cursor: pointer; white-space: nowrap; }',
    '.toolbar-text-btn:hover, .toolbar-text-btn[aria-pressed="true"] { background: var(--accent); color: var(--foreground); }',
    '.toolbar-sep { flex: 0 0 1px; height: 18px; margin: 0 3px; background: var(--border); }',

    /* Agent strip (control=agent) and status strip */
    '.browser-agent-strip { display: flex; align-items: center; gap: 8px; padding: 6px 10px; border-bottom: 1px solid color-mix(in srgb, var(--info) 32%, transparent); background: color-mix(in srgb, var(--info) 8%, transparent); font-size: 12.5px; color: var(--foreground); }',
    '.browser-agent-strip > .icon { color: var(--info); }',
    '.browser-agent-strip .btn { margin-left: auto; }',
    '.browser-strip { display: flex; align-items: center; gap: 8px; height: 26px; padding: 0 10px; border-top: 1px solid var(--border); font-size: 11.5px; color: var(--muted-foreground); }',
    '.browser-strip .icon { color: var(--muted-foreground); }',
    '.browser-strip-right { margin-left: auto; }',

    /* Viewport */
    '.browser-stage { position: relative; flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }',
    '.browser-viewport { position: relative; flex: 1 1 auto; min-height: 0; overflow: auto; background: var(--background); }',
    '.browser-viewport.is-locked { cursor: not-allowed; }',
    '.browser-viewport.is-locked > .site { pointer-events: none; }',
    '.browser-overlay { position: absolute; inset: 0; z-index: 5; pointer-events: none; }',
    /* Zero specificity, so a scene's own pointer-events rule wins whatever order the styles load in. */
    ':where(.browser-overlay > *) { pointer-events: auto; }',
    '.browser-device { display: flex; justify-content: center; align-items: flex-start; padding: 20px; background: color-mix(in srgb, var(--muted) 70%, var(--background)); }',
    '.browser-device-frame { flex: 0 0 auto; overflow: auto; border: 1px solid var(--border-overlay); border-radius: 6px; background: var(--site-bg); box-shadow: var(--shadow-md); }',

    /* New-tab page */
    '.newtab { max-width: 760px; margin: 0 auto; padding: 36px 28px 40px; display: flex; flex-direction: column; gap: 22px; }',
    '.newtab-search { display: flex; align-items: center; gap: 10px; height: 40px; padding: 0 14px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--card); color: var(--muted-foreground); font-size: 13.5px; text-decoration: none; }',
    '.newtab-section-head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 8px; }',
    '.newtab-section-head .eyebrow { flex: 0 0 auto; }',
    '.newtab-section-head .muted { font-size: 12px; }',
    '.server-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 8px; }',
    '.server-card { display: flex; flex-direction: column; gap: 2px; padding: 10px 12px; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--card); color: var(--foreground); text-decoration: none; }',
    '.server-card:hover { background: color-mix(in srgb, var(--muted) 60%, var(--card)); }',
    '.server-card-top { display: flex; align-items: center; gap: 6px; font-weight: 500; }',
    '.server-card-top .icon { color: var(--muted-foreground); }',
    '.server-card-port { font-family: var(--font-mono); font-size: 12px; color: var(--muted-foreground); font-weight: 400; }',
    '.server-card-url { font-family: var(--font-mono); font-size: 11.5px; color: var(--muted-foreground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.server-card-state { font-size: 12px; color: var(--muted-foreground); }',
    '.server-card.is-stopped .server-card-top { color: var(--muted-foreground); }',
    '.newtab-hint { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border: 1px dashed var(--border-overlay); border-radius: var(--radius-md); color: var(--body-foreground); font-size: 12.5px; text-decoration: none; }',
    '.newtab-hint .icon { color: var(--muted-foreground); }',
    '.newtab-hint-cta { margin-left: auto; color: var(--primary-ink); }',
    '.newtab-engine { font-family: var(--font-mono); font-size: 11.5px; color: var(--muted-foreground); }',

    /* Omnibox suggestions */
    '.omni-pop { top: 36px; left: 0; right: 0; padding: 4px; }',
    '.omni-row { display: flex; align-items: center; gap: 10px; min-height: 32px; padding: 4px 8px; border-radius: var(--radius-sm); color: var(--foreground); font-size: 12.5px; text-decoration: none; }',
    '.omni-row:hover, .omni-row.is-active { background: var(--accent); }',
    '.omni-row .icon { color: var(--muted-foreground); }',
    '.omni-title { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.omni-url { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--font-mono); font-size: 11.5px; color: var(--muted-foreground); }',
    '.omni-hint { flex: 0 0 auto; font-size: 11.5px; color: var(--muted-foreground); }',

    /* ⋯ menu */
    '.pane-menu { top: 36px; right: 6px; width: 290px; }',
    '.menu-row { display: flex; align-items: center; gap: 8px; min-height: 32px; padding: 4px 8px; font-size: 12.5px; }',
    '.menu-row .icon { color: var(--muted-foreground); }',
    '.menu-row-label { flex: 1 1 auto; }',
    '.zoom-ctl { display: inline-flex; align-items: center; border: 1px solid var(--border); border-radius: var(--radius-md); }',
    '.zoom-ctl button { width: 26px; height: 24px; border: 0; background: transparent; color: var(--body-foreground); cursor: pointer; }',
    '.zoom-ctl button:hover { background: var(--accent); }',
    '.zoom-ctl span { min-width: 44px; text-align: center; font-family: var(--font-mono); font-size: 11.5px; border-left: 1px solid var(--border); border-right: 1px solid var(--border); line-height: 24px; }',
    '.menu-item-note { margin-left: auto; font-size: 11px; color: var(--muted-foreground); }',

    /* Device toolbar */
    '.device-bar { position: relative; display: flex; align-items: center; gap: 8px; height: 36px; padding: 0 10px; border-bottom: 1px solid var(--border); background: var(--card); font-size: 12px; }',
    '.device-bar .input { width: 60px; height: 26px; text-align: center; font-family: var(--font-mono); font-size: 12px; }',
    '.device-preset { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 8px; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--background); color: var(--foreground); font-size: 12px; text-decoration: none; }',
    '.device-bar .btn-icon:last-child { margin-left: auto; }',
    '.device-menu { top: 34px; left: 10px; width: 250px; }',
    '.device-size { margin-left: auto; font-family: var(--font-mono); font-size: 11px; color: var(--muted-foreground); }',

    /* Find bar */
    '.find-bar { position: absolute; top: 8px; right: 12px; z-index: 6; display: flex; align-items: center; gap: 4px; padding: 4px 4px 4px 8px; border: 1px solid var(--border-overlay); border-radius: var(--radius-md); background: var(--surface-overlay); box-shadow: var(--shadow-floating); }',
    '.find-input { display: flex; align-items: center; width: 160px; height: 26px; padding: 0 6px; border: 1px solid var(--ring); border-radius: var(--radius-sm); background: var(--background); font-size: 12.5px; }',
    '.find-count { min-width: 52px; padding: 0 6px; font-size: 12px; color: var(--muted-foreground); font-variant-numeric: tabular-nums; }',
    'mark.find-hit { background: color-mix(in srgb, var(--warning) 35%, transparent); color: inherit; border-radius: 2px; }',
    'mark.find-hit.is-current { background: color-mix(in srgb, var(--warning) 75%, transparent); }',

    /* History sheet */
    '.history-sheet { position: absolute; inset: 12px; z-index: 6; display: flex; flex-direction: column; border: 1px solid var(--border-overlay); border-radius: var(--radius); background: var(--surface-overlay); box-shadow: var(--shadow-overlay); }',
    '.history-head { display: flex; align-items: center; gap: 8px; padding: 12px 14px 8px; }',
    '.history-head h2 { font-size: 15px; font-weight: 600; }',
    '.history-head .btn-icon { margin-left: auto; }',
    '.history-search { margin: 0 14px 8px; display: flex; align-items: center; gap: 8px; height: 30px; padding: 0 10px; border: 1px solid var(--input); border-radius: var(--radius-md); background: var(--background); color: var(--muted-foreground); }',
    '.history-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 0 14px 8px; }',
    '.history-list .eyebrow { padding: 10px 0 4px; }',
    '.history-row { display: flex; align-items: center; gap: 10px; min-height: 32px; padding: 3px 6px; border-radius: var(--radius-sm); color: var(--foreground); text-decoration: none; font-size: 12.5px; }',
    '.history-row:hover { background: var(--accent); }',
    '.history-time { flex: 0 0 40px; font-family: var(--font-mono); font-size: 11.5px; color: var(--muted-foreground); }',
    '.history-title { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.history-url { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--font-mono); font-size: 11.5px; color: var(--muted-foreground); }',
    '.history-foot { display: flex; justify-content: space-between; align-items: center; padding: 10px 14px; border-top: 1px solid var(--border); font-size: 12px; color: var(--muted-foreground); }',

    /* Downloads shelf */
    '.downloads-shelf { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-top: 1px solid var(--border); background: var(--card); }',
    '.download-item { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 6px 8px; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--background); font-size: 12px; }',
    '.download-item .icon { color: var(--muted-foreground); }',
    '.download-name { font-family: var(--font-mono); font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.download-meta { color: var(--muted-foreground); font-size: 11.5px; white-space: nowrap; }',
    '.downloads-shelf > .btn-icon { margin-left: auto; }',
  ].join('\n');

  var TAB_GO = { orders: 'pane.page', checkout: 'pane.agent-control', signin: 'pane.signin' };

  function fx() {
    return Mock.fixtures();
  }

  function narrow() {
    return Mock.state.width === 'narrow';
  }

  function tabsFor(active, title) {
    var tabs = fx().tabs.map(function (t) {
      return Object.assign({}, t, { active: t.id === active, loading: t.loading && t.id !== active });
    });
    if (active === 'newtab') tabs.push({ id: 'newtab', title: 'New tab', page: null, url: '', active: true, driver: 'human' });
    if (title) {
      tabs.forEach(function (t) {
        if (t.active) t.title = title;
      });
    }
    return tabs;
  }

  function favicon(t) {
    return t.page ? '<span class="favicon" aria-hidden="true">A</span>' : '<span class="favicon favicon-globe" aria-hidden="true">' + icon('globe', 13) + '</span>';
  }

  function tabStripHtml(tabs) {
    return (
      '<div class="browser-tabstrip" role="tablist" aria-label="Browser tabs">' +
        tabs
          .map(function (t) {
            var go = t.active ? (t.id === 'newtab' ? 'pane.newtab' : TAB_GO[t.id]) : TAB_GO[t.id] || 'pane.newtab';
            var lead = t.loading ? '<span class="spinner" role="img" aria-label="Loading"></span>' : favicon(t);
            var agent = t.driver === 'agent' ? '<span class="browser-tab-agent" title="Driven by ' + esc(t.agent) + '">' + icon('bot', 13) + '</span>' : '';
            return (
              '<a href="#" class="browser-tab' + (t.active ? ' is-active' : '') + '" role="tab" aria-selected="' + (t.active ? 'true' : 'false') + '" data-go="' + go + '" data-tab="' + t.id + '" title="' + esc(t.title) + ' · right-click for tab actions">' +
                lead + '<span class="browser-tab-title">' + esc(t.title) + '</span>' + agent +
                '<button type="button" class="browser-tab-close" aria-label="Close tab ' + esc(t.title) + ' (' + esc(ui.keys('closeTab')) + ')" data-toast="Mockup: closes the tab">' + icon('x', 12) + '</button>' +
              '</a>'
            );
          })
          .join('') +
        '<a href="#" class="browser-tab-new" data-go="pane.newtab" aria-label="New tab" title="New tab (' + esc(ui.keys('newTab')) + ')">' + icon('plus', 14) + '</a>' +
      '</div>'
    );
  }

  function splitUrl(url) {
    var m = /^(https?:\/\/)?([^/?#]+)(.*)$/.exec(url || '');
    return m ? { host: m[2], path: m[3] || '/' } : { host: url, path: '' };
  }

  function toolbarHtml(opts, tab) {
    var url = opts.url || (tab && tab.url) || '';
    var parts = splitUrl(url);
    var field;
    if (opts.omniFocused) {
      field = '<a href="#" class="omnibox-field" data-go="pane.page" title="Address bar (' + esc(ui.keys('focusAddress')) + ')">' + icon('search', 13) + '<span class="omnibox-query">' + esc(fx().omnibox.query) + '</span><span class="omnibox-caret" aria-hidden="true"></span></a>';
    } else if (!url) {
      field = '<a href="#" class="omnibox-field" data-go="pane.omnibox" title="Address bar (' + esc(ui.keys('focusAddress')) + ')">' + icon('search', 13) + '<span class="muted">Search or enter an address</span></a>';
    } else {
      var secure = url.indexOf('https://') === 0;
      field =
        '<a href="#" class="omnibox-field" data-go="pane.omnibox" title="Address bar (' + esc(ui.keys('focusAddress')) + ')">' +
          icon(secure ? 'lock' : 'globe', 13) + '<span class="omnibox-url"><span class="omnibox-host">' + esc(parts.host) + '</span><span class="omnibox-path">' + esc(parts.path === '/' ? '' : parts.path) + '</span></span>' +
        '</a>';
    }
    var profile = fx().profiles.filter(function (p) { return p.id === fx().activeProfile; })[0];
    var wideTools = narrow()
      ? ''
      : '<button type="button" class="toolbar-text-btn" title="Zoom (' + esc(ui.keys('zoomIn')) + ' / ' + esc(ui.keys('zoomOut')) + ')" data-toast="Mockup: zoom is 100%">100%</button>' +
        '<a href="#" class="btn-icon" data-go="pane.device" title="Viewport size" aria-label="Viewport size"' + (opts.device ? ' aria-pressed="true"' : '') + '>' + icon('phone') + '</a>' +
        '<div class="toolbar-sep" aria-hidden="true"></div>' +
        '<a href="#" class="toolbar-text-btn" data-go="' + (opts.design ? 'pane.page' : 'design.palette') + '" title="Design Mode (' + esc(ui.keys('designMode')) + ')"' + (opts.design ? ' aria-pressed="true"' : '') + '>' + icon('cursor', 13) + 'Design Mode</a>';
    return (
      '<div class="browser-toolbar" role="toolbar" aria-label="Browser toolbar">' +
        '<button type="button" class="btn-icon" aria-label="Back" title="Back (' + esc(ui.keys('back')) + ')" data-toast="Mockup: goes back">' + icon('chevron-left', 16) + '</button>' +
        '<button type="button" class="btn-icon" aria-label="Forward" title="Forward (' + esc(ui.keys('forward')) + ')" aria-disabled="true">' + icon('chevron-right', 16) + '</button>' +
        '<button type="button" class="btn-icon" aria-label="Reload" title="Reload (' + esc(ui.keys('reload')) + ')" data-toast="Mockup: reloads the page">' + icon('reload', 15) + '</button>' +
        '<div class="omnibox' + (opts.omniFocused ? ' is-focused' : '') + '">' + field +
          '<a href="#" class="profile-chip" data-go="profiles.menu" title="Profile for this tab" aria-haspopup="menu">' + icon('user', 12) + esc(profile ? profile.name : 'Default') + '</a>' +
        '</div>' +
        wideTools +
        '<a href="#" class="btn-icon pane-menu-btn" data-go="' + (opts.menuOpen ? 'pane.page' : 'pane.menu') + '" aria-label="More browser actions" title="More browser actions" aria-haspopup="menu"' + (opts.menuOpen ? ' aria-pressed="true" aria-expanded="true"' : '') + '>' + icon('more', 16) + '</a>' +
      '</div>'
    );
  }

  function newTabHtml() {
    var f = fx();
    var cards = f.devServers
      .map(function (s) {
        var remote = s.machine !== f.machine.name;
        var label = (remote ? s.machine + ' ' : '') + s.name;
        var go = s.status === 'running' ? 'pane.page' : 'pane.load-failed';
        var state = s.status === 'running' ? (remote ? 'running on ' + esc(s.machine) : 'running') : 'stopped';
        return (
          '<a href="#" class="server-card' + (s.status === 'running' ? '' : ' is-stopped') + '" data-go="' + go + '" data-server="' + esc(label) + ':' + s.port + '"' +
            ' aria-label="' + esc(label) + ' :' + s.port + (s.status === 'running' ? '' : ' (stopped)') + '">' +
            '<span class="server-card-top">' + icon(remote ? 'monitor' : 'server', 13) + esc(label) + ' <span class="server-card-port">:' + s.port + '</span></span>' +
            '<span class="server-card-url">' + esc(s.url) + '</span>' +
            '<span class="server-card-state">' + state + '</span>' +
          '</a>'
        );
      })
      .join('');
    var recents = f.recentPages
      .map(function (r) {
        var go = r.url.indexOf('staging.acme.test') >= 0 ? 'pane.cert-error' : 'pane.page';
        return (
          '<a href="#" class="list-item list-row" data-go="' + go + '">' + icon('globe', 13) +
            '<span class="list-item-main"><span class="list-item-title">' + esc(r.title) + '</span><span class="list-item-sub mono">' + esc(r.url) + '</span></span>' +
            '<span class="muted" style="font-size:12px;white-space:nowrap">' + esc(r.when) + '</span>' +
          '</a>'
        );
      })
      .join('');
    var e = f.engine;
    return (
      '<div class="newtab">' +
        '<a href="#" class="newtab-search" data-go="pane.omnibox">' + icon('search', 15) + 'Search or enter an address</a>' +
        '<section><div class="newtab-section-head"><p class="eyebrow">This workspace</p><span class="muted mono">' + esc(f.issue.workspace) + '</span></div>' +
          '<div class="server-grid">' + cards + '</div></section>' +
        '<section><div class="newtab-section-head"><p class="eyebrow">Recent pages</p></div><div class="list">' + recents + '</div></section>' +
        '<a href="#" class="newtab-hint" data-go="import.source">' + icon('cookie', 15) + '<span>Sign in faster: import cookies from Chrome</span><span class="newtab-hint-cta">Import cookies…</span></a>' +
        '<p class="newtab-engine">Browser engine: ' + esc(e.version) + ' · ' + esc(e.mode) + ' · ' + esc(e.status) + ' · ' + e.tabs.open + ' of ' + e.tabs.max + ' tabs open</p>' +
      '</div>'
    );
  }

  function render(root, opts) {
    opts = opts || {};
    ui.style('pane', CSS);
    var f = fx();
    var active = opts.tab || 'orders';
    var tabs = tabsFor(active, opts.title);
    var activeTab = tabs.filter(function (t) { return t.active; })[0];
    var stageTabs = Mock.state.tabs === 'stage';

    var paneTabs = stageTabs && !opts.bare
      ? tabs.map(function (t) {
          return {
            label: t.title,
            icon: 'globe',
            go: t.id === 'newtab' ? 'pane.newtab' : TAB_GO[t.id],
            active: t.active,
            badge: t.driver === 'agent' ? 'Driven by ' + t.agent : null,
          };
        })
      : [{ label: 'Browser', icon: 'globe', go: 'pane.page', active: true }];
    var frame = Mock.frame.render(root, { stage: 'browser', paneTabs: paneTabs });

    var pane = ui.el('<div class="browser-pane" data-tabs="' + Mock.state.tabs + '"></div>');
    var scope = stageTabs ? activeTab.title + ' · tab of ' + f.ownerScope : 'Tabs for ' + f.ownerScope;
    pane.insertAdjacentHTML(
      'beforeend',
      '<div class="browser-head">' + icon('globe', 13) + '<span class="browser-head-title">Browser</span><span class="browser-head-scope">' + esc(scope) + '</span>' +
        '<a href="#" class="btn-icon" data-go="entry.conversation" aria-label="Close the browser pane" title="Close the browser pane">' + icon('x', 13) + '</a></div>'
    );
    if (!stageTabs && !opts.bare) pane.insertAdjacentHTML('beforeend', tabStripHtml(tabs));
    if (!opts.bare) pane.insertAdjacentHTML('beforeend', toolbarHtml(opts, activeTab));
    if (opts.control === 'agent') {
      pane.insertAdjacentHTML(
        'beforeend',
        '<div class="browser-agent-strip" role="status">' + icon('bot', 15) +
          '<span>Work agent <strong class="mono" style="font-weight:500">' + esc(f.issue.id) + '</strong> is using this tab. Your clicks and keys are paused.</span>' +
          '<a href="#" class="btn btn-sm" data-go="pane.page">' + icon('hand', 13) + 'Take control</a></div>'
      );
    }
    var stage = ui.el('<div class="browser-stage"></div>');
    var viewport = ui.el('<div class="browser-viewport"></div>');
    var overlay = ui.el('<div class="browser-overlay"></div>');
    stage.appendChild(viewport);
    stage.appendChild(overlay);
    pane.appendChild(stage);
    var strip = ui.el(
      '<div class="browser-strip">' +
        (opts.control === 'agent'
          ? icon('bot', 12) + '<span>' + esc(f.issue.agent.label) + ' has control</span>'
          : icon('hand', 12) + '<span>You have control</span>') +
        '<span class="browser-strip-right mono">Streamed · ' + f.stream.latencyMs + ' ms</span>' +
      '</div>'
    );
    if (!opts.bare) pane.appendChild(strip);
    frame.body.appendChild(pane);

    if (opts.design) viewport.setAttribute('data-design', 'on');
    if (opts.control === 'agent') viewport.classList.add('is-locked');

    var body = opts.body || (active === 'newtab' ? 'newtab' : 'page');
    var page = null;
    if (body === 'newtab') {
      viewport.innerHTML = newTabHtml();
      page = viewport.firstElementChild;
    } else if (body === 'page') {
      var target = viewport;
      if (opts.device) {
        var device = ui.el('<div class="browser-device"><div class="browser-device-frame" style="width:' + opts.device.w + 'px;height:' + opts.device.h + 'px"></div></div>');
        viewport.appendChild(device);
        target = device.firstElementChild;
      }
      page = Mock.page.render(target, activeTab.page);
    }

    return {
      frame: frame,
      pane: pane,
      header: pane.querySelector('.browser-head'),
      tabstrip: pane.querySelector('.browser-tabstrip'),
      toolbar: pane.querySelector('.browser-toolbar'),
      omnibox: pane.querySelector('.omnibox'),
      menuButton: pane.querySelector('.pane-menu-btn'),
      stage: stage,
      viewport: viewport,
      page: page,
      overlay: overlay,
      strip: strip,
    };
  }

  Mock.pane = { render: render };

  // ─── Tab context menu (right-click a tab; not a catalog state) ────────
  var tabMenu = null;
  function closeTabMenu() {
    if (tabMenu) tabMenu.remove();
    tabMenu = null;
  }
  document.addEventListener('contextmenu', function (e) {
    var tab = e.target.closest('.browser-tab');
    closeTabMenu();
    if (!tab) return;
    e.preventDefault();
    var r = tab.getBoundingClientRect();
    tabMenu = ui.el(
      '<div class="menu tab-menu" role="menu" style="position:fixed;left:' + Math.round(r.left) + 'px;top:' + Math.round(r.bottom + 4) + 'px">' +
        '<button type="button" class="menu-item" role="menuitem" data-control="tabs" data-value="stage">' + icon('external') + '<span class="menu-item-label">Move to its own pane</span></button>' +
        '<button type="button" class="menu-item" role="menuitem" data-toast="Mockup: mutes the tab">' + icon('mute') + '<span class="menu-item-label">Mute tab</span></button>' +
        '<button type="button" class="menu-item" role="menuitem" data-toast="Mockup: duplicates the tab">' + icon('copy') + '<span class="menu-item-label">Duplicate tab</span></button>' +
        '<div class="menu-sep"></div>' +
        '<button type="button" class="menu-item" role="menuitem" data-toast="Mockup: closes the tab">' + icon('x') + '<span class="menu-item-label">Close tab</span>' + ui.keycap('closeTab') + '</button>' +
      '</div>'
    );
    document.body.appendChild(tabMenu);
  });
  document.addEventListener('click', closeTabMenu, true);
  window.addEventListener('hashchange', closeTabMenu);

  // ─── States ───────────────────────────────────────────────────────────
  function renderNewTab(root) {
    render(root, { tab: 'newtab' });
  }

  function renderPage(root) {
    render(root, { tab: 'orders' });
  }

  function renderSignin(root) {
    render(root, { tab: 'signin' });
  }

  function renderOmnibox(root) {
    var h = render(root, { tab: 'orders', omniFocused: true });
    var f = fx();
    var kindIcon = { tab: 'external', history: 'history', server: 'server', search: 'search' };
    var rows = f.omnibox.suggestions
      .map(function (s, i) {
        var go = s.kind === 'search' ? null : s.kind === 'tab' ? 'pane.agent-control' : s.url.indexOf('staging.acme.test') >= 0 ? 'pane.cert-error' : 'pane.page';
        var attrs = go ? ' data-go="' + go + '"' : ' data-toast="Mockup: searches DuckDuckGo"';
        return (
          '<a href="#" class="omni-row' + (i === 0 ? ' is-active' : '') + '"' + attrs + '>' + icon(kindIcon[s.kind], 13) +
            '<span class="omni-title">' + esc(s.title) + '</span>' +
            (s.url ? '<span class="omni-url">' + esc(s.url) + '</span>' : '<span class="omni-url"></span>') +
            (s.hint ? '<span class="omni-hint">' + esc(s.hint) + '</span>' : '') +
          '</a>'
        );
      })
      .join('');
    var pop = ui.el('<div class="popover omni-pop" role="listbox" aria-label="Suggestions">' + rows + '</div>');
    h.toolbar.appendChild(pop);
    var omni = h.omnibox.getBoundingClientRect();
    var bar = h.toolbar.getBoundingClientRect();
    pop.style.left = Math.round(omni.left - bar.left) + 'px';
    pop.style.right = Math.round(bar.right - omni.right) + 'px';
  }

  function renderMenu(root) {
    var h = render(root, { tab: 'orders', menuOpen: true });
    var folded = narrow()
      ? '<a href="#" class="menu-item" role="menuitem" data-go="design.palette">' + icon('cursor') + '<span class="menu-item-label">Design Mode</span>' + ui.keycap('designMode') + '</a>' +
        '<div class="menu-sep"></div>'
      : '';
    var menu = ui.el(
      '<div class="menu pane-menu" role="menu" aria-label="More browser actions">' +
        folded +
        '<a href="#" class="menu-item" role="menuitem" data-go="pane.find">' + icon('search') + '<span class="menu-item-label">Find on page</span>' + ui.keycap('find') + '</a>' +
        '<a href="#" class="menu-item" role="menuitem" data-go="pane.history">' + icon('history') + '<span class="menu-item-label">History</span></a>' +
        '<a href="#" class="menu-item" role="menuitem" data-go="pane.downloads">' + icon('download') + '<span class="menu-item-label">Downloads</span><span class="menu-item-note">2</span></a>' +
        '<div class="menu-sep"></div>' +
        '<div class="menu-row">' + icon('zoom') + '<span class="menu-row-label">Zoom</span>' +
          '<span class="zoom-ctl"><button type="button" aria-label="Zoom out" title="Zoom out (' + esc(ui.keys('zoomOut')) + ')" data-toast="Mockup: zoom 90%">−</button><span>100%</span><button type="button" aria-label="Zoom in" title="Zoom in (' + esc(ui.keys('zoomIn')) + ')" data-toast="Mockup: zoom 110%">+</button></span>' +
          '<button type="button" class="btn btn-sm btn-ghost" title="Reset zoom (' + esc(ui.keys('zoomReset')) + ')" data-toast="Mockup: zoom reset to 100%">Reset</button></div>' +
        '<div class="menu-row">' + icon('sun') + '<span class="menu-row-label">Appearance</span>' +
          '<span class="seg"><button type="button" class="seg-item is-on" data-toast="Mockup: the page follows the system theme">System</button><button type="button" class="seg-item" data-toast="Mockup: the page renders light">Light</button><button type="button" class="seg-item" data-toast="Mockup: the page renders dark">Dark</button></span></div>' +
        '<a href="#" class="menu-item" role="menuitem" data-go="pane.device">' + icon('phone') + '<span class="menu-item-label">Viewport size…</span></a>' +
        '<div class="menu-sep"></div>' +
        '<button type="button" class="menu-item" role="menuitem" data-toast="Mockup: reloads without the cache">' + icon('reload') + '<span class="menu-item-label">Hard reload</span>' + ui.keycap('hardReload') + '</button>' +
        '<button type="button" class="menu-item" role="menuitem" data-toast="Mockup: opens the page in your system browser">' + icon('external') + '<span class="menu-item-label">Open in system browser</span></button>' +
        '<button type="button" class="menu-item" role="menuitem" aria-disabled="true" disabled>' + icon('code') + '<span class="menu-item-label">Open DevTools</span><span class="menu-item-note">Coming with P13</span></button>' +
        '<div class="menu-sep"></div>' +
        '<a href="#" class="menu-item" role="menuitem" data-go="settings.browser">' + icon('settings') + '<span class="menu-item-label">Browser settings…</span></a>' +
      '</div>'
    );
    h.toolbar.appendChild(menu);
  }

  function renderDevice(root) {
    var presets = [
      ['Fill', 'fits the pane'],
      ['iPhone SE', '375 × 667'],
      ['iPhone 14 Pro Max', '430 × 932'],
      ['Pixel 7', '412 × 915'],
      ['iPad Air', '820 × 1180'],
      ['Laptop', '1440 × 900'],
      ['Desktop', '1920 × 1080'],
      ['Freeform', 'type a size'],
    ];
    var h = render(root, { tab: 'orders', device: { w: 375, h: 667 } });
    var bar = ui.el(
      '<div class="device-bar" role="toolbar" aria-label="Viewport size">' +
        '<a href="#" class="device-preset" aria-haspopup="menu" aria-expanded="true" data-go="pane.device">' + icon('phone', 13) + 'iPhone SE' + icon('chevron-down', 12) + '</a>' +
        '<input class="input" value="375" aria-label="Width" readonly> <span class="muted">×</span> <input class="input" value="667" aria-label="Height" readonly>' +
        '<button type="button" class="btn-icon" aria-label="Rotate" title="Rotate" data-toast="Mockup: rotates to 667 × 375">' + icon('rotate') + '</button>' +
        '<span class="muted">100%</span>' +
        '<a href="#" class="btn-icon" data-go="pane.page" aria-label="Close the viewport toolbar" title="Close the viewport toolbar">' + icon('x', 13) + '</a>' +
      '</div>'
    );
    var menu = ui.el(
      '<div class="menu device-menu" role="menu" aria-label="Viewport presets">' +
        presets
          .map(function (p) {
            var on = p[0] === 'iPhone SE';
            return '<button type="button" class="menu-item' + (on ? ' is-active' : '') + '" role="menuitemradio" aria-checked="' + on + '" data-toast="Mockup: sets the viewport to ' + esc(p[0]) + '">' +
              (on ? icon('check') : '<span style="width:14px"></span>') + '<span class="menu-item-label">' + esc(p[0]) + '</span><span class="device-size">' + esc(p[1]) + '</span></button>';
          })
          .join('') +
      '</div>'
    );
    bar.appendChild(menu);
    h.pane.insertBefore(bar, h.stage);
  }

  function renderFind(root) {
    var h = render(root, { tab: 'orders' });
    var hits = [];
    var walker = document.createTreeWalker(h.page, NodeFilter.SHOW_TEXT);
    var node;
    var nodes = [];
    while ((node = walker.nextNode())) if (/checkout/i.test(node.nodeValue)) nodes.push(node);
    nodes.forEach(function (n) {
      var re = /checkout/gi;
      var text = n.nodeValue;
      var frag = document.createDocumentFragment();
      var last = 0;
      var m;
      while ((m = re.exec(text))) {
        frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        var mark = document.createElement('mark');
        mark.className = 'find-hit';
        mark.textContent = m[0];
        frag.appendChild(mark);
        hits.push(mark);
        last = m.index + m[0].length;
      }
      frag.appendChild(document.createTextNode(text.slice(last)));
      n.parentNode.replaceChild(frag, n);
    });
    if (hits[1]) hits[1].classList.add('is-current');
    var bar = ui.el(
      '<div class="find-bar" role="search" aria-label="Find on page">' +
        '<span class="find-input">checkout</span>' +
        '<span class="find-count">2 of ' + hits.length + '</span>' +
        '<button type="button" class="btn-icon" aria-label="Previous match" data-toast="Mockup: previous match">' + icon('chevron-left', 14) + '</button>' +
        '<button type="button" class="btn-icon" aria-label="Next match" data-toast="Mockup: next match">' + icon('chevron-right', 14) + '</button>' +
        '<a href="#" class="btn-icon" data-go="pane.page" aria-label="Close find">' + icon('x', 13) + '</a>' +
      '</div>'
    );
    h.overlay.appendChild(bar);
  }

  function renderHistory(root) {
    var h = render(root, { tab: 'orders' });
    var groups = {};
    var order = [];
    fx().history.forEach(function (e) {
      if (!groups[e.group]) {
        groups[e.group] = [];
        order.push(e.group);
      }
      groups[e.group].push(e);
    });
    var list = order
      .map(function (g) {
        return (
          '<p class="eyebrow">' + esc(g) + '</p>' +
          groups[g]
            .map(function (e) {
              var go = e.url.indexOf('staging.acme.test') >= 0 ? 'pane.cert-error' : 'pane.page';
              return (
                '<div class="history-row"><span class="history-time">' + esc(e.time) + '</span>' +
                  '<a href="#" class="history-title" data-go="' + go + '" style="color:inherit;text-decoration:none">' + esc(e.title) + '</a>' +
                  '<span class="history-url">' + esc(e.url) + '</span>' +
                  '<button type="button" class="btn-icon" aria-label="Remove from history" data-toast="Mockup: removed from history">' + icon('x', 12) + '</button></div>'
              );
            })
            .join('')
        );
      })
      .join('');
    var sheet = ui.el(
      '<div class="history-sheet" role="dialog" aria-label="History">' +
        '<div class="history-head">' + icon('history', 16) + '<h2>History</h2><span class="muted" style="font-size:12px">for profile Default</span>' +
          '<a href="#" class="btn-icon" data-go="pane.page" aria-label="Close history">' + icon('x', 14) + '</a></div>' +
        '<div class="history-search">' + icon('search', 13) + '<span>Search history</span></div>' +
        '<div class="history-list">' + list + '</div>' +
        '<div class="history-foot"><span>History stays on this machine, in this profile.</span>' +
          '<button type="button" class="btn btn-sm" data-toast="Mockup: asks before clearing history">Clear history…</button></div>' +
      '</div>'
    );
    h.overlay.appendChild(sheet);
  }

  function renderDownloads(root) {
    var h = render(root, { tab: 'orders' });
    var items = fx()
      .downloads.map(function (d) {
        return (
          '<div class="download-item">' + icon('download', 14) +
            '<div style="min-width:0"><div class="download-name">' + esc(d.name) + '</div><div class="download-meta">' + esc(d.size) + ' · ' + esc(d.when) + '</div></div>' +
            '<button type="button" class="btn btn-sm" data-toast="Mockup: opens ' + esc(d.name) + '">Open</button>' +
            '<button type="button" class="btn btn-sm btn-ghost" data-toast="Mockup: shows the file in its folder">Show in folder</button>' +
          '</div>'
        );
      })
      .join('');
    var shelf = ui.el(
      '<div class="downloads-shelf" role="region" aria-label="Downloads">' + items +
        '<a href="#" class="btn-icon" data-go="pane.page" aria-label="Close downloads">' + icon('x', 13) + '</a></div>'
    );
    h.pane.insertBefore(shelf, h.strip);
  }

  Mock.registerScene('pane', {
    'pane.newtab': { render: renderNewTab, escTo: 'entry.conversation' },
    'pane.page': { render: renderPage, escTo: 'entry.conversation' },
    'pane.omnibox': { render: renderOmnibox, escTo: 'pane.page' },
    'pane.menu': { render: renderMenu, escTo: 'pane.page' },
    'pane.device': { render: renderDevice, escTo: 'pane.page' },
    'pane.find': { render: renderFind, escTo: 'pane.page' },
    'pane.history': { render: renderHistory, escTo: 'pane.page' },
    'pane.downloads': { render: renderDownloads, escTo: 'pane.page' },
    'pane.signin': { render: renderSignin, escTo: 'pane.page' },
  });
})();
