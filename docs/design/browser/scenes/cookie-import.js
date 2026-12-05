// Cookie-import wizard (PRD §6 rows 35–42, D-10): one "Import cookies" modal
// over the state that opened it, with a step indicator. The source list
// depends on the OS control. Steps that wait for a person (close the browser,
// unlock the keyring, grant Full Disk Access) are amber; the done summary is
// emerald; nothing else is colored.
//
// The wizard draws over ctx.opener (the state that opened it; it stays fixed
// while the user moves between import.* steps). Cancel and Done return there.
// A wizard loaded directly by URL opens over settings.cookies.
(function () {
  'use strict';

  var ui = Mock.ui;
  var esc = ui.esc;
  var icon = ui.icon;

  var CSS = [
    '.wiz-steps { display: flex; align-items: center; gap: 6px; margin: 0 0 14px; font-size: 12px; color: var(--muted-foreground); }',
    '.wiz-step { display: inline-flex; align-items: center; gap: 6px; }',
    '.wiz-step-n { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; border: 1px solid var(--border); border-radius: 50%; font-size: 11px; }',
    '.wiz-step.is-current { color: var(--foreground); font-weight: 500; }',
    '.wiz-step.is-current .wiz-step-n { border-color: var(--foreground); background: var(--foreground); color: var(--background); }',
    '.wiz-step.is-done .wiz-step-n { border-color: color-mix(in srgb, var(--foreground) 40%, transparent); }',
    '.wiz-step-sep { flex: 0 0 16px; height: 1px; background: var(--border); }',
    '.wiz-body { display: flex; flex-direction: column; gap: 12px; font-size: 13px; }',
    '.wiz-lede { color: var(--body-foreground); }',
    '.src-list { border: 1px solid var(--border); border-radius: var(--radius-md); overflow: hidden; }',
    '.src-row { display: flex; align-items: center; gap: 10px; min-height: 44px; padding: 7px 12px; border-top: 1px solid var(--border); color: var(--foreground); text-decoration: none; }',
    '.src-row:first-child { border-top: 0; }',
    'a.src-row:hover { background: color-mix(in srgb, var(--muted) 60%, transparent); }',
    '.src-row.is-disabled { color: var(--muted-foreground); }',
    '.src-radio { flex: 0 0 14px; width: 14px; height: 14px; border: 1.5px solid var(--input); border-radius: 50%; }',
    '.src-row.is-disabled .src-radio { border-style: dashed; }',
    '.src-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; line-height: 1.35; }',
    '.src-sub { font-size: 12px; color: var(--muted-foreground); }',
    '.src-go { font-size: 12px; color: var(--muted-foreground); white-space: nowrap; }',
    '.src-why { font-size: 12px; white-space: nowrap; }',
    '.wiz-step-card { display: flex; flex-direction: column; gap: 8px; }',
    '.wiz-steps-list { margin: 0; padding-left: 18px; list-style: decimal; color: var(--body-foreground); font-size: 12.5px; }',
    '.wiz-steps-list li + li { margin-top: 3px; }',
    '.domain-chips { display: flex; flex-wrap: wrap; gap: 4px; }',
    '.domain-chip { display: inline-flex; align-items: center; height: 22px; padding: 0 7px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--card); font-family: var(--font-mono); font-size: 11px; }',
    '.target-opt { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border: 1px solid var(--border); border-radius: var(--radius-md); }',
    '.target-opt.is-on { border-color: color-mix(in srgb, var(--foreground) 40%, transparent); background: var(--muted); }',
    '.target-opt .input, .target-opt .select { margin-left: auto; width: 200px; }',
    '.progress { height: 6px; border-radius: 3px; background: color-mix(in srgb, var(--foreground) 10%, transparent); overflow: hidden; }',
    '.progress > span { display: block; width: 62%; height: 100%; background: var(--info); }',
    '.wiz-muted { font-size: 12px; color: var(--muted-foreground); }',
  ].join('\n');

  var STEPS = ['Source', 'Configure', 'Import', 'Done'];
  var STEP_OF = {
    'import.source': 0,
    'import.quit': 0,
    'import.keychain': 0,
    'import.fda': 0,
    'import.blocked': 0,
    'import.configure': 1,
    'import.progress': 2,
    'import.done': 3,
  };

  function fx() {
    return Mock.fixtures();
  }

  function n(v) {
    return Number(v).toLocaleString('en-US');
  }

  // The state the wizard returns to.
  function home(ctx) {
    var o = ctx && ctx.opener;
    return o && Mock.catalog[o] && Mock.catalog[o].scene !== 'cookie-import' ? o : 'settings.cookies';
  }

  function stepsHtml(id) {
    var cur = STEP_OF[id];
    return (
      '<div class="wiz-steps" aria-label="Step ' + (cur + 1) + ' of 4">' +
        STEPS.map(function (s, i) {
          var cls = 'wiz-step' + (i === cur ? ' is-current' : i < cur ? ' is-done' : '');
          return (i ? '<span class="wiz-step-sep" aria-hidden="true"></span>' : '') + '<span class="' + cls + '"><span class="wiz-step-n">' + (i + 1) + '</span>' + s + '</span>';
        }).join('') +
      '</div>'
    );
  }

  function open(root, ctx, body, actions, escTo) {
    ui.style('cookie-import', CSS);
    Mock.renderState(home(ctx), root);
    var cancel = home(ctx);
    var all = [{ label: 'Cancel', go: cancel }].concat(actions || []);
    return Mock.openModal({ title: 'Import cookies', body: stepsHtml(ctx.id) + '<div class="wiz-body">' + body + '</div>', actions: all, escTo: escTo || cancel, wide: true });
  }

  // The source picked in import.source (or import.blocked). Later steps name
  // it; a step loaded directly by URL uses the fixture's Chrome · Default.
  var chosen = null;
  document.addEventListener(
    'click',
    function (e) {
      var row = e.target.closest('[data-source], [data-json-source]');
      if (!row) return;
      if (row.hasAttribute('data-json-source')) {
        chosen = { json: true };
        return;
      }
      var parts = row.getAttribute('data-source').split(' · ');
      chosen = { browser: parts[0], profile: parts[1] };
    },
    true
  );

  function source() {
    var f = fx();
    var imp = f.cookieImport;
    var c = chosen || imp.source;
    if (c.json) return { label: 'cookies.json', machineNote: 'The file was read on this machine', cookies: imp.total, json: true };
    var match = []
      .concat(f.browsers.linux, f.browsers.mac, f.browsers.win)
      .filter(function (b) { return b.browser === c.browser && b.profile === c.profile; })[0];
    return { label: c.browser + ' · ' + c.profile, machineNote: c.browser + ' is on this machine', cookies: match ? match.cookies : imp.total };
  }

  function browserName() {
    var c = chosen || fx().cookieImport.source;
    return c.json ? 'Chrome' : c.browser;
  }

  function skippedCount() {
    var imp = fx().cookieImport;
    return imp.skippedGoogle + imp.skippedInvalid;
  }

  function sourceTarget(b) {
    if (b.needsFullDiskAccess) return 'import.fda';
    if (b.browser === 'Firefox') return 'import.configure';
    return 'import.quit';
  }

  // ─── 35 import.source ─────────────────────────────────────────────────
  function renderSource(root, ctx) {
    var os = Mock.state.os;
    var rows = fx()
      .browsers[os].map(function (b) {
        var label = esc(b.browser) + ' · ' + esc(b.profile);
        if (!b.selectable) {
          return (
            '<div class="src-row is-disabled"><span class="src-radio" aria-hidden="true" title="Not selectable"></span>' +
              '<span class="src-main"><span>' + label + '</span><span class="src-sub">' + n(b.cookies) + ' cookies · can\'t be read: ' + esc(b.reason) + '</span></span>' +
              '<a href="#" class="src-why" data-go="import.blocked">Why?</a></div>'
          );
        }
        var sub = n(b.cookies) + ' cookies' + (b.needsFullDiskAccess ? ' · needs Full Disk Access' : '');
        return (
          '<a href="#" class="src-row" role="radio" aria-checked="false" data-source="' + esc(b.browser + ' · ' + b.profile) + '" data-go="' + sourceTarget(b) + '">' +
            '<span class="src-radio" aria-hidden="true"></span>' +
            '<span class="src-main"><span>' + label + '</span><span class="src-sub">' + sub + '</span></span>' +
            '<span class="src-go">Continue ›</span></a>'
        );
      })
      .join('');
    var machine = fx().machine.name;
    open(
      root,
      ctx,
      '<p class="wiz-lede">Copy sign-ins from a browser on this machine (<span class="mono">' + esc(machine) + '</span>) into an Overdeck browser profile, so agents and you start signed in.</p>' +
        '<div class="src-list" role="radiogroup" aria-label="Browsers on this machine">' + rows +
          '<a href="#" class="src-row" data-json-source data-go="import.configure" data-toast="Mockup: reads cookies.json">' + icon('download', 14) +
            '<span class="src-main"><span>Import from a JSON file…</span><span class="src-sub">An export from a browser extension</span></span><span class="src-go">Choose file ›</span></a>' +
        '</div>' +
        '<div class="notice">' + icon('shield', 14) + '<span>Google sign-ins are never imported. Sign in to Google in this browser.</span></div>'
    );
  }

  // ─── 36 import.quit ───────────────────────────────────────────────────
  function renderQuit(root, ctx) {
    var name = browserName();
    open(
      root,
      ctx,
      '<div class="notice notice-needs-you">' + icon('alert', 15) + '<div class="wiz-step-card"><strong style="font-weight:500">Close ' + esc(name) + ' to import its cookies</strong>' +
        '<span>' + esc(name) + ' locks its cookie file while it runs. Quit ' + esc(name) + ', then check again; you can reopen it when the import is done.</span></div></div>',
      [
        { label: 'Back', go: 'import.source' },
        { label: 'Check again', go: 'import.keychain', primary: true },
      ]
    );
  }

  // ─── 37 import.keychain ───────────────────────────────────────────────
  function keyringText() {
    var name = browserName();
    var os = Mock.state.os;
    if (os === 'mac') return ['Allow Keychain access to read ' + name + '\'s cookies', 'macOS asks whether Overdeck may use "' + name + ' Safe Storage". Choose Allow, then try again.'];
    if (os === 'win') return ['Windows is decrypting ' + name + '\'s cookies', 'Windows asks for your sign-in if this account is locked. Approve it, then try again.'];
    return ['Unlock your keyring to read ' + name + '\'s cookies', name + ' keeps its cookie key in the Secret Service (GNOME Keyring or KWallet). Approve the prompt your desktop shows, then try again.'];
  }

  function renderKeychain(root, ctx) {
    var t = keyringText();
    open(
      root,
      ctx,
      '<div class="notice notice-needs-you">' + icon('key', 15) + '<div class="wiz-step-card"><strong style="font-weight:500">' + esc(t[0]) + '</strong><span>' + esc(t[1]) + '</span></div></div>',
      [
        { label: 'Back', go: 'import.source' },
        { label: 'Try again', go: 'import.configure', primary: true },
      ]
    );
  }

  // ─── 38 import.fda ────────────────────────────────────────────────────
  function renderFda(root, ctx) {
    open(
      root,
      ctx,
      '<div class="notice notice-needs-you">' + icon('lock', 15) + '<div class="wiz-step-card"><strong style="font-weight:500">Allow Full Disk Access so Overdeck can read Safari cookies</strong>' +
        '<span>macOS keeps Safari\'s cookies in a protected folder.</span>' +
        '<ol class="wiz-steps-list"><li>Open System Settings → Privacy &amp; Security → Full Disk Access.</li><li>Turn on Overdeck.</li><li>Come back and check again.</li></ol>' +
        '<span><button type="button" class="btn btn-sm" data-toast="Mockup: opens System Settings at Full Disk Access">' + icon('external', 12) + 'Open System Settings</button></span></div></div>',
      [
        { label: 'Back', go: 'import.source' },
        { label: 'Check again', go: 'import.configure', primary: true },
      ]
    );
  }

  // ─── 39 import.configure ──────────────────────────────────────────────
  function renderConfigure(root, ctx) {
    var f = fx();
    var imp = f.cookieImport;
    var laptop = (f.linkedMachines[0] || {}).name || 'laptop';
    var src = source();
    var chips = imp.domains.map(function (d) { return '<span class="domain-chip">' + esc(d) + '</span>'; }).join('') + '<span class="domain-chip">+' + imp.moreDomains + ' more</span>';
    open(
      root,
      ctx,
      '<p class="wiz-lede">From <strong style="font-weight:500">' + esc(src.label) + '</strong> · ' + n(src.cookies) + ' cookies</p>' +
        '<div class="field"><span class="field-label">Import into</span>' +
          '<label class="target-opt"><span class="src-radio" aria-hidden="true"></span>New profile<span class="input" style="margin-left:auto;width:200px;display:flex;align-items:center;color:var(--muted-foreground)">' + esc(src.label) + '</span></label>' +
          '<label class="target-opt is-on"><span class="src-radio" style="border-width:4px;border-color:var(--foreground)" aria-hidden="true"></span>Existing profile' +
            '<span class="select" style="margin-left:auto;width:200px;display:flex;align-items:center;justify-content:space-between">' + esc(imp.target) + icon('chevron-down', 12) + '</span></label>' +
        '</div>' +
        '<p class="wiz-muted">' + icon('monitor', 12) + ' ' + esc(src.machineNote) + ' (<span class="mono">' + esc(f.machine.name) + '</span>). Tabs on <span class="mono">' + esc(laptop) + '</span> keep their own cookies.</p>' +
        '<div class="field"><span class="field-label">Sites in this import</span><div class="domain-chips">' + chips + '</div>' +
          '<span class="field-help">Google sign-ins are skipped.</span></div>',
      [
        { label: 'Back', go: 'import.source' },
        { label: 'Import', go: 'import.progress', primary: true },
      ]
    );
  }

  // ─── 40 import.progress ───────────────────────────────────────────────
  function renderProgress(root, ctx) {
    var total = source().cookies;
    var dialog = open(
      root,
      ctx,
      '<p class="wiz-lede">Importing ' + n(total) + ' cookies…</p>' +
        '<div class="progress" role="progressbar" aria-valuenow="62" aria-valuemin="0" aria-valuemax="100"><span></span></div>' +
        '<p class="wiz-muted">' + n(Math.round(total * 0.62)) + ' of ' + n(total) + ' · reading <span class="mono">github.com</span></p>',
      [{ label: 'Continue (mockup only)', go: 'import.done', primary: true }],
      'import.progress'
    );
    // Close and Cancel are disabled while the import runs.
    var cancel = dialog.querySelector('.modal-actions .btn');
    cancel.disabled = true;
    cancel.removeAttribute('data-go');
    cancel.title = 'Available when the import finishes';
    var x = dialog.querySelector('.modal-x');
    x.disabled = true;
    x.removeAttribute('data-go');
  }

  // ─── 41 import.done ───────────────────────────────────────────────────
  function renderDone(root, ctx) {
    var imp = fx().cookieImport;
    var skipped = imp.skippedDomains.slice(0, 20).map(function (d) { return '<span class="domain-chip">' + esc(d) + '</span>'; }).join('');
    open(
      root,
      ctx,
      '<div class="notice notice-done">' + icon('check', 15) + '<span>Imported ' + n(source().cookies - skippedCount()) + ' cookies into ' + esc(imp.target) + '. Skipped ' + (imp.skippedGoogle + imp.skippedInvalid) + ': ' + imp.skippedGoogle + ' Google, ' + imp.skippedInvalid + ' invalid.</span></div>' +
        '<div class="field"><span class="field-label">Skipped sites</span><div class="domain-chips">' + skipped + '</div></div>',
      [
        { label: 'Open a tab with this profile', go: 'pane.page' },
        { label: 'Done', go: home(ctx), primary: true },
      ]
    ).querySelector('.modal-actions .btn').remove();
  }

  // ─── 42 import.blocked ────────────────────────────────────────────────
  function renderBlocked(root, ctx) {
    var dialog = open(
      root,
      ctx,
      '<div class="notice">' + icon('lock', 15) + '<div class="wiz-step-card"><strong style="font-weight:500">Chrome\'s cookies can\'t be read on Windows</strong>' +
        '<span>Chrome 127 and later lock them with an app-bound key. Import from Firefox or a JSON file instead.</span></div></div>',
      [
        { label: 'Back', go: 'import.source' },
        { label: 'Import a JSON file', go: 'import.configure', toast: 'Mockup: reads cookies.json' },
        { label: 'Import from Firefox', go: 'import.configure', primary: true },
      ]
    );
    var buttons = dialog.querySelectorAll('.modal-actions .btn');
    buttons[buttons.length - 2].setAttribute('data-json-source', '');
    buttons[buttons.length - 1].setAttribute('data-source', 'Firefox · default-release');
  }

  function escHome(ctx) {
    return home(ctx);
  }

  Mock.registerScene('cookie-import', {
    'import.source': { render: renderSource, escTo: escHome },
    'import.quit': { render: renderQuit, escTo: escHome },
    'import.keychain': { render: renderKeychain, escTo: escHome },
    'import.fda': { render: renderFda, escTo: escHome },
    'import.configure': { render: renderConfigure, escTo: escHome },
    'import.progress': { render: renderProgress, escTo: 'import.progress' },
    'import.done': { render: renderDone, escTo: escHome },
    'import.blocked': { render: renderBlocked, escTo: escHome },
  });
})();
