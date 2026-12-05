// Settings → Browser (PRD §6 rows 43–49, §7): a "Browser" item in the
// Settings nav between Terminal and TTS, an in-page section nav and seven
// sections. Rows follow the existing section structure (label and help on
// the left, control on the right; Settings/sections/TerminalSection.tsx).
// Each state scrolls its section into view; settings.clear-confirm is the
// one confirmation modal.
(function () {
  'use strict';

  var ui = Mock.ui;
  var esc = ui.esc;
  var icon = ui.icon;

  // Labels of SETTINGS_NAV_ITEMS (Settings/settingsPageConstants.ts), with
  // "Browser" added after "Terminal".
  var NAV = [
    'Model Routing', 'Providers', 'Permissions', 'Security', 'Computer Use', 'Coding Agents', 'Tiered Execution',
    'Swarming', 'Cloister', 'Close-out', 'Merge Train', 'Session Vault', 'Anywhere', 'Remote', 'Access Tokens',
    'Voice', 'Conversations', 'Memory', 'Background AI', 'Terminal', 'Browser', 'TTS', 'Tracker Keys',
    'GitHub Identities', 'Currency', 'Appearance', 'Diff', 'Desktop App', 'Maintenance', 'Telemetry', 'Experimental',
  ];

  var SECTIONS = [
    { id: 'engine', label: 'Engine', state: 'settings.browser' },
    { id: 'general', label: 'General', state: 'settings.browser' },
    { id: 'profiles', label: 'Profiles', state: 'settings.profiles' },
    { id: 'cookies', label: 'Session & cookies', state: 'settings.cookies' },
    { id: 'sites', label: 'Site settings', state: 'settings.sites' },
    { id: 'passwords', label: 'Passwords & passkeys', state: 'settings.passwords' },
    { id: 'agents', label: 'Agents & memory', state: 'settings.agents' },
  ];

  var CSS = [
    '.set-layout { display: grid; grid-template-columns: 220px minmax(0, 1fr); min-height: 100%; }',
    '.set-nav { position: sticky; top: 0; align-self: start; max-height: calc(100vh - 60px); overflow-y: auto; padding: 16px 10px; border-right: 1px solid var(--border); }',
    '.set-nav a, .set-nav button { display: flex; align-items: center; width: 100%; min-height: 28px; padding: 4px 10px; border: 0; border-radius: var(--radius-md); background: transparent; color: var(--body-foreground); font-size: 13px; text-align: left; text-decoration: none; cursor: pointer; }',
    '.set-nav a:hover, .set-nav button:hover { background: var(--accent); }',
    '.set-nav .is-active { background: var(--accent); color: var(--foreground); font-weight: 500; }',
    '.set-main { min-width: 0; padding: 0 36px 80px; }',
    '.set-head { display: flex; align-items: baseline; gap: 12px; padding: 18px 0 4px; }',
    '.set-head h1 { font-size: 20px; font-weight: 600; letter-spacing: -0.01em; }',
    '.set-saved { font-size: 12px; color: var(--muted-foreground); }',
    '.set-head a { margin-left: auto; font-size: 12.5px; }',
    '.set-page-title { display: flex; align-items: center; gap: 8px; padding-top: 10px; font-size: 16px; font-weight: 600; }',
    '.set-page-sub { margin-top: 2px; font-size: 12.5px; color: var(--muted-foreground); }',
    '.set-tabs { position: sticky; top: 0; z-index: 3; display: flex; flex-wrap: wrap; gap: 4px; margin: 12px 0 4px; padding: 8px 0; border-bottom: 1px solid var(--border); background: var(--background); }',
    '.set-tab { display: inline-flex; align-items: center; height: 26px; padding: 0 9px; border-radius: var(--radius-md); color: var(--muted-foreground); font-size: 12.5px; text-decoration: none; }',
    '.set-tab:hover { background: var(--accent); color: var(--foreground); }',
    '.set-tab.is-active { background: var(--muted); color: var(--foreground); font-weight: 500; }',
    '.set-section { padding: 22px 0 6px; scroll-margin-top: 56px; }',
    '.set-section h2 { margin-bottom: 8px; font-size: 15px; font-weight: 600; letter-spacing: -0.01em; }',
    '.set-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 10px 12px; border-radius: var(--radius-md); }',
    '.set-row:hover { background: color-mix(in srgb, var(--muted) 40%, transparent); }',
    '.set-row-text { min-width: 0; }',
    '.set-row-label { font-size: 13px; font-weight: 500; color: var(--foreground); }',
    '.set-row-help { margin-top: 2px; font-size: 12px; color: var(--muted-foreground); }',
    '.set-row-ctl { display: flex; flex: 0 0 auto; align-items: center; gap: 6px; }',
    '.set-select { display: inline-flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 160px; height: 30px; padding: 0 9px; border: 1px solid var(--input); border-radius: var(--radius-md); background: var(--background); font-size: 12.5px; color: var(--foreground); }',
    '.set-select .icon { color: var(--muted-foreground); }',
    '.set-input { display: inline-flex; align-items: center; min-width: 260px; height: 30px; padding: 0 9px; border: 1px solid var(--input); border-radius: var(--radius-md); background: var(--background); font-family: var(--font-mono); font-size: 12px; color: var(--muted-foreground); }',
    '.set-table { width: 100%; margin: 4px 0 8px; border-collapse: collapse; font-size: 12.5px; }',
    '.set-table th { padding: 6px 12px; border-bottom: 1px solid var(--border); text-align: left; font-family: var(--eyebrow-family); font-size: 11px; font-weight: 500; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted-foreground); }',
    '.set-table td { padding: 7px 12px; border-bottom: 1px solid var(--border); vertical-align: middle; }',
    '.set-table td.num { text-align: right; }',
    '.set-table .btn-row { display: flex; gap: 4px; justify-content: flex-end; }',
    '.set-note { margin: 4px 12px 8px; font-size: 12px; color: var(--muted-foreground); }',
    '.set-sub-h { margin: 14px 12px 4px; }',
    '.set-mini-list { margin: 0 12px; }',
  ].join('\n');

  function fx() {
    return Mock.fixtures();
  }

  // Engine and General share settings.browser, and every profile's "Clear
  // data" shares settings.clear-confirm. Clicks record which section or
  // profile they meant; a state loaded by URL uses Engine and Default.
  var pendingSection = null;
  var clearProfileId = null;
  document.addEventListener(
    'click',
    function (e) {
      var tab = e.target.closest('[data-section]');
      if (tab) pendingSection = tab.getAttribute('data-section');
      var clear = e.target.closest('[data-clear-profile]');
      if (clear) clearProfileId = clear.getAttribute('data-clear-profile');
    },
    true
  );

  function n(v) {
    return Number(v).toLocaleString('en-US');
  }

  function row(label, help, ctl) {
    return (
      '<div class="set-row"><div class="set-row-text"><div class="set-row-label">' + label + '</div>' + (help ? '<p class="set-row-help">' + help + '</p>' : '') + '</div>' +
        '<div class="set-row-ctl">' + ctl + '</div></div>'
    );
  }

  function select(value, what) {
    return '<button type="button" class="set-select" data-toast="Mockup: ' + esc(what || 'opens the list') + '"><span>' + esc(value) + '</span>' + icon('chevron-down', 12) + '</button>';
  }

  function seg(options, on, what) {
    return '<span class="seg" role="radiogroup" aria-label="' + esc(what) + '">' + options.map(function (o) {
      return '<button type="button" class="seg-item' + (o === on ? ' is-on' : '') + '" role="radio" aria-checked="' + (o === on) + '"' + (o === on ? '' : ' data-toast="Mockup: ' + esc(what) + ' set to ' + esc(o) + '"') + '>' + esc(o) + '</button>';
    }).join('') + '</span>';
  }

  function toggle(on, what) {
    return '<button type="button" class="switch' + (on ? ' is-on' : '') + '" role="switch" aria-checked="' + on + '" aria-label="' + esc(what) + '" data-toast="Mockup: ' + esc(what) + ' turned ' + (on ? 'off' : 'on') + '" style="border:0;padding:0;cursor:pointer"></button>';
  }

  // ─── Sections (§7) ────────────────────────────────────────────────────
  function engineSection() {
    var e = fx().engine;
    var status = Mock.state.engine === 'missing'
      ? row('Status', 'The browser engine is not installed on this machine.', '<code class="code" style="padding:4px 8px">' + esc(e.setupCommand) + '</code><button type="button" class="btn btn-sm" data-toast="Copied">' + icon('copy', 12) + 'Copy</button>')
      : row('Status', 'The browser engine runs headless on this machine and streams each tab to the pane.', '<span class="mono">' + esc(e.version) + ' · ' + esc(e.mode) + ' · ' + esc(e.status) + '</span>');
    return (
      '<section class="set-section" id="set-engine"><h2>Engine</h2>' + status +
        row('Executable override', 'Leave empty to use the browser engine that <span class="mono">pan browser setup</span> installed.', '<span class="set-input">Use the installed engine</span>') +
        row('Open tabs', 'Tabs agents open count toward their own limit.', '<span class="mono">' + e.tabs.open + ' of ' + e.tabs.max + ' (agents: ' + e.tabs.agentOpen + ' of ' + e.tabs.agentMax + ')</span>') +
      '</section>'
    );
  }

  function generalSection() {
    return (
      '<section class="set-section" id="set-general"><h2>General</h2>' +
        row('Search engine', 'Used by the address bar. Custom takes a URL with <span class="mono">%s</span> where the search words go.', select('DuckDuckGo', 'lists DuckDuckGo, Google, Bing, Brave, Kagi, Ecosia, Custom')) +
        row('Open links from conversations and terminals in', 'Shift-click opens the other one.', seg(['Overdeck browser', 'System browser'], 'Overdeck browser', 'Open links in')) +
        row('Home page', 'What a new tab shows.', seg(['New-tab page', 'URL'], 'New-tab page', 'Home page')) +
        row('Default zoom', '', select('100%', 'lists zoom levels')) +
        row('Default appearance', 'Asks pages for a light or dark theme.', seg(['System', 'Light', 'Dark'], 'System', 'Default appearance')) +
        row('Default viewport', 'Device presets live in the toolbar ⋯ menu.', select('Fill', 'lists viewport presets')) +
      '</section>'
    );
  }

  function profilesSection() {
    var rows = fx()
      .profiles.map(function (p) {
        var del = p.builtIn
          ? '<button type="button" class="btn btn-sm btn-ghost" disabled title="Built-in profiles cannot be deleted">Delete</button>'
          : '<button type="button" class="btn btn-sm btn-ghost" data-toast="Mockup: asks before deleting ' + esc(p.name) + '">Delete</button>';
        return (
          '<tr><td>' + esc(p.name) + (p.id === fx().activeProfile ? ' <span class="badge">default</span>' : '') + '</td><td>' + esc(p.kind) + '</td><td class="num">' + n(p.cookies) + '</td>' +
            '<td class="muted">' + esc(p.source) + '</td><td><div class="btn-row">' +
              '<button type="button" class="btn btn-sm btn-ghost" data-toast="Mockup: rename ' + esc(p.name) + '">Rename</button>' +
              '<a href="#" class="btn btn-sm btn-ghost" data-go="settings.clear-confirm" data-clear-profile="' + esc(p.id) + '">Clear data</a>' + del +
            '</div></td></tr>'
        );
      })
      .join('');
    return (
      '<section class="set-section" id="set-profiles"><h2>Profiles</h2>' +
        '<table class="set-table" aria-label="Profiles"><thead><tr><th>Name</th><th>Kind</th><th style="text-align:right">Cookies</th><th>Source</th><th></th></tr></thead><tbody>' + rows + '</tbody></table>' +
        '<div style="padding:0 12px 6px"><a href="#" class="btn btn-sm" data-go="profiles.new">' + icon('plus', 12) + 'Add profile</a></div>' +
        row('Default profile', 'New tabs use it unless the rule below says otherwise.', select('Default', 'lists profiles')) +
        row('New tabs use', '', seg(['Shared Default', 'One per project', 'One per workspace'], 'Shared Default', 'New tabs use')) +
        '<p class="set-note">Tabs on a linked machine keep a separate cookie jar for that machine.</p>' +
      '</section>'
    );
  }

  function cookiesSection() {
    var imp = fx().cookieImport;
    return (
      '<section class="set-section" id="set-cookies"><h2>Session &amp; cookies</h2>' +
        row('Import cookies', esc(imp.lastImport) + '.', '<a href="#" class="btn btn-sm" data-go="import.source">' + icon('cookie', 12) + 'Import cookies…</a>') +
        row('Clear cookies', 'Signs the Default profile out of every site.', '<a href="#" class="btn btn-sm" data-go="settings.clear-confirm" data-clear-profile="default">Clear cookies…</a><button type="button" class="btn btn-sm btn-ghost" data-toast="Mockup: asks before clearing Google cookies">Clear Google cookies…</button>') +
        row('Keep sign-ins that end when the browser closes', 'Keeps session cookies across engine restarts.', toggle(true, 'Keep session sign-ins')) +
        '<p class="set-note">Cookies are copied once into the profile you choose. Google sign-ins are never imported.</p>' +
      '</section>'
    );
  }

  function sitesSection() {
    var f = fx();
    var perms = f.sitePermissions
      .map(function (s) {
        return '<tr><td class="mono">' + esc(s.site) + '</td><td>' + s.camera + '</td><td>' + s.microphone + '</td><td>' + s.location + '</td><td>' + s.notifications + '</td><td>' + s.clipboard + '</td></tr>';
      })
      .join('');
    var looks = f.sitePermissions
      .map(function (s) {
        return '<tr><td class="mono">' + esc(s.site) + '</td><td>' + esc(s.zoom) + '</td><td>' + esc(s.appearance) + '</td><td><div class="btn-row"><button type="button" class="btn btn-sm btn-ghost" data-toast="Mockup: resets ' + esc(s.site) + '">Reset</button></div></td></tr>';
      })
      .join('');
    var certs = f.certificates
      .map(function (c) {
        return '<tr><td class="mono">' + esc(c.host) + '</td><td>' + esc(c.issuer) + '</td><td>' + esc(c.profile) + '</td><td><div class="btn-row"><button type="button" class="btn btn-sm btn-ghost" data-toast="Mockup: forgets the certificate for ' + esc(c.host) + '">Forget</button></div></td></tr>';
      })
      .join('');
    return (
      '<section class="set-section" id="set-sites"><h2>Site settings</h2>' +
        '<p class="eyebrow set-sub-h">Permissions</p>' +
        '<table class="set-table" aria-label="Site permissions"><thead><tr><th>Site</th><th>Camera</th><th>Microphone</th><th>Location</th><th>Notifications</th><th>Clipboard</th></tr></thead><tbody>' + perms + '</tbody></table>' +
        '<p class="eyebrow set-sub-h">Zoom and appearance</p>' +
        '<table class="set-table" aria-label="Per-site zoom and appearance"><thead><tr><th>Site</th><th>Zoom</th><th>Appearance</th><th></th></tr></thead><tbody>' + looks + '</tbody></table>' +
        '<p class="eyebrow set-sub-h">Trusted certificates</p>' +
        '<table class="set-table" aria-label="Trusted certificates"><thead><tr><th>Site</th><th>Issuer</th><th>Profile</th><th></th></tr></thead><tbody>' + certs + '</tbody></table>' +
      '</section>' +
      '<section class="set-section" id="set-identity"><h2>Browser identity</h2>' +
        row('User agent', 'Takes effect for new tabs.', seg(['Standard', 'Chrome-compatible'], 'Standard', 'User agent')) +
      '</section>'
    );
  }

  function passkeyLine() {
    var os = Mock.state.os;
    if (os === 'mac') return 'Touch ID passkeys open in your system browser unless you use the desktop app.';
    if (os === 'win') return 'Windows Hello works through Chromium.';
    return 'USB security keys work. Platform passkeys open in your system browser.';
  }

  function passwordsSection() {
    var rows = fx()
      .passwords.map(function (p) {
        return (
          '<tr><td class="mono">' + esc(p.site) + '</td><td>' + esc(p.username) + '</td><td class="mono" aria-label="Password hidden">••••••••</td><td>' + esc(p.lastUsed) + '</td>' +
            '<td><div class="btn-row"><button type="button" class="btn btn-sm btn-ghost" title="Asks for your system password" data-toast="Mockup: asks for your system password first">Reveal</button>' +
            '<button type="button" class="btn btn-sm btn-ghost" data-toast="Mockup: asks before deleting the login">Delete</button></div></td></tr>'
        );
      })
      .join('');
    return (
      '<section class="set-section" id="set-passwords"><h2>Passwords &amp; passkeys</h2>' +
        row('Offer to save passwords', 'Saved logins stay on this machine, per profile.', toggle(true, 'Offer to save passwords')) +
        '<table class="set-table" aria-label="Saved logins"><thead><tr><th>Site</th><th>Username</th><th>Password</th><th>Last used</th><th></th></tr></thead><tbody>' + rows + '</tbody></table>' +
        '<div style="display:flex;gap:6px;padding:0 12px 6px"><button type="button" class="btn btn-sm" data-toast="Mockup: imports passwords from Chrome">Import from Chrome</button><button type="button" class="btn btn-sm" data-toast="Mockup: opens a file picker for a CSV file">Import a CSV file</button></div>' +
        row('Passkeys', passkeyLine(), '') +
      '</section>'
    );
  }

  function agentsSection() {
    var f = fx();
    var overrides = f.projects
      .map(function (p) {
        var on = p.key === f.project;
        return row('<span class="mono">' + esc(p.name) + '</span>', on ? 'Uses the default' : 'Agents in this project cannot open tabs', toggle(on, 'Browser use for ' + p.name));
      })
      .join('');
    return (
      '<section class="set-section" id="set-agents"><h2>Agents &amp; memory</h2>' +
        row('Let agents use the browser', 'Agents open, read and drive tabs in their own owner scope.', toggle(true, 'Agent browser use')) +
        '<p class="eyebrow set-sub-h">Per-project overrides</p>' + overrides +
        '<p class="set-note">Agents can read notes you have not sent yet when they look at a tab.</p>' +
        row('Free tabs hidden for more than', 'Closes agent tabs nobody has looked at. 1 to 168 hours.', '<span class="set-input" style="min-width:90px;justify-content:flex-end">4</span><span class="muted">hours</span>') +
        '<p class="eyebrow set-sub-h">Captures</p>' +
        row('Keep screenshots and recordings for', '', select('30 days', 'lists retention periods')) +
        row('Recording frame rate', '', seg(['30', '60'], '30', 'Frame rate')) +
        row('Show key presses and clicks in recordings', '', toggle(true, 'Show input in recordings')) +
      '</section>'
    );
  }

  // ─── Page ─────────────────────────────────────────────────────────────
  function renderPage(root, ctx, sectionId) {
    ui.style('settings', CSS);
    if (pendingSection && sectionId === 'engine' && pendingSection === 'general') sectionId = 'general';
    pendingSection = null;
    var frame = Mock.frame.render(root, { stage: 'settings' });
    var navItems = NAV.map(function (label) {
      if (label === 'Browser') return '<a href="#" class="is-active" data-go="settings.browser" aria-current="page">' + esc(label) + '</a>';
      return '<button type="button" data-toast="Mockup: scrolls to ' + esc(label) + '">' + esc(label) + '</button>';
    }).join('');
    var activeTab = sectionId === 'identity' ? 'sites' : sectionId;
    var tabs = SECTIONS.map(function (s) {
      return '<a href="#" class="set-tab' + (s.id === activeTab ? ' is-active' : '') + '" data-go="' + s.state + '" data-section="' + s.id + '">' + esc(s.label) + '</a>';
    }).join('');
    frame.body.innerHTML =
      '<div class="set-layout">' +
        '<nav class="set-nav" aria-label="Settings sections">' + navItems + '</nav>' +
        '<div class="set-main">' +
          '<header class="set-head"><h1>Settings</h1><span class="set-saved">All changes saved</span><a href="#" data-go="pane.page">Back to the browser</a></header>' +
          '<p class="set-page-title">' + icon('globe', 16) + 'Browser</p>' +
          '<p class="set-page-sub">The browser pane, its profiles and what agents may do with it.</p>' +
          '<nav class="set-tabs" aria-label="Browser settings">' + tabs + '</nav>' +
          engineSection() + generalSection() + profilesSection() + cookiesSection() + sitesSection() + passwordsSection() + agentsSection() +
        '</div>' +
      '</div>';
    var target = frame.body.querySelector('#set-' + sectionId);
    if (target && sectionId !== 'engine') frame.body.scrollTop = target.offsetTop - 50;
    return frame;
  }

  function page(sectionId) {
    return function (root, ctx) {
      renderPage(root, ctx, sectionId);
    };
  }

  // ─── 49 settings.clear-confirm ────────────────────────────────────────
  function renderClearConfirm(root, ctx) {
    renderPage(root, ctx, 'cookies');
    var profiles = fx().profiles;
    var p = profiles.filter(function (x) { return x.id === clearProfileId; })[0] || profiles[0];
    Mock.openModal({
      title: 'Clear all cookies in ' + p.name + '?',
      body:
        '<p>This removes ' + n(p.cookies) + ' cookies from the <strong style="font-weight:500">' + esc(p.name) + '</strong> profile.</p>' +
        '<ul style="margin:10px 0 0;padding-left:18px;list-style:disc;display:flex;flex-direction:column;gap:4px">' +
          '<li>Every tab that uses ' + esc(p.name) + ' is signed out of every site, agents\' tabs included.</li>' +
          '<li>Saved passwords, history and site settings stay.</li>' +
          '<li>This cannot be undone. Import cookies again to sign back in.</li>' +
        '</ul>',
      actions: [
        { label: 'Cancel', go: 'settings.cookies' },
        { label: 'Clear cookies', go: 'settings.cookies', toast: 'Cleared ' + n(p.cookies) + ' cookies from ' + p.name, destructive: true },
      ],
      escTo: 'settings.cookies',
    });
  }

  Mock.registerScene('settings', {
    'settings.browser': { render: page('engine'), escTo: 'pane.page' },
    'settings.profiles': { render: page('profiles'), escTo: 'pane.page' },
    'settings.cookies': { render: page('cookies'), escTo: 'pane.page' },
    'settings.sites': { render: page('sites'), escTo: 'pane.page' },
    'settings.passwords': { render: page('passwords'), escTo: 'pane.page' },
    'settings.agents': { render: page('agents'), escTo: 'pane.page' },
    'settings.clear-confirm': { render: renderClearConfirm, escTo: 'settings.cookies' },
  });
})();
