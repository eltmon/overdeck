// Section 5 · Disk breakdown and reclaim (PAN-5857 WI-9, FR-11).
// A ranked list of what fills the disk, with the reclaim action for each
// entry that has one. Protected entries (harness transcripts, the restic cache,
// .pan/) say "Protected" and never get a button, even when they are largest.
// Workspaces of open issues have no reclaim action, so they fold into one row
// that expands; everything else is ranked individually.
(function () {
  'use strict';
  var M = window.Mock;
  var v = M.val;
  var FIRST_ROWS = 26;

  var view = { all: false, openWorkspaces: false };
  var host = null;

  var LABELS = {
    'reclaim-docker-volumes': 'Prune anonymous volumes',
    'reclaim-docker-images': 'Prune unused images',
    'reclaim-docker-build-cache': 'Prune build cache',
    'reclaim-workspace': 'Remove workspace',
    'reclaim-venv': 'Delete .venv',
    'reclaim-cache-npm': 'Clean npm cache',
    'reclaim-cache-bun': 'Clean bun cache',
    'reclaim-cache-uv': 'Clean uv cache',
  };
  var COMMANDS = {
    'reclaim-cache-npm': 'npm cache clean --force',
    'reclaim-cache-bun': 'bun pm cache rm',
    'reclaim-cache-uv': 'uv cache clean',
    'reclaim-docker-images': 'docker image prune -a (unused images only)',
    'reclaim-docker-volumes': 'docker volume prune (anonymous volumes only)',
    'reclaim-docker-build-cache': 'docker builder prune',
  };
  var PROTECTED_WHY = {
    'Harness transcripts (~/.claude/projects)': 'Conversation history. Overdeck never deletes it.',
    'restic cache': 'Backup cache. Deleting it forces a full re-read of the repository.',
    'Planning artifacts (.pan/)': 'Plans, specs and backlog state in the project repo.',
  };

  M.sectionStyle('disk', [
    '.disk-top { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 16px; margin-bottom: 12px; }',
    '.disk-top .big { font-size: var(--type-size-15); font-weight: 500; }',
    '.disk-list { margin: 0; padding: 0; list-style: none; border-top: 1px solid var(--border); }',
    '.disk-row { display: grid; grid-template-columns: minmax(0, 2.4fr) minmax(80px, 1fr) 80px 92px 190px; align-items: center; gap: 14px; padding: 6px 0; border-bottom: 1px solid var(--border); }',
    '.disk-row .name { min-width: 0; }',
    '.disk-row .name .row-title { display: flex; align-items: center; gap: 8px; min-width: 0; }',
    '.disk-row .name .row-title > span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.disk-row .path { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--font-mono); font-size: 12px; color: var(--muted-foreground); }',
    '.disk-bar { height: 6px; border-radius: 3px; background: color-mix(in srgb, var(--muted-foreground) 14%, transparent); overflow: hidden; }',
    '.disk-bar > span { display: block; height: 100%; border-radius: 3px; background: color-mix(in srgb, var(--muted-foreground) 55%, transparent); }',
    '.disk-row .num { text-align: right; font-variant-numeric: tabular-nums; }',
    '.disk-row .when { text-align: right; font-size: 12.5px; color: var(--muted-foreground); }',
    '.disk-row .act { text-align: right; }',
    '.disk-protected { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; color: var(--muted-foreground); cursor: help; }',
    '.disk-noaction { font-size: 12.5px; color: var(--muted-foreground); }',
    '.disk-tag { height: 18px; font-size: 11px; color: var(--body-foreground); }',
    '.disk-sub { margin: 0; padding: 0 0 4px 16px; list-style: none; }',
    '.disk-sub .disk-row { padding: 6px 0; }',
    '.disk-more { padding-top: 10px; }',
    '.disk-toggle { padding: 0; border: 0; background: transparent; font-weight: 500; color: var(--foreground); cursor: pointer; text-align: left; }',
    '@media (max-width: 900px) {',
    '  .disk-row { grid-template-columns: minmax(0, 1fr) auto; grid-template-areas: "n s" "b b" "w a"; row-gap: 6px; }',
    '  .disk-row .name { grid-area: n; } .disk-row .disk-bar { grid-area: b; } .disk-row .num { grid-area: s; }',
    '  .disk-row .when { grid-area: w; text-align: left; } .disk-row .act { grid-area: a; }',
    '}',
  ].join('\n'));

  function lastRead() {
    var t = new Date(M.now());
    return (t.getUTCHours() < 10 ? '0' : '') + t.getUTCHours() + ':' + (t.getUTCMinutes() < 10 ? '0' : '') + t.getUTCMinutes();
  }

  function mergingIssues(fx) {
    var out = {};
    (fx.overlay.issues || []).forEach(function (i) { if (v(i.mergeRunning)) out[v(i.issueId)] = true; });
    return out;
  }

  function isOpenWorkspace(d) {
    return v(d.kind) === 'workspace' && !v(d.closedIssue) && !v(d.actionId);
  }

  function rowHtml(d, max, merging, dockerDown) {
    var bytes = v(d.bytes);
    var action = v(d.actionId);
    var path = v(d.path);
    var label = v(d.label);
    var tag = v(d.closedIssue) ? '<span class="badge badge-bg-muted badge-border-muted disk-tag">closed issue</span>'
      : d.issueId && merging[v(d.issueId)] ? '<span class="badge badge-bg-muted badge-border-muted disk-tag">merging</span>'
        : dockerDown && v(d.kind) === 'docker' ? '<span class="badge badge-bg-muted badge-border-muted disk-tag" title="The Docker collector cannot read now; this is its last successful read">last read ' + M.esc(lastRead()) + '</span>' : '';
    var act;
    if (v(d.protected)) {
      act = '<span class="disk-protected" data-protected title="' + M.esc(PROTECTED_WHY[label] || 'Overdeck never deletes this.') + '">' +
        '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="2.5" y="5.5" width="7" height="5" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M4 5.5V4a2 2 0 014 0v1.5" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>Protected</span>';
    } else if (action) {
      act = '<button type="button" class="btn" data-action="' + M.esc(action) + '" data-entry-path="' + M.esc(path) + '">' + M.esc(LABELS[action] || action) + '</button>';
    } else {
      act = '<span class="disk-noaction">no reclaim action</span>';
    }
    return '<li class="disk-row" data-row-id="disk:' + M.esc(path) + '">' +
      '<div class="name"><span class="row-title"><span>' + M.prov(d.label) + '</span>' + tag + '</span><span class="path">' + M.esc(path.replace(/^\/home\/[^/]+/, '~')) + '</span></div>' +
      '<div class="disk-bar" aria-hidden="true"><span style="width:' + Math.max(1, Math.round((bytes / max) * 100)) + '%"></span></div>' +
      '<div class="num">' + M.prov(d.bytes, M.fmt.bytes(bytes)) + '</div>' +
      '<div class="when">' + M.prov(d.newestChange, M.fmt.ago(v(d.newestChange))) + '</div>' +
      '<div class="act">' + act + '</div>' +
    '</li>';
  }

  function confirmFor(fx, d, merging) {
    var action = v(d.actionId);
    var bytes = v(d.bytes);
    var path = v(d.path);
    var freed = 'Frees ' + M.fmt.bytes(bytes) + ' on /';
    var refusal = d.issueId && merging[v(d.issueId)] ? 'Refused: a merge run is in progress for ' + v(d.issueId) + ' (#5834)' : null;
    var opts = { actionId: action, title: LABELS[action] + ': ' + v(d.label), confirmLabel: LABELS[action], refusal: refusal };
    if (action === 'reclaim-workspace') {
      opts.targets = [path];
      opts.impact = [freed, 'This is normal workspace removal, not deep-wipe: the branch, the PR and the issue are kept',
        v(d.closedIssue) ? 'The issue is closed' + (d.closedIssue.note ? ': ' + d.closedIssue.note.replace(/^CLOSED\s*/, 'closed on ') : '') : 'The issue is still open'];
    } else if (action === 'reclaim-venv') {
      opts.targets = [path];
      opts.impact = [freed, 'The next run that needs it recreates the .venv'];
    } else if (action === 'reclaim-docker-images' || action === 'reclaim-docker-volumes' || action === 'reclaim-docker-build-cache') {
      var count = d.count ? v(d.count) : null;
      opts.targets = [COMMANDS[action]];
      opts.impact = [(count != null ? count + (action === 'reclaim-docker-images' ? ' images' : action === 'reclaim-docker-volumes' ? ' volumes' : ' cache entries') + ', ' : '') + M.fmt.bytes(bytes) + ' freed',
        action === 'reclaim-docker-build-cache' ? 'The next image build is slower' : 'Images and volumes in use by a container are kept'];
    } else {
      opts.targets = [COMMANDS[action] + '   (' + path + ')'];
      opts.impact = [freed, 'Packages download again the next time they are needed'];
    }
    M.openConfirm(opts);
  }

  function draw(el) {
    var fx = M.fixture();
    var all = (fx.overlay.diskBreakdown || []).slice().sort(function (a, b) { return v(b.bytes) - v(a.bytes); });
    var merging = mergingIssues(fx);
    var used = v(fx.overlay.disk && fx.overlay.disk.usedBytes);
    var reclaimable = all.filter(function (d) { return v(d.actionId) && !v(d.protected) && !(d.issueId && merging[v(d.issueId)]); })
      .reduce(function (s, d) { return s + v(d.bytes); }, 0);
    var openWs = all.filter(isOpenWorkspace);
    var ranked = all.filter(function (d) { return !isOpenWorkspace(d); });
    var wsBytes = openWs.reduce(function (s, d) { return s + v(d.bytes); }, 0);
    var dockerDown = v(fx.overlay.collectors.docker.ok) === false;
    var accounted = all.reduce(function (s, d) { return s + v(d.bytes); }, 0);
    var unexplained = Math.max(0, used - accounted);
    var max = Math.max.apply(null, [1, wsBytes, unexplained].concat(all.map(function (d) { return v(d.bytes); })));

    // Insert the folded workspaces row at its rank.
    var items = ranked.map(function (d) { return { d: d, bytes: v(d.bytes) }; });
    if (openWs.length) items.push({ ws: true, bytes: wsBytes });
    // Say what the breakdown does not cover instead of letting the list look complete.
    if (unexplained > used * 0.02) items.push({ rest: true, bytes: unexplained });
    items.sort(function (a, b) { return b.bytes - a.bytes; });
    var shown = view.all ? items : items.slice(0, FIRST_ROWS);

    document.getElementById('disk-summary').textContent = 'What fills the disk, largest first. Protected entries have no button, even when they are the largest.';

    el.innerHTML =
      '<p class="disk-top"><span class="big">Reclaimable now: ' + M.esc(M.fmt.bytes(reclaimable)) + ' of ' + M.prov(fx.overlay.disk.usedBytes, M.fmt.bytes(used)) + ' used</span>' +
      '<span class="muted">' + all.length + ' entries measured with du and docker system df cover ' + M.esc(M.fmt.bytes(accounted)) + '</span></p>' +
      '<ul class="disk-list">' + shown.map(function (it) {
        if (it.rest) {
          return '<li class="disk-row" data-row-id="disk:not-broken-down">' +
            '<div class="name"><span class="row-title"><span>Everything else on /</span></span><span class="path">Not broken down yet: system files, home directories, Docker overlay layers</span></div>' +
            '<div class="disk-bar" aria-hidden="true"><span style="width:' + Math.round((unexplained / max) * 100) + '%"></span></div>' +
            '<div class="num">' + M.esc(M.fmt.bytes(unexplained)) + '</div><div class="when"></div>' +
            '<div class="act"><span class="disk-noaction">not measured</span></div></li>';
        }
        if (!it.ws) return rowHtml(it.d, max, merging, dockerDown);
        return '<li class="disk-row" data-row-id="disk:open-workspaces">' +
          '<div class="name"><button type="button" class="disk-toggle" data-toggle-ws aria-expanded="' + view.openWorkspaces + '">Workspaces of open issues with no reclaim action (' + openWs.length + ')</button><span class="path">Release an issue from Held by issue first</span></div>' +
          '<div class="disk-bar" aria-hidden="true"><span style="width:' + Math.round((wsBytes / max) * 100) + '%"></span></div>' +
          '<div class="num">' + M.esc(M.fmt.bytes(wsBytes)) + '</div><div class="when"></div>' +
          '<div class="act"><span class="disk-noaction">open issues</span></div></li>' +
          (view.openWorkspaces ? '<li><ul class="disk-sub">' + openWs.map(function (d) { return rowHtml(d, max, merging, dockerDown); }).join('') + '</ul></li>' : '');
      }).join('') + '</ul>' +
      (items.length > FIRST_ROWS ? '<div class="disk-more"><button type="button" class="btn btn-quiet" data-show-all>' + (view.all ? 'Show the largest ' + FIRST_ROWS : 'Show all ' + items.length) + '</button></div>' : '');

    var byPath = {};
    all.forEach(function (d) { byPath[v(d.path)] = d; });
    el.onclick = function (event) {
      if (event.target.closest('[data-show-all]')) {
        view.all = !view.all;
        draw(el);
        return;
      }
      if (event.target.closest('[data-toggle-ws]')) {
        view.openWorkspaces = !view.openWorkspaces;
        draw(el);
        return;
      }
      var btn = event.target.closest('[data-action]');
      if (btn) confirmFor(fx, byPath[btn.getAttribute('data-entry-path')], merging);
    };
  }

  document.addEventListener('mock:reveal', function (event) {
    if (!host || !document.contains(host)) return;
    if (/^disk:/.test(event.detail.rowId)) {
      view.all = true;
      view.openWorkspaces = true;
      draw(host);
    }
  });

  M.registerSection('disk', function (el) {
    host = el;
    draw(el);
  });
})();
