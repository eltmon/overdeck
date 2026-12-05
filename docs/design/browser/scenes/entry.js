// Entry points to the browser (PRD §5 D-11, §6 rows 1–4): the conversation
// header's Browser button (drawn by the frame), the Stage More menu, the
// project Home "Browser" card and the command palette rows.
(function () {
  'use strict';

  var ui = Mock.ui;
  var esc = ui.esc;
  var icon = ui.icon;

  var CSS = [
    /* Stage More menu, anchored under the pane bar's More button. */
    '.entry-more-menu { top: 40px; right: 10px; width: 240px; }',
    '.panebar-more.is-open { background: var(--accent); color: var(--foreground); }',
    '.menu-item-new { margin-left: auto; font-size: 11px; color: var(--muted-foreground); }',

    /* Project Home (Stage/ProjectHome.tsx, HomePane/home.module.css) */
    '.home-inner { max-width: 1120px; margin: 0 auto; padding: 26px 36px 60px; display: flex; flex-direction: column; gap: 22px; }',
    '.home-title-row { display: flex; align-items: baseline; gap: 12px; }',
    '.home-sub { font-size: 13px; color: var(--muted-foreground); }',
    '.home-meta { margin-top: 6px; }',
    '.home-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }',
    '.home-facts { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }',
    '.home-fact { padding: 12px 14px; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--card); }',
    '.home-fact-value { font-size: 18px; font-weight: 500; font-variant-numeric: tabular-nums; }',
    '.home-fact-label { font-size: 12px; color: var(--muted-foreground); }',
    '.home-card { border: 1px solid var(--border); border-radius: var(--radius); background: var(--card); }',
    '.home-card-head { display: flex; align-items: center; gap: 10px; padding: 14px 16px 10px; }',
    '.home-card-title { font-size: 15px; font-weight: 500; }',
    '.home-card-sub { font-size: 12.5px; color: var(--muted-foreground); }',
    '.home-card-head .btn { margin-left: auto; }',
    '.home-card-cols { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; padding: 0 16px 16px; }',
    '.home-card-cols .eyebrow { margin-bottom: 6px; }',
    '.server-port { font-size: 12px; color: var(--muted-foreground); }',
    '.server-state { flex: 0 0 auto; margin-left: auto; font-size: 12px; color: var(--muted-foreground); white-space: nowrap; }',
    '.home-card .list-item .icon { color: var(--muted-foreground); }',

    /* Command palette (components/CommandPalette.tsx) */
    '.palette-scrim { position: absolute; inset: 0; z-index: 60; display: flex; justify-content: center; align-items: flex-start; padding-top: 14vh; background: var(--overlay-scrim); }',
    '.palette { width: 576px; max-width: calc(100% - 32px); border: 1px solid var(--border-overlay); border-radius: 12px; background: var(--surface-overlay); box-shadow: var(--shadow-overlay); overflow: hidden; }',
    '.palette-input { display: flex; align-items: center; gap: 12px; padding: 12px 16px; border-bottom: 1px solid var(--border); }',
    '.palette-input .icon { color: var(--muted-foreground); }',
    '.palette-query { flex: 1 1 auto; color: var(--muted-foreground); font-size: 13.5px; }',
    '.palette-esc { border: 1px solid var(--border); border-radius: 4px; padding: 1px 6px; background: var(--card); color: var(--muted-foreground); font-family: var(--font-mono); font-size: 10px; text-decoration: none; }',
    '.palette-list { max-height: 480px; overflow-y: auto; padding: 8px 0; }',
    '.palette-group { padding: 6px 16px 4px; }',
    '.palette-row { display: flex; align-items: center; gap: 10px; min-height: 34px; padding: 6px 16px; color: var(--foreground); font-size: 13px; text-decoration: none; }',
    '.palette-row:hover, .palette-row.is-active { background: var(--accent); }',
    '.palette-row .icon { color: var(--muted-foreground); }',
    '.palette-row-hint { margin-left: auto; font-size: 12px; color: var(--muted-foreground); }',
  ].join('\n');

  function fx() {
    return Mock.fixtures();
  }

  function browserTarget() {
    return Mock.state.engine === 'missing' ? 'pane.engine-missing' : 'pane.newtab';
  }

  function serverLabel(s) {
    return (s.machine && s.machine !== fx().machine.name ? s.machine + ' ' : '') + s.name;
  }

  // ─── entry.conversation ───────────────────────────────────────────────
  function renderConversation(root) {
    ui.style('entry', CSS);
    Mock.frame.render(root, { stage: 'conversation' });
  }

  // ─── entry.stage-more ─────────────────────────────────────────────────
  function renderStageMore(root) {
    ui.style('entry', CSS);
    var frame = Mock.frame.render(root, { stage: 'conversation' });
    var more = frame.paneBar.querySelector('.panebar-more');
    more.classList.add('is-open');
    more.setAttribute('aria-expanded', 'true');
    more.setAttribute('data-go', 'entry.conversation');
    var project = fx().project;
    var menu = ui.el(
      '<div class="menu entry-more-menu" role="menu" aria-label="Open in the Stage">' +
        '<button type="button" class="menu-item" role="menuitem" data-toast="Mockup: starts a new conversation">' + icon('message') + '<span class="menu-item-label">New conversation</span></button>' +
        '<button type="button" class="menu-item" role="menuitem" data-toast="Mockup: opens the Files dock">' + icon('folder') + '<span class="menu-item-label">Files</span></button>' +
        '<button type="button" class="menu-item" role="menuitem" data-toast="Mockup: opens Changes">' + icon('code') + '<span class="menu-item-label">Changes in ' + esc(project) + '</span></button>' +
        '<button type="button" class="menu-item" role="menuitem" data-toast="Mockup: opens Go to file">' + icon('search') + '<span class="menu-item-label">Go to file…</span></button>' +
        '<div class="menu-sep" role="separator"></div>' +
        '<button type="button" class="menu-item" role="menuitem" data-toast="Mockup: opens the terminal drawer">' + icon('terminal') + '<span class="menu-item-label">Terminal</span></button>' +
        '<a href="#" class="menu-item is-active" role="menuitem" data-go="' + browserTarget() + '">' + icon('globe') + '<span class="menu-item-label">Browser</span><span class="menu-item-new">was "Web page"</span></a>' +
      '</div>'
    );
    frame.paneBar.style.position = 'relative';
    frame.paneBar.appendChild(menu);
  }

  // ─── entry.project-home ───────────────────────────────────────────────
  function renderProjectHome(root) {
    ui.style('entry', CSS);
    var f = fx();
    var frame = Mock.frame.render(root, { stage: 'home' });
    var servers = f.devServers
      .map(function (s) {
        var go = s.status === 'running' ? 'pane.page' : 'pane.load-failed';
        var label = serverLabel(s);
        var state = s.status === 'running' ? 'running' : 'stopped · opens an error page';
        return (
          '<a href="#" class="list-item list-row" data-go="' + go + '" data-server="' + esc(label) + ':' + s.port + '">' +
            icon('server') +
            '<span class="list-item-main"><span class="list-item-title">' + esc(label) + ' <span class="server-port mono">:' + s.port + '</span></span>' +
            '<span class="list-item-sub mono">' + esc(s.url) + (s.machine !== f.machine.name ? ' · on ' + esc(s.machine) : '') + '</span></span>' +
            '<span class="server-state">' + state + '</span>' +
          '</a>'
        );
      })
      .join('');
    var recents = f.recentPages
      .map(function (r) {
        var go = r.url.indexOf('staging.acme.test') >= 0 ? 'pane.cert-error' : 'pane.page';
        return (
          '<a href="#" class="list-item list-row" data-go="' + go + '">' +
            icon('globe') +
            '<span class="list-item-main"><span class="list-item-title">' + esc(r.title) + '</span>' +
            '<span class="list-item-sub mono">' + esc(r.url) + '</span></span>' +
            '<span class="server-state">' + esc(r.when) + '</span>' +
          '</a>'
        );
      })
      .join('');
    var issue = f.issue;
    frame.body.innerHTML =
      '<div class="home-inner" data-testid="project-home">' +
        '<header>' +
          '<div class="home-title-row"><h2 class="display-lg">' + esc(f.project) + '</h2><span class="home-sub mono">acme/shop · sample project</span></div>' +
          '<p class="home-meta dot-metadata"><span>~/Projects/acme-shop</span><span>·</span><span>main</span></p>' +
        '</header>' +
        '<div class="home-actions" role="toolbar" aria-label="Project actions">' +
          '<button type="button" class="btn btn-primary" data-toast="Mockup: starts a new conversation">' + icon('message') + 'New conversation</button>' +
          '<button type="button" class="btn" data-toast="Mockup: opens the Files dock">' + icon('folder') + 'Files</button>' +
          '<button type="button" class="btn" data-toast="Mockup: opens Changes">' + icon('code') + 'Changes</button>' +
          '<button type="button" class="btn" data-toast="Mockup: opens the terminal drawer">' + icon('terminal') + 'Terminal</button>' +
          '<a href="#" class="btn" data-go="' + browserTarget() + '">' + icon('globe') + 'Browser</a>' +
        '</div>' +
        '<div class="home-facts">' +
          '<div class="home-fact"><div class="home-fact-value text-live">1</div><div class="home-fact-label">Agent working · ' + esc(issue.id) + '</div></div>' +
          '<div class="home-fact"><div class="home-fact-value">0</div><div class="home-fact-label">Needs you</div></div>' +
          '<div class="home-fact"><div class="home-fact-value">0</div><div class="home-fact-label">In review</div></div>' +
          '<div class="home-fact"><div class="home-fact-value">3</div><div class="home-fact-label">Browser tabs open</div></div>' +
        '</div>' +
        '<section class="home-card" aria-labelledby="home-browser-title">' +
          '<div class="home-card-head">' + icon('globe', 16) +
            '<div><h3 class="home-card-title" id="home-browser-title">Browser</h3>' +
            '<p class="home-card-sub">Open a dev server or a recent page in a browser pane beside your conversation.</p></div>' +
            '<a href="#" class="btn" data-go="' + browserTarget() + '">' + icon('plus', 13) + 'New tab</a>' +
          '</div>' +
          '<div class="home-card-cols">' +
            '<div><p class="eyebrow">Dev servers</p><div class="list">' + servers + '</div></div>' +
            '<div><p class="eyebrow">Recent pages</p><div class="list">' + recents + '</div></div>' +
          '</div>' +
        '</section>' +
      '</div>';
  }

  // ─── entry.palette ────────────────────────────────────────────────────
  function renderPalette(root) {
    ui.style('entry', CSS);
    var f = fx();
    var frame = Mock.frame.render(root, { stage: 'conversation' });
    var running = f.devServers.filter(function (s) {
      return s.status === 'running' && s.machine === f.machine.name;
    });
    var rows =
      '<p class="eyebrow palette-group">Browser</p>' +
      '<a href="#" class="palette-row is-active" data-go="' + browserTarget() + '">' + icon('globe') + '<span>Open browser</span><span class="palette-row-hint">beside this conversation</span></a>' +
      running
        .map(function (s) {
          return '<a href="#" class="palette-row" data-go="pane.page">' + icon('server') + '<span>Open ' + esc(s.name) + ' (:' + s.port + ')</span><span class="palette-row-hint mono">' + esc(s.url) + '</span></a>';
        })
        .join('') +
      '<a href="#" class="palette-row" data-go="import.source">' + icon('cookie') + '<span>Import cookies…</span><span class="palette-row-hint">from another browser</span></a>' +
      '<p class="eyebrow palette-group">Actions</p>' +
      '<button type="button" class="palette-row" style="width:100%;border:0;background:none;text-align:left" data-toast="Mockup: starts a new conversation">' + icon('message') + '<span>New conversation with options…</span></button>' +
      '<a href="#" class="palette-row" data-go="settings.browser">' + icon('settings') + '<span>Open Settings</span></a>';
    var scrim = ui.el(
      '<div class="palette-scrim">' +
        '<div class="palette" role="dialog" aria-label="Command palette">' +
          '<div class="palette-input">' + icon('search', 16) +
            '<span class="palette-query">Search commands, issues, conversations, memory…</span>' +
            '<a href="#" class="palette-esc" data-go="entry.conversation" aria-label="Close">ESC</a>' +
          '</div>' +
          '<div class="palette-list" role="listbox">' + rows + '</div>' +
        '</div>' +
      '</div>'
    );
    frame.frame.style.position = 'relative';
    frame.frame.appendChild(scrim);
  }

  Mock.registerScene('entry', {
    'entry.conversation': { render: renderConversation },
    'entry.stage-more': { render: renderStageMore, escTo: 'entry.conversation' },
    'entry.project-home': { render: renderProjectHome, escTo: 'entry.conversation' },
    'entry.palette': { render: renderPalette, escTo: 'entry.conversation' },
  });
})();
