// Section 6 · System (PAN-5857 WI-10, FR-12).
// Core services (dashboard, Deacon, support fleet) and the host processes no
// agent owns, with Kill and Kill tree. Processes an agent owns are counted in
// that agent's row and not listed here.
(function () {
  'use strict';
  var M = window.Mock;
  var v = M.val;
  var SLOW_LOOP_MS = 200;

  M.sectionStyle('system', [
    '.sys-sub { margin: 20px 0 8px; font-size: 12px; font-weight: 500; color: var(--muted-foreground); }',
    '.sys-sub:first-child { margin-top: 0; }',
    '.sys-table td { white-space: nowrap; }',
    '.sys-table td.wrap { white-space: normal; }',
    '.sys-status { display: inline-flex; align-items: center; gap: 6px; }',
    '.sys-slow { color: var(--warning-foreground); }',
    // A runaway (peak CPU >= 90%, no owner) is the one red signal on its row.
    '.sys-runaway { color: var(--destructive-foreground); font-weight: 500; }',
    '.sys-proc { display: flex; flex-direction: column; gap: 1px; min-width: 0; max-width: 520px; }',
    '.sys-proc .path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--font-mono); font-size: 11.5px; color: var(--muted-foreground); }',
    '.sys-empty { padding: 10px 0; color: var(--muted-foreground); border-top: 1px solid var(--border); border-bottom: 1px solid var(--border); }',
    '@media (max-width: 900px) {',
    '  .sys-table thead { display: none; }',
    '  .sys-table, .sys-table tbody, .sys-table tr, .sys-table td { display: block; width: 100%; }',
    '  .sys-table tr { padding: 10px 0; border-bottom: 1px solid var(--border); }',
    '  .sys-table td { padding: 2px 0; border: 0; text-align: left !important; white-space: normal; }',
    '  .sys-table td[data-label] { display: inline-block; width: auto; margin-right: 14px; }',
    '  .sys-table td[data-label]::before { content: attr(data-label) " "; color: var(--muted-foreground); }',
    '}',
  ].join('\n'));

  function statusText(s) {
    if (s === 'running') return 'Running';
    if (s === 'stopped') return 'Stopped';
    return 'Unknown';
  }

  function serviceRow(s) {
    var detail;
    if (s.id === 'dashboard') {
      var slow = s.eventLoopP99Ms > SLOW_LOOP_MS;
      detail = '<span' + (slow ? ' class="sys-slow"' : '') + '>Event loop p99 ' + M.esc(Math.round(s.eventLoopP99Ms)) + ' ms' + (slow ? ', slow' : '') + '</span>' +
        '<span class="muted"> · up ' + M.esc(s.uptime) + ' · Node ' + M.esc(s.nodeVersion) + '</span>';
    } else if (s.id === 'deacon') {
      detail = 'Last patrol tick ' + M.esc(s.lastTickAgeSeconds) + ' s ago' + (s.lastRunError ? ' · last error: ' + M.esc(s.lastRunError) : '') + '<span class="muted"> · pid ' + M.esc(s.pid) + '</span>';
    } else {
      detail = s.memberCount ? M.esc(s.memberCount + ' members') : '<span class="muted">No members reported</span>';
    }
    return '<tr class="list-row" data-row-id="service:' + M.esc(s.id) + '">' +
      '<td><span class="row-title">' + M.esc(s.label) + '</span></td>' +
      '<td data-label="Status"><span class="sys-status' + (s.status === 'running' ? '' : ' muted') + '">' + statusText(s.status) + '</span></td>' +
      '<td class="num" data-label="CPU">' + M.esc(M.fmt.percent(s.cpuPercent, 1)) + '</td>' +
      '<td class="num" data-label="Memory">' + (s.memoryBytes ? M.esc(M.fmt.bytes(s.memoryBytes)) : '<span class="faint">not measured</span>') + '</td>' +
      '<td class="wrap" data-label="Detail">' + detail + '</td>' +
    '</tr>';
  }

  function processRow(tag, p) {
    return '<tr class="list-row" data-row-id="process:' + M.esc(p.id) + '">' +
      '<td><div class="sys-proc"><span class="row-title">' + M.prov(tag, p.label) + '</span><span class="path">' + M.esc(p.cwd.replace(/^\/home\/[^/]+/, '~')) + '</span></div></td>' +
      '<td class="num' + (p.peakCpuPercent >= 90 ? ' sys-runaway' : '') + '" data-label="CPU">' + M.esc(M.fmt.percent(p.cpuPercent, 1)) + '</td>' +
      '<td class="num" data-label="Memory">' + M.esc(M.fmt.bytes(p.memoryBytes)) + '</td>' +
      '<td class="num" data-label="Peak">' + M.esc(M.fmt.percent(p.peakCpuPercent, 0) + ' · ' + M.fmt.bytes(p.peakMemoryBytes)) + '</td>' +
      '<td class="num" data-label="Processes">' + M.esc(p.pidCount) + '</td>' +
      '<td class="num" data-label="Started">' + M.esc(M.fmt.ago(p.startedAt)) + '</td>' +
      '<td class="actions">' +
        '<button type="button" class="btn" data-action="process-kill" data-process-id="' + M.esc(p.id) + '">Kill</button>' +
        '<button type="button" class="btn" data-action="process-kill-tree" data-process-id="' + M.esc(p.id) + '"' + (p.pidCount < 2 ? ' title="Only one process"' : '') + '>Kill tree</button>' +
      '</td>' +
    '</tr>';
  }

  function confirmFor(action, p) {
    if (action === 'process-kill') {
      M.openConfirm({
        actionId: action,
        title: 'Kill ' + p.label,
        targets: ['pid ' + p.pids[0] + '  ' + p.label + '  (' + p.cwd + ')'],
        impact: ['SIGTERM now, SIGKILL offered after 10 s', p.pidCount > 1 ? 'Its ' + (p.pidCount - 1) + ' child processes may keep running; use Kill tree to end them all' : 'It has no child processes'],
        confirmLabel: 'Kill',
      });
      return;
    }
    M.openConfirm({
      actionId: action,
      title: 'Kill ' + p.label + ' and its process tree',
      targets: p.pids.map(function (pid, i) { return 'pid ' + pid + (i === 0 ? '  ' + p.label + ' (root)' : '  child of ' + p.pids[0]); }),
      impact: ['Ends all ' + p.pidCount + ' processes: SIGTERM now, SIGKILL offered after 10 s', 'Frees about ' + M.fmt.percent(p.cpuPercent, 1) + ' CPU and ' + M.fmt.bytes(p.memoryBytes) + ' RAM'],
      confirmLabel: 'Kill tree',
    });
  }

  M.registerSection('system', function (el) {
    var fx = M.fixture();
    var services = fx.payload.coreServices || [];
    var owned = (fx.payload.hostProcesses || []).filter(function (p) { return p.owner && p.owner.agentId; });
    var unowned = (fx.payload.hostProcesses || []).filter(function (p) { return !(p.owner && p.owner.agentId); })
      .map(function (p) { return { tag: null, p: p }; })
      .concat((fx.overlay.unownedProcesses || []).map(function (t) { return { tag: t, p: v(t) }; }))
      .sort(function (a, b) { return b.p.cpuPercent - a.p.cpuPercent; });

    document.getElementById('system-summary').textContent = 'Overdeck\'s own services, and host processes no agent owns.' +
      (owned.length ? ' ' + owned.length + ' more processes belong to agents and are counted with them.' : '');

    var html = '<h3 class="sys-sub">Core services</h3>' +
      '<table class="data-table sys-table"><thead><tr><th>Service</th><th>Status</th><th class="num">CPU</th><th class="num">Memory</th><th>Detail</th></tr></thead><tbody>' +
      services.map(serviceRow).join('') + '</tbody></table>';

    html += '<h3 class="sys-sub">Host processes with no agent</h3>';
    html += unowned.length
      ? '<table class="data-table sys-table"><thead><tr><th>Process</th><th class="num">CPU</th><th class="num">Memory</th><th class="num">Peak</th><th class="num">Processes</th><th class="num">Started</th>' +
        '<th class="actions"><span class="visually-hidden">Actions</span></th></tr></thead><tbody>' +
        unowned.map(function (x) { return processRow(x.tag, x.p); }).join('') + '</tbody></table>'
      : '<p class="sys-empty">No host process is running without an agent.</p>';
    el.innerHTML = html;

    var byId = {};
    unowned.forEach(function (x) { byId[x.p.id] = x.p; });
    el.onclick = function (event) {
      var btn = event.target.closest('[data-action]');
      if (btn) confirmFor(btn.getAttribute('data-action'), byId[btn.getAttribute('data-process-id')]);
    };
  });
})();
