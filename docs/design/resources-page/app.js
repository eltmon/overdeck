// Mockup runtime for the PAN-5857 Resources page: control-bar state (kept in
// location.hash), the render loop, and the Mock API that section files use.
// Nothing here talks to a server; every action ends in a confirmation step or
// a toast.
(function () {
  'use strict';

  var FIXTURES = ['many-panes', 'disk-full', 'empty'];
  var DEFAULTS = { fixture: 'many-panes', theme: 'light', provenance: true, machinesVariant: 'strip' };
  var renderers = {};
  var selected = new Set();
  var openDialog = null;

  // ─── State (location.hash) ────────────────────────────────────────────
  function readHash() {
    var params = new URLSearchParams(location.hash.replace(/^#/, ''));
    var fixture = params.get('fixture');
    var theme = params.get('theme');
    var prov = params.get('prov');
    var machines = params.get('machines');
    return {
      fixture: FIXTURES.indexOf(fixture) >= 0 ? fixture : DEFAULTS.fixture,
      theme: theme === 'dark' ? 'dark' : DEFAULTS.theme,
      provenance: prov === '0' ? false : prov === '1' ? true : DEFAULTS.provenance,
      machinesVariant: machines === 'switcher' ? 'switcher' : DEFAULTS.machinesVariant,
    };
  }

  function writeHash(next) {
    var params = new URLSearchParams();
    params.set('fixture', next.fixture);
    params.set('theme', next.theme);
    params.set('prov', next.provenance ? '1' : '0');
    params.set('machines', next.machinesVariant);
    var hash = '#' + params.toString();
    if (location.hash !== hash) location.hash = hash;
    else render();
  }

  var state = readHash();

  // ─── Formatting ───────────────────────────────────────────────────────
  // Decimal units (kB, MB, GB, TB), the same convention docker and df -H use.
  function bytes(n) {
    if (n == null || isNaN(n)) return 'unavailable';
    var units = ['B', 'kB', 'MB', 'GB', 'TB'];
    var i = 0;
    var v = Math.abs(n);
    while (v >= 1000 && i < units.length - 1) {
      v /= 1000;
      i += 1;
    }
    var digits = i === 0 || v >= 100 ? 0 : v >= 10 ? 1 : 1;
    return (n < 0 ? '-' : '') + v.toFixed(digits).replace(/\.0$/, '') + ' ' + units[i];
  }

  function usd(n) {
    if (n == null || isNaN(n)) return 'unavailable';
    if (n === 0) return '$0';
    // Hourly rates under 10 cents need a third decimal ($0.018/h).
    if (Math.abs(n) < 0.1) return '$' + n.toFixed(3);
    return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function percent(n, digits) {
    if (n == null || isNaN(n)) return 'unavailable';
    return n.toFixed(digits == null ? 0 : digits) + '%';
  }

  // Relative to the fixture's capture time, so screenshots stay stable.
  function ago(iso) {
    if (!iso) return 'never';
    var diff = now() - Date.parse(iso);
    if (isNaN(diff)) return 'unknown';
    // Some measurements were taken minutes after the capture; read them as now.
    if (diff < 0 && diff > -3600 * 1000) return 'just now';
    var past = diff >= 0;
    var s = Math.abs(diff) / 1000;
    var text;
    if (s < 60) text = Math.round(s) + ' s';
    else if (s < 3600) text = Math.round(s / 60) + ' min';
    else if (s < 86400 * 2) text = Math.round(s / 3600) + ' h';
    else text = Math.round(s / 86400) + ' d';
    return past ? text + ' ago' : 'in ' + text;
  }

  function now() {
    var fx = fixture();
    var t = fx && fx.payload && Date.parse(fx.payload.updatedAt);
    return t && !isNaN(t) ? t : Date.now();
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Unwrap an overlay tag { value, source, note? }; plain values pass through.
  function val(tag) {
    return tag && typeof tag === 'object' && 'source' in tag && 'value' in tag ? tag.value : tag;
  }

  // HTML for a value with its provenance marker. `text` is the display text
  // (already formatted); `tag` is the overlay tag it came from.
  function prov(tag, text) {
    var shown = esc(text == null ? val(tag) : text);
    if (!tag || typeof tag !== 'object' || tag.source !== 'sample') return shown;
    var title = 'Sample value, not measured on this host' + (tag.note ? ': ' + tag.note : '');
    return '<span data-prov="sample" title="' + esc(title) + '">' + shown + '</span>';
  }

  function fixture() {
    return (window.MOCK_FIXTURES || {})[state.fixture] || null;
  }

  // ─── Rendering ────────────────────────────────────────────────────────
  function applyChrome() {
    var root = document.documentElement;
    root.classList.toggle('dark', state.theme === 'dark');
    root.dataset.provenance = state.provenance ? 'on' : 'off';
    var buttons = document.querySelectorAll('.mock-seg');
    for (var i = 0; i < buttons.length; i++) {
      var b = buttons[i];
      var control = b.getAttribute('data-control');
      var value = b.getAttribute('data-value');
      var current =
        control === 'fixture' ? state.fixture
          : control === 'theme' ? state.theme
            : control === 'prov' ? (state.provenance ? '1' : '0')
              : state.machinesVariant;
      b.setAttribute('aria-pressed', String(current === value));
    }
    var fx = fixture();
    var meta = document.getElementById('page-meta');
    if (meta && fx) {
      var updated = new Date(fx.payload.updatedAt);
      var hhmm = isNaN(updated) ? '' : updated.toISOString().slice(11, 16) + ' UTC';
      meta.innerHTML =
        '<span>This machine</span><span aria-hidden="true">·</span>' +
        '<span>updated ' + esc(hhmm) + '</span><span aria-hidden="true">·</span>' +
        '<span>refreshes every 3 s</span>';
    }
  }

  function resetPageForRender() {
    var sections = document.querySelectorAll('.page-section');
    for (var i = 0; i < sections.length; i++) sections[i].hidden = false;
    var summaries = document.querySelectorAll('.section-summary');
    for (var j = 0; j < summaries.length; j++) summaries[j].textContent = '';
    var tools = document.getElementById('page-head-tools');
    if (tools) tools.innerHTML = '';
  }

  function render() {
    state = readHash();
    applyChrome();
    resetPageForRender();
    var slots = document.querySelectorAll('[data-slot]');
    for (var i = 0; i < slots.length; i++) {
      var el = slots[i];
      var slot = el.getAttribute('data-slot');
      var fn = renderers[slot];
      el.innerHTML = '';
      if (!fn) {
        el.innerHTML = '<p class="slot-pending">Section pending</p>';
        continue;
      }
      try {
        fn(el, Mock);
      } catch (err) {
        el.innerHTML = '<p class="slot-pending">This section failed to render: ' + esc(err && err.message) + '</p>';
        console.error('[mock] section ' + slot + ' failed', err);
      }
    }
    document.dispatchEvent(new CustomEvent('mock:rendered'));
  }

  function registerSection(slot, fn) {
    renderers[slot] = fn;
  }

  // Each section owns one <style data-section="..."> element.
  function sectionStyle(slot, css) {
    var existing = document.querySelector('style[data-section="' + slot + '"]');
    if (existing) {
      existing.textContent = css;
      return;
    }
    var style = document.createElement('style');
    style.setAttribute('data-section', slot);
    style.textContent = css;
    document.head.appendChild(style);
  }

  // ─── Toast ────────────────────────────────────────────────────────────
  function toast(text) {
    var region = document.getElementById('mock-toast-region');
    if (!region) return;
    var el = document.createElement('div');
    el.className = 'mock-toast';
    el.setAttribute('data-toast', '');
    el.textContent = text;
    region.appendChild(el);
    setTimeout(function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 3600);
  }

  // ─── Confirmation step ────────────────────────────────────────────────
  var FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

  function closeConfirm() {
    if (!openDialog) return;
    var d = openDialog;
    openDialog = null;
    document.removeEventListener('keydown', d.onKey, true);
    if (d.scrim.parentNode) d.scrim.parentNode.removeChild(d.scrim);
    if (d.opener && document.contains(d.opener)) d.opener.focus();
  }

  function listHtml(items, cls) {
    return '<ul class="' + cls + '">' + items.map(function (t) {
      return '<li>' + esc(t) + '</li>';
    }).join('') + '</ul>';
  }

  // opts: { actionId, title, targets: string[], impact: string[], refusal?, confirmLabel? }
  function openConfirm(opts) {
    closeConfirm();
    var targets = opts.targets || [];
    var impact = opts.impact || [];
    var titleId = 'mock-dialog-title';
    var scrim = document.createElement('div');
    scrim.className = 'mock-scrim';
    var body = '';
    if (opts.refusal) body += '<p class="confirm-refusal" data-refusal>' + esc(opts.refusal) + '</p>';
    if (targets.length) {
      body += '<h3>' + (targets.length === 1 ? 'Target' : targets.length + ' targets') + '</h3>' + listHtml(targets, 'confirm-targets');
    }
    if (impact.length) body += '<h3>' + (opts.refusal ? 'What it would do' : 'What happens') + '</h3>' + listHtml(impact, 'confirm-impact');
    var foot = opts.refusal
      ? '<button type="button" class="btn" data-dialog-close>Close</button>'
      : '<button type="button" class="btn" data-dialog-close>Cancel</button>' +
        '<button type="button" class="btn btn-solid-danger" data-dialog-confirm>' + esc(opts.confirmLabel || 'Confirm') + '</button>';
    scrim.innerHTML =
      '<div class="mock-dialog" role="dialog" aria-modal="true" aria-labelledby="' + titleId + '" tabindex="-1" data-confirm-for="' + esc(opts.actionId || '') + '">' +
        '<div class="mock-dialog-head">' +
          '<h2 class="mock-dialog-title" id="' + titleId + '">' + esc(opts.title || 'Confirm') + '</h2>' +
          '<button type="button" class="mock-dialog-close" aria-label="Close" data-dialog-close>' +
            '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>' +
          '</button>' +
        '</div>' +
        '<div class="mock-dialog-body">' + body + '</div>' +
        '<div class="mock-dialog-foot">' + foot + '</div>' +
      '</div>';
    var opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    var panel = scrim.firstChild;

    function onKey(event) {
      if (!openDialog) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeConfirm();
        return;
      }
      if (event.key === 'Tab') {
        var items = Array.prototype.slice.call(panel.querySelectorAll(FOCUSABLE));
        if (!items.length) return;
        var first = items[0];
        var last = items[items.length - 1];
        if (event.shiftKey && (document.activeElement === first || !panel.contains(document.activeElement))) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (document.activeElement === last || !panel.contains(document.activeElement))) {
          event.preventDefault();
          first.focus();
        }
      }
    }

    var pressedOnScrim = false;
    scrim.addEventListener('mousedown', function (e) { pressedOnScrim = e.target === scrim; });
    scrim.addEventListener('click', function (e) {
      if (e.target === scrim && pressedOnScrim) closeConfirm();
      if (e.target.closest('[data-dialog-close]')) closeConfirm();
      if (e.target.closest('[data-dialog-confirm]')) {
        closeConfirm();
        toast('Not wired in the mockup');
      }
    });

    document.body.appendChild(scrim);
    openDialog = { scrim: scrim, opener: opener, onKey: onKey };
    document.addEventListener('keydown', onKey, true);
    var focusTarget = panel.querySelector('[data-dialog-close].btn') || panel;
    focusTarget.focus();
  }

  // ─── Selection ────────────────────────────────────────────────────────
  function selectionChanged() {
    document.dispatchEvent(new CustomEvent('mock:selection', { detail: { ids: Array.from(selected) } }));
  }
  var selection = {
    add: function (id) { selected.add(id); selectionChanged(); },
    remove: function (id) { selected.delete(id); selectionChanged(); },
    clear: function () { selected.clear(); selectionChanged(); },
    has: function (id) { return selected.has(id); },
    ids: function () { return Array.from(selected); },
  };

  // ─── Highlight ────────────────────────────────────────────────────────
  // Sections listen for mock:reveal to expand a collapsed group that holds
  // the row, then highlight scrolls to it and flashes it.
  function highlight(rowId) {
    var selector = '[data-row-id="' + (window.CSS && CSS.escape ? CSS.escape(rowId) : rowId) + '"]';
    var el = document.querySelector(selector);
    if (!el || el.offsetParent === null) {
      document.dispatchEvent(new CustomEvent('mock:reveal', { detail: { rowId: rowId } }));
      el = document.querySelector(selector);
    }
    if (!el) {
      toast('Row ' + rowId + ' is not on this page');
      return;
    }
    el.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    el.classList.remove('row-flash');
    void el.offsetWidth;
    el.classList.add('row-flash');
  }

  // ─── Wiring ───────────────────────────────────────────────────────────
  document.addEventListener('click', function (event) {
    var seg = event.target.closest('.mock-seg');
    if (!seg) return;
    var control = seg.getAttribute('data-control');
    var value = seg.getAttribute('data-value');
    var next = {
      fixture: state.fixture,
      theme: state.theme,
      provenance: state.provenance,
      machinesVariant: state.machinesVariant,
    };
    if (control === 'fixture') next.fixture = value;
    if (control === 'theme') next.theme = value;
    if (control === 'prov') next.provenance = value === '1';
    if (control === 'machines') next.machinesVariant = value;
    if (control === 'fixture') selected.clear();
    writeHash(next);
  });

  window.addEventListener('hashchange', function () {
    closeConfirm();
    render();
  });

  var Mock = {
    registerSection: registerSection,
    sectionStyle: sectionStyle,
    fixture: fixture,
    openConfirm: openConfirm,
    toast: toast,
    selection: selection,
    highlight: highlight,
    now: now,
    esc: esc,
    val: val,
    prov: prov,
    rerender: render,
    fmt: { bytes: bytes, usd: usd, percent: percent, ago: ago },
  };
  Object.defineProperty(Mock, 'state', {
    get: function () {
      return { fixture: state.fixture, theme: state.theme, provenance: state.provenance, machinesVariant: state.machinesVariant };
    },
  });
  window.Mock = Mock;

  // Apply the theme before first paint; section scripts load after this file.
  applyChrome();
  document.addEventListener('DOMContentLoaded', render);
})();
