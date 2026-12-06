// Pane overlay and error states (PRD §6 rows 13–22, colors per D-10): agent
// control, the prompts Overdeck draws for the page (dialog, HTTP sign-in,
// <select> menu, site permission, save password, passkey), and the engine
// missing, load failure and certificate error pages.
(function () {
  'use strict';

  var ui = Mock.ui;
  var esc = ui.esc;
  var icon = ui.icon;

  var CSS = [
    /* Agent cursor (blue: a machine is working) */
    '.agent-cursor { position: absolute; display: flex; align-items: flex-start; gap: 2px; color: var(--info); pointer-events: none; }',
    '.agent-cursor svg { filter: drop-shadow(0 1px 1px rgba(0, 0, 0, 0.25)); }',
    '.agent-cursor-label { margin-top: 14px; padding: 1px 6px; border-radius: var(--radius-sm); background: var(--info); color: var(--primary-foreground); font-family: var(--font-mono); font-size: 11px; white-space: nowrap; }',

    /* Prompts drawn by Overdeck over the stream */
    '.page-scrim { position: absolute; inset: 0; display: flex; align-items: flex-start; justify-content: center; padding-top: 72px; background: var(--overlay-scrim); }',
    '.prompt { width: 380px; max-width: calc(100% - 24px); border: 1px solid var(--border-overlay); border-radius: var(--radius); background: var(--surface-overlay); box-shadow: var(--shadow-overlay); color: var(--foreground); }',
    '.prompt-body { padding: 14px 16px 6px; display: flex; flex-direction: column; gap: 10px; font-size: 13px; }',
    '.prompt-origin { font-size: 12px; color: var(--muted-foreground); }',
    '.prompt-origin .mono { color: var(--foreground); }',
    '.prompt-title { font-size: 14px; font-weight: 500; }',
    '.prompt-actions { display: flex; justify-content: flex-end; gap: 8px; padding: 10px 16px 14px; }',
    '.prompt-caption { padding: 8px 16px; border-top: 1px solid var(--border); font-size: 11.5px; color: var(--muted-foreground); }',
    '.prompt-anchored { position: absolute; top: 8px; }',
    '.prompt-field { display: flex; align-items: center; height: 30px; padding: 0 9px; border: 1px solid var(--input); border-radius: var(--radius-md); background: var(--background); font-size: 12.5px; }',
    '.prompt-check { display: flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--body-foreground); }',
    '.checkbox { display: inline-flex; align-items: center; justify-content: center; width: 15px; height: 15px; border: 1px solid var(--input); border-radius: 3px; background: var(--background); }',
    '.checkbox.is-on { border-color: var(--foreground); background: var(--foreground); color: var(--background); }',
    '.select-menu { position: absolute; min-width: 180px; padding: 4px; }',

    /* Passkey banner (amber: a person must act) */
    '.passkey-banner { position: absolute; top: 0; left: 0; right: 0; display: flex; align-items: center; gap: 10px; padding: 9px 12px; border-bottom: 1px solid color-mix(in srgb, var(--warning) 32%, transparent); background: color-mix(in srgb, var(--warning) 8%, var(--card)); font-size: 12.5px; color: var(--foreground); }',
    '.passkey-banner > .icon { color: var(--state-needs-you-foreground); }',
    '.passkey-banner-text { flex: 1 1 auto; min-width: 0; }',

    /* Full-pane messages (engine missing, load failed, certificate) */
    '.pane-message { max-width: 520px; margin: 0 auto; padding: 72px 28px 40px; display: flex; flex-direction: column; gap: 12px; color: var(--body-foreground); }',
    '.pane-message > .icon { color: var(--muted-foreground); }',
    '.pane-message h2 { font-size: 17px; font-weight: 500; color: var(--foreground); }',
    /* The one failure line: --destructive marks it, the darker foreground keeps the text readable. */
    '.pane-message h2.is-failure { padding-left: 10px; border-left: 3px solid var(--destructive); color: var(--destructive-foreground); }',
    '.pane-message-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; }',
    '.pane-message .code-row { display: flex; align-items: stretch; gap: 8px; }',
    '.pane-message .code-row .code { flex: 1 1 auto; }',
    '.cert-details { display: grid; grid-template-columns: 110px minmax(0, 1fr); gap: 4px 12px; padding: 10px 12px; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--card); font-size: 12.5px; }',
    '.cert-details dt { color: var(--muted-foreground); }',
    '.cert-details dd { margin: 0; font-family: var(--font-mono); font-size: 12px; }',
    '.pane-message-note { font-size: 12px; color: var(--muted-foreground); }',
  ].join('\n');

  function fx() {
    return Mock.fixtures();
  }

  // Position of an element relative to the overlay layer.
  function rel(h, el) {
    var o = h.overlay.getBoundingClientRect();
    var r = el.getBoundingClientRect();
    return { left: r.left - o.left, top: r.top - o.top, right: r.right - o.left, bottom: r.bottom - o.top, width: r.width, height: r.height };
  }

  function scrimPrompt(h, html) {
    var scrim = ui.el('<div class="page-scrim">' + html + '</div>');
    h.overlay.appendChild(scrim);
    return scrim;
  }

  function origin() {
    return fx().site.host;
  }

  // ─── 13 pane.agent-control ────────────────────────────────────────────
  function renderAgentControl(root) {
    ui.style('pane-states', CSS);
    var h = Mock.pane.render(root, { tab: 'checkout', control: 'agent' });
    var target = h.page && h.page.querySelector('.site-btn-brand');
    var pos = target ? rel(h, target) : { left: 120, top: 160, width: 0, height: 0 };
    var cursor = ui.el(
      '<div class="agent-cursor" aria-label="Agent cursor: ' + esc(fx().issue.agent.label) + '">' +
        '<svg width="18" height="20" viewBox="0 0 18 20" aria-hidden="true"><path d="M1 1l15 8-6.5 1.8L6.8 18z" fill="currentColor" stroke="var(--card)" stroke-width="1.2" stroke-linejoin="round"/></svg>' +
        '<span class="agent-cursor-label">' + esc(fx().issue.agent.label) + '</span>' +
      '</div>'
    );
    cursor.style.left = Math.round(pos.left + pos.width * 0.3) + 'px';
    cursor.style.top = Math.round(pos.top + pos.height * 0.5) + 'px';
    h.overlay.appendChild(cursor);
  }

  // ─── 14 pane.prompt-dialog ────────────────────────────────────────────
  function renderPromptDialog(root) {
    ui.style('pane-states', CSS);
    var h = Mock.pane.render(root, { tab: 'orders' });
    scrimPrompt(
      h,
      '<div class="prompt" role="alertdialog" aria-label="Page dialog">' +
        '<div class="prompt-body"><p class="prompt-origin"><span class="mono">' + esc(origin()) + '</span> says</p>' +
          '<p class="prompt-title">Delete order 1042?</p></div>' +
        '<div class="prompt-actions">' +
          '<a href="#" class="btn" data-go="pane.page">Cancel</a>' +
          '<a href="#" class="btn btn-primary" data-go="pane.page" data-toast="Mockup: the page receives OK">OK</a>' +
        '</div>' +
        '<p class="prompt-caption">Overdeck draws this for the page; the page is waiting for your answer.</p>' +
      '</div>'
    );
  }

  // ─── 15 pane.prompt-auth ──────────────────────────────────────────────
  function renderPromptAuth(root) {
    ui.style('pane-states', CSS);
    var h = Mock.pane.render(root, { tab: 'orders', url: 'https://staging.acme.test/admin', title: 'staging.acme.test' });
    scrimPrompt(
      h,
      '<div class="prompt" role="dialog" aria-label="Sign in">' +
        '<div class="prompt-body"><p class="prompt-title"><span class="mono">staging.acme.test</span> asks you to sign in</p>' +
          '<label class="field"><span class="field-label">Username</span><span class="prompt-field">qa@acme.test</span></label>' +
          '<label class="field"><span class="field-label">Password</span><span class="prompt-field">••••••••</span></label>' +
        '</div>' +
        '<div class="prompt-actions">' +
          '<a href="#" class="btn" data-go="pane.page">Cancel</a>' +
          '<a href="#" class="btn btn-primary" data-go="pane.page" data-toast="Mockup: signs in to staging.acme.test">Sign in</a>' +
        '</div>' +
        '<p class="prompt-caption">The site uses HTTP sign-in. The answer goes to this tab only.</p>' +
      '</div>'
    );
  }

  // ─── 16 pane.prompt-select ────────────────────────────────────────────
  function renderPromptSelect(root) {
    ui.style('pane-states', CSS);
    var h = Mock.pane.render(root, { tab: 'orders' });
    var select = h.page.querySelector('[data-el="status-select"]');
    var pos = rel(h, select);
    var items = fx()
      .orderStatuses.map(function (s, i) {
        var on = i === 0;
        return (
          '<a href="#" class="menu-item' + (on ? ' is-active' : '') + '" role="option" aria-selected="' + on + '" data-go="pane.page"' + (on ? '' : ' data-toast="Mockup: the page filters to ' + esc(s) + '"') + '>' +
            (on ? icon('check') : '<span style="width:14px"></span>') + '<span class="menu-item-label">' + esc(s) + '</span></a>'
        );
      })
      .join('');
    var menu = ui.el('<div class="menu select-menu" role="listbox" aria-label="Status">' + items + '<div class="menu-sep"></div><p class="menu-label muted" style="font-size:11px">Menu drawn by Overdeck for the page</p></div>');
    menu.style.left = Math.round(pos.left) + 'px';
    menu.style.top = Math.round(pos.bottom + 4) + 'px';
    menu.style.minWidth = Math.max(180, Math.round(pos.width)) + 'px';
    h.overlay.appendChild(menu);
  }

  // ─── 17 pane.engine-missing ───────────────────────────────────────────
  function renderEngineMissing(root) {
    ui.style('pane-states', CSS);
    var h = Mock.pane.render(root, { tab: 'newtab', body: 'empty', bare: true });
    var e = fx().engine;
    h.viewport.innerHTML =
      '<div class="pane-message">' + icon('monitor', 28) +
        '<h2>The browser engine is not installed on this machine.</h2>' +
        '<p>Overdeck runs its own ' + esc(e.version.split(' ')[0]) + ' so agents and you can share tabs. Install it once with:</p>' +
        '<div class="code-row"><code class="code">' + esc(e.setupCommand) + '</code>' +
          '<button type="button" class="btn" data-toast="Copied">' + icon('copy', 13) + 'Copy</button></div>' +
        '<p class="pane-message-note">It downloads about 180 MB into Overdeck\'s own folder. Your own browsers are not touched.</p>' +
        '<div class="pane-message-actions"><a href="#" class="btn btn-primary" data-go="pane.newtab">Check again</a>' +
          '<a href="#" class="btn btn-ghost" data-go="entry.conversation">Close</a></div>' +
      '</div>';
  }

  // ─── 18 pane.load-failed ──────────────────────────────────────────────
  function renderLoadFailed(root) {
    ui.style('pane-states', CSS);
    var h = Mock.pane.render(root, { tab: 'newtab', body: 'empty', url: 'http://localhost:8080', title: 'localhost:8080' });
    h.viewport.innerHTML =
      '<div class="pane-message">' + icon('server', 28) +
        '<h2 class="is-failure">Can\'t reach localhost:8080</h2>' +
        '<p>Nothing is listening on port 8080. The <span class="mono">api</span> dev server of <span class="mono">' + esc(fx().issue.workspace) + '</span> is stopped.</p>' +
        '<div class="pane-message-actions"><a href="#" class="btn btn-primary" data-go="pane.newtab">Retry</a>' +
          '<button type="button" class="btn" data-toast="Starting the stack (mockup)">' + icon('terminal', 13) + 'Start the workspace stack</button></div>' +
      '</div>';
  }

  // ─── 19 pane.cert-error ───────────────────────────────────────────────
  function renderCertError(root) {
    ui.style('pane-states', CSS);
    var c = fx().certificates[0];
    var h = Mock.pane.render(root, { tab: 'newtab', body: 'empty', url: 'https://staging.acme.test/orders', title: 'Untrusted certificate' });
    var lock = h.omnibox.querySelector('.icon-lock');
    if (lock) lock.outerHTML = icon('alert', 13);
    h.viewport.innerHTML =
      '<div class="pane-message">' + icon('shield', 28) +
        '<h2 class="is-failure">' + esc(c.host) + ' uses a certificate this browser does not trust</h2>' +
        '<p>This is common for staging servers with their own certificate authority. Check the details before you trust it.</p>' +
        '<dl class="cert-details"><dt>Issuer</dt><dd>' + esc(c.issuer) + '</dd><dt>Subject</dt><dd>' + esc(c.subject) + '</dd>' +
          '<dt>Valid</dt><dd>' + esc(c.validFrom) + ' to ' + esc(c.validTo) + '</dd></dl>' +
        '<div class="pane-message-actions"><a href="#" class="btn btn-primary" data-go="pane.newtab">Go back</a>' +
          '<a href="#" class="btn" data-go="pane.page" data-toast="Trusted for the Default profile">Trust for this profile</a></div>' +
        '<p class="pane-message-note">Trust applies to the Default profile only. Forget it in Settings → Browser → Site settings.</p>' +
      '</div>';
  }

  // ─── 20 pane.permission ───────────────────────────────────────────────
  function renderPermission(root) {
    ui.style('pane-states', CSS);
    var h = Mock.pane.render(root, { tab: 'orders' });
    var omni = rel(h, h.omnibox);
    var prompt = ui.el(
      '<div class="prompt prompt-anchored" role="dialog" aria-label="Permission request">' +
        '<div class="prompt-body"><p class="prompt-title" style="display:flex;gap:8px;align-items:flex-start">' + icon('camera', 16) +
          '<span><span class="mono">' + esc(origin()) + '</span> wants to use your camera</span></p>' +
          '<label class="prompt-check"><span class="checkbox is-on" aria-hidden="true">' + icon('check', 11) + '</span>Remember for this profile</label>' +
        '</div>' +
        '<div class="prompt-actions">' +
          '<a href="#" class="btn" data-go="pane.page" data-toast="Camera blocked for this site">Block</a>' +
          '<a href="#" class="btn btn-primary" data-go="pane.page" data-toast="Camera allowed for this site">Allow</a>' +
        '</div>' +
      '</div>'
    );
    prompt.style.left = Math.round(Math.max(8, omni.left)) + 'px';
    prompt.style.top = '8px';
    h.overlay.appendChild(prompt);
  }

  // ─── 21 pane.password-save ────────────────────────────────────────────
  function renderPasswordSave(root) {
    ui.style('pane-states', CSS);
    var h = Mock.pane.render(root, { tab: 'signin' });
    var prompt = ui.el(
      '<div class="prompt prompt-anchored" role="dialog" aria-label="Save password" style="right:12px">' +
        '<div class="prompt-body"><p class="prompt-title" style="display:flex;gap:8px;align-items:center">' + icon('key', 15) +
          '<span>Save password for <span class="mono">' + esc(origin()) + '</span>?</span></p>' +
          '<label class="field"><span class="field-label">Username</span><span class="prompt-field">' + esc(fx().signin.email) + '</span></label>' +
          '<label class="field"><span class="field-label">Password</span><span class="prompt-field">••••••••</span></label>' +
          '<p class="field-help">Saved in the Default profile on this machine.</p>' +
        '</div>' +
        '<div class="prompt-actions">' +
          '<a href="#" class="btn btn-ghost" data-go="pane.page" data-toast="Overdeck will not offer to save passwords for this site">Never</a>' +
          '<a href="#" class="btn" data-go="pane.page">Not now</a>' +
          '<a href="#" class="btn btn-primary" data-go="pane.page" data-toast="Password saved">Save</a>' +
        '</div>' +
      '</div>'
    );
    h.overlay.appendChild(prompt);
  }

  // ─── 22 pane.passkey-banner ───────────────────────────────────────────
  function passkeyText() {
    var os = Mock.state.os;
    var base = '<span class="mono">' + esc(origin()) + '</span> is waiting for a passkey. ';
    if (os === 'mac') return base + 'Touch ID passkeys open in your system browser.';
    if (os === 'win') return base + 'Use Windows Hello or a security key.';
    return base + 'Passkeys on this machine work with USB security keys only.';
  }

  function renderPasskeyBanner(root) {
    ui.style('pane-states', CSS);
    var h = Mock.pane.render(root, { tab: 'signin' });
    var banner = ui.el(
      '<div class="passkey-banner" role="status">' + icon('key', 15) +
        '<span class="passkey-banner-text">' + passkeyText() + '</span>' +
        '<a href="#" class="btn btn-sm" data-go="pane.page">Cancel</a>' +
        '<a href="#" class="btn btn-sm" data-go="pane.page" data-toast="Mockup: opens the page in your system browser">Open in system browser</a>' +
      '</div>'
    );
    h.overlay.appendChild(banner);
  }

  Mock.registerScene('pane-states', {
    'pane.agent-control': { render: renderAgentControl, escTo: 'pane.page' },
    'pane.prompt-dialog': { render: renderPromptDialog, escTo: 'pane.page' },
    'pane.prompt-auth': { render: renderPromptAuth, escTo: 'pane.page' },
    'pane.prompt-select': { render: renderPromptSelect, escTo: 'pane.page' },
    'pane.engine-missing': { render: renderEngineMissing, escTo: 'entry.conversation' },
    'pane.load-failed': { render: renderLoadFailed, escTo: 'pane.newtab' },
    'pane.cert-error': { render: renderCertError, escTo: 'pane.newtab' },
    'pane.permission': { render: renderPermission, escTo: 'pane.page' },
    'pane.password-save': { render: renderPasswordSave, escTo: 'pane.page' },
    'pane.passkey-banner': { render: renderPasskeyBanner, escTo: 'pane.page' },
  });
})();
