// Section 4b · Agent groups under Held by issue (PAN-5857 WI-8, FR-9).
// Three groups: Conversations (agents with no issue), Finished (every
// finished session, collapsed) and Terminal panes with no agent (collapsed,
// labeled by cwd). A group shows 10 rows, then "Show all N". Checked rows on
// the page raise a bulk action bar fixed to the bottom of the viewport.
(function () {
  'use strict';
  var M = window.Mock;
  var v = M.val;
  var LIVE = { working: true, idle: true, blocked: true };
  var FIRST_ROWS = 10;
  var ISSUE_ID = /^(PAN|MIN)-\d+$/;

  var view = { open: { conversations: true, finished: false, panes: false }, all: {} };
  var host = null;

  M.sectionStyle('held-groups', [
    '.grp { border-top: 1px solid var(--border); }',
    '.grp:last-child { border-bottom: 1px solid var(--border); }',
    '.grp-bar { display: flex; align-items: center; gap: 10px; min-height: 44px; padding: 6px 10px 6px 4px; }',
    '.grp-toggle { display: inline-flex; align-items: center; gap: 8px; height: 30px; padding: 0 6px; border: 0; border-radius: var(--radius-md); background: transparent; font-weight: 500; color: var(--foreground); cursor: pointer; }',
    '.grp-toggle svg { color: var(--muted-foreground); transition: transform var(--duration-fast) var(--ease-out); }',
    '.grp-toggle[aria-expanded="true"] svg { transform: rotate(90deg); }',
    '.grp-count { font-variant-numeric: tabular-nums; color: var(--muted-foreground); font-weight: 400; }',
    '.grp-summary { flex: 1; min-width: 0; font-size: 12.5px; color: var(--muted-foreground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.grp-body[hidden] { display: none; }',
    '.grp-rows { margin: 0; padding: 0; list-style: none; }',
    '.grp-row { display: grid; grid-template-columns: 22px minmax(0, 2.2fr) minmax(0, 1.2fr) 84px 84px auto; align-items: center; gap: 12px; padding: 8px 10px 8px 12px; border-top: 1px solid var(--border); }',
    '.grp-row .label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.grp-row .label .mono { color: var(--foreground); }',
    '.grp-row .sub { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; color: var(--muted-foreground); }',
    '.grp-row .num { text-align: right; font-size: 12.5px; color: var(--body-foreground); }',
    '.grp-row .actions { text-align: right; white-space: nowrap; }',
    '.grp-row .btn { height: 26px; }',
    '.grp-state { display: inline-flex; align-items: center; gap: 6px; }',
    '.grp-more { padding: 8px 12px 10px; border-top: 1px solid var(--border); }',
    '.grp-empty { padding: 10px 12px; color: var(--muted-foreground); border-top: 1px solid var(--border); }',
    '.bulk-bar { position: fixed; left: 50%; bottom: 20px; z-index: 90; display: flex; align-items: center; gap: 12px; padding: 8px 8px 8px 16px; border: 1px solid var(--border-overlay); border-radius: var(--radius); background: var(--surface-overlay); box-shadow: var(--shadow-floating); transform: translateX(-50%); }',
    '.bulk-bar[hidden] { display: none; }',
    'body:has(#bulk-bar:not([hidden])) .mock-toast-region { bottom: 80px; }',
    '.bulk-bar .count { font-weight: 500; white-space: nowrap; }',
    '@media (max-width: 900px) {',
    '  .grp-row { grid-template-columns: 22px minmax(0, 1fr) auto; grid-template-areas: "c l a" ". s s" ". n n"; row-gap: 2px; }',
    '  .grp-row > :nth-child(1) { grid-area: c; }',
    '  .grp-row > :nth-child(2) { grid-area: l; }',
    '  .grp-row > :nth-child(3) { grid-area: s; }',
    '  .grp-row > :nth-child(4) { grid-area: n; text-align: left; }',
    '  .grp-row > :nth-child(5) { display: none; }',
    '  .grp-row > :nth-child(6) { grid-area: a; }',
    '  .grp-summary { display: none; }',
    '  .grp-bar { flex-wrap: wrap; }',
    '  .grp-bar .btn { margin-left: 34px; }',
    '  .grp-toggle { min-height: 36px; }',
    '  .bulk-bar { left: 16px; right: 16px; transform: none; justify-content: space-between; }',
    '}',
  ].join('\n'));

  // ─── Model ──────────────────────────────────────────────────────────────
  function stat(fx, id) {
    var s = fx.overlay.agentStats && fx.overlay.agentStats[id];
    return s ? v(s) : { memoryBytes: 0, cpuPercent: 0, processCount: 0 };
  }

  function issueOf(a) {
    var id = a.resourceStats && a.resourceStats.issueId;
    return id && ISSUE_ID.test(id) ? id : null;
  }

  function groups(fx) {
    var agents = fx.payload.agents;
    return {
      conversations: agents.filter(function (a) { return a.harness !== 'unknown' && !issueOf(a) && LIVE[a.state]; }),
      finished: agents.filter(function (a) { return a.harness !== 'unknown' && a.state === 'done'; }),
      panes: agents.filter(function (a) { return a.harness === 'unknown'; }),
    };
  }

  function sumRam(fx, list) {
    return list.reduce(function (s, a) { return s + stat(fx, a.id).memoryBytes; }, 0);
  }

  function shortPath(p) {
    return String(p || '').replace(/^\/home\/[^/]+/, '~');
  }

  // A conversation's name is not in the payload; the mockup derives a stable
  // conv-<date>-<hex> style name from the agent id so the toast reads like the
  // real route.
  var SAMPLE_NAME = { source: 'sample', value: '', note: 'derived from the agent id; the payload carries no conversation name' };

  function convName(a) {
    var h = 0;
    for (var i = 0; i < a.id.length; i++) h = (h * 31 + a.id.charCodeAt(i)) >>> 0;
    return 'conv-20261202-' + (h % 65536).toString(16);
  }

  // ─── Rows ───────────────────────────────────────────────────────────────
  function check(key, label) {
    return '<span><input type="checkbox" class="row-check" data-select="' + M.esc(key) + '" data-select-label="' + M.esc(label) + '"' +
      (M.selection.has(key) ? ' checked' : '') + ' aria-label="Select ' + M.esc(label) + '"></span>';
  }

  function stateDot(a) {
    var cls = a.state === 'working' ? 'dot-live' : a.state === 'blocked' ? 'dot-needs-you' : 'dot-waiting';
    var text = a.state === 'blocked' ? 'waiting on you' : a.state;
    return '<span class="grp-state"><span class="dot ' + cls + '" aria-hidden="true"></span>' + M.esc(text) + '</span>';
  }

  function convRow(fx, a) {
    var st = stat(fx, a.id);
    return '<li class="grp-row list-row" data-row-id="agent:' + M.esc(a.id) + '">' +
      check('agent:' + a.id, 'conversation ' + convName(a) + ' · stop') +
      '<span class="label"><span class="row-title mono">' + M.prov(SAMPLE_NAME, convName(a)) + '</span> <span class="sub">' + M.esc((a.role === 'conversation' ? '' : a.role + ' · ') + shortPath(a.workspace)) + '</span></span>' +
      '<span class="sub">' + stateDot(a) + ' · <span class="mono">' + M.esc(a.model) + '</span></span>' +
      '<span class="num">' + M.prov(fx.overlay.agentStats[a.id], M.fmt.bytes(st.memoryBytes)) + '</span>' +
      '<span class="num">' + M.esc(M.fmt.ago(a.lastActivity)) + '</span>' +
      '<span class="actions"><button type="button" class="btn btn-quiet" data-action="agent-open-conversation" data-agent="' + M.esc(a.id) + '">Open conversation</button>' +
      '<button type="button" class="btn" data-action="agent-stop" data-agent="' + M.esc(a.id) + '">Stop</button></span>' +
    '</li>';
  }

  function finishedRow(fx, a) {
    var st = stat(fx, a.id);
    var issue = issueOf(a);
    var open = issue
      ? '<button type="button" class="btn btn-quiet" data-action="agent-open-issue" data-issue="' + M.esc(issue) + '">Open issue</button>'
      : '<button type="button" class="btn btn-quiet" data-action="agent-open-conversation" data-agent="' + M.esc(a.id) + '">Open conversation</button>';
    return '<li class="grp-row list-row" data-row-id="agent:' + M.esc(a.id) + '">' +
      check('agent:' + a.id, (issue ? issue + ' ' + a.role : convName(a)) + ' session · release') +
      '<span class="label">' + (issue
        ? '<span class="row-title">' + M.esc(a.role) + '</span> <span class="sub">' + M.esc(issue) + '</span>'
        : '<span class="row-title mono">' + M.prov(SAMPLE_NAME, convName(a)) + '</span> <span class="sub">' + M.esc(shortPath(a.workspace)) + '</span>') + '</span>' +
      '<span class="sub">finished · <span class="mono">' + M.esc(a.model) + '</span></span>' +
      '<span class="num">' + M.prov(fx.overlay.agentStats[a.id], M.fmt.bytes(st.memoryBytes)) + '</span>' +
      '<span class="num">' + M.esc(M.fmt.ago(a.lastActivity)) + '</span>' +
      '<span class="actions">' + open + '<button type="button" class="btn" data-action="agent-release" data-agent="' + M.esc(a.id) + '">Release session</button></span>' +
    '</li>';
  }

  function paneRow(fx, a) {
    var st = stat(fx, a.id);
    var busy = st.processCount > 1;
    return '<li class="grp-row list-row" data-row-id="pane:' + M.esc(a.id) + '">' +
      check('pane:' + a.id, 'pane ' + a.id + ' (' + shortPath(a.workspace) + ') · close') +
      '<span class="label"><span class="mono">' + M.esc(shortPath(a.workspace)) + '</span>' + (shortPath(a.workspace) === '~' ? ' <span class="sub">home directory</span>' : '') + '</span>' +
      '<span class="sub">' + (busy ? M.prov(fx.overlay.agentStats[a.id], st.processCount - 1 + ' processes running') : 'idle shell') + ' · pane ' + M.esc(a.id) + '</span>' +
      '<span class="num">' + M.prov(fx.overlay.agentStats[a.id], M.fmt.bytes(st.memoryBytes)) + '</span>' +
      '<span class="num">' + M.esc(M.fmt.ago(a.lastActivity)) + '</span>' +
      '<span class="actions"><button type="button" class="btn" data-action="pane-close" data-agent="' + M.esc(a.id) + '">Close pane</button></span>' +
    '</li>';
  }

  var chevron = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 2.5L8 6l-3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  function groupHtml(key, title, list, summary, headerAction, rowFn, emptyText) {
    // A group with no rows says nothing useful: leave it out.
    if (!list.length) return '';
    var open = Boolean(view.open[key]);
    var all = Boolean(view.all[key]);
    var shown = all ? list : list.slice(0, FIRST_ROWS);
    var body = list.length
      ? '<ul class="grp-rows">' + shown.map(rowFn).join('') + '</ul>' +
        (list.length > FIRST_ROWS ? '<div class="grp-more"><button type="button" class="btn btn-quiet" data-show-all="' + key + '">' + (all ? 'Show the first ' + FIRST_ROWS : 'Show all ' + list.length) + '</button></div>' : '')
      : '<p class="grp-empty">' + M.esc(emptyText) + '</p>';
    return '<div class="grp" data-group="' + key + '">' +
      '<div class="grp-bar list-group-bar">' +
        '<button type="button" class="grp-toggle" data-toggle-group="' + key + '" aria-expanded="' + open + '">' + chevron + M.esc(title) + ' <span class="grp-count">' + list.length + '</span></button>' +
        '<span class="grp-summary">' + M.esc(summary) + '</span>' +
        (list.length && headerAction ? headerAction : '') +
      '</div>' +
      '<div class="grp-body"' + (open ? '' : ' hidden') + '>' + body + '</div>' +
    '</div>';
  }

  // ─── Confirmations ──────────────────────────────────────────────────────
  function confirmFor(fx, action, a, g) {
    var st = a ? stat(fx, a.id) : null;
    if (action === 'agent-open-conversation') return M.toast('Navigates to /conv/' + convName(a));
    if (action === 'agent-open-issue') return M.toast('Navigates to /issues/' + a);
    if (action === 'agent-stop') {
      return M.openConfirm({
        actionId: action,
        title: 'Stop conversation ' + convName(a),
        targets: [convName(a) + '  ' + a.state + ' · ' + a.model + ' · last active ' + M.fmt.ago(a.lastActivity) + '  (pane ' + a.id + ')', a.workspace],
        impact: ['Workspace and branch are kept (same as pan kill)', 'Frees ' + M.fmt.bytes(st.memoryBytes) + ' RAM'],
        confirmLabel: 'Stop',
      });
    }
    if (action === 'agent-release') {
      return M.openConfirm({
        actionId: action,
        title: 'Release finished session ' + (issueOf(a) ? issueOf(a) + ' ' + a.role : convName(a)),
        targets: [(issueOf(a) ? issueOf(a) + ' ' + a.role + ' session' : convName(a)) + ' · finished ' + M.fmt.ago(a.lastActivity) + '  (pane ' + a.id + ')'],
        impact: ['Frees ' + M.fmt.bytes(st.memoryBytes) + ' RAM', 'The transcript is kept; the conversation can be resumed later'],
        confirmLabel: 'Release session',
      });
    }
    if (action === 'pane-close') {
      var busy = st.processCount > 1;
      return M.openConfirm({
        actionId: action,
        title: 'Close the terminal pane in ' + shortPath(a.workspace),
        targets: [a.workspace + '  (pane ' + a.id + ')'],
        impact: busy
          ? ['A command is still running in it (' + (st.processCount - 1) + ' processes); closing the pane ends it', 'Frees ' + M.fmt.bytes(st.memoryBytes) + ' RAM']
          : ['The shell has no child processes', 'Frees ' + M.fmt.bytes(st.memoryBytes) + ' RAM'],
        confirmLabel: 'Close pane',
      });
    }
    if (action === 'finished-release-all') {
      return M.openConfirm({
        actionId: action,
        title: 'Release all ' + g.finished.length + ' finished sessions',
        targets: g.finished.map(function (x) { return (issueOf(x) ? issueOf(x) + ' ' + x.role + ' session' : convName(x)) + ' · ' + M.fmt.bytes(stat(fx, x.id).memoryBytes) + '  (pane ' + x.id + ')'; }),
        impact: ['Frees ' + M.fmt.bytes(sumRam(fx, g.finished)) + ' RAM', 'Transcripts are kept; conversations can be resumed later'],
        confirmLabel: 'Release ' + g.finished.length + ' sessions',
      });
    }
    if (action === 'panes-close-all-idle') {
      var idle = g.panes.filter(function (x) { return stat(fx, x.id).processCount <= 1; });
      var kept = g.panes.filter(function (x) { return stat(fx, x.id).processCount > 1; });
      var impact = ['Every pane listed is a shell with no child processes', 'Frees ' + M.fmt.bytes(sumRam(fx, idle)) + ' RAM'];
      if (kept.length) {
        impact.unshift(kept.length + ' panes still run a command and are left open: ' + kept.map(function (x) { return x.id + ' (' + shortPath(x.workspace) + ')'; }).join(', '));
      }
      return M.openConfirm({
        actionId: action,
        title: 'Close ' + idle.length + ' panes with no agent',
        targets: idle.map(function (x) { return x.workspace + '  (pane ' + x.id + ')'; }),
        impact: impact,
        confirmLabel: 'Close ' + idle.length + ' panes',
      });
    }
    return null;
  }

  // ─── Bulk bar ───────────────────────────────────────────────────────────
  function bulkBar() {
    var bar = document.getElementById('bulk-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'bulk-bar';
      bar.className = 'bulk-bar';
      bar.setAttribute('role', 'region');
      bar.setAttribute('aria-label', 'Bulk actions');
      bar.hidden = true;
      document.body.appendChild(bar);
      bar.addEventListener('click', function (event) {
        if (event.target.closest('[data-bulk-clear]')) {
          M.selection.clear();
          return;
        }
        if (event.target.closest('[data-action="bulk-action"]')) openBulk();
      });
    }
    return bar;
  }

  function selectedLabels() {
    return M.selection.ids().map(function (id) {
      var box = document.querySelector('[data-select="' + id.replace(/["\\]/g, '\\$&') + '"]');
      return box ? box.getAttribute('data-select-label') : id;
    });
  }

  function openBulk() {
    var labels = selectedLabels();
    var verbs = {};
    labels.forEach(function (l) { var verb = l.split(' · ').pop(); verbs[verb] = (verbs[verb] || 0) + 1; });
    M.openConfirm({
      actionId: 'bulk-action',
      title: 'Act on ' + labels.length + ' selected',
      targets: labels,
      impact: Object.keys(verbs).map(function (k) {
        var n = verbs[k];
        return k.charAt(0).toUpperCase() + k.slice(1) + ': ' + n + ' target' + (n === 1 ? '' : 's');
      }).concat(['Each target gets the same confirmation content as its own row action']),
      confirmLabel: 'Apply to ' + labels.length,
    });
  }

  function updateBulk() {
    // Keep every checkbox on the page in step with the selection.
    Array.prototype.forEach.call(document.querySelectorAll('[data-select]'), function (box) {
      box.checked = M.selection.has(box.getAttribute('data-select'));
    });
    var bar = bulkBar();
    var n = M.selection.ids().length;
    bar.hidden = n === 0;
    if (n) {
      bar.innerHTML = '<span class="count">' + n + ' selected</span>' +
        '<button type="button" class="btn btn-quiet" data-bulk-clear>Clear</button>' +
        '<button type="button" class="btn" data-action="bulk-action">Stop, release or close selected</button>';
    }
  }
  document.addEventListener('mock:selection', updateBulk);
  document.addEventListener('mock:rendered', function () {
    // Re-check boxes after any re-render, then refresh the bar.
    M.selection.ids().forEach(function (id) {
      var box = document.querySelector('[data-select="' + id.replace(/["\\]/g, '\\$&') + '"]');
      if (box) box.checked = true;
    });
    updateBulk();
  });

  // ─── Render ─────────────────────────────────────────────────────────────
  function draw(el) {
    var fx = M.fixture();
    var g = groups(fx);
    var busyPanes = g.panes.filter(function (a) { return stat(fx, a.id).processCount > 1; }).length;
    if (!g.conversations.length && !g.finished.length && !g.panes.length) {
      el.innerHTML = '<p class="muted">No conversations, finished sessions or leftover terminal panes.</p>';
      el.onclick = null;
      return;
    }
    el.innerHTML =
      groupHtml('conversations', 'Conversations', g.conversations,
        g.conversations.length ? 'Live conversations with no issue · ' + M.fmt.bytes(sumRam(fx, g.conversations)) + ' RAM' : '',
        null, function (a) { return convRow(fx, a); }, 'No live conversations.') +
      groupHtml('finished', 'Finished', g.finished,
        g.finished.length ? 'Sessions that finished and still hold memory · ' + M.fmt.bytes(sumRam(fx, g.finished)) + ' RAM' : '',
        '<button type="button" class="btn" data-action="finished-release-all">Release all finished</button>',
        function (a) { return finishedRow(fx, a); }, 'No finished sessions.') +
      groupHtml('panes', 'Terminal panes with no agent', g.panes,
        g.panes.length ? 'Shells Herdr restored with no Overdeck agent' + (busyPanes ? ' · ' + busyPanes + ' still run a command' : '') : '',
        '<button type="button" class="btn" data-action="panes-close-all-idle">Close all panes with no agent</button>',
        function (a) { return paneRow(fx, a); }, 'No leftover panes.');

    var byId = {};
    fx.payload.agents.forEach(function (a) { byId[a.id] = a; });
    el.onclick = function (event) {
      var t = event.target;
      var tog = t.closest('[data-toggle-group]');
      if (tog) {
        var key = tog.getAttribute('data-toggle-group');
        view.open[key] = !view.open[key];
        draw(el);
        return;
      }
      var more = t.closest('[data-show-all]');
      if (more) {
        var k = more.getAttribute('data-show-all');
        view.all[k] = !view.all[k];
        draw(el);
        return;
      }
      var btn = t.closest('[data-action]');
      if (!btn) return;
      var action = btn.getAttribute('data-action');
      var target = action === 'agent-open-issue' ? btn.getAttribute('data-issue') : byId[btn.getAttribute('data-agent')];
      confirmFor(fx, action, target, g);
    };
    el.onchange = function (event) {
      var box = event.target.closest('[data-select]');
      if (!box) return;
      if (box.checked) M.selection.add(box.getAttribute('data-select'));
      else M.selection.remove(box.getAttribute('data-select'));
    };
  }

  document.addEventListener('mock:reveal', function (event) {
    if (!host || !document.contains(host)) return;
    var m = /^(agent|pane):(.+)$/.exec(event.detail.rowId);
    if (!m) return;
    var g = groups(M.fixture());
    ['conversations', 'finished', 'panes'].forEach(function (key) {
      var idx = -1;
      g[key].forEach(function (a, i) { if (a.id === m[2]) idx = i; });
      if (idx >= 0) {
        view.open[key] = true;
        if (idx >= FIRST_ROWS) view.all[key] = true;
      }
    });
    draw(host);
  });

  M.registerSection('held-groups', function (el) {
    host = el;
    draw(el);
  });
})();
