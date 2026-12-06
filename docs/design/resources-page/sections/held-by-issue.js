// Section 4a · Held by issue (PAN-5857 WI-7, FR-9).
// One row per issue that holds anything on this machine: agents, terminal
// panes in its workspace, a Docker stack, a workspace on disk, a Fly Machine.
// Sorted by RAM. "Release everything" frees all of it at once; the merging
// issue refuses. Live agents are listed only in an issue's expanded detail;
// finished agents are counted here and listed in the Finished group below, so
// no agent row appears twice on the page.
(function () {
  'use strict';
  var M = window.Mock;
  var v = M.val;
  var LIVE = { working: true, idle: true, blocked: true };
  var FIRST_ROWS = 10;

  var view = { expanded: {}, showAll: false };
  var host = null;

  M.sectionStyle('held-issues', [
    '.held-table td { padding-top: 10px; padding-bottom: 10px; }',
    '.held-table td.num, .held-table td[data-label="Fly"] { white-space: nowrap; }',
    '.held-agents { white-space: nowrap; }',
    '.held-open { color: var(--foreground); font-weight: 500; text-decoration-color: var(--faint-foreground); }',
    '.held-table .check { width: 22px; }',
    '.held-issue { display: flex; flex-direction: column; gap: 2px; min-width: 0; max-width: 380px; }',
    '.held-issue .row-title { display: flex; align-items: center; gap: 8px; }',
    '.held-issue .title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; color: var(--body-foreground); }',
    '.held-merging { height: 18px; font-size: 11px; color: var(--body-foreground); }',
    '.held-agents { font-size: 12.5px; }',
    '.held-agents .muted { display: block; font-size: 12px; white-space: normal; max-width: 220px; }',
    '.held-expand { width: 26px; height: 26px; padding: 0; justify-content: center; border-color: transparent; color: var(--muted-foreground); }',
    '.held-expand svg { transition: transform var(--duration-fast) var(--ease-out); }',
    '.held-expand[aria-expanded="true"] svg { transform: rotate(90deg); }',
    '.held-detail > td { padding: 0 0 14px 32px; background: transparent; }',
    '.held-detail .list-meta { padding: 10px 12px; border-radius: var(--radius-md); }',
    '.held-detail h3 { margin: 0 0 6px; font-size: 12px; font-weight: 500; color: var(--muted-foreground); }',
    '.held-detail-grid { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr); gap: 16px 28px; }',
    '.held-sub { width: 100%; border-collapse: collapse; font-size: 12.5px; }',
    '.held-sub td { padding: 5px 8px 5px 0; border-bottom: 1px solid var(--border); vertical-align: middle; }',
    '.held-sub tr:last-child td { border-bottom: 0; }',
    '.held-sub td.actions { text-align: right; white-space: nowrap; }',
    '.held-sub .btn { height: 24px; font-size: 12px; }',
    '.held-stack-actions { margin-top: 8px; }',
    '.held-more { margin-top: 10px; }',
    '@media (max-width: 900px) {',
    '  .held-table thead { display: none; }',
    '  .held-table, .held-table tbody, .held-table tr, .held-table td { display: block; width: 100%; }',
    '  .held-table tr.held-row { position: relative; padding: 12px 0 10px 30px; border-bottom: 1px solid var(--border); }',
    '  .held-table td { padding: 2px 0; border: 0; text-align: left !important; }',
    '  .held-table td.check { position: absolute; left: 0; top: 14px; width: auto; }',
    '  .held-table tr[hidden] { display: none; }',
    '  .held-table td[data-label] { display: inline-block; width: auto; margin-right: 14px; }',
    '  .held-table td[data-label]::before { content: attr(data-label) " "; color: var(--muted-foreground); }',
    '  .held-table td.actions { padding-top: 8px; }',
    '  .held-detail > td { padding: 0 0 12px; }',
    '  .held-detail-grid { grid-template-columns: minmax(0, 1fr); }',
    '}',
  ].join('\n'));

  // ─── Model ──────────────────────────────────────────────────────────────
  function stat(fx, id) {
    var s = fx.overlay.agentStats && fx.overlay.agentStats[id];
    return s ? v(s) : { memoryBytes: 0, cpuPercent: 0, processCount: 0 };
  }

  function machinesById(fx) {
    var out = {};
    var paid = fx.overlay.paid;
    ((paid && paid.machines) || []).forEach(function (t) { out[v(t).id] = v(t); });
    return out;
  }

  function buildRows(fx) {
    var machines = machinesById(fx);
    return (fx.overlay.issues || []).map(function (tag) {
      var id = v(tag.issueId);
      var ws = v(tag.workspacePath);
      var agents = fx.payload.agents.filter(function (a) { return a.harness !== 'unknown' && a.resourceStats && a.resourceStats.issueId === id; });
      var panes = fx.payload.agents.filter(function (a) { return a.harness === 'unknown' && a.workspace === ws; });
      var live = agents.filter(function (a) { return LIVE[a.state]; });
      var finished = agents.filter(function (a) { return a.state === 'done'; });
      var stack = v(tag.stack);
      var machine = v(tag.flyMachineId) ? machines[v(tag.flyMachineId)] || null : null;
      // Row RAM counts live agents and panes only. Finished sessions are
      // counted once, in the Finished group, so the page never sums twice.
      var ram = live.concat(panes).reduce(function (s, a) { return s + stat(fx, a.id).memoryBytes; }, 0);
      var finishedRam = finished.reduce(function (s, a) { return s + stat(fx, a.id).memoryBytes; }, 0);
      return {
        tag: tag,
        id: id,
        title: tag.title,
        ws: ws,
        merging: Boolean(v(tag.mergeRunning)),
        agents: agents,
        live: live,
        finished: finished,
        panes: panes,
        stack: stack,
        machine: machine,
        wsBytes: v(tag.workspaceBytes) + (v(tag.venvBytes) || 0),
        ram: ram,
        finishedRam: finishedRam,
        usd: machine && machine.state === 'started' ? machine.usdPerHour : 0,
      };
    }).sort(function (a, b) { return b.ram - a.ram || a.id.localeCompare(b.id); });
  }

  function rolesText(list) {
    var counts = {};
    list.forEach(function (a) { counts[a.role] = (counts[a.role] || 0) + 1; });
    return Object.keys(counts).map(function (r) { return counts[r] > 1 ? counts[r] + ' ' + r : r; }).join(', ');
  }

  function agentsCell(r) {
    if (!r.agents.length) return '<span class="muted">none</span>';
    var working = r.live.filter(function (a) { return a.state === 'working'; }).length;
    var blocked = r.live.filter(function (a) { return a.state === 'blocked'; }).length;
    var main = r.live.length
      ? rolesText(r.live) + (blocked ? ' · ' + blocked + ' waiting on you' : working ? ' · working' : ' · idle')
      : 'none live';
    var sub = r.finished.length ? rolesText(r.finished) + ' finished · ' + M.fmt.bytes(r.finishedRam) + ' under Finished' : '';
    return '<span class="held-agents">' + M.esc(main) + (sub ? '<span class="muted">' + M.esc(sub) + '</span>' : '') + '</span>';
  }

  function volumeFor(stack) {
    return stack.project + (stack.project.indexOf('myn-') === 0 ? '_postgres-data' : '_container-node-modules');
  }

  // ─── Confirmations ──────────────────────────────────────────────────────
  function confirmReleaseAll(fx, r) {
    var targets = []
      .concat(r.live.map(function (a) { return r.id + ' ' + a.role + ' agent · ' + a.state + ' · ' + M.fmt.bytes(stat(fx, a.id).memoryBytes) + '  (pane ' + a.id + ')'; }))
      .concat(r.finished.map(function (a) { return r.id + ' ' + a.role + ' session · finished · ' + M.fmt.bytes(stat(fx, a.id).memoryBytes) + '  (pane ' + a.id + ')'; }))
      .concat(r.stack ? ['stack ' + r.stack.project + '  ' + r.stack.running + ' of ' + r.stack.total + ' containers running'] : [])
      .concat(r.panes.map(function (a) { return 'pane ' + a.id + '  ' + a.workspace; }))
      .concat(r.machine ? ['Fly Machine ' + r.machine.id + '  ' + r.machine.name] : []);
    var impact = [
      'Stops ' + r.live.length + ' live agent' + (r.live.length === 1 ? '' : 's') + ' and releases ' + r.finished.length + ' finished session' + (r.finished.length === 1 ? '' : 's') + ' (same as pan kill: workspace and branch are kept)',
      'Frees ' + M.fmt.bytes(r.ram + r.finishedRam) + ' RAM' + (r.finishedRam ? ' (' + M.fmt.bytes(r.finishedRam) + ' of it from finished sessions)' : ''),
      'Disk freed: 0 B. The workspace (' + M.fmt.bytes(r.wsBytes) + ') stays; remove it from Disk breakdown',
    ];
    if (r.stack) impact.push('Stops the stack: ' + r.stack.running + ' running containers');
    if (r.panes.length) impact.push('Closes ' + r.panes.length + ' terminal pane' + (r.panes.length === 1 ? '' : 's'));
    impact.push(r.usd ? 'Stops the Fly Machine: saves ' + M.fmt.usd(r.usd) + '/h' : 'Saves $0/h: nothing paid is running');
    M.openConfirm({
      actionId: 'issue-release-all',
      title: 'Release everything for ' + r.id,
      targets: targets,
      impact: impact,
      refusal: r.merging ? 'Refused: a merge run is in progress for ' + r.id + ' (#5834)' : null,
      confirmLabel: 'Release everything',
    });
  }

  function confirmStack(action, r) {
    var running = r.stack.containers.filter(function (c) { return c.state === 'running'; });
    if (action === 'stack-stop') {
      M.openConfirm({
        actionId: action,
        title: 'Stop stack ' + r.stack.project,
        targets: running.map(function (c) { return c.name; }),
        impact: ['Stops ' + running.length + ' running containers; volumes and images are kept', 'The stack starts again with the next agent run'],
        refusal: r.merging ? 'Refused: a merge run is in progress for ' + r.id + ' (#5834)' : null,
        confirmLabel: 'Stop stack',
      });
      return;
    }
    M.openConfirm({
      actionId: action,
      title: 'Tear down ' + r.id,
      targets: r.stack.containers.map(function (c) { return 'container ' + c.name + '  ' + c.state; }).concat(['volume ' + volumeFor(r.stack)]),
      impact: ['Removes ' + r.stack.total + ' containers and the volume above', 'As in today\'s teardown dialog, you type ' + r.stack.project + ' to confirm'],
      refusal: r.merging ? 'Refused: a merge run is in progress for ' + r.id + ' (#5834)' : null,
      confirmLabel: 'Tear down',
    });
  }

  function confirmAgentStop(fx, a) {
    M.openConfirm({
      actionId: 'agent-stop',
      title: 'Stop the ' + a.role + ' agent of ' + a.resourceStats.issueId,
      targets: [a.resourceStats.issueId + ' ' + a.role + ' agent · ' + a.state + ' · ' + a.model + '  (pane ' + a.id + ')', a.workspace],
      impact: ['Workspace and branch are kept (same as pan kill)', 'Frees ' + M.fmt.bytes(stat(fx, a.id).memoryBytes) + ' RAM'],
      confirmLabel: 'Stop agent',
    });
  }

  // ─── Rendering ──────────────────────────────────────────────────────────
  var chevron = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 2.5L8 6l-3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  function rowHtml(fx, r) {
    var key = 'issue:' + r.id;
    var open = Boolean(view.expanded[r.id]);
    var html = '<tr class="list-row held-row" data-row-id="' + M.esc(key) + '">' +
      '<td class="check"><input type="checkbox" class="row-check" data-select="' + M.esc(key) + '" data-select-label="' + M.esc(r.id + ' · release everything') + '"' + (M.selection.has(key) ? ' checked' : '') + ' aria-label="Select ' + M.esc(r.id) + '"></td>' +
      '<td><div class="held-issue"><span class="row-title"><button type="button" class="btn btn-link mono held-open" data-action="agent-open-issue" data-issue="' + M.esc(r.id) + '" title="Open issue">' + M.esc(r.id) + '</button>' +
        (r.merging ? '<span class="badge badge-bg-muted badge-border-muted held-merging">merging</span>' : '') + '</span>' +
        '<span class="title">' + M.prov(r.title) + '</span></div></td>' +
      '<td data-label="Agents">' + agentsCell(r) + '</td>' +
      '<td class="num" data-label="Panes">' + (r.panes.length || '<span class="faint">0</span>') + '</td>' +
      '<td class="num" data-label="Stack">' + (r.stack ? r.stack.running + ' of ' + r.stack.total : '<span class="faint">none</span>') + '</td>' +
      '<td class="num" data-label="Workspace">' + M.prov(r.tag.workspaceBytes, M.fmt.bytes(r.wsBytes)) + '</td>' +
      '<td data-label="Fly">' + (r.machine ? M.esc(r.machine.region + ' · ' + (r.machine.state === 'started' ? 'running' : r.machine.state)) : '<span class="faint">none</span>') + '</td>' +
      '<td class="num" data-label="RAM">' + M.esc(M.fmt.bytes(r.ram)) + '</td>' +
      '<td class="num" data-label="Per hour">' + (r.usd ? '<span class="money">' + M.esc(M.fmt.usd(r.usd)) + '/h</span>' : '<span class="faint">$0</span>') + '</td>' +
      '<td class="actions">' +
        '<button type="button" class="btn" data-action="issue-release-all" data-issue="' + M.esc(r.id) + '">Release everything</button>' +
        '<button type="button" class="btn held-expand" data-expand="' + M.esc(r.id) + '" aria-expanded="' + open + '" aria-label="' + (open ? 'Hide' : 'Show') + ' what ' + M.esc(r.id) + ' holds">' + chevron + '</button>' +
      '</td></tr>';
    html += '<tr class="held-detail"' + (open ? '' : ' hidden') + '><td colspan="10">' + detailHtml(fx, r) + '</td></tr>';
    return html;
  }

  function detailHtml(fx, r) {
    var agentRows = r.live.map(function (a) {
      var st = stat(fx, a.id);
      return '<tr data-row-id="agent:' + M.esc(a.id) + '"><td>' + M.esc(a.role) + ' · ' + M.esc(a.state) + '</td><td class="mono">' + M.esc(a.model) + '</td>' +
        '<td class="num">' + M.esc(M.fmt.bytes(st.memoryBytes)) + '</td><td class="actions">' +
        '<button type="button" class="btn btn-quiet" data-action="agent-open-issue" data-issue="' + M.esc(r.id) + '">Open issue</button>' +
        '<button type="button" class="btn" data-action="agent-stop" data-agent="' + M.esc(a.id) + '">Stop</button></td></tr>';
    }).join('');
    var left = '<h3>Live agents</h3>' + (agentRows ? '<table class="held-sub"><tbody>' + agentRows + '</tbody></table>' : '<p class="muted">No live agents.' + (r.finished.length ? ' ' + r.finished.length + ' finished sessions are listed under Finished.' : '') + '</p>');
    var right = '<h3>Docker stack</h3>' + (r.stack
      ? '<p><span class="mono">' + M.esc(r.stack.project) + '</span><br><span class="muted">' + r.stack.running + ' of ' + r.stack.total + ' containers running</span></p>' +
        '<div class="held-stack-actions"><button type="button" class="btn" data-action="stack-stop" data-issue="' + M.esc(r.id) + '">Stop stack</button>' +
        '<button type="button" class="btn btn-danger" data-action="stack-teardown" data-issue="' + M.esc(r.id) + '">Tear down stack</button></div>'
      : '<p class="muted">No stack.</p>');
    right += '<h3 style="margin-top:12px">Workspace</h3><p class="mono" style="overflow-wrap:anywhere">' + M.esc(r.ws) + '</p>';
    return '<div class="list-meta"><div class="held-detail-grid"><div>' + left + '</div><div>' + right + '</div></div></div>';
  }

  function draw(el) {
    var fx = M.fixture();
    var rows = buildRows(fx);
    if (!rows.length) {
      el.innerHTML = '<p class="muted">No issue holds anything on this machine: no agents, stacks, workspaces or paid machines.</p>';
      return;
    }
    var ram = rows.reduce(function (s, r) { return s + r.ram; }, 0);
    var live = rows.reduce(function (s, r) { return s + r.live.length; }, 0);
    document.getElementById('held-summary').textContent =
      rows.length + ' issues hold ' + live + ' live agents using ' + M.fmt.bytes(ram) + ' of RAM. Conversations, finished sessions and leftover panes follow below; each agent is counted once.';
    var shown = view.showAll ? rows : rows.slice(0, FIRST_ROWS);
    el.innerHTML =
      '<table class="data-table held-table"><thead><tr><th class="check"><span class="visually-hidden">Select</span></th><th>Issue</th><th>Agents</th>' +
      '<th class="num">Panes</th><th class="num">Stack</th><th class="num">Workspace</th><th>Fly</th><th class="num">RAM</th><th class="num">Per hour</th>' +
      '<th class="actions"><span class="visually-hidden">Actions</span></th></tr></thead><tbody>' +
      shown.map(function (r) { return rowHtml(fx, r); }).join('') + '</tbody></table>' +
      (rows.length > FIRST_ROWS
        ? '<div class="held-more"><button type="button" class="btn btn-quiet" data-show-all>' + (view.showAll ? 'Show the top ' + FIRST_ROWS : 'Show all ' + rows.length) + '</button></div>'
        : '');

    var byId = {};
    rows.forEach(function (r) { byId[r.id] = r; });
    var agentsById = {};
    fx.payload.agents.forEach(function (a) { agentsById[a.id] = a; });

    el.onclick = function (event) {
      var t = event.target;
      if (t.closest('[data-show-all]')) {
        view.showAll = !view.showAll;
        draw(el);
        return;
      }
      var exp = t.closest('[data-expand]');
      if (exp) {
        var id = exp.getAttribute('data-expand');
        view.expanded[id] = !view.expanded[id];
        draw(el);
        return;
      }
      var btn = t.closest('[data-action]');
      if (!btn) return;
      var action = btn.getAttribute('data-action');
      var r = byId[btn.getAttribute('data-issue')];
      if (action === 'agent-open-issue') M.toast('Navigates to /issues/' + btn.getAttribute('data-issue'));
      else if (action === 'issue-release-all') confirmReleaseAll(fx, r);
      else if (action === 'stack-stop' || action === 'stack-teardown') confirmStack(action, r);
      else if (action === 'agent-stop') confirmAgentStop(fx, agentsById[btn.getAttribute('data-agent')]);
    };
    el.onchange = function (event) {
      var box = event.target.closest('[data-select]');
      if (!box) return;
      if (box.checked) M.selection.add(box.getAttribute('data-select'));
      else M.selection.remove(box.getAttribute('data-select'));
    };
  }

  // Mock.highlight asks sections to reveal a row they keep collapsed.
  document.addEventListener('mock:reveal', function (event) {
    if (!host || !document.contains(host)) return;
    var rowId = event.detail.rowId;
    var fx = M.fixture();
    var m = /^issue:(.+)$/.exec(rowId);
    var changed = false;
    if (m && !view.showAll) {
      view.showAll = true;
      changed = true;
    }
    var a = /^agent:(.+)$/.exec(rowId);
    if (a) {
      var agent = fx.payload.agents.filter(function (x) { return x.id === a[1]; })[0];
      var issue = agent && agent.resourceStats && agent.resourceStats.issueId;
      if (issue && LIVE[agent.state]) {
        view.expanded[issue] = true;
        view.showAll = true;
        changed = true;
      }
    }
    if (changed) draw(host);
  });

  M.registerSection('held-issues', function (el) {
    host = el;
    draw(el);
  });
})();
