// Section 3a · Capacity vitals (PAN-5857 WI-5, FR-7).
// Five tiles in one hairline-ruled strip: CPU, Memory, Disk, Docker, Spawn
// gate. Each has a value and a plain-language meaning. A collector that cannot
// read shows "unavailable", never 0. A line under the strip says when the disk
// fills at the current rate.
(function () {
  'use strict';
  var M = window.Mock;
  var v = M.val;
  var GiB = 1024 * 1024 * 1024;
  var MEMORY_RESERVE = 10 * GiB; // resources.governor_soft_reserve_gb (D-8)
  var PER_AGENT = 1.5 * GiB; // mockup assumption, stated in SPEC.md

  M.sectionStyle('capacity-vitals', [
    '.cap-strip { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); border-top: 1px solid var(--border); border-bottom: 1px solid var(--border); }',
    '.cap-tile { position: relative; padding: 14px 16px 16px; border-left: 1px solid var(--border); min-width: 0; }',
    '.cap-tile:first-child { border-left: 0; padding-left: 0; }',
    '.cap-label { font-size: 12px; color: var(--muted-foreground); }',
    '.cap-value { margin-top: 4px; font-size: var(--type-size-20); font-weight: 500; letter-spacing: var(--type-tracking-tight); line-height: 1.2; font-variant-numeric: tabular-nums; color: var(--foreground); }',
    '.cap-value small { font-size: 13px; font-weight: 400; color: var(--muted-foreground); }',
    '.cap-tile[data-signal="red"] .cap-value { color: var(--destructive-foreground); }',
    '.cap-tile[data-signal="amber"] .cap-value { color: var(--warning-foreground); }',
    '.cap-tile[data-signal="unavailable"] .cap-value { color: var(--muted-foreground); }',
    '.cap-meaning { margin-top: 4px; font-size: 12.5px; line-height: 1.45; color: var(--body-foreground); }',
    '.cap-meaning .muted { color: var(--muted-foreground); }',
    '.cap-tile[data-tip] { cursor: help; }',
    '.cap-tile[data-tip]:hover::after, .cap-tile[data-tip]:focus-visible::after { content: attr(data-tip); position: absolute; left: 16px; top: calc(100% + 6px); z-index: 30; width: max-content; max-width: 280px; padding: 8px 10px; border: 1px solid var(--border-overlay); border-radius: var(--radius-md); background: var(--surface-overlay); box-shadow: var(--shadow-floating); font-size: 12px; line-height: 1.45; color: var(--foreground); white-space: normal; }',
    '.cap-forecast { margin-top: 12px; color: var(--body-foreground); }',
    '@media (max-width: 1000px) {',
    '  .cap-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }',
    '  .cap-tile, .cap-tile:first-child { border-left: 0; padding-left: 0; border-top: 1px solid var(--border); }',
    '  .cap-tile:nth-child(-n+2) { border-top: 0; }',
    '  .cap-tile:nth-child(2n) { padding-left: 16px; border-left: 1px solid var(--border); }',
    '}',
  ].join('\n'));

  function tile(o) {
    return '<div class="cap-tile"' + (o.signal ? ' data-signal="' + o.signal + '"' : '') +
      (o.tip ? ' data-tip="' + M.esc(o.tip) + '" aria-description="' + M.esc(o.tip) + '" tabindex="0"' : '') +
      ' data-tile="' + o.id + '" data-row-id="vital:' + o.id + '">' +
      '<p class="cap-label">' + M.esc(o.label) + '</p>' +
      '<p class="cap-value">' + o.value + '</p>' +
      '<p class="cap-meaning">' + o.meaning + '</p>' +
    '</div>';
  }

  function cpuTile(fx) {
    var cpu = fx.payload.hostVitals.cpu;
    var load = cpu.load && cpu.load[0];
    var busy = cpu.percent >= 90;
    return tile({
      id: 'cpu',
      label: 'CPU',
      value: M.esc(M.fmt.percent(cpu.percent)),
      signal: busy ? 'amber' : null,
      meaning: M.esc(busy ? 'Busy: new work will run slower.' : cpu.percent >= 60 ? 'Working hard, still has room.' : 'Plenty of room.') +
        (load != null ? ' <span class="muted">Load ' + M.esc(load.toFixed(1)) + ' (1 min).</span>' : ''),
    });
  }

  function memoryTile(fx) {
    var mem = fx.payload.hostVitals.mem;
    var total = mem.usedBytes + mem.availableBytes;
    var low = mem.availableBytes < MEMORY_RESERVE;
    var swapFull = mem.swapTotalBytes > 0 && mem.swapUsedBytes / mem.swapTotalBytes > 0.9;
    return tile({
      id: 'memory',
      label: 'Memory',
      value: M.esc(M.fmt.bytes(mem.usedBytes)) + ' <small>of ' + M.esc(M.fmt.bytes(total)) + '</small>',
      signal: low ? 'amber' : null,
      meaning: M.esc(M.fmt.bytes(mem.availableBytes) + ' available' + (low ? ', under the 10 GiB reserve.' : '.')) +
        ' <span class="muted">Swap ' + M.esc(mem.swapTotalBytes ? M.fmt.bytes(mem.swapUsedBytes) + ' of ' + M.fmt.bytes(mem.swapTotalBytes) + (swapFull ? ', full' : '') : 'off') + '.</span>',
    });
  }

  function largestDiskEntry(fx) {
    var rows = (fx.overlay.diskBreakdown || []).slice().sort(function (a, b) { return v(b.bytes) - v(a.bytes); });
    return rows[0] || null;
  }

  function diskTile(fx) {
    var d = fx.overlay.disk;
    if (!d || !v(fx.overlay.collectors.disk.ok)) {
      return tile({ id: 'disk', label: 'Disk', value: 'unavailable', signal: 'unavailable', meaning: 'The disk collector can\'t read.' });
    }
    var pct = v(d.usedPercent);
    var top = largestDiskEntry(fx);
    var tip = top ? 'Largest single item: ' + v(top.label) + ', ' + M.fmt.bytes(v(top.bytes)) + (v(top.protected) ? ' (protected)' : '') + '.' : null;
    var reserved = v(d.totalBytes) - v(d.usedBytes) - v(d.freeBytes);
    return tile({
      id: 'disk',
      label: 'Disk /',
      value: M.prov(d.usedPercent, M.fmt.percent(pct)) + ' <small>used</small>',
      signal: pct >= 95 ? 'red' : pct >= 85 ? 'amber' : null,
      tip: tip,
      meaning: M.prov(d.freeBytes, M.fmt.bytes(v(d.freeBytes)) + ' free') + M.esc(' of ') + M.prov(d.totalBytes, M.fmt.bytes(v(d.totalBytes))) +
        (reserved > v(d.totalBytes) * 0.01 ? M.esc(' (' + M.fmt.bytes(reserved) + ' reserved for root)') : '') + '.' +
        (top ? ' <span class="muted">Largest single item: ' + M.esc(v(top.label)) + '.</span>' : ''),
    });
  }

  function dockerTile(fx) {
    var c = fx.overlay.collectors.docker;
    var dk = fx.overlay.docker;
    if (!v(c.ok)) {
      return tile({
        id: 'docker',
        label: 'Docker',
        value: 'unavailable',
        signal: 'unavailable',
        meaning: M.esc('The collector can\'t read: ') + M.prov(c.error) + '.',
      });
    }
    var running = v(dk.containers.running);
    var total = v(dk.containers.total);
    var stacks = (dk.containersByStack || []).length;
    return tile({
      id: 'docker',
      label: 'Docker',
      value: M.prov(dk.containers.running, String(running)) + ' <small>of ' + M.prov(dk.containers.total, String(total)) + ' running</small>',
      meaning: M.esc(total ? stacks + ' workspace stacks.' : 'No containers.') +
        (v(dk.images.total) ? ' <span class="muted">' + M.esc(v(dk.images.total) + ' images.') + '</span>' : ''),
    });
  }

  function spawnCapacity(fx) {
    var avail = fx.payload.hostVitals.mem.availableBytes;
    return Math.max(0, Math.floor((avail - MEMORY_RESERVE) / PER_AGENT));
  }

  function spawnTile(fx) {
    var g = fx.payload.spawnGate;
    var n = spawnCapacity(fx);
    var open = g.state === 'open';
    // Lead with the answer: how many more agents fit, then the gate state.
    var meaning = open
      ? 'Gate open. This host can start ' + n + ' more agent' + (n === 1 ? '' : 's') + (n === 0 ? ': memory is at the 10 GiB reserve, so new agents wait.' : ' before memory reaches the 10 GiB reserve.')
      : 'Gate ' + g.state + ': ' + (g.reason || (g.reasons || []).join('; ') || 'no reason reported') + '.';
    return tile({
      id: 'spawn',
      label: 'Spawn gate',
      value: M.esc(open ? n + ' more' : g.state.charAt(0).toUpperCase() + g.state.slice(1)) + (open ? ' <small>agent' + (n === 1 ? '' : 's') + '</small>' : ''),
      signal: open && n > 0 ? null : 'amber',
      tip: 'N = (available memory − the 10 GiB reserve) ÷ 1.5 GiB per agent. The 1.5 GiB per agent is a mockup assumption.',
      meaning: M.esc(meaning),
    });
  }

  function forecastLine(fx) {
    var d = fx.overlay.disk;
    if (!d) return '';
    var growth = v(d.growthBytesPerDay);
    if (!(growth > 0)) return '<p class="cap-forecast">Disk use is not growing.</p>';
    var daysLeft = v(d.freeBytes) / growth;
    if (daysLeft > 90) {
      return '<p class="cap-forecast">Disk is filling slowly: ' + M.prov(d.growthBytesPerDay, 'more than 3 months') + M.esc(' left at ' + M.fmt.bytes(growth) + ' a day.') + '</p>';
    }
    var text = daysLeft < 1 ? 'less than a day' : 'about ' + Math.round(daysLeft).toLocaleString('en-US') + (Math.round(daysLeft) === 1 ? ' day' : ' days');
    return '<p class="cap-forecast">Disk full in ' + M.prov(d.growthBytesPerDay, text) + M.esc(' at the current rate (' + M.fmt.bytes(growth) + ' a day).') + '</p>';
  }

  M.registerSection('capacity-vitals', function (el) {
    var fx = M.fixture();
    document.getElementById('capacity-summary').textContent = 'What this machine has left, from the last 3-second read.';
    el.innerHTML = '<div class="cap-strip">' + [cpuTile(fx), memoryTile(fx), diskTile(fx), dockerTile(fx), spawnTile(fx)].join('') + '</div>' + forecastLine(fx);
  });
})();
