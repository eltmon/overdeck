// Section 2 · What you're paying for (PAN-5857 WI-4, FR-6).
// One row per Fly Machine and Sprite this host started, with a total line.
// The whole section is hidden when the fixture has no paid resources. Money is
// the only cyan on the band (--signal-cost, tabular numerals).
(function () {
  'use strict';
  var M = window.Mock;
  var v = M.val;
  var LIVE = { working: true, idle: true, blocked: true };

  M.sectionStyle('paying', [
    '.pay-table td.money, .pay-table tfoot .money { font-weight: 500; }',
    '.pay-table tfoot td { border-bottom: 0; padding-top: 12px; font-weight: 500; }',
    '.pay-name { display: flex; flex-direction: column; gap: 1px; }',
    '.pay-name .mono { color: var(--muted-foreground); font-size: 12px; }',
    '.pay-state { white-space: nowrap; }',
    '.pay-note { display: block; font-size: 12px; color: var(--muted-foreground); }',
    // Neutral link: money is the one colored signal on these rows.
    '.pay-owner { white-space: nowrap; color: var(--foreground); text-decoration-color: var(--faint-foreground); }',
    '@media (max-width: 900px) {',
    '  .pay-table thead { display: none; }',
    '  .pay-table, .pay-table tbody, .pay-table tfoot, .pay-table tr, .pay-table td { display: block; width: 100%; }',
    '  .pay-table tr { padding: 12px 0; border-bottom: 1px solid var(--border); }',
    '  .pay-table td { padding: 2px 0; border: 0; text-align: left !important; }',
    '  .pay-table td[data-label] { display: inline-block; width: auto; margin-right: 14px; }',
    '  .pay-table td[data-label]::before { content: attr(data-label) " "; color: var(--muted-foreground); }',
    '  .pay-table td.actions { padding-top: 8px; }',
    '  .pay-table tfoot tr { border-bottom: 0; }',
    '}',
  ].join('\n'));

  function liveIssues(fx) {
    var live = {};
    fx.payload.agents.forEach(function (a) {
      var id = a.resourceStats && a.resourceStats.issueId;
      if (id && LIVE[a.state]) live[id] = true;
    });
    return live;
  }

  function stateText(r, live) {
    if (r.state === 'stopped') return 'Stopped';
    if (r.owner && r.owner.kind === 'issue' && !live[r.owner.id]) return 'Running · no live agent';
    return 'Running';
  }

  function ownerHtml(r) {
    if (!r.owner) return '<span class="muted">nobody</span>';
    var path = r.owner.kind === 'issue' ? '/issues/' + r.owner.id : '/conv/' + r.owner.id;
    return '<button type="button" class="btn btn-link pay-owner" data-nav="' + M.esc(path) + '">' + M.esc(r.owner.id) + '</button>';
  }

  function sizeText(r) {
    return r.memoryMb ? r.size + ' · ' + r.memoryMb / 1024 + ' GB' : r.size;
  }

  function rowHtml(tag, kind, live) {
    var r = v(tag);
    var p = kind === 'fly' ? 'fly' : 'sprite';
    var provider = kind === 'fly' ? 'Fly Machine' : 'Sprite';
    return '<tr class="list-row" data-row-id="paid:' + M.esc(r.id) + '">' +
      '<td data-label="Provider">' + provider + '</td>' +
      '<td><span class="pay-name"><span class="row-title">' + M.prov(tag, r.name) + '</span><span class="mono">' + M.esc(r.id) + '</span></span></td>' +
      '<td class="pay-state" data-label="State">' + M.esc(stateText(r, live)) + '</td>' +
      '<td data-label="Size">' + M.esc(sizeText(r)) + '</td>' +
      '<td class="mono" data-label="Region">' + M.esc(r.region) + '</td>' +
      '<td class="num" data-label="Started">' + M.esc(M.fmt.ago(r.createdAt)) + '</td>' +
      '<td data-label="Owner">' + ownerHtml(r) + '</td>' +
      '<td class="num money" data-label="Per hour">' + M.esc(M.fmt.usd(r.usdPerHour)) + '/h</td>' +
      '<td class="num money" data-label="This month">' + M.esc(M.fmt.usd(r.usdMonthToDate)) + '</td>' +
      '<td class="actions">' +
        '<button type="button" class="btn" data-action="' + p + '-stop" data-machine-id="' + M.esc(r.id) + '">Stop</button>' +
        '<button type="button" class="btn btn-danger" data-action="' + p + '-destroy" data-machine-id="' + M.esc(r.id) + '">Destroy</button>' +
      '</td>' +
    '</tr>';
  }

  function confirmFor(action, r) {
    var provider = action.indexOf('fly') === 0 ? 'Fly Machine' : 'Sprite';
    var where = r.id + '  ' + sizeText(r) + ' · ' + r.region + (r.owner ? ' · owner ' + r.owner.id : '');
    if (action.slice(-5) === '-stop') {
      if (r.state === 'stopped') {
        M.openConfirm({
          actionId: action,
          title: 'Stop ' + provider + ' ' + r.name,
          targets: [where],
          impact: ['Saves $0/h: it is not running', 'Its storage is billed until it is destroyed'],
          refusal: 'Already stopped. Nothing to stop.',
        });
        return;
      }
      M.openConfirm({
        actionId: action,
        title: 'Stop ' + provider + ' ' + r.name,
        targets: [where],
        impact: ['Saves ' + M.fmt.usd(r.usdPerHour) + '/h', 'The machine and its volume are kept; it can be started again'],
        confirmLabel: 'Stop',
      });
      return;
    }
    M.openConfirm({
      actionId: action,
      title: 'Destroy ' + provider + ' ' + r.name,
      targets: [where],
      impact: [
        provider === 'Fly Machine' ? 'The machine and its volume are deleted' : 'The sprite and its disk are deleted',
        'Saves ' + M.fmt.usd(r.usdPerHour) + '/h' + (r.state === 'stopped' ? ' (it is already stopped) and its storage cost' : ''),
        'This cannot be undone',
      ],
      confirmLabel: 'Destroy',
    });
  }

  M.registerSection('paying', function (el) {
    var fx = M.fixture();
    var section = document.getElementById('paying');
    var paid = fx.overlay.paid;
    var machines = (paid && paid.machines) || [];
    var sprites = (paid && paid.sprites) || [];
    if (!paid || machines.length + sprites.length === 0) {
      section.hidden = true;
      el.innerHTML = '';
      return;
    }

    var live = liveIssues(fx);
    var all = machines.map(function (t) { return { tag: t, kind: 'fly' }; })
      .concat(sprites.map(function (t) { return { tag: t, kind: 'sprite' }; }));
    var perHour = all.reduce(function (s, x) { return s + v(x.tag).usdPerHour; }, 0);
    var month = all.reduce(function (s, x) { return s + v(x.tag).usdMonthToDate; }, 0);

    document.getElementById('paying-summary').innerHTML =
      M.esc('Remote machines this host started. ') + M.prov(paid.priceSource, 'Prices: ' + v(paid.priceSource));

    el.innerHTML =
      '<table class="data-table pay-table">' +
        '<thead><tr><th>Provider</th><th>Name</th><th>State</th><th>Size</th><th>Region</th><th class="num">Started</th><th>Owner</th>' +
        '<th class="num">Per hour</th><th class="num">This month</th><th class="actions"><span class="visually-hidden">Actions</span></th></tr></thead>' +
        '<tbody>' + all.map(function (x) { return rowHtml(x.tag, x.kind, live); }).join('') + '</tbody>' +
        '<tfoot><tr><td colspan="7">Total · ' + all.length + ' resources</td>' +
          '<td class="num money" data-label="Per hour">' + M.esc(M.fmt.usd(perHour)) + '/h</td>' +
          '<td class="num money" data-label="This month">' + M.esc(M.fmt.usd(month)) + '</td><td></td></tr></tfoot>' +
      '</table>';

    var byId = {};
    all.forEach(function (x) { byId[v(x.tag).id] = v(x.tag); });
    el.onclick = function (event) {
      var nav = event.target.closest('[data-nav]');
      if (nav) {
        M.toast('Navigates to ' + nav.getAttribute('data-nav'));
        return;
      }
      var btn = event.target.closest('[data-action]');
      if (!btn) return;
      confirmFor(btn.getAttribute('data-action'), byId[btn.getAttribute('data-machine-id')]);
    };
  });
})();
