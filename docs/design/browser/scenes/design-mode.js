// Design Mode (PRD §6 rows 23–29, D-10, D-12): the floating palette, hover
// and selection outlines labelled tag.class, the note editor, the style-tweak
// panel, the region marquee, draw/markup on a frozen frame, the notes tray with
// numbered pins, and the Grab tool's copied pick. Outlines and labels use
// --ring (a selection affordance, not a status). Markup strokes use --markup-*.
(function () {
  'use strict';

  var ui = Mock.ui;
  var esc = ui.esc;
  var icon = ui.icon;

  var CSS = [
    '.browser-viewport[data-design="on"] { box-shadow: inset 0 0 0 2px var(--ring); }',
    '.browser-viewport[data-design="on"] .site { cursor: crosshair; }',
    '.dm-layer { position: absolute; top: 0; left: 0; z-index: 5; pointer-events: none; }',
    '.dm-layer > .dm-hit, .dm-layer > .dm-pin, .dm-layer > .dm-marquee-bar { pointer-events: auto; }',

    /* Palette (floating: it carries a shadow) */
    '.dm-palette { position: absolute; top: 10px; left: 0; right: 0; width: fit-content; max-width: calc(100% - 16px); margin: 0 auto; z-index: 8; display: flex; align-items: center; gap: 2px; padding: 4px; border: 1px solid var(--border-overlay); border-radius: var(--radius); background: var(--surface-overlay); box-shadow: var(--shadow-floating); white-space: nowrap; }',
    '.dm-grip { display: inline-flex; padding: 0 2px; color: var(--muted-foreground); cursor: grab; }',
    '.dm-tool { display: inline-flex; align-items: center; gap: 5px; height: 28px; padding: 0 7px; border: 0; border-radius: var(--radius-md); background: transparent; color: var(--body-foreground); font-size: 12px; text-decoration: none; cursor: pointer; }',
    '.dm-tool:hover { background: var(--accent); color: var(--foreground); }',
    '.dm-tool[aria-pressed="true"] { background: color-mix(in srgb, var(--ring) 14%, transparent); color: var(--foreground); }',
    '.dm-tool .keycap { font-size: 10px; color: var(--muted-foreground); }',
    '.dm-sep { flex: 0 0 1px; height: 18px; margin: 0 3px; background: var(--border); }',
    '.dm-more { position: relative; }',
    '.dm-more > summary { list-style: none; }',
    '.dm-more > summary::-webkit-details-marker { display: none; }',
    '.dm-more .menu { top: 32px; left: 0; }',
    '.dm-held { position: absolute; top: 52px; left: 0; right: 0; width: fit-content; max-width: calc(100% - 16px); margin: 0 auto; z-index: 8; display: flex; align-items: center; gap: 6px; padding: 4px 4px 4px 10px; border: 1px solid var(--border-overlay); border-radius: var(--radius); background: var(--surface-overlay); box-shadow: var(--shadow-floating); white-space: nowrap; }',
    '.dm-held > .icon { color: var(--muted-foreground); }',
    '.dm-held .mono { font-size: 11.5px; color: var(--foreground); }',
    '.dm-hint { position: absolute; bottom: 10px; left: 0; right: 0; width: fit-content; max-width: calc(100% - 16px); margin: 0 auto; z-index: 8; padding: 4px 10px; border-radius: var(--radius-md); background: color-mix(in srgb, var(--foreground) 78%, transparent); color: var(--background); font-size: 12px; white-space: nowrap; pointer-events: none; }',

    /* Outlines, labels, hit boxes, pins */
    '.dm-outline { position: absolute; z-index: 6; border: 2px solid var(--ring); border-radius: 3px; pointer-events: none; }',
    '.dm-outline.is-hover { border-width: 1.5px; border-style: dashed; background: color-mix(in srgb, var(--ring) 6%, transparent); }',
    '.dm-outline.is-held { background: color-mix(in srgb, var(--ring) 10%, transparent); }',
    '.dm-label { position: absolute; left: -2px; bottom: calc(100% + 2px); padding: 1px 6px; border-radius: var(--radius-sm); background: var(--ring); color: var(--primary-foreground); font-family: var(--font-mono); font-size: 11px; line-height: 16px; white-space: nowrap; }',
    '.dm-hit { position: absolute; z-index: 5; display: block; border-radius: 3px; }',
    '.dm-hit:hover { background: color-mix(in srgb, var(--ring) 8%, transparent); }',
    '.dm-pin { position: absolute; z-index: 7; display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; border: 2px solid var(--surface-overlay); border-radius: 50%; background: var(--ring); color: var(--primary-foreground); font-size: 11px; font-weight: 500; box-shadow: var(--shadow-sm); text-decoration: none; }',

    /* Note editor and style panel (floating) */
    '.dm-editor { position: absolute; z-index: 9; width: 330px; display: flex; flex-direction: column; border: 1px solid var(--border-overlay); border-radius: var(--radius); background: var(--surface-overlay); box-shadow: var(--shadow-overlay); font-size: 12.5px; }',
    '.dm-editor-head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; padding: 10px 12px 6px; }',
    '.dm-chip { display: inline-flex; align-items: center; height: 20px; padding: 0 6px; border: 1px solid color-mix(in srgb, var(--ring) 32%, transparent); border-radius: var(--radius-sm); background: color-mix(in srgb, var(--ring) 8%, transparent); font-family: var(--font-mono); font-size: 11px; }',
    '.dm-editor-body { display: flex; flex-direction: column; gap: 8px; padding: 0 12px 10px; }',
    '.dm-comment { min-height: 64px; padding: 7px 9px; border: 1px solid var(--ring); border-radius: var(--radius-md); background: var(--background); color: var(--foreground); line-height: 1.45; }',
    '.dm-comment-placeholder { color: var(--muted-foreground); }',
    '.dm-row { display: flex; align-items: center; gap: 8px; }',
    '.dm-row-label { flex: 0 0 56px; font-size: 11.5px; color: var(--muted-foreground); }',
    '.dm-context { font-size: 11.5px; color: var(--muted-foreground); }',
    '.dm-editor-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 8px 12px 10px; border-top: 1px solid var(--border); }',
    '.dm-editor-foot .spacer { flex: 1 1 auto; }',
    '.dm-editor-foot .btn .keycap { font-size: 10px; background: color-mix(in srgb, currentColor 14%, transparent); }',
    '.dm-style { display: flex; flex-direction: column; gap: 6px; padding: 8px 12px 10px; border-top: 1px solid var(--border); max-height: 300px; overflow-y: auto; }',
    '.dm-style-group { display: grid; grid-template-columns: 76px minmax(0, 1fr) minmax(0, 1fr); gap: 4px 6px; align-items: center; }',
    '.dm-style-group .eyebrow { grid-column: 1 / -1; margin-top: 4px; }',
    '.dm-style-label { font-size: 11.5px; color: var(--muted-foreground); }',
    '.dm-field { display: flex; align-items: center; gap: 5px; height: 24px; padding: 0 6px; border: 1px solid var(--input); border-radius: var(--radius-sm); background: var(--background); font-family: var(--font-mono); font-size: 11px; color: var(--foreground); overflow: hidden; white-space: nowrap; }',
    '.dm-field.is-changed { border-color: var(--ring); background: color-mix(in srgb, var(--ring) 8%, var(--background)); }',
    '.dm-field-wide { grid-column: 2 / -1; }',
    '.dm-swatch { display: inline-block; flex: 0 0 12px; width: 12px; height: 12px; border: 1px solid var(--border); border-radius: 2px; }',
    '.dm-changes { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border: 1px solid color-mix(in srgb, var(--ring) 32%, transparent); border-radius: var(--radius-md); background: color-mix(in srgb, var(--ring) 6%, transparent); font-family: var(--font-mono); font-size: 11.5px; }',
    '.dm-changes .btn { margin-left: auto; }',

    /* Region marquee */
    '.dm-marquee { position: absolute; z-index: 6; border: 1.5px dashed var(--ring); background: color-mix(in srgb, var(--ring) 8%, transparent); pointer-events: none; }',
    '.dm-marquee-bar { position: absolute; z-index: 9; display: flex; align-items: center; gap: 6px; padding: 4px; border: 1px solid var(--border-overlay); border-radius: var(--radius-md); background: var(--surface-overlay); box-shadow: var(--shadow-floating); font-size: 12px; white-space: nowrap; }',
    '.dm-marquee-bar .count { padding: 0 6px; font-weight: 500; }',

    /* Draw */
    '.dm-frozen { position: absolute; inset: 0; z-index: 4; background: color-mix(in srgb, var(--foreground) 6%, transparent); pointer-events: none; }',
    '.dm-frozen-chip { position: absolute; left: 10px; bottom: 10px; z-index: 8; padding: 2px 8px; border-radius: var(--radius-sm); background: var(--surface-overlay); border: 1px solid var(--border-overlay); font-family: var(--font-mono); font-size: 11px; color: var(--muted-foreground); }',
    '.dm-ink { position: absolute; inset: 0; z-index: 6; width: 100%; height: 100%; pointer-events: none; }',
    '.dm-drawbar { position: absolute; top: 52px; left: 0; right: 0; width: fit-content; max-width: calc(100% - 16px); margin: 0 auto; z-index: 8; display: flex; align-items: center; gap: 2px; padding: 4px; border: 1px solid var(--border-overlay); border-radius: var(--radius); background: var(--surface-overlay); box-shadow: var(--shadow-floating); white-space: nowrap; }',
    '.dm-color { width: 18px; height: 18px; margin: 0 1px; border: 1px solid var(--border); border-radius: 50%; cursor: pointer; padding: 0; }',
    '.dm-color[aria-pressed="true"] { outline: 2px solid var(--ring); outline-offset: 1px; }',

    /* Notes tray (docked to the right of the page area) */
    '.dm-tray { position: absolute; top: 56px; right: 10px; bottom: 10px; z-index: 9; width: 300px; display: flex; flex-direction: column; border: 1px solid var(--border-overlay); border-radius: var(--radius); background: var(--surface-overlay); box-shadow: var(--shadow-overlay); font-size: 12.5px; }',
    '.dm-tray-head { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--border); }',
    '.dm-tray-head h3 { font-size: 13.5px; font-weight: 600; }',
    '.dm-tray-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 6px; }',
    '.dm-note { display: flex; gap: 8px; padding: 8px 6px; border-radius: var(--radius-sm); }',
    '.dm-note + .dm-note { border-top: 1px solid var(--border); }',
    '.dm-note .dm-pin { position: static; flex: 0 0 20px; }',
    '.dm-note-main { min-width: 0; display: flex; flex-direction: column; gap: 3px; }',
    '.dm-note-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }',
    /* One colored signal per row: in the tray the pin carries --ring, so the target chip stays neutral. */
    '.dm-note .dm-chip { border-color: var(--border); background: var(--card); }',
    '.dm-note-text { color: var(--body-foreground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.dm-tray-opt { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-top: 1px solid var(--border); color: var(--body-foreground); }',
    '.dm-tray-foot { display: flex; align-items: center; gap: 6px; padding: 8px 12px 10px; border-top: 1px solid var(--border); }',
    '.dm-tray-foot .btn-primary { margin-left: auto; }',

    /* Narrow pane: tighter palette */
    '#app[data-width="narrow"] .dm-tool { padding: 0 5px; }',
    '#app[data-width="narrow"] .dm-tool .keycap { display: none; }',
    '#app[data-width="narrow"] .dm-tray { width: 260px; }',
    '#app[data-width="narrow"] .dm-drawbar { flex-wrap: wrap; justify-content: center; width: calc(100% - 20px); white-space: normal; }',
    '#app[data-width="narrow"] .dm-row-label { flex-basis: 48px; }',
  ].join('\n');

  // Markup tool icons, drawn for this mockup.
  var DRAW_ICONS = {
    pen: '<path d="M4 20l4-1 11-11-3-3L5 16z"/>',
    highlighter: '<path d="M5 19h6M8 16l-2-2 9-9 4 4-9 9z"/>',
    arrow: '<path d="M5 19L19 5M10 5h9v9"/>',
    rect: '<rect x="4" y="6" width="16" height="12" rx="1"/>',
    ellipse: '<ellipse cx="12" cy="12" rx="8" ry="6"/>',
    text: '<path d="M6 6h12M12 6v13M9 19h6"/>',
    eraser: '<path d="M7 20h13M4 15l9-9 6 6-7 7H8z"/>',
    undo: '<path d="M9 14L4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3"/>',
    redo: '<path d="M15 14l5-5-5-5M20 9H10a6 6 0 0 0 0 12h3"/>',
  };
  function drawIcon(name) {
    return '<svg class="icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + DRAW_ICONS[name] + '</svg>';
  }

  var MARKUP = ['red', 'orange', 'yellow', 'green', 'blue', 'ink', 'white'];

  function fx() {
    return Mock.fixtures();
  }

  // Content-anchored marks (outlines, hit boxes, pins, the marquee, the ink)
  // live in a layer inside the scrolling viewport, so they move with the
  // page when it scrolls. Floating UI (palette, editor, tray, hint) stays in
  // the pane's fixed overlay.
  function base(root) {
    ui.style('design-mode', CSS);
    var h = Mock.pane.render(root, { tab: 'orders', design: true });
    var vp = h.viewport;
    var layer = ui.el('<div class="dm-layer"></div>');
    layer.style.width = vp.scrollWidth + 'px';
    layer.style.height = vp.scrollHeight + 'px';
    vp.appendChild(layer);
    h.layer = layer;
    return h;
  }

  // Position of an element in the layer's (scrolling content) coordinates.
  function relC(h, el) {
    var v = h.viewport.getBoundingClientRect();
    var r = el.getBoundingClientRect();
    var l = r.left - v.left + h.viewport.scrollLeft;
    var t = r.top - v.top + h.viewport.scrollTop;
    return { left: l, top: t, right: l + r.width, bottom: t + r.height, width: r.width, height: r.height };
  }

  function rel(h, el) {
    var o = h.overlay.getBoundingClientRect();
    var r = el.getBoundingClientRect();
    return { left: r.left - o.left, top: r.top - o.top, right: r.right - o.left, bottom: r.bottom - o.top, width: r.width, height: r.height };
  }

  function target(h, id) {
    return h.page.querySelector('[data-el="' + id + '"]');
  }

  function labelOf(el) {
    return el.tagName.toLowerCase() + '.' + el.classList[el.classList.length - 1];
  }

  function place(node, r, pad) {
    var p = pad || 0;
    node.style.left = Math.round(r.left - p) + 'px';
    node.style.top = Math.round(r.top - p) + 'px';
    node.style.width = Math.round(r.width + 2 * p) + 'px';
    node.style.height = Math.round(r.height + 2 * p) + 'px';
    return node;
  }

  function outline(h, id, kind) {
    var el = target(h, id);
    var node = ui.el('<div class="dm-outline' + (kind ? ' is-' + kind : '') + '" data-outline="' + id + '"><span class="dm-label">' + esc(labelOf(el)) + '</span></div>');
    h.layer.appendChild(place(node, relC(h, el), 2));
    return node;
  }

  // Transparent hit boxes over every Design Mode target (PRD §6 row 24).
  function hitBoxes(h, go, only) {
    Array.prototype.forEach.call(h.page.querySelectorAll('[data-el]'), function (el) {
      var id = el.getAttribute('data-el');
      if (only && only.indexOf(id) < 0) return;
      var hit = ui.el('<a href="#" class="dm-hit" data-go="' + go + '" data-hit="' + id + '" aria-label="Select ' + esc(labelOf(el)) + '"></a>');
      h.layer.appendChild(place(hit, relC(h, el), 0));
    });
  }

  // ─── Palette ──────────────────────────────────────────────────────────
  function palette(h, tool, extra) {
    var notes = extra && extra.notes != null ? extra.notes : 0;
    var narrow = Mock.state.width === 'narrow';
    function tbtn(id, label, ic, key, go) {
      return '<a href="#" class="dm-tool" data-tool="' + id + '" data-go="' + go + '" aria-pressed="' + (tool === id) + '" title="' + esc(label) + ' (' + esc(ui.keys(key)) + ')">' + icon(ic, 14) + '<span>' + esc(label) + '</span>' + ui.keycap(key) + '</a>';
    }
    var folded = [
      tbtn('region', 'Region', 'region', 'toolRegion', 'design.region'),
      tbtn('draw', 'Draw', 'pen', 'toolDraw', 'design.draw'),
      '<button type="button" class="dm-tool" data-tool="erase" aria-pressed="' + (tool === 'erase') + '" title="Erase (' + esc(ui.keys('toolErase')) + ')" data-toast="Mockup: Erase removes the notes and markup you click">' + icon('eraser', 14) + '<span>Erase</span>' + ui.keycap('toolErase') + '</button>',
    ];
    var html =
      '<div class="dm-palette" role="toolbar" aria-label="Design Mode">' +
        '<span class="dm-grip" title="Drag to move">' + icon('grip', 14) + '</span>' +
        tbtn('select', 'Select', 'cursor', 'toolSelect', 'design.palette') +
        tbtn('grab', 'Grab', 'hand', 'toolGrab', 'design.grab-copied') +
        (narrow
          ? '<details class="dm-more"><summary class="dm-tool" aria-label="More tools">' + icon('more', 14) + '</summary><div class="menu" role="menu">' + folded.join('').replace(/dm-tool/g, 'menu-item dm-tool') + '</div></details>'
          : folded.join('')) +
        '<a href="#" class="dm-tool" data-tool="style" data-go="design.style" aria-pressed="' + (tool === 'style') + '">' + icon('style', 14) + '<span>Style</span></a>' +
        '<span class="dm-sep" aria-hidden="true"></span>' +
        '<a href="#" class="dm-tool" data-go="design.tray" title="Notes tray">' + icon('note', 14) + '<span>Notes (' + notes + ')</span></a>' +
        '<a href="#" class="dm-tool" data-go="pane.page" title="Leave Design Mode (' + esc(ui.keys('leaveDesign')) + ')"><span>Done</span>' + ui.keycap('leaveDesign') + '</a>' +
      '</div>';
    h.overlay.insertAdjacentHTML('beforeend', html);
    if (extra && extra.held) {
      // The held pick hangs under the palette as its second row.
      h.overlay.insertAdjacentHTML(
        'beforeend',
        '<div class="dm-held" role="group" aria-label="Held pick">' + icon('hand', 13) + '<span class="mono">' + esc(extra.held) + '</span>' +
          '<button type="button" class="btn btn-sm" data-toast="Copied element context">' + icon('copy', 12) + 'Copy</button>' +
          '<button type="button" class="btn btn-sm" data-toast="Mockup: screenshot of the element copied">' + icon('camera', 12) + 'Screenshot</button></div>'
      );
    }
  }

  function hint(h, text) {
    h.overlay.insertAdjacentHTML('beforeend', '<div class="dm-hint">' + esc(text) + '</div>');
  }

  // ─── Note editor ──────────────────────────────────────────────────────
  function editorHtml(note, withStyle) {
    var intents = ['Fix', 'Change', 'Question', 'Approve'];
    var priorities = ['Blocking', 'Important', 'Suggestion'];
    function seg(list, on, what) {
      return '<span class="seg" role="radiogroup" aria-label="' + what + '">' + list.map(function (v) {
        return '<button type="button" class="seg-item' + (v === on ? ' is-on' : '') + '" role="radio" aria-checked="' + (v === on) + '"' + (v === on ? '' : ' data-toast="Mockup: ' + what.toLowerCase() + ' set to ' + v + '"') + '>' + v + '</button>';
      }).join('') + '</span>';
    }
    return (
      '<div class="dm-editor-head">' + note.targets.map(function (t) { return '<span class="dm-chip">' + esc(t) + '</span>'; }).join('') +
        '<span class="muted" style="margin-left:auto;font-size:11.5px">' + note.targets.length + ' selected</span></div>' +
      '<div class="dm-editor-body">' +
        '<div class="dm-comment" role="textbox" aria-label="Note" aria-placeholder="Describe the change…">' + (note.typed ? esc(note.comment) : '<span class="dm-comment-placeholder">Describe the change…</span>') + '</div>' +
        '<div class="dm-row"><span class="dm-row-label">Intent</span>' + seg(intents, note.intent, 'Intent') + '</div>' +
        '<div class="dm-row"><span class="dm-row-label">Priority</span>' + seg(priorities, note.priority, 'Priority') + '</div>' +
        '<p class="dm-context">Sent with: selector, source line <span class="mono">' + esc(note.source) + '</span>, computed styles and a screenshot.</p>' +
      '</div>' +
      (withStyle ? withStyle : '') +
      '<div class="dm-editor-foot">' +
        '<a href="#" class="btn btn-sm btn-ghost" data-go="' + (withStyle ? 'design.selected' : 'design.style') + '">' + (withStyle ? 'Style ▾' : 'Style ▸') + '</a>' +
        '<span class="spacer"></span>' +
        '<a href="#" class="btn btn-sm" data-go="design.tray" title="Add note (' + esc(ui.keys('addNote')) + '); ' + esc(ui.keys('newLine')) + ' adds a line">Add note ' + ui.keycap('addNote') + '</a>' +
        '<a href="#" class="btn btn-sm btn-primary" data-go="send.popover">Send now ' + ui.keycap('sendNow') + '</a>' +
      '</div>'
    );
  }

  function placeEditor(h, editor, anchor) {
    var o = h.overlay.getBoundingClientRect();
    h.overlay.appendChild(editor);
    var w = editor.offsetWidth;
    var left = anchor.left - w - 14;
    if (left < 8) left = Math.min(anchor.right + 14, o.width - w - 8);
    if (left < 8) left = 8;
    var top = Math.max(56, Math.min(anchor.top - 30, o.height - editor.offsetHeight - 10));
    editor.style.left = Math.round(left) + 'px';
    editor.style.top = Math.round(top) + 'px';
  }

  function union(a, b) {
    var l = Math.min(a.left, b.left);
    var t = Math.min(a.top, b.top);
    var r = Math.max(a.right, b.right);
    var btm = Math.max(a.bottom, b.bottom);
    return { left: l, top: t, right: r, bottom: btm, width: r - l, height: btm - t };
  }

  function selectedNote() {
    return Object.assign({}, fx().notes[0], { typed: true });
  }

  // ─── 23 design.palette ────────────────────────────────────────────────
  function renderPalette(root) {
    var h = base(root);
    hitBoxes(h, 'design.selected');
    outline(h, 'checkout-btn', 'hover');
    palette(h, 'select', { notes: 0 });
    hint(h, 'Click an element to add a note. Shift-click selects more than one.');
  }

  // ─── 24 design.selected ───────────────────────────────────────────────
  function renderSelected(root) {
    var h = base(root);
    hitBoxes(h, 'design.selected');
    outline(h, 'cart-summary');
    outline(h, 'checkout-btn');
    palette(h, 'select', { notes: 0 });
    var note = selectedNote();
    var editor = ui.el('<div class="dm-editor" role="dialog" aria-label="Note editor">' + editorHtml(note) + '</div>');
    placeEditor(h, editor, union(rel(h, target(h, 'checkout-btn')), rel(h, target(h, 'cart-summary'))));
  }

  // ─── 25 design.style ──────────────────────────────────────────────────
  function styleHtml() {
    function f(text, changed, swatch) {
      return '<span class="dm-field' + (changed ? ' is-changed' : '') + '">' + (swatch ? '<span class="dm-swatch" style="background:' + swatch + '"></span>' : '') + esc(text) + '</span>';
    }
    function lab(text) {
      return '<span class="dm-style-label">' + esc(text) + '</span>';
    }
    return (
      '<div class="dm-style" aria-label="Style">' +
        '<div class="dm-changes">margin-top: 0 → 12px<button type="button" class="btn btn-sm btn-ghost" data-toast="Mockup: change undone">Undo</button></div>' +
        '<div class="dm-style-group"><p class="eyebrow">Text</p>' +
          lab('Font') + '<span class="dm-field dm-field-wide">Georgia, serif</span>' +
          lab('Size · weight') + f('14px') + f('400') +
          lab('Line height') + '<span class="dm-field dm-field-wide">1.5</span>' +
        '</div>' +
        '<div class="dm-style-group"><p class="eyebrow">Color</p>' +
          lab('Text') + '<span class="dm-field dm-field-wide"><span class="dm-swatch" style="background:var(--site-brand-ink)"></span>site brand ink</span>' +
          lab('Background') + '<span class="dm-field dm-field-wide"><span class="dm-swatch" style="background:var(--site-brand)"></span>site brand</span>' +
          lab('Opacity') + '<span class="dm-field dm-field-wide">100%</span>' +
        '</div>' +
        '<div class="dm-style-group"><p class="eyebrow">Box</p>' +
          lab('Radius') + '<span class="dm-field dm-field-wide">4px</span>' +
          lab('Border') + f('1px solid') + '<span class="dm-field"><span class="dm-swatch" style="background:var(--site-brand)"></span>brand</span>' +
          lab('Width · height') + f('104px') + '<span class="dm-field">38px ' + icon('lock', 11) + '</span>' +
          lab('Padding') + '<span class="dm-field dm-field-wide">0 22px</span>' +
          lab('Margin') + '<span class="dm-field dm-field-wide is-changed">12px 0 0 -12px</span>' +
          lab('Gap') + '<span class="dm-field dm-field-wide">normal</span>' +
        '</div>' +
      '</div>'
    );
  }

  function renderStyle(root) {
    var h = base(root);
    var btn = target(h, 'checkout-btn');
    btn.style.marginTop = '12px';
    hitBoxes(h, 'design.selected');
    outline(h, 'cart-summary');
    outline(h, 'checkout-btn');
    palette(h, 'style', { notes: 0 });
    var editor = ui.el('<div class="dm-editor" role="dialog" aria-label="Note editor with style changes">' + editorHtml(selectedNote(), styleHtml()) + '</div>');
    placeEditor(h, editor, union(rel(h, target(h, 'checkout-btn')), rel(h, target(h, 'cart-summary'))));
  }

  // ─── 26 design.region ─────────────────────────────────────────────────
  function renderRegion(root) {
    var h = base(root);
    var ids = ['status-select', 'scan-barcode', 'delete-order'];
    var box = ids.map(function (id) { return relC(h, target(h, id)); }).reduce(union);
    var pad = 8;
    var marquee = ui.el('<div class="dm-marquee" aria-label="Region"></div>');
    h.layer.appendChild(place(marquee, box, pad));
    ids.forEach(function (id) {
      var n = ui.el('<div class="dm-outline is-hover" data-outline="' + id + '"></div>');
      h.layer.appendChild(place(n, relC(h, target(h, id)), 2));
    });
    var bar = ui.el(
      '<div class="dm-marquee-bar"><span class="count">3 elements</span>' +
        '<a href="#" class="btn btn-sm btn-primary" data-go="design.selected">Add a note</a>' +
        '<a href="#" class="btn btn-sm btn-ghost" data-go="design.palette">Clear</a></div>'
    );
    bar.style.left = Math.round(box.left - pad) + 'px';
    bar.style.top = Math.round(box.bottom + pad + 6) + 'px';
    h.layer.appendChild(bar);
    palette(h, 'region', { notes: 0 });
    hint(h, 'Drag a rectangle; every element inside it is selected.');
  }

  // ─── 27 design.draw ───────────────────────────────────────────────────
  function renderDraw(root) {
    var h = base(root);
    h.overlay.insertAdjacentHTML('beforeend', '<div class="dm-frozen"></div><span class="dm-frozen-chip">Frozen frame · 14:32:10</span>');
    var btn = relC(h, target(h, 'checkout-btn'));
    var card = relC(h, target(h, 'cart-summary'));
    var x1 = Math.round(btn.left - 110);
    var y1 = Math.round(btn.bottom + 70);
    var x2 = Math.round(btn.left + 6);
    var y2 = Math.round(btn.top + btn.height / 2 + 4);
    var ink = 'var(--markup-red)';
    var svg =
      '<svg class="dm-ink" aria-label="Markup">' +
        '<defs><marker id="dm-arrowhead" markerWidth="10" markerHeight="10" refX="7" refY="5" orient="auto"><path d="M0 0L10 5L0 10z" style="fill:' + ink + '"/></marker></defs>' +
        '<line x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '" style="stroke:' + ink + '" stroke-width="3" stroke-linecap="round" marker-end="url(#dm-arrowhead)"/>' +
        '<rect x="' + Math.round(card.left - 6) + '" y="' + Math.round(card.top - 6) + '" width="' + Math.round(card.width + 12) + '" height="' + Math.round(btn.bottom - card.top + 12) + '" rx="6" style="stroke:' + ink + '" fill="none" stroke-width="3"/>' +
        '<text x="' + (x1 - 40) + '" y="' + (y1 + 22) + '" style="fill:' + ink + '" font-family="var(--font-sans)" font-size="14" font-weight="600">align with card</text>' +
      '</svg>';
    h.layer.insertAdjacentHTML('beforeend', svg);
    palette(h, 'draw', { notes: 0 });
    var tools = [
      ['pen', 'Pen'],
      ['highlighter', 'Highlighter'],
      ['arrow', 'Arrow'],
      ['rect', 'Rectangle'],
      ['ellipse', 'Ellipse'],
      ['text', 'Text'],
      ['eraser', 'Eraser'],
    ];
    var bar =
      '<div class="dm-drawbar" role="toolbar" aria-label="Markup tools">' +
        tools.map(function (t) {
          var on = t[0] === 'arrow';
          return '<button type="button" class="dm-tool" aria-pressed="' + on + '" title="' + t[1] + '" aria-label="' + t[1] + '"' + (on ? '' : ' data-toast="Mockup: ' + t[1] + ' tool"') + '>' + drawIcon(t[0]) + '</button>';
        }).join('') +
        '<span class="dm-sep" aria-hidden="true"></span>' +
        MARKUP.map(function (c) {
          var on = c === 'red';
          return '<button type="button" class="dm-color" style="background:var(--markup-' + c + ')" aria-label="' + c + '" aria-pressed="' + on + '"' + (on ? '' : ' data-toast="Mockup: ' + c + ' ink"') + '></button>';
        }).join('') +
        '<span class="dm-sep" aria-hidden="true"></span>' +
        '<button type="button" class="dm-tool" aria-label="Undo" title="Undo" data-toast="Mockup: undo">' + drawIcon('undo') + '</button>' +
        '<button type="button" class="dm-tool" aria-label="Redo" title="Redo" aria-disabled="true">' + drawIcon('redo') + '</button>' +
        '<span class="dm-sep" aria-hidden="true"></span>' +
        '<button type="button" class="btn btn-sm" data-toast="Markup copied">' + icon('copy', 12) + 'Copy markup</button>' +
        '<a href="#" class="btn btn-sm btn-primary" data-go="design.tray">Add as note</a>' +
      '</div>';
    h.overlay.insertAdjacentHTML('beforeend', bar);
  }

  // ─── 28 design.tray ───────────────────────────────────────────────────
  function trayHtml() {
    var notes = fx().notes;
    return (
      '<aside class="dm-tray" aria-label="Notes">' +
        '<div class="dm-tray-head">' + icon('note', 15) + '<h3>Notes</h3><span class="muted">' + notes.length + ' on this page</span>' +
          '<a href="#" class="btn-icon" style="margin-left:auto" data-go="design.palette" aria-label="Close the notes tray">' + icon('x', 13) + '</a></div>' +
        '<div class="dm-tray-list">' +
          notes.map(function (n) {
            return (
              '<div class="dm-note"><span class="dm-pin">' + n.n + '</span><div class="dm-note-main">' +
                '<div class="dm-note-meta"><span class="badge">' + esc(n.intent) + '</span><span class="badge">' + esc(n.priority) + '</span><span class="dm-chip">' + esc(n.targets[0]) + '</span>' + (n.targets.length > 1 ? '<span class="muted" style="font-size:11px">+' + (n.targets.length - 1) + '</span>' : '') + '</div>' +
                '<p class="dm-note-text" title="' + esc(n.comment) + '">' + esc(n.comment) + '</p>' +
              '</div></div>'
            );
          }).join('') +
        '</div>' +
        '<label class="dm-tray-opt" title="Adds the page URL, viewport size and recent console errors"><span class="switch is-on" aria-hidden="true"></span>Include page details</label>' +
        '<div class="dm-tray-foot">' +
          '<button type="button" class="btn btn-sm" data-toast="Mockup: all notes copied as text">Copy all</button>' +
          '<a href="#" class="btn btn-sm btn-ghost" data-go="design.palette">Clear</a>' +
          '<a href="#" class="btn btn-sm btn-primary" data-go="send.popover" data-send-all>Send all (' + notes.length + ')</a>' +
        '</div>' +
      '</aside>'
    );
  }

  function renderTray(root) {
    var h = base(root);
    hitBoxes(h, 'design.selected');
    fx().notes.forEach(function (n) {
      var r = relC(h, target(h, n.els[0]));
      var pin = ui.el('<span class="dm-pin" data-pin="' + n.n + '" title="Note ' + n.n + '">' + n.n + '</span>');
      pin.style.left = Math.round(r.left - 10) + 'px';
      pin.style.top = Math.round(r.top - 10) + 'px';
      h.layer.appendChild(pin);
    });
    palette(h, 'select', { notes: fx().notes.length });
    h.overlay.insertAdjacentHTML('beforeend', trayHtml());
  }

  // ─── 29 design.grab-copied ────────────────────────────────────────────
  function renderGrab(root) {
    var h = base(root);
    hitBoxes(h, 'design.grab-copied');
    outline(h, 'checkout-btn', 'held');
    palette(h, 'grab', { notes: 0, held: 'button.checkout-btn' });
    hint(h, 'Click another element to grab it instead.');
    Mock.toast('Copied element context');
  }

  Mock.registerScene('design-mode', {
    'design.palette': { render: renderPalette, escTo: 'pane.page' },
    'design.selected': { render: renderSelected, escTo: 'design.palette' },
    'design.style': { render: renderStyle, escTo: 'design.selected' },
    'design.region': { render: renderRegion, escTo: 'design.palette' },
    'design.draw': { render: renderDraw, escTo: 'design.palette' },
    'design.tray': { render: renderTray, escTo: 'design.palette' },
    'design.grab-copied': { render: renderGrab, escTo: 'design.palette' },
  });
})();
