// Section 3b · History chart (PAN-5857 WI-6, FR-8).
// Hand-written inline SVG. Two stacked panels share one time axis: a percent
// panel (CPU, memory, swap, disk) and a counts panel (running agents, Docker
// containers) that appears only when a count series is on. Two panels instead
// of a right-hand axis, because a dual-axis chart reads two scales as one.
// The legend doubles as series toggles; 1h / 24h / 7d set the time domain;
// hover draws a rule and a readout; annotation markers highlight the row they
// name in Held by issue or System.
(function () {
  'use strict';
  var M = window.Mock;
  var v = M.val;
  var NS = 'http://www.w3.org/2000/svg';
  var HOUR = 3600 * 1000;

  // CPU is machine activity, so it takes --info; every other series is a
  // neutral ink told apart by dash pattern and a direct end label.
  var SERIES = [
    { id: 'cpu', label: 'CPU', unit: '%', panel: 'pct', color: '--info', dash: '' },
    { id: 'mem', label: 'Memory used', unit: '%', panel: 'pct', color: '--foreground', dash: '' },
    { id: 'swap', label: 'Swap used', unit: '%', panel: 'pct', color: '--body-foreground', dash: '6 4' },
    { id: 'disk', label: 'Disk used', unit: '%', panel: 'pct', color: '--muted-foreground', dash: '1.5 3.5' },
    { id: 'agents', label: 'Running agents', unit: '', panel: 'cnt', color: '--foreground', dash: '' },
    { id: 'containers', label: 'Docker containers', unit: '', panel: 'cnt', color: '--muted-foreground', dash: '6 4' },
  ];
  var RANGES = { '1h': HOUR, '24h': 24 * HOUR, '7d': 7 * 24 * HOUR };

  var view = { range: '24h', on: { cpu: true, mem: true }, allNotes: false };
  var FIRST_NOTES = 3;
  var lastEl = null;

  M.sectionStyle('capacity-history', [
    '.hist-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 16px; margin-bottom: 10px; }',
    '.hist-legend { display: flex; flex-wrap: wrap; gap: 4px 6px; }',
    '.hist-toggle { display: inline-flex; align-items: center; gap: 7px; height: 26px; padding: 0 9px; border: 1px solid var(--border); border-radius: var(--radius-md); background: transparent; font-size: 12px; font-weight: 500; color: var(--muted-foreground); cursor: pointer; }',
    '.hist-toggle[aria-pressed="true"] { color: var(--foreground); background: var(--muted); border-color: color-mix(in srgb, var(--foreground) 30%, transparent); }',
    '.hist-toggle svg { flex: 0 0 auto; }',
    '.hist-toggle[aria-pressed="false"] svg { opacity: 0.35; }',
    '.hist-ranges { display: inline-flex; gap: 4px; }',
    '.hist-frame { position: relative; }',
    '.hist-frame svg.hist-svg { display: block; width: 100%; height: auto; overflow: visible; font-family: var(--font-sans); }',
    '.hist-svg .grid { stroke: var(--border); stroke-width: 1; }',
    '.hist-svg .axis-text { fill: var(--muted-foreground); font-size: 11px; font-variant-numeric: tabular-nums; }',
    '.hist-svg .axis-title { fill: var(--muted-foreground); font-size: 11px; }',
    '.hist-svg .end-label { fill: var(--body-foreground); font-size: 11.5px; font-weight: 500; }',
    '.hist-svg .series { fill: none; stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }',
    '.hist-svg .rule { stroke: var(--foreground); stroke-width: 1; opacity: 0.45; }',
    '.hist-svg .nodata { fill: color-mix(in srgb, var(--muted) 70%, transparent); }',
    '.hist-svg .nodata-text { fill: var(--muted-foreground); font-size: 12px; }',
    '.hist-svg .marker.gap circle { stroke-dasharray: 2 2; }',
    '.hist-svg .marker { cursor: pointer; }',
    // Markers are neutral: an annotation is an event, not a request to act.
    '.hist-svg .marker line { stroke: var(--muted-foreground); stroke-width: 1; stroke-dasharray: 2 3; }',
    '.hist-svg .marker circle { fill: var(--background); stroke: var(--foreground); stroke-width: 1.5; }',
    '.hist-svg .marker text { fill: var(--foreground); font-size: 10px; font-weight: 600; text-anchor: middle; }',
    '.hist-svg .marker:hover circle, .hist-svg .marker:focus-visible circle { fill: var(--muted); }',
    '.hist-readout { position: absolute; top: 8px; z-index: 5; min-width: 180px; padding: 8px 10px; border: 1px solid var(--border-overlay); border-radius: var(--radius-md); background: var(--surface-overlay); box-shadow: var(--shadow-floating); font-size: 12px; line-height: 1.6; pointer-events: none; }',
    '.hist-readout[hidden] { display: none; }',
    '.hist-readout .t { color: var(--muted-foreground); margin-bottom: 2px; }',
    '.hist-readout .r { display: flex; align-items: center; gap: 8px; }',
    '.hist-readout .r b { margin-left: auto; font-weight: 500; font-variant-numeric: tabular-nums; }',
    '.hist-note { margin-top: 6px; font-size: 12px; color: var(--muted-foreground); }',
    '.hist-annots { margin: 12px 0 0; padding: 0; list-style: none; border-top: 1px solid var(--border); }',
    '.hist-annots li { display: grid; grid-template-columns: 22px 92px minmax(0, 1fr) auto; align-items: center; gap: 10px; padding: 7px 0; border-bottom: 1px solid var(--border); font-size: 12.5px; }',
    '.hist-annots .n { display: grid; place-items: center; width: 18px; height: 18px; border: 1.5px solid var(--foreground); border-radius: 50%; font-size: 10px; font-weight: 600; color: var(--foreground); }',
    '.hist-annots .when { color: var(--muted-foreground); font-variant-numeric: tabular-nums; }',
    '.hist-table { margin-top: 10px; }',
    '.hist-more { margin-top: 6px; }',
    '.hist-table summary { cursor: pointer; font-size: 12px; color: var(--muted-foreground); }',
    '.hist-table table { margin-top: 8px; }',
    '@media (max-width: 480px) {',
    '  .hist-annots li { grid-template-columns: 22px minmax(0, 1fr); }',
    '  .hist-annots .when { grid-column: 2; }',
    '  .hist-annots li > :nth-child(3), .hist-annots li > :nth-child(4) { grid-column: 2; justify-self: start; }',
    '}',
  ].join('\n'));

  // ─── Data ───────────────────────────────────────────────────────────────
  function pts(arr) {
    return (arr || []).map(function (p) { return { t: Date.parse(p.ts), v: p.value }; });
  }

  function series(fx, range) {
    var total = v(fx.overlay.disk && fx.overlay.disk.totalBytes) || 0;
    var diskPct = function (arr) {
      return total ? arr.map(function (p) { return { t: p.t, v: (p.v / total) * 100 }; }) : [];
    };
    var out;
    if (range === '7d') {
      var w = fx.overlay.history7d || {};
      out = {
        cpu: pts(v(w.cpu)), mem: pts(v(w.memUsedPercent)), swap: pts(v(w.swapUsedPercent)),
        disk: diskPct(pts(v(w.diskUsedBytes))), agents: pts(v(w.runningAgents)), containers: pts(v(w.dockerContainers)),
        sample: true,
      };
    } else {
      var h = fx.payload.history || {};
      var x = fx.overlay.history24h || {};
      out = {
        cpu: pts(h.cpu), mem: pts(h.mem), swap: pts(v(x.swapUsedPercent)),
        disk: diskPct(pts(v(x.diskUsedBytes))), agents: pts(v(x.runningAgents)), containers: pts(v(x.dockerContainers)),
        sample: false,
      };
    }
    if (range === '1h') {
      SERIES.forEach(function (s) { out[s.id] = out[s.id].slice(-12); });
    }
    return out;
  }

  // Annotations that resolve to a row on this page: the capture's own
  // (agent-<issue> targets map to issue rows) plus the overlay's.
  function annotations(fx, range) {
    var list = [];
    if (range === '7d') {
      var w = fx.overlay.history7d;
      (w && v(w.annotations) || []).forEach(function (a) { list.push({ t: Date.parse(a.ts), label: a.label, rowId: a.targetId, sample: true }); });
      return list;
    }
    ((fx.payload.history && fx.payload.history.annotations) || []).forEach(function (a) {
      var m = /^(?:agent|planning)-(pan|min)-(\d+)/i.exec(a.targetId || '');
      if (m) list.push({ t: Date.parse(a.ts), label: a.label, rowId: 'issue:' + m[1].toUpperCase() + '-' + m[2], sample: false });
    });
    var x = fx.overlay.history24h;
    (x && v(x.annotations) || []).forEach(function (a) { list.push({ t: Date.parse(a.ts), label: a.label, rowId: a.targetId, sample: true }); });
    return list.sort(function (a, b) { return a.t - b.t; });
  }

  // ─── Helpers ────────────────────────────────────────────────────────────
  function el(name, attrs, text) {
    var e = document.createElementNS(NS, name);
    Object.keys(attrs || {}).forEach(function (k) { e.setAttribute(k, attrs[k]); });
    if (text != null) e.textContent = text;
    return e;
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  function hhmm(t) { var d = new Date(t); return pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()); }
  function dayLabel(t) { var d = new Date(t); return DAYS[d.getUTCDay()] + ' ' + d.getUTCDate(); }

  function ticksFor(range, t0, t1, narrow) {
    var step = range === '1h' ? 15 * 60 * 1000 : range === '24h' ? 3 * HOUR : 24 * HOUR;
    if (narrow) step *= 2;
    var out = [];
    for (var t = Math.ceil(t0 / step) * step; t <= t1; t += step) out.push(t);
    return out;
  }

  function niceMax(n) {
    if (n <= 10) return 10;
    var p = Math.pow(10, Math.floor(Math.log10(n)));
    var m = Math.ceil(n / p);
    return (m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
  }

  function nearest(arr, t) {
    var best = null;
    var bd = Infinity;
    for (var i = 0; i < arr.length; i++) {
      var d = Math.abs(arr[i].t - t);
      if (d < bd) { bd = d; best = arr[i]; }
    }
    return best;
  }

  function swatch(s) {
    return '<svg width="18" height="8" aria-hidden="true"><line x1="1" y1="4" x2="17" y2="4" style="stroke:var(' + s.color + ')" stroke-width="2" stroke-linecap="round"' +
      (s.dash ? ' stroke-dasharray="' + s.dash + '"' : '') + '/></svg>';
  }

  function fmtValue(s, value) {
    if (value == null) return 'no data';
    return s.unit === '%' ? value.toFixed(1) + '%' : String(Math.round(value));
  }

  // ─── Drawing ────────────────────────────────────────────────────────────
  function draw(host) {
    var fx = M.fixture();
    var data = series(fx, view.range);
    var notes = annotations(fx, view.range);
    var end = view.range === '7d' && data.cpu.length ? data.cpu[data.cpu.length - 1].t : Date.parse(fx.payload.updatedAt);
    var t0 = end - RANGES[view.range];
    var t1 = end;
    notes = notes.filter(function (a) { return a.t >= t0 && a.t <= t1; });

    var width = Math.max(320, Math.round(host.clientWidth || 1232));
    var narrow = width < 560;
    var L = narrow ? 40 : 48;
    var R = narrow ? 12 : 128; // room for direct end labels
    var plotW = width - L - R;
    // Rows from the top: axis title (y 12), annotation lane (y 30), then the plot.
    var titleY = 12;
    var laneY = 30;
    var pctTop = 48;
    var pctH = narrow ? 150 : 190;
    var showCnt = view.on.agents || view.on.containers;
    var gap = 44;
    var cntH = showCnt ? (narrow ? 80 : 100) : 0;
    var cntTop = pctTop + pctH + gap;
    var axisY = showCnt ? cntTop + cntH : pctTop + pctH;
    var height = axisY + 26;

    var cntMax = niceMax(Math.max.apply(null, [1].concat(
      (view.on.agents ? data.agents : []).concat(view.on.containers ? data.containers : []).map(function (p) { return p.v; }))));
    var xOf = function (t) { return L + ((t - t0) / (t1 - t0)) * plotW; };
    var yPct = function (val) { return pctTop + pctH - (Math.max(0, Math.min(100, val)) / 100) * pctH; };
    var yCnt = function (val) { return cntTop + cntH - (val / cntMax) * cntH; };

    var svg = el('svg', { class: 'hist-svg', viewBox: '0 0 ' + width + ' ' + height, role: 'img', 'aria-label': 'Resource history, ' + view.range + ', ending ' + hhmm(end) + ' UTC' });

    // Percent panel grid and y labels.
    [0, 25, 50, 75, 100].forEach(function (g) {
      svg.appendChild(el('line', { class: 'grid', x1: L, x2: L + plotW, y1: yPct(g), y2: yPct(g) }));
      svg.appendChild(el('text', { class: 'axis-text', x: L - 8, y: yPct(g) + 4, 'text-anchor': 'end' }, g + '%'));
    });
    svg.appendChild(el('text', { class: 'axis-title', x: L, y: titleY }, 'Percent of capacity' + (narrow ? ' · times UTC' : '')));

    if (showCnt) {
      [0, cntMax / 2, cntMax].forEach(function (g) {
        svg.appendChild(el('line', { class: 'grid', x1: L, x2: L + plotW, y1: yCnt(g), y2: yCnt(g) }));
        svg.appendChild(el('text', { class: 'axis-text', x: L - 8, y: yCnt(g) + 4, 'text-anchor': 'end' }, String(g)));
      });
      svg.appendChild(el('text', { class: 'axis-title', x: L, y: cntTop - 6 }, 'Count'));
    }

    // Time axis.
    ticksFor(view.range, t0, t1, narrow).forEach(function (t) {
      var x = xOf(t);
      svg.appendChild(el('line', { class: 'grid', x1: x, x2: x, y1: axisY, y2: axisY + 4 }));
      svg.appendChild(el('text', { class: 'axis-text', x: x, y: axisY + 17, 'text-anchor': 'middle' }, view.range === '7d' ? dayLabel(t) : hhmm(t)));
    });
    if (!narrow) svg.appendChild(el('text', { class: 'axis-title', x: L + plotW, y: axisY + 17, 'text-anchor': 'end', dx: 40 }, 'UTC'));

    // No-data band before the first point.
    var first = Infinity;
    SERIES.forEach(function (s) { if (view.on[s.id] && data[s.id].length) first = Math.min(first, data[s.id][0].t); });
    if (first !== Infinity && first > t0 + (t1 - t0) * 0.04) {
      var bandW = xOf(first) - L;
      // One band per panel, so the gap between panels (and the "Count" title) stays clear.
      svg.appendChild(el('rect', { class: 'nodata', x: L, y: pctTop, width: bandW, height: pctH }));
      if (showCnt) svg.appendChild(el('rect', { class: 'nodata', x: L, y: cntTop, width: bandW, height: cntH }));
      if (bandW > 150) svg.appendChild(el('text', { class: 'nodata-text', x: L + bandW / 2, y: pctTop + pctH / 2, 'text-anchor': 'middle' }, 'No data: the dashboard restarted at ' + hhmm(first)));
    }

    // Series lines and direct end labels (nudged apart).
    var labels = [];
    SERIES.forEach(function (s) {
      if (!view.on[s.id]) return;
      var arr = data[s.id];
      if (!arr.length) return;
      var y = s.panel === 'pct' ? yPct : yCnt;
      var d = arr.map(function (p, i) { return (i ? 'L' : 'M') + xOf(p.t).toFixed(1) + ' ' + y(p.v).toFixed(1); }).join(' ');
      var attrs = { class: 'series', d: d, style: 'stroke:var(' + s.color + ')', 'data-series': s.id };
      if (s.dash) attrs['stroke-dasharray'] = s.dash;
      svg.appendChild(el('path', attrs));
      var lastP = arr[arr.length - 1];
      labels.push({ s: s, x: xOf(lastP.t) + 8, y: y(lastP.v) + 4, panel: s.panel });
    });
    if (!narrow) {
      ['pct', 'cnt'].forEach(function (panel) {
        var group = labels.filter(function (l) { return l.panel === panel; }).sort(function (a, b) { return a.y - b.y; });
        for (var i = 1; i < group.length; i++) if (group[i].y - group[i - 1].y < 13) group[i].y = group[i - 1].y + 13;
        group.forEach(function (l) { svg.appendChild(el('text', { class: 'end-label', x: l.x, y: l.y }, l.s.label)); });
      });
    }

    // Annotation markers.
    // Markers that fall in the no-data gap come from the process log, not
    // from samples: they draw dashed. Markers closer than 18 px step apart.
    var placed = [];
    notes.forEach(function (a, i) {
      var x = xOf(a.t);
      var dx = 0;
      placed.forEach(function (px) { if (Math.abs(px - (x + dx)) < 18) dx = px + 18 - x; });
      placed.push(x + dx);
      a.inGap = first !== Infinity && a.t < first;
      var g = el('g', { class: 'marker' + (a.inGap ? ' gap' : ''), tabindex: '0', role: 'button', 'data-annotation': String(i), 'data-target-row': a.rowId, 'aria-label': 'Annotation ' + (i + 1) + ': ' + a.label });
      g.appendChild(el('line', { x1: x, x2: x, y1: laneY + 9, y2: axisY }));
      g.appendChild(el('circle', { cx: x + dx, cy: laneY, r: 8 }));
      g.appendChild(el('text', { x: x + dx, y: laneY + 3.5 }, String(i + 1)));
      g.appendChild(el('title', {}, a.label));
      svg.appendChild(g);
    });

    // Hover layer.
    var rule = el('line', { class: 'rule', x1: 0, x2: 0, y1: pctTop, y2: axisY, visibility: 'hidden' });
    svg.appendChild(rule);
    var hit = el('rect', { x: L, y: pctTop, width: plotW, height: axisY - pctTop, fill: 'transparent', 'data-hover-layer': '' });
    svg.appendChild(hit);

    // ─── HTML around the chart ───────────────────────────────────────────
    var legend = SERIES.map(function (s) {
      var none = !data[s.id].length;
      return '<button type="button" class="hist-toggle" data-series-toggle="' + s.id + '" aria-pressed="' + Boolean(view.on[s.id]) + '"' +
        (none ? ' title="No data in this range"' : '') + '>' + swatch(s) + M.esc(s.label + (s.unit ? ' ' + s.unit : '')) + '</button>';
    }).join('');
    var ranges = Object.keys(RANGES).map(function (r) {
      return '<button type="button" class="mock-seg" data-range="' + r + '" aria-pressed="' + (view.range === r) + '">' + r + '</button>';
    }).join('');

    var sampleNote = !fx.meta.capturedAt
      ? M.prov({ source: 'sample', value: 'x', note: 'this fixture is a fresh install' }, 'All history in this fixture is sample data.')
      : data.sample
      ? M.prov({ source: 'sample', value: 'x', note: 'no 7-day history is kept yet (#5847)' }, 'The 7-day series are sample data.')
      : M.esc('CPU and memory are the live 5-minute capture; ') +
        M.prov({ source: 'sample', value: 'x', note: 'collected only after #5847' }, 'swap, disk, agents and containers are sample') + '.';

    host.innerHTML =
      '<div class="hist-bar"><div class="hist-legend" role="group" aria-label="Series">' + legend + '</div>' +
      '<div class="hist-ranges" role="group" aria-label="Time range">' + ranges + '</div></div>' +
      '<div class="hist-frame"></div>' +
      '<p class="hist-note">' + sampleNote + '</p>' +
      (notes.length ? '<ol class="hist-annots">' + notes.slice(0, view.allNotes ? notes.length : FIRST_NOTES).map(function (a, i) {
        return '<li><span class="n" aria-hidden="true">' + (i + 1) + '</span><span class="when">' + M.esc(view.range === '7d' ? dayLabel(a.t) + ' ' + hhmm(a.t) : hhmm(a.t) + ' UTC') + '</span>' +
          '<span>' + (a.sample ? M.prov({ source: 'sample', value: a.label }, a.label) : M.esc(a.label)) +
          (a.inGap ? ' <span class="muted">· from the process log; no samples then</span>' : '') + '</span>' +
          '<button type="button" class="btn btn-quiet" data-annotation="' + i + '" data-target-row="' + M.esc(a.rowId) + '">Show ' + M.esc(targetName(fx, a.rowId)) + '</button></li>';
      }).join('') + '</ol>' +
      (notes.length > FIRST_NOTES ? '<button type="button" class="btn btn-quiet hist-more" data-all-notes>' + (view.allNotes ? 'Show the first ' + FIRST_NOTES : 'Show all ' + notes.length + ' annotations') + '</button>' : '') : '') +
      tableHtml(data);

    var frame = host.querySelector('.hist-frame');
    frame.appendChild(svg);
    var readout = document.createElement('div');
    readout.className = 'hist-readout';
    readout.hidden = true;
    frame.appendChild(readout);

    function hover(evt) {
      var box = svg.getBoundingClientRect();
      var scale = width / box.width;
      var x = (evt.clientX - box.left) * scale;
      var t = t0 + ((x - L) / plotW) * (t1 - t0);
      var rows = [];
      var snapT = null;
      SERIES.forEach(function (s) {
        if (!view.on[s.id]) return;
        var p = nearest(data[s.id], t);
        if (p && Math.abs(p.t - t) > (t1 - t0) / 20) p = null;
        if (p && snapT == null) snapT = p.t;
        rows.push('<div class="r">' + swatch(s) + '<span>' + M.esc(s.label) + '</span><b>' + M.esc(fmtValue(s, p ? p.v : null)) + '</b></div>');
      });
      var at = snapT != null ? snapT : t;
      rule.setAttribute('x1', xOf(at));
      rule.setAttribute('x2', xOf(at));
      rule.setAttribute('visibility', 'visible');
      readout.innerHTML = '<div class="t">' + M.esc((view.range === '7d' ? dayLabel(at) + ' ' : '') + hhmm(at) + ' UTC') + '</div>' + rows.join('');
      readout.hidden = false;
      var px = xOf(at) / scale;
      var left = px + 14;
      if (left + 200 > box.width) left = px - 14 - readout.offsetWidth;
      readout.style.left = Math.max(0, left) + 'px';
    }
    hit.addEventListener('pointermove', hover);
    hit.addEventListener('pointerleave', function () {
      rule.setAttribute('visibility', 'hidden');
      readout.hidden = true;
    });
  }

  function targetName(fx, rowId) {
    var m = /^process:(.+)$/.exec(rowId);
    if (m) {
      var hit = (fx.overlay.unownedProcesses || []).map(v).filter(function (p) { return p.id === m[1]; })[0];
      return hit ? hit.label : 'process';
    }
    return rowId.replace(/^issue:/, '');
  }

  function tableHtml(data) {
    var on = SERIES.filter(function (s) { return view.on[s.id]; });
    var base = (on.length && data[on[0].id].length ? data[on[0].id] : data.cpu).slice(-12);
    if (!base.length) return '';
    return '<details class="hist-table"><summary>Show the last ' + base.length + ' points as a table</summary>' +
      '<table class="data-table"><thead><tr><th>Time (UTC)</th>' + on.map(function (s) { return '<th class="num">' + M.esc(s.label) + '</th>'; }).join('') + '</tr></thead><tbody>' +
      base.map(function (p) {
        return '<tr><td class="num">' + hhmm(p.t) + '</td>' + on.map(function (s) {
          var q = nearest(data[s.id], p.t);
          return '<td class="num">' + M.esc(fmtValue(s, q && Math.abs(q.t - p.t) < 31 * 60 * 1000 ? q.v : null)) + '</td>';
        }).join('') + '</tr>';
      }).join('') + '</tbody></table></details>';
  }

  M.registerSection('capacity-history', function (host) {
    lastEl = host;
    draw(host);
    host.onclick = function (event) {
      var toggle = event.target.closest('[data-series-toggle]');
      if (toggle) {
        var id = toggle.getAttribute('data-series-toggle');
        view.on[id] = !view.on[id];
        draw(host);
        return;
      }
      if (event.target.closest('[data-all-notes]')) {
        view.allNotes = !view.allNotes;
        draw(host);
        return;
      }
      var range = event.target.closest('[data-range]');
      if (range) {
        view.range = range.getAttribute('data-range');
        draw(host);
        return;
      }
      var target = event.target.closest('[data-target-row]');
      if (target) M.highlight(target.getAttribute('data-target-row'));
    };
    host.onkeydown = function (event) {
      var target = event.target.closest && event.target.closest('g.marker');
      if (target && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault();
        M.highlight(target.getAttribute('data-target-row'));
      }
    };
  });

  var resizeTimer = null;
  window.addEventListener('resize', function () {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () { if (lastEl && document.contains(lastEl)) draw(lastEl); }, 120);
  });
})();
