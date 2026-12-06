// Section 1 · Needs attention (PAN-5857 WI-3, FR-5).
// Lists only what is wrong, most severe first. Each entry is one sentence and
// one button (data-action="attention-<kind>"). The button runs the target
// action: it clicks the matching button in its own section when that button is
// on the page, so both open the same confirmation, and otherwise opens an
// equivalent confirmation itself.
(function () {
  'use strict';
  var M = window.Mock;
  var v = M.val;
  var GiB = 1024 * 1024 * 1024;
  var MEMORY_RESERVE = 10 * GiB; // resources.governor_soft_reserve_gb (D-8)
  var LIVE = { working: true, idle: true, blocked: true };

  M.sectionStyle('attention', [
    '.attn-list { margin: 0; padding: 0; list-style: none; border-top: 1px solid var(--border); }',
    '.attn-row { display: grid; grid-template-columns: 2px minmax(0, 1fr) auto; align-items: center; column-gap: 14px; padding: 12px 0; border-bottom: 1px solid var(--border); }',
    '.attn-rail { align-self: stretch; border-radius: 1px; background: var(--faint-foreground); }',
    '.attn-row[data-severity="red"] .attn-rail { background: var(--destructive); }',
    '.attn-row[data-severity="amber"] .attn-rail { background: var(--warning); }',
    '.attn-text { min-width: 0; }',
    '.attn-sentence { color: var(--foreground); font-weight: 500; }',
    '.attn-detail { margin-top: 2px; font-size: 12.5px; color: var(--muted-foreground); }',
    '.attn-ok { display: flex; align-items: center; gap: 10px; padding: 12px 0; border-top: 1px solid var(--border); border-bottom: 1px solid var(--border); color: var(--success-foreground); font-weight: 500; }',
    '.attn-ok .dot { width: 8px; height: 8px; }',
    '@media (max-width: 480px) {',
    '  .attn-row { grid-template-columns: 2px minmax(0, 1fr); row-gap: 10px; }',
    '  .attn-row .btn { grid-column: 2; justify-self: start; }',
    '}',
  ].join('\n'));

  function agentMemory(fx, id) {
    var s = fx.overlay.agentStats && fx.overlay.agentStats[id];
    return s ? v(s).memoryBytes : 0;
  }

  function days(n) {
    if (n < 1) return 'less than a day';
    var d = Math.round(n);
    return 'about ' + d + (d === 1 ? ' day' : ' days');
  }

  // Click the target section's own button when it exists; otherwise fall back.
  function runTarget(selector, fallback) {
    var el = selector && document.querySelector(selector);
    if (el && !el.disabled) {
      el.click();
      return;
    }
    fallback();
  }

  // ─── Entry builders ─────────────────────────────────────────────────────
  function topReclaim(fx) {
    var issues = fx.overlay.issues || [];
    var merging = {};
    issues.forEach(function (i) { if (v(i.mergeRunning)) merging[v(i.issueId)] = true; });
    // While the Docker collector fails, its numbers are a stale last read:
    // do not lead with a Docker prune.
    var dockerDown = fx.overlay.collectors && v(fx.overlay.collectors.docker.ok) === false;
    var rows = (fx.overlay.diskBreakdown || []).filter(function (d) {
      return v(d.actionId) && !v(d.protected) && !(d.issueId && merging[v(d.issueId)]) && !(dockerDown && v(d.kind) === 'docker');
    });
    rows.sort(function (a, b) { return v(b.bytes) - v(a.bytes); });
    return rows[0] || null;
  }

  function diskEntry(fx) {
    var d = fx.overlay.disk;
    if (!d) return null;
    var pct = v(d.usedPercent);
    if (pct == null || pct < 85) return null;
    var free = v(d.freeBytes);
    var growth = v(d.growthBytesPerDay);
    var top = topReclaim(fx);
    var detail = M.fmt.bytes(free) + ' free' + (growth > 0 ? ', full in ' + days(free / growth) + ' at the current rate' : '') + '.';
    if (top) detail += ' Largest thing you can free now: ' + v(top.label) + ' (' + M.fmt.bytes(v(top.bytes)) + ').';
    return {
      kind: 'disk',
      severity: pct >= 95 ? 'red' : 'amber',
      rank: pct >= 95 ? 0 : 10,
      sentence: M.prov(d.usedPercent, 'Disk is ' + pct + '% full') + '.',
      detail: M.esc(detail),
      button: top ? 'Free ' + M.fmt.bytes(v(top.bytes)) : 'Show disk use',
      run: function () {
        if (!top) {
          document.getElementById('disk').scrollIntoView({ block: 'start' });
          return;
        }
        runTarget('#disk [data-action="' + v(top.actionId) + '"][data-entry-path="' + cssAttr(v(top.path)) + '"]', function () {
          M.openConfirm({
            actionId: v(top.actionId),
            title: v(top.label) + ': free ' + M.fmt.bytes(v(top.bytes)),
            targets: [v(top.path)],
            impact: ['Frees ' + M.fmt.bytes(v(top.bytes)) + ' on /', 'Disk goes from ' + pct + '% to about ' + Math.max(0, Math.round(((v(d.usedBytes) - v(top.bytes)) / (v(d.usedBytes) + free)) * 100)) + '% full'],
            confirmLabel: 'Free ' + M.fmt.bytes(v(top.bytes)),
          });
        });
      },
    };
  }

  function collectorEntries(fx) {
    var c = fx.overlay.collectors || {};
    return Object.keys(c).filter(function (k) { return v(c[k].ok) === false; }).map(function (k) {
      var name = k.charAt(0).toUpperCase() + k.slice(1);
      return {
        kind: 'collector',
        severity: 'red',
        rank: 1,
        sentence: M.esc(name + ' collector can\'t read: ') + M.prov(c[k].error),
        detail: M.esc('Its tiles show "unavailable" until it reads again; the numbers below are its last successful read.'),
        button: 'Open collector logs',
        run: function () { M.toast('Opens collector logs'); },
      };
    });
  }

  function runawayEntries(fx) {
    return (fx.overlay.unownedProcesses || []).map(function (tag) { return { tag: tag, p: v(tag) }; })
      .filter(function (x) { return x.p.peakCpuPercent >= 90; })
      .map(function (x) {
        var p = x.p;
        return {
          kind: 'runaway',
          severity: 'red',
          rank: 2,
          sentence: M.prov(x.tag, p.label + ' is using ' + M.fmt.percent(p.cpuPercent) + ' CPU') + M.esc(' and no agent owns it.'),
          detail: M.esc(p.pidCount + ' processes, ' + M.fmt.bytes(p.memoryBytes) + ' RAM, started ' + M.fmt.ago(p.startedAt) + ' in ' + p.cwd + (p.note ? '. ' + p.note.charAt(0).toUpperCase() + p.note.slice(1) : '') + '.'),
          button: 'Kill process tree',
          run: function () {
            runTarget('#system [data-action="process-kill-tree"][data-process-id="' + cssAttr(p.id) + '"]', function () {
              M.openConfirm({
                actionId: 'process-kill-tree',
                title: 'Kill ' + p.label + ' and its ' + (p.pidCount - 1) + ' child processes',
                targets: p.pids.map(function (pid, i) { return 'pid ' + pid + (i === 0 ? '  ' + p.label + ' (root)' : ''); }),
                impact: ['Frees about ' + M.fmt.percent(p.cpuPercent) + ' CPU and ' + M.fmt.bytes(p.memoryBytes) + ' RAM', 'SIGTERM now, SIGKILL offered after 10 s'],
                confirmLabel: 'Kill tree',
              });
            });
          },
        };
      });
  }

  function memoryEntry(fx) {
    var mem = fx.payload.hostVitals && fx.payload.hostVitals.mem;
    if (!mem || mem.availableBytes >= MEMORY_RESERVE) return null;
    var finished = fx.payload.agents.filter(function (a) { return a.state === 'done'; });
    var freed = finished.reduce(function (s, a) { return s + agentMemory(fx, a.id); }, 0);
    return {
      kind: 'memory',
      severity: 'amber',
      rank: 11,
      sentence: M.esc('Memory is low: ' + M.fmt.bytes(mem.availableBytes) + ' available, under the 10 GiB reserve.'),
      detail: M.esc('New agents wait until memory frees. ' + finished.length + ' finished sessions still hold ' + M.fmt.bytes(freed) + '.'),
      button: 'Release finished sessions',
      run: function () {
        runTarget('#held [data-action="finished-release-all"]', function () {
          M.openConfirm({
            actionId: 'finished-release-all',
            title: 'Release all ' + finished.length + ' finished sessions',
            targets: finished.map(function (a) { return a.id + '  ' + a.role + (a.issueId ? ' · ' + a.issueId : '') + '  ' + M.fmt.bytes(agentMemory(fx, a.id)); }),
            impact: ['Frees ' + M.fmt.bytes(freed) + ' RAM', 'Transcripts are kept; conversations can be resumed later'],
            confirmLabel: 'Release ' + finished.length + ' sessions',
          });
        });
      },
    };
  }

  function spawnEntry(fx) {
    var g = fx.payload.spawnGate;
    if (!g || g.state === 'open') return null;
    return {
      kind: 'spawn',
      severity: 'amber',
      rank: 12,
      sentence: M.esc('The spawn gate is ' + g.state + ': new agents will not start.'),
      detail: M.esc(g.reason || (g.reasons || []).join('; ') || 'No reason was reported.'),
      button: 'Show why',
      run: function () { M.toast('Opens the spawn gate details'); },
    };
  }

  function idleMachineEntries(fx) {
    var paid = fx.overlay.paid;
    if (!paid) return [];
    var liveIssues = {};
    fx.payload.agents.forEach(function (a) {
      var id = a.resourceStats && a.resourceStats.issueId;
      if (id && LIVE[a.state]) liveIssues[id] = true;
    });
    return (paid.machines || []).map(function (tag) { return { tag: tag, m: v(tag) }; })
      .filter(function (x) { return x.m.state === 'started' && x.m.owner && !liveIssues[x.m.owner.id]; })
      .map(function (x) {
        var m = x.m;
        return {
          kind: 'idle-machine',
          severity: 'amber',
          rank: 13,
          sentence: M.esc('Fly Machine ') + M.prov(x.tag, m.name) + M.esc(' is running with no live agent.'),
          detail: M.esc('Owned by ' + m.owner.id + ', whose agents have all finished. It costs ' + M.fmt.usd(m.usdPerHour) + '/h, ' + M.fmt.usd(m.usdMonthToDate) + ' this month.'),
          button: 'Stop machine',
          run: function () {
            runTarget('#paying [data-action="fly-stop"][data-machine-id="' + cssAttr(m.id) + '"]', function () {
              M.openConfirm({
                actionId: 'fly-stop',
                title: 'Stop Fly Machine ' + m.name,
                targets: [m.id + '  ' + m.size + ' · ' + (m.memoryMb / 1024) + ' GB · ' + m.region],
                impact: ['Saves ' + M.fmt.usd(m.usdPerHour) + '/h', 'The machine and its volume are kept; it can be started again'],
                confirmLabel: 'Stop machine',
              });
            });
          },
        };
      });
  }

  function panesEntry(fx) {
    var panes = fx.payload.agents.filter(function (a) { return a.harness === 'unknown'; });
    if (!panes.length) return null;
    var busy = panes.filter(function (a) {
      var s = fx.overlay.agentStats && fx.overlay.agentStats[a.id];
      return s && v(s).processCount > 1;
    });
    return {
      kind: 'panes',
      severity: 'amber',
      rank: 14,
      sentence: M.esc(panes.length + ' terminal panes have no agent.'),
      detail: M.esc('Herdr restored them as bare shells after a restart, and each one counts as an agent today. ' + (busy.length ? busy.length + ' still run a command and are left alone.' : 'None run a command.')),
      button: 'Close ' + (panes.length - busy.length) + ' idle panes',
      run: function () {
        runTarget('#held [data-action="panes-close-all-idle"]', function () {
          M.openConfirm({
            actionId: 'panes-close-all-idle',
            title: 'Close ' + (panes.length - busy.length) + ' panes with no agent',
            targets: panes.filter(function (a) { return busy.indexOf(a) < 0; }).map(function (a) { return a.id + '  ' + a.workspace; }),
            impact: busy.length
              ? ['Left open, a command is running: ' + busy.map(function (a) { return a.id + ' (' + a.workspace + ')'; }).join(', '), 'Each closed pane is a shell with no child processes']
              : ['Each closed pane is a shell with no child processes'],
            confirmLabel: 'Close panes',
          });
        });
      },
    };
  }

  function cssAttr(s) {
    return String(s).replace(/["\\]/g, '\\$&');
  }

  // ─── Render ─────────────────────────────────────────────────────────────
  M.registerSection('attention', function (el) {
    var fx = M.fixture();
    var entries = [diskEntry(fx), memoryEntry(fx), spawnEntry(fx), panesEntry(fx)]
      .concat(collectorEntries(fx), runawayEntries(fx), idleMachineEntries(fx))
      .filter(Boolean)
      .sort(function (a, b) { return a.rank - b.rank; });

    if (!entries.length) {
      el.innerHTML = '<p class="attn-ok"><span class="dot dot-success" aria-hidden="true"></span>Nothing needs attention</p>';
      return;
    }

    el.innerHTML = '<ul class="attn-list">' + entries.map(function (e, i) {
      return '<li class="attn-row" data-severity="' + e.severity + '" data-row-id="attention:' + e.kind + '">' +
        '<span class="attn-rail" aria-hidden="true"></span>' +
        '<div class="attn-text"><p class="attn-sentence">' + e.sentence + '</p><p class="attn-detail">' + e.detail + '</p></div>' +
        '<button type="button" class="btn" data-action="attention-' + e.kind + '" data-index="' + i + '">' + M.esc(e.button) + '</button>' +
      '</li>';
    }).join('') + '</ul>';

    // onclick, not addEventListener: the slot element survives re-renders.
    el.onclick = function (event) {
      var btn = event.target.closest('[data-action^="attention-"]');
      if (!btn) return;
      entries[Number(btn.getAttribute('data-index'))].run();
    };
  });
})();
