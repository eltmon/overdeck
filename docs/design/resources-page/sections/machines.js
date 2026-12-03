// Section 7 · Other linked machines (PAN-5857 WI-11, FR-13, D-11).
// Recommended ("strip"): this page shows only this machine; a compact strip
// lists the other linked machines, each with a link to its own Resources page.
// Alternative ("switcher", behind the mockup toggle): section 7 hides and a
// read-only machine switcher sits in the page header. The switcher only
// illustrates the control and its banner: the data under it stays this
// machine's, and every action button is disabled while another machine is
// selected. No linked machines: nothing renders in either variant.
(function () {
  'use strict';
  var M = window.Mock;
  var v = M.val;

  var view = { viewing: null };

  M.sectionStyle('machines', [
    '.mach-list { margin: 0; padding: 0; list-style: none; border-top: 1px solid var(--border); }',
    '.mach-row { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr) minmax(0, 1fr) auto; align-items: center; gap: 14px; padding: 10px 0; border-bottom: 1px solid var(--border); }',
    '.mach-name { display: inline-flex; align-items: center; gap: 8px; font-weight: 500; }',
    '.mach-row .muted { font-size: 12.5px; }',
    // Neutral link: the online dot is this row's one colored signal.
    '.mach-row .btn-link { color: var(--foreground); text-decoration-color: var(--muted-foreground); }',
    '.mach-note { margin-top: 10px; font-size: 12.5px; color: var(--muted-foreground); max-width: 75ch; }',
    '.mach-switch { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }',
    '.mach-switch-label { font-size: 12px; color: var(--muted-foreground); }',
    '.mach-switch .mock-seg[disabled] { opacity: 0.5; cursor: not-allowed; }',
    '.mach-switch .mock-seg .dot { margin-right: 6px; vertical-align: 1px; }',
    '.mach-banner { margin-top: 10px; padding: 9px 12px; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--surface-remote); font-size: 13px; }',
    'html[data-viewing-remote] main [data-action] { opacity: 0.45; pointer-events: none; }',
    '@media (max-width: 700px) {',
    '  .mach-row { grid-template-columns: minmax(0, 1fr) auto; }',
    '  .mach-row > :nth-child(2), .mach-row > :nth-child(3) { grid-column: 1; }',
    '  .mach-row > :nth-child(4) { grid-row: 1; grid-column: 2; }',
    '}',
  ].join('\n'));

  function machines(fx) {
    return (fx.overlay.linkedMachines || []).map(function (t) { return { tag: t, m: v(t) }; });
  }

  function dot(m) {
    return '<span class="dot ' + (m.online ? 'dot-success' : 'dot-waiting') + '" aria-hidden="true"></span>';
  }

  function stripHtml(list) {
    return '<ul class="mach-list">' + list.map(function (x) {
      var m = x.m;
      return '<li class="mach-row" data-row-id="machine:' + M.esc(m.id) + '">' +
        '<span class="mach-name">' + dot(m) + M.prov(x.tag, m.name) + '</span>' +
        '<span class="muted">' + (m.online ? 'Online' : 'Offline') + ' · ' + M.esc(m.os) + '</span>' +
        '<span class="muted">Last seen ' + M.esc(M.fmt.ago(m.lastSeen)) + '</span>' +
        '<span><button type="button" class="btn btn-link" data-open-machine="' + M.esc(m.dashboardUrl) + '"' + (m.online ? '' : ' disabled title="Offline: its dashboard is not reachable"') + '>Open its Resources page</button></span>' +
      '</li>';
    }).join('') + '</ul>' +
    '<p class="mach-note">Each machine shows and frees only its own resources. Open a machine\'s own page to act there.</p>';
  }

  function switcherHtml(list) {
    var current = view.viewing;
    var banner = current
      ? '<p class="mach-banner" role="status">Viewing ' + M.esc(current) + ' — read-only; actions run only on the machine you are on.</p>'
      : '';
    return '<div class="mach-switch" role="group" aria-label="Machine">' +
      '<span class="mach-switch-label">Machine</span>' +
      '<button type="button" class="mock-seg" data-view-machine="" aria-pressed="' + !current + '">This machine</button>' +
      list.map(function (x) {
        var m = x.m;
        return '<button type="button" class="mock-seg" data-view-machine="' + M.esc(m.name) + '" aria-pressed="' + (current === m.name) + '"' +
          (m.online ? '' : ' disabled title="Offline since ' + M.esc(M.fmt.ago(m.lastSeen)) + '"') + '>' + dot(m) + M.esc(m.name) + '</button>';
      }).join('') +
      '</div>' + banner;
  }

  function setRemote(on) {
    if (on) document.documentElement.setAttribute('data-viewing-remote', '');
    else document.documentElement.removeAttribute('data-viewing-remote');
  }

  M.registerSection('machines', function (el) {
    var fx = M.fixture();
    var list = machines(fx);
    var section = document.getElementById('machines');
    var tools = document.getElementById('page-head-tools');
    setRemote(false);
    if (!list.length) {
      section.hidden = true;
      el.innerHTML = '';
      return;
    }

    if (M.state.machinesVariant === 'switcher') {
      section.hidden = true;
      el.innerHTML = '';
      if (view.viewing == null) {
        var firstOnline = list.filter(function (x) { return x.m.online; })[0];
        view.viewing = firstOnline ? firstOnline.m.name : '';
      }
      var paint = function () {
        tools.innerHTML = switcherHtml(list);
        setRemote(Boolean(view.viewing));
        var who = document.querySelector('#page-meta > span');
        if (who) who.textContent = view.viewing || 'This machine';
      };
      paint();
      tools.onclick = function (event) {
        var b = event.target.closest('[data-view-machine]');
        if (!b || b.disabled) return;
        view.viewing = b.getAttribute('data-view-machine');
        paint();
      };
      return;
    }

    document.getElementById('machines-summary').textContent = 'This page covers only this machine. Other machines linked to your account:';
    el.innerHTML = stripHtml(list);
    el.onclick = function (event) {
      var b = event.target.closest('[data-open-machine]');
      if (b && !b.disabled) M.toast('Opens ' + b.getAttribute('data-open-machine') + ' in a new tab');
    };
  });
})();
