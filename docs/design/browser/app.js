// Mockup runtime for the PAN-6036 browser design: the state catalog, the Mock
// API that scene files call, hash routing, the mockup-controls bar and the
// dashboard frame. Nothing here talks to a server: every control either moves
// to another state (data-go) or shows a toast.
//
// Navigation contract (PRD §5 D-5)
// - Mock.registerScene(sceneId, { '<state-id>': { render(root, ctx), escTo } })
//   registers states. A state's scene must match its STATE_CATALOG row.
// - Mock.go(id, opts?) shows a state and writes the hash
//   #s=<id>&theme=<t>&tabs=<v>&width=<w>&os=<o>&engine=<e>. An unknown id logs
//   console.error and changes nothing. opts.toast shows a toast after the new
//   state renders (navigate plus toast in one click).
// - Any element with data-go="<id>" navigates on click; add data-toast="<text>"
//   to also show a toast. data-toast alone only shows the toast. data-jump is
//   the jump list's link: it also applies the state's catalog variant.
// - ctx (the second render argument) carries:
//     id      the state being rendered
//     from    the state shown immediately before this one (null on a cold load)
//     opener  the most recent state of a different scene; it stays fixed while
//             the user moves between states of one scene, so a wizard's Cancel
//             and Done return to whatever opened it (null on a cold load:
//             each scene picks its own default)
//     state   a copy of Mock.state; fixtures: window.MOCK_FIXTURES
//     nested  true when drawn by Mock.renderState as another state's base
// - escTo on a state definition is a state id or a function (ctx) => id. Escape
//   closes an open modal first (going to the modal's escTo when it has one),
//   otherwise goes to the state's escTo, otherwise Mock.back().
// - Mock.renderState(id, root) draws another state into root without changing
//   the hash (overlays draw their base this way). A state cannot draw itself.
// - Mock.frame.render, Mock.openModal, Mock.toast and the helpers in Mock.ui
//   are owned here. Mock.pane is replaced by scenes/pane.js and Mock.page by
//   page.js; the fallbacks below keep the page rendering until they land.
(function () {
  'use strict';

  // ─── State catalog (PRD §6; exactly these 50 ids) ─────────────────────
  var STATE_CATALOG = [
    { id: 'entry.conversation', scene: 'entry', pillar: 'P2', title: 'Conversation with a Browser button in its header', variant: '' },
    { id: 'entry.stage-more', scene: 'entry', pillar: 'P2', title: 'Stage More menu with "Browser"', variant: '' },
    { id: 'entry.project-home', scene: 'entry', pillar: 'P3', title: 'Project Home with the Browser card', variant: '' },
    { id: 'entry.palette', scene: 'entry', pillar: 'P3', title: 'Command palette browser rows', variant: '' },
    { id: 'pane.newtab', scene: 'pane', pillar: 'P3', title: 'Browser pane: new-tab page', variant: '' },
    { id: 'pane.page', scene: 'pane', pillar: 'P3', title: 'Browser pane: Orders page with tabs and toolbar', variant: '' },
    { id: 'pane.omnibox', scene: 'pane', pillar: 'P3', title: 'Omnibox suggestions', variant: '' },
    { id: 'pane.menu', scene: 'pane', pillar: 'P3', title: 'Toolbar ⋯ menu', variant: '' },
    { id: 'pane.device', scene: 'pane', pillar: 'P3', title: 'Device toolbar at iPhone SE', variant: '' },
    { id: 'pane.find', scene: 'pane', pillar: 'P3', title: 'Find bar', variant: '' },
    { id: 'pane.history', scene: 'pane', pillar: 'P3', title: 'History dialog', variant: '' },
    { id: 'pane.downloads', scene: 'pane', pillar: 'P3', title: 'Downloads shelf', variant: '' },
    { id: 'pane.agent-control', scene: 'pane-states', pillar: 'P2', title: 'Agent has control of the Checkout tab', variant: '' },
    { id: 'pane.prompt-dialog', scene: 'pane-states', pillar: 'P2', title: 'Page dialog drawn over the stream', variant: '' },
    { id: 'pane.prompt-auth', scene: 'pane-states', pillar: 'P2', title: 'HTTP sign-in form', variant: '' },
    { id: 'pane.prompt-select', scene: 'pane-states', pillar: 'P2', title: 'Menu for the page\'s Status select', variant: '' },
    { id: 'pane.engine-missing', scene: 'pane-states', pillar: 'P1', title: 'Browser engine not installed', variant: 'engine=missing' },
    { id: 'pane.load-failed', scene: 'pane-states', pillar: 'P1', title: 'Load failure: nothing on port 8080', variant: '' },
    { id: 'pane.cert-error', scene: 'pane-states', pillar: 'P8', title: 'Untrusted certificate', variant: '' },
    { id: 'pane.permission', scene: 'pane-states', pillar: 'P8', title: 'Site permission prompt (camera)', variant: '' },
    { id: 'pane.password-save', scene: 'pane-states', pillar: 'P10', title: 'Save password prompt', variant: '' },
    { id: 'pane.passkey-banner', scene: 'pane-states', pillar: 'P10', title: 'Passkey banner', variant: '' },
    { id: 'design.palette', scene: 'design-mode', pillar: 'P4', title: 'Design Mode palette with hover outline', variant: '' },
    { id: 'design.selected', scene: 'design-mode', pillar: 'P4', title: 'Two elements selected with the note editor', variant: '' },
    { id: 'design.style', scene: 'design-mode', pillar: 'P4', title: 'Style-tweak panel', variant: '' },
    { id: 'design.region', scene: 'design-mode', pillar: 'P4', title: 'Region tool marquee', variant: '' },
    { id: 'design.draw', scene: 'design-mode', pillar: 'P4', title: 'Draw tool with markup', variant: '' },
    { id: 'design.tray', scene: 'design-mode', pillar: 'P4', title: 'Notes tray with pins', variant: '' },
    { id: 'design.grab-copied', scene: 'design-mode', pillar: 'P4', title: 'Grab: element context copied', variant: '' },
    { id: 'send.popover', scene: 'send', pillar: 'P5', title: 'Send-to popover', variant: '' },
    { id: 'send.composer-chip', scene: 'send', pillar: 'P5', title: 'Composer with a note chip', variant: '' },
    { id: 'send.sent', scene: 'send', pillar: 'P5', title: 'Notes sent to the conversation', variant: '' },
    { id: 'profiles.menu', scene: 'profiles', pillar: 'P8', title: 'Profile chip menu', variant: '' },
    { id: 'profiles.new', scene: 'profiles', pillar: 'P8', title: 'New-profile dialog', variant: '' },
    { id: 'import.source', scene: 'cookie-import', pillar: 'P9', title: 'Import cookies: choose a source', variant: '' },
    { id: 'import.quit', scene: 'cookie-import', pillar: 'P9', title: 'Import cookies: close Chrome', variant: '' },
    { id: 'import.keychain', scene: 'cookie-import', pillar: 'P9', title: 'Import cookies: unlock the keyring', variant: '' },
    { id: 'import.fda', scene: 'cookie-import', pillar: 'P9', title: 'Import cookies: Full Disk Access (macOS)', variant: 'os=mac' },
    { id: 'import.configure', scene: 'cookie-import', pillar: 'P9', title: 'Import cookies: target profile and domains', variant: '' },
    { id: 'import.progress', scene: 'cookie-import', pillar: 'P9', title: 'Import cookies: in progress', variant: '' },
    { id: 'import.done', scene: 'cookie-import', pillar: 'P9', title: 'Import cookies: done', variant: '' },
    { id: 'import.blocked', scene: 'cookie-import', pillar: 'P9', title: 'Import cookies: blocked on Windows', variant: 'os=win' },
    { id: 'settings.browser', scene: 'settings', pillar: 'P3', title: 'Settings → Browser: Engine and General', variant: '' },
    { id: 'settings.profiles', scene: 'settings', pillar: 'P8', title: 'Settings → Browser: Profiles', variant: '' },
    { id: 'settings.cookies', scene: 'settings', pillar: 'P9', title: 'Settings → Browser: Session & cookies', variant: '' },
    { id: 'settings.sites', scene: 'settings', pillar: 'P8', title: 'Settings → Browser: Site settings and identity', variant: '' },
    { id: 'settings.passwords', scene: 'settings', pillar: 'P10', title: 'Settings → Browser: Passwords & passkeys', variant: '' },
    { id: 'settings.agents', scene: 'settings', pillar: 'P6', title: 'Settings → Browser: Agents & memory', variant: '' },
    { id: 'settings.clear-confirm', scene: 'settings', pillar: 'P8', title: 'Clear cookies confirmation', variant: '' },
    { id: 'pane.signin', scene: 'pane', pillar: 'P3', title: 'Browser pane: Sign in tab', variant: '' },
  ];

  var START = 'entry.conversation';
  var CONTROLS = {
    theme: ['light', 'dark'],
    tabs: ['inpane', 'stage'],
    width: ['wide', 'narrow'],
    os: ['linux', 'mac', 'win'],
    engine: ['ready', 'missing'],
  };
  var DEFAULTS = { s: START, theme: 'light', tabs: 'inpane', width: 'wide', os: 'linux', engine: 'ready' };

  // Prototype-free, so ids such as 'constructor' never resolve to inherited members.
  var catalogById = Object.create(null);
  STATE_CATALOG.forEach(function (row) {
    catalogById[row.id] = row;
  });

  var registry = Object.create(null);
  var nav = { from: null, opener: null };
  var renderStack = [];
  var pendingToast = null;
  var started = false;
  var modal = null;

  // ─── Hash state ───────────────────────────────────────────────────────
  function readHash() {
    var params = new URLSearchParams(location.hash.replace(/^#/, ''));
    var next = {};
    var s = params.get('s');
    next.s = s && catalogById[s] ? s : DEFAULTS.s;
    Object.keys(CONTROLS).forEach(function (key) {
      var v = params.get(key);
      next[key] = CONTROLS[key].indexOf(v) >= 0 ? v : DEFAULTS[key];
    });
    return next;
  }

  function hashFor(st) {
    return '#s=' + st.s + '&theme=' + st.theme + '&tabs=' + st.tabs + '&width=' + st.width + '&os=' + st.os + '&engine=' + st.engine;
  }

  // Renders synchronously; the hashchange that follows sees the hash it just
  // rendered and does nothing. Back/forward and edited URLs still render.
  var renderedHash = null;
  function writeHash() {
    var hash = hashFor(Mock.state);
    if (location.hash !== hash) location.hash = hash;
    render();
  }

  function onHashChange() {
    if (location.hash === renderedHash) return;
    render();
  }

  function parseVariant(variant) {
    var out = {};
    String(variant || '')
      .split('&')
      .filter(Boolean)
      .forEach(function (pair) {
        var kv = pair.split('=');
        if (CONTROLS[kv[0]] && CONTROLS[kv[0]].indexOf(kv[1]) >= 0) out[kv[0]] = kv[1];
      });
    return out;
  }

  // ─── Small helpers shared with scenes (Mock.ui) ───────────────────────
  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Inline icons: simple 24×24 strokes drawn for this mockup in the spirit of
  // the dashboard's icon set. They use currentColor, never a fixed color.
  var ICONS = {
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z"/>',
    home: '<path d="M4 11l8-7 8 7v9h-5v-6H9v6H4z"/>',
    folder: '<path d="M3 7h6l2 2h10v10H3z"/>',
    activity: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
    book: '<path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z"/><path d="M5 17a3 3 0 0 1 3-3h11"/>',
    more: '<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    'chevron-left': '<path d="M15 5l-7 7 7 7"/>',
    'chevron-right': '<path d="M9 5l7 7-7 7"/>',
    'chevron-down': '<path d="M6 9l6 6 6-6"/>',
    reload: '<path d="M20 12a8 8 0 1 1-2.3-5.7"/><path d="M20 4v5h-5"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"/>',
    message: '<path d="M4 5h16v11H9l-5 4z"/>',
    cursor: '<path d="M5 3l14 8-6 2-2 6z"/>',
    hand: '<path d="M8 12V6a1.5 1.5 0 0 1 3 0v5M11 11V4.5a1.5 1.5 0 0 1 3 0V11M14 11V6a1.5 1.5 0 0 1 3 0v7a7 7 0 0 1-7 7c-2.5 0-4-1-5.5-3L3 14a1.5 1.5 0 0 1 2.4-1.8L8 15"/>',
    region: '<path d="M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4"/>',
    pen: '<path d="M4 20l4-1 11-11-3-3L5 16z"/><path d="M14 6l3 3"/>',
    eraser: '<path d="M7 20h13M4 15l9-9 6 6-7 7H8z"/>',
    style: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
    lock: '<rect x="5" y="11" width="14" height="9" rx="1.5"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 20c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
    download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
    check: '<path d="M5 12l5 5 9-10"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="1.5"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>',
    camera: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
    key: '<circle cx="8" cy="14" r="4"/><path d="M11 11l9-9M17 5l2 2M15 7l2 2"/>',
    alert: '<path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18v.5"/>',
    monitor: '<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 16v4"/>',
    phone: '<rect x="7" y="3" width="10" height="18" rx="2"/><path d="M11 18h2"/>',
    send: '<path d="M4 12l16-8-6 16-3-6z"/><path d="M11 14l9-10"/>',
    paperclip: '<path d="M20 11l-8 8a5 5 0 0 1-7-7l8-8a3.5 3.5 0 0 1 5 5l-8 8a2 2 0 0 1-3-3l7-7"/>',
    image: '<rect x="3" y="5" width="18" height="14" rx="1.5"/><circle cx="9" cy="10" r="1.6"/><path d="M21 16l-5-5-9 8"/>',
    terminal: '<path d="M4 6l6 6-6 6M12 18h8"/>',
    cookie: '<path d="M12 3a9 9 0 1 0 9 9 3 3 0 0 1-3-3 3 3 0 0 1-3-3 3 3 0 0 1-3-3z"/><path d="M8 11v.5M11 16v.5M15 14v.5"/>',
    server: '<rect x="4" y="4" width="16" height="7" rx="1.5"/><rect x="4" y="13" width="16" height="7" rx="1.5"/><path d="M8 7.5h.5M8 16.5h.5"/>',
    history: '<path d="M4 12a8 8 0 1 0 2.3-5.7"/><path d="M4 4v4h4M12 8v4l3 2"/>',
    zoom: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5M8.5 11h5M11 8.5v5"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/>',
    external: '<path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6"/>',
    code: '<path d="M8 7l-5 5 5 5M16 7l5 5-5 5"/>',
    note: '<path d="M5 4h14v11l-5 5H5z"/><path d="M14 20v-5h5"/>',
    grip: '<circle cx="9" cy="6" r="1.2"/><circle cx="15" cy="6" r="1.2"/><circle cx="9" cy="12" r="1.2"/><circle cx="15" cy="12" r="1.2"/><circle cx="9" cy="18" r="1.2"/><circle cx="15" cy="18" r="1.2"/>',
    rotate: '<path d="M4 12a8 8 0 0 1 14-5.3M20 4v4h-4M20 12a8 8 0 0 1-14 5.3M4 20v-4h4"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
    shield: '<path d="M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6z"/>',
    bot: '<rect x="5" y="8" width="14" height="11" rx="2"/><path d="M12 4v4M9 13v1M15 13v1"/>',
    mute: '<path d="M4 9h4l5-4v14l-5-4H4zM17 9l4 4M21 9l-4 4"/>',
    dot: '<circle cx="12" cy="12" r="4"/>',
  };

  function icon(name, size) {
    var body = ICONS[name];
    if (!body) {
      console.error('Mock.ui.icon: unknown icon "' + name + '"');
      return '';
    }
    var px = size || 14;
    return (
      '<svg class="icon icon-' + name + '" width="' + px + '" height="' + px + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      body +
      '</svg>'
    );
  }

  // Shortcut hints (PRD §8). The browser-tab columns only: Linux and Windows
  // share one column, macOS has its own. Never write a hint by hand; Chrome
  // keeps Ctrl+T/W/N and Ctrl/Alt+1..9 for itself.
  var KEYS = {
    newTab: ['Ctrl+Alt+T', '⌃⌥T'],
    closeTab: ['Ctrl+Alt+W', '⌃⌥W'],
    reopenTab: ['Ctrl+Alt+Shift+T', '⌃⌥⇧T'],
    focusAddress: ['Ctrl+Alt+L', '⌃⌥L'],
    reload: ['Ctrl+Alt+R', '⌃⌥R'],
    hardReload: ['Ctrl+Alt+Shift+R', '⌃⌥⇧R'],
    back: ['Alt+←', '⌘['],
    forward: ['Alt+→', '⌘]'],
    find: ['Ctrl+F', '⌘F'],
    zoomIn: ['Ctrl+=', '⌘='],
    zoomOut: ['Ctrl+−', '⌘−'],
    zoomReset: ['Ctrl+0', '⌘0'],
    designMode: ['Ctrl+Alt+D', '⌃⌥D'],
    palette: ['Ctrl+K', '⌘K'],
    toolSelect: ['V', 'V'],
    toolGrab: ['G', 'G'],
    toolRegion: ['R', 'R'],
    toolDraw: ['D', 'D'],
    toolErase: ['E', 'E'],
    addNote: ['Enter', '↵'],
    sendNow: ['Ctrl+Enter', '⌘↵'],
    newLine: ['Shift+Enter', '⇧↵'],
    leaveDesign: ['Esc', 'Esc'],
  };

  function keys(action) {
    var row = KEYS[action];
    if (!row) {
      console.error('Mock.ui.keys: unknown action "' + action + '"');
      return '';
    }
    return Mock.state.os === 'mac' ? row[1] : row[0];
  }

  function keycap(action) {
    return '<kbd class="keycap">' + esc(keys(action)) + '</kbd>';
  }

  // Injects a scene's CSS once (PRD D-2: each scene owns one <style data-scene>).
  function style(scene, css) {
    if (document.querySelector('style[data-scene="' + scene + '"]')) return;
    var el = document.createElement('style');
    el.setAttribute('data-scene', scene);
    el.textContent = css;
    document.head.appendChild(el);
  }

  function el(html) {
    var t = document.createElement('template');
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
  }

  function fixtures() {
    return window.MOCK_FIXTURES || {};
  }

  // ─── Rendering ────────────────────────────────────────────────────────
  function makeCtx(id, nested) {
    return {
      id: id,
      from: nav.from,
      opener: nav.opener,
      state: Object.assign({}, Mock.state),
      fixtures: fixtures(),
      nested: Boolean(nested),
    };
  }

  function pendingHtml(id) {
    return (
      '<div class="pending-state">' +
      '<div class="pending-marker" data-pending="' + esc(id) + '">State pending: ' + esc(id) + '</div>' +
      '<a href="#" class="pending-back" data-go="entry.conversation">Back to the conversation</a>' +
      '</div>'
    );
  }

  function drawState(id, root, nested) {
    var entry = registry[id];
    if (!entry) {
      root.insertAdjacentHTML('beforeend', pendingHtml(id));
      return;
    }
    try {
      entry.def.render(root, makeCtx(id, nested));
    } catch (err) {
      console.error('Mock: state "' + id + '" failed to render: ' + (err && err.stack ? err.stack : err));
    }
  }

  function renderState(id, root) {
    if (!catalogById[id]) {
      console.error('Mock.renderState: unknown state id "' + id + '"');
      return;
    }
    if (renderStack.indexOf(id) >= 0) {
      console.error('Mock.renderState: "' + id + '" cannot draw itself (stack: ' + renderStack.join(' > ') + ')');
      return;
    }
    renderStack.push(id);
    try {
      drawState(id, root, true);
    } finally {
      renderStack.pop();
    }
  }

  function syncControls() {
    var st = Mock.state;
    document.documentElement.classList.toggle('dark', st.theme === 'dark');
    document.querySelectorAll('[data-control]').forEach(function (btn) {
      var on = st[btn.getAttribute('data-control')] === btn.getAttribute('data-value');
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    var current = document.getElementById('mock-current');
    if (current) current.textContent = st.s;
    document.querySelectorAll('[data-jump]').forEach(function (a) {
      if (a.getAttribute('data-jump') === st.s) a.setAttribute('aria-current', 'true');
      else a.removeAttribute('aria-current');
    });
  }

  function render() {
    Mock.state = readHash();
    renderedHash = location.hash;
    syncControls();
    closeModal();
    // Toasts belong to the state that raised them; a navigation toast is
    // re-raised below, after the new state renders.
    var toasts = document.getElementById('toast-region');
    if (toasts) toasts.innerHTML = '';
    var app = document.getElementById('app');
    app.innerHTML = '';
    var st = Mock.state;
    app.setAttribute('data-state', st.s);
    app.setAttribute('data-os', st.os);
    app.setAttribute('data-width', st.width);
    app.setAttribute('data-tabs', st.tabs);
    app.setAttribute('data-engine', st.engine);
    renderStack = [st.s];
    try {
      if (registry[st.s]) {
        drawState(st.s, app, false);
      } else {
        // Top-level placeholder sits inside the frame, so the frame's links
        // (the header Browser button, Settings, Home) still work.
        var frame = frameRender(app, { stage: 'conversation' });
        frame.timeline.insertAdjacentHTML('afterbegin', pendingHtml(st.s));
      }
    } finally {
      renderStack = [];
    }
    var row = catalogById[st.s];
    document.title = (row ? row.title : st.s) + ' · Browser mockup (PAN-6036)';
    if (pendingToast) {
      var text = pendingToast;
      pendingToast = null;
      toast(text);
    }
  }

  // ─── Navigation ───────────────────────────────────────────────────────
  function sceneOf(id) {
    return catalogById[id] ? catalogById[id].scene : null;
  }

  function go(id, opts) {
    if (!catalogById[id]) {
      console.error('Mock.go: unknown state id "' + id + '"');
      return;
    }
    var prev = Mock.state.s;
    if (prev !== id) {
      if (sceneOf(prev) !== sceneOf(id)) nav.opener = prev;
      nav.from = prev;
    }
    if (opts && opts.toast) pendingToast = opts.toast;
    if (opts && opts.variant) Object.assign(Mock.state, parseVariant(opts.variant));
    Mock.state.s = id;
    writeHash();
  }

  function back() {
    go(nav.from && nav.from !== Mock.state.s ? nav.from : START);
  }

  // The jump list resets OS and engine to what the state needs (its catalog
  // variant, else the defaults); theme, tabs and width stay as chosen.
  function jump(id) {
    var row = catalogById[id];
    if (!row) {
      console.error('Mock jump: unknown state id "' + id + '"');
      return;
    }
    var v = parseVariant(row.variant);
    Mock.state.os = v.os || DEFAULTS.os;
    Mock.state.engine = v.engine || DEFAULTS.engine;
    nav.from = null;
    nav.opener = null;
    var list = document.getElementById('mock-jump');
    if (list) list.open = false;
    Mock.state.s = id;
    writeHash();
  }

  function setControl(name, value) {
    if (!CONTROLS[name] || CONTROLS[name].indexOf(value) < 0) {
      console.error('Mock control: bad value ' + name + '=' + value);
      return;
    }
    Mock.state[name] = value;
    writeHash();
  }

  // ─── Modal and toast ──────────────────────────────────────────────────
  // openModal({ title, body, actions, escTo, wide }) — body is an HTML string
  // or a Node. Each action is { label, go?, toast?, primary?, destructive?,
  // disabled? }; an action with neither go nor toast just closes the modal.
  // Returns the dialog element (its .modal-body is free for the scene to use).
  function openModal(opts) {
    closeModal();
    opts = opts || {};
    var root = document.getElementById('modal-root');
    var titleId = 'modal-title-' + Math.random().toString(36).slice(2, 8);
    var scrim = el('<div class="modal-scrim"></div>');
    var dialog = el(
      '<div class="modal' + (opts.wide ? ' modal-wide' : '') + '" role="dialog" aria-modal="true" aria-labelledby="' + titleId + '">' +
        '<div class="modal-head"><h2 class="modal-title" id="' + titleId + '">' + esc(opts.title || '') + '</h2>' +
        '<button type="button" class="btn-icon modal-x" aria-label="Close" ' + (opts.escTo ? 'data-go="' + esc(opts.escTo) + '"' : 'data-modal-close') + '>' + icon('x') + '</button></div>' +
        '<div class="modal-body"></div>' +
        '<div class="modal-actions"></div>' +
      '</div>'
    );
    var body = dialog.querySelector('.modal-body');
    if (typeof opts.body === 'string') body.innerHTML = opts.body;
    else if (opts.body) body.appendChild(opts.body);
    var actions = dialog.querySelector('.modal-actions');
    (opts.actions || []).forEach(function (a) {
      var cls = 'btn' + (a.primary ? ' btn-primary' : '') + (a.destructive ? ' btn-destructive' : '');
      var attrs = '';
      if (a.go) attrs += ' data-go="' + esc(a.go) + '"';
      if (a.toast) attrs += ' data-toast="' + esc(a.toast) + '"';
      if (!a.go && !a.toast) attrs += ' data-modal-close';
      if (a.disabled) attrs += ' disabled';
      actions.insertAdjacentHTML('beforeend', '<button type="button" class="' + cls + '"' + attrs + '>' + esc(a.label) + '</button>');
    });
    if (!actions.children.length) actions.remove();
    scrim.appendChild(dialog);
    root.appendChild(scrim);
    modal = { scrim: scrim, dialog: dialog, escTo: opts.escTo || null };
    var first = dialog.querySelector('input, select, textarea, button:not([disabled]):not(.modal-x)') || dialog.querySelector('button');
    if (first) first.focus({ preventScroll: true });
    return dialog;
  }

  function closeModal() {
    if (!modal) return;
    modal.scrim.remove();
    modal = null;
  }

  function trapFocus(e) {
    if (!modal || e.key !== 'Tab') return;
    var items = Array.prototype.slice.call(
      modal.dialog.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])')
    );
    if (!items.length) return;
    var first = items[0];
    var last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  function toast(text) {
    var region = document.getElementById('toast-region');
    if (!region) return;
    var node = el('<div class="toast" role="status">' + icon('check') + '<span>' + esc(text) + '</span></div>');
    region.appendChild(node);
    while (region.children.length > 3) region.firstElementChild.remove();
    setTimeout(function () {
      node.remove();
    }, 5000);
  }

  // ─── Dashboard frame (mirrors frame/LeftColumn, Stage/PaneBar, chat/) ──
  // frameRender(root, { stage, active, paneTabs })
  //   stage     'conversation' | 'home' | 'settings' | 'browser'
  //   active    the left-column item to highlight: 'conversation' (default for
  //             conversation and browser), 'home', 'settings'
  //   paneTabs  extra Stage pane tabs after the conversation tab, each
  //             { label, icon, go, active, badge }. On the browser stage the
  //             default is one "Browser" tab; scenes/pane.js passes one tab per
  //             browser tab under tabs=stage.
  // Returns { frame, leftColumn, paneBar, body, conversation, header,
  //   timeline, composer, attachments }. On the browser stage `body` is the
  //   browser slot beside the conversation; on home and settings it is the
  //   whole Stage body; on conversation it is the conversation pane.
  function frameRender(root, opts) {
    opts = opts || {};
    var stage = opts.stage || 'conversation';
    var active = opts.active || (stage === 'home' ? 'home' : stage === 'settings' ? 'settings' : 'conversation');
    var fx = fixtures();
    var conv = (fx.conversations || [])[0] || { title: 'Conversation' };
    var frame = el('<div class="frame" data-stage="' + stage + '"></div>');
    frame.appendChild(el(leftColumnHtml(fx, active)));
    var main = el('<main class="stage" aria-label="Stage"></main>');
    frame.appendChild(main);
    root.appendChild(frame);

    var paneBar = null;
    if (stage !== 'settings') {
      var tabs = [
        { label: 'Home', icon: 'home', go: 'entry.project-home', active: stage === 'home', home: true },
        { label: conv.title, icon: 'message', go: 'entry.conversation', active: stage === 'conversation', live: conv.status === 'running' },
      ];
      var extra = opts.paneTabs;
      if (!extra && stage === 'browser') extra = [{ label: 'Browser', icon: 'globe', go: 'pane.page', active: true }];
      tabs = tabs.concat(extra || []);
      paneBar = el(paneBarHtml(tabs));
      main.appendChild(paneBar);
    }

    var stageBody = el('<div class="stage-body"></div>');
    main.appendChild(stageBody);

    var out = { frame: frame, leftColumn: frame.querySelector('.lc'), paneBar: paneBar, body: stageBody, conversation: null, header: null, timeline: null, composer: null, attachments: null };

    if (stage === 'conversation' || stage === 'browser') {
      var convEl = el(conversationHtml(fx, conv));
      if (stage === 'browser') {
        var split = el('<div class="stage-split"></div>');
        split.appendChild(convEl);
        split.appendChild(el('<div class="stage-split-divider" aria-hidden="true"></div>'));
        var slot = el('<section class="stage-split-browser" aria-label="Browser pane"></section>');
        split.appendChild(slot);
        stageBody.appendChild(split);
        out.body = slot;
      } else {
        stageBody.appendChild(convEl);
        out.body = convEl;
      }
      out.conversation = convEl;
      out.header = convEl.querySelector('.conv-header');
      out.timeline = convEl.querySelector('.conv-timeline');
      out.composer = convEl.querySelector('.composer');
      out.attachments = convEl.querySelector('.composer-attachments');
    } else if (stage === 'home') {
      stageBody.classList.add('stage-body-home');
    } else if (stage === 'settings') {
      stageBody.classList.add('stage-body-settings');
    }
    return out;
  }

  function leftColumnHtml(fx, active) {
    var issue = fx.issue || {};
    var convs = fx.conversations || [];
    var projects = fx.projects || [];
    var projectRows = projects
      .map(function (p) {
        var selected = p.key === fx.project;
        if (selected) {
          return (
            '<a href="#" class="lc-row list-row' + (active === 'home' ? ' is-active' : '') + '" data-go="entry.project-home">' +
            '<span class="lc-mark" aria-hidden="true">' + esc(p.name.charAt(0).toUpperCase()) + '</span>' +
            '<span class="lc-label">' + esc(p.name) + '</span><span class="lc-trail">' + icon('home', 13) + 'Home</span></a>'
          );
        }
        return (
          '<button type="button" class="lc-row list-row" data-toast="Mockup: switches the left column to ' + esc(p.name) + '">' +
          '<span class="lc-mark" aria-hidden="true">' + esc(p.name.charAt(0).toUpperCase()) + '</span>' +
          '<span class="lc-label">' + esc(p.name) + '</span></button>'
        );
      })
      .join('');
    var convRows = convs
      .map(function (c, i) {
        var dot = c.status === 'running' ? '<span class="dot dot-live" title="Running"></span>' : '<span class="dot dot-idle" title="Idle"></span>';
        var attrs = i === 0 ? 'data-go="entry.conversation"' : 'data-toast="Mockup: opens ' + esc(c.title) + '"';
        var on = i === 0 && active === 'conversation' ? ' is-active' : '';
        return '<a href="#" class="lc-row list-row' + on + '" ' + attrs + '>' + dot + '<span class="lc-label">' + esc(c.title) + '</span>' +
          (c.status === 'running' ? '<span class="lc-trail text-live">running</span>' : '<span class="lc-trail">idle</span>') + '</a>';
      })
      .join('');
    return (
      '<aside class="lc" aria-label="Navigation">' +
        '<div class="lc-top">' +
          '<p class="eyebrow lc-eyebrow">Projects</p>' +
          projectRows +
          '<nav class="lc-nav" aria-label="Primary">' +
            '<button type="button" class="lc-row list-row" data-toast="Mockup: opens the Files dock">' + icon('folder') + '<span class="lc-label">Files</span></button>' +
            '<button type="button" class="lc-row list-row" data-toast="Mockup: opens the Flywheel">' + icon('activity') + '<span class="lc-label">Flywheel</span></button>' +
            '<button type="button" class="lc-row list-row" data-toast="Mockup: opens Order books">' + icon('book') + '<span class="lc-label">Order books</span></button>' +
          '</nav>' +
          '<button type="button" class="btn lc-new" data-toast="Mockup: starts a new conversation">' + icon('plus') + 'New conversation</button>' +
        '</div>' +
        '<div class="lc-lists">' +
          '<section aria-label="Conversations"><h2 class="eyebrow lc-eyebrow">Conversations</h2>' + convRows + '</section>' +
          '<section aria-label="Issues"><h2 class="eyebrow lc-eyebrow">Issues</h2>' +
            '<button type="button" class="lc-row list-row" data-toast="Mockup: opens the ' + esc(issue.id) + ' cockpit"><span class="dot dot-live" title="Work agent running"></span>' +
            '<span class="lc-id mono">' + esc(issue.id) + '</span><span class="lc-label">' + esc(issue.title) + '</span></button>' +
          '</section>' +
          '<section aria-label="Workspaces"><h2 class="eyebrow lc-eyebrow">Workspaces</h2>' +
            '<button type="button" class="lc-row list-row" data-toast="Mockup: opens workspace ' + esc(issue.workspace) + '">' + icon('folder') +
            '<span class="lc-label mono">' + esc(issue.workspace) + '</span></button>' +
          '</section>' +
        '</div>' +
        '<div class="lc-foot">' +
          '<a href="#" class="lc-row list-row' + (active === 'settings' ? ' is-active' : '') + '" data-go="settings.browser">' + icon('settings') + '<span class="lc-label">Settings</span></a>' +
          '<span class="lc-machine mono">' + esc((fx.machine || {}).name || '') + '</span>' +
        '</div>' +
      '</aside>'
    );
  }

  function paneBarHtml(tabs) {
    var items = tabs
      .map(function (t) {
        var cls = 'panetab' + (t.active ? ' is-active' : '') + (t.home ? ' panetab-home' : '');
        var badge = t.badge ? '<span class="panetab-badge" title="' + esc(t.badge) + '">' + icon('bot', 12) + '</span>' : '';
        var live = t.live ? '<span class="dot dot-live" title="Running"></span>' : '';
        var label = t.home ? '<span class="visually-hidden">' + esc(t.label) + '</span>' : '<span class="panetab-label">' + esc(t.label) + '</span>';
        return (
          '<a href="#" role="tab" aria-selected="' + (t.active ? 'true' : 'false') + '" class="' + cls + '" title="' + esc(t.label) + '"' +
          (t.go ? ' data-go="' + esc(t.go) + '"' : '') + '>' +
          '<span class="panetab-icon">' + icon(t.icon || 'globe') + '</span>' + label + live + badge + '</a>'
        );
      })
      .join('');
    return (
      '<div class="panebar-wrap">' +
        '<div class="panebar" role="tablist" aria-label="Workspace panes">' + items + '</div>' +
        '<div class="panebar-tools">' +
          '<a href="#" class="panebar-more" data-go="entry.stage-more" aria-haspopup="menu">More ' + icon('chevron-down', 12) + '</a>' +
        '</div>' +
      '</div>'
    );
  }

  function conversationHtml(fx, conv) {
    var issue = fx.issue || {};
    var browserTarget = Mock.state.engine === 'missing' ? 'pane.engine-missing' : 'pane.newtab';
    return (
      '<section class="conv" aria-label="Conversation">' +
        '<header class="conv-header">' +
          '<div class="conv-header-primary">' +
            '<span class="dot dot-live" title="Working"></span>' +
            '<h1 class="conv-title">' + esc(conv.title) + '</h1>' +
            '<div class="conv-header-actions">' +
              '<a href="#" class="hdr-btn" data-go="' + browserTarget + '" data-action="open-browser" title="Open this conversation\'s browser beside it">' + icon('globe') + '<span>Browser</span></a>' +
              '<a href="#" class="hdr-btn" data-go="entry.palette" title="Search and commands">' + icon('search') + '<span>Search</span>' + keycap('palette') + '</a>' +
              '<button type="button" class="hdr-btn hdr-btn-icon" aria-label="More conversation actions" data-toast="Mockup: conversation menu">' + icon('more') + '</button>' +
            '</div>' +
          '</div>' +
          '<div class="conv-meta dot-metadata">' +
            '<span>' + esc(issue.id) + '</span><span class="sep">·</span><span>' + esc(issue.workspace) + '</span><span class="sep">·</span><span>' + esc(conv.model) + '</span><span class="sep">·</span><span class="text-live">working</span>' +
          '</div>' +
        '</header>' +
        '<div class="conv-timeline">' +
          '<div class="turn turn-user"><p>The Checkout button on /orders is jammed against the cart summary and sticks out 12px to the left. Line it up with the summary card and keep the mobile layout as it is.</p></div>' +
          '<div class="turn turn-agent">' +
            '<p>I\'ll start with the orders page layout. The button has a −12px left margin and no top margin, so it overlaps the card\'s edge.</p>' +
            '<div class="tool-row"><span class="tool-name mono">Read</span><span class="mono muted">src/pages/OrdersPage.tsx</span></div>' +
            '<div class="tool-row"><span class="tool-name mono">Read</span><span class="mono muted">src/components/CartSummary.css</span></div>' +
            '<div class="tool-row"><span class="tool-name mono">Edit</span><span class="mono muted">src/pages/OrdersPage.css</span><span class="tool-diff mono">+1 −1</span></div>' +
            '<p class="turn-working text-live">Working · 2 min</p>' +
          '</div>' +
        '</div>' +
        '<div class="composer">' +
          '<div class="composer-attachments"></div>' +
          '<div class="composer-input" role="textbox" aria-label="Message" aria-placeholder="Message ' + esc(conv.title) + '…"><span class="composer-placeholder">Message ' + esc(conv.title) + '…</span></div>' +
          '<div class="composer-footer">' +
            '<button type="button" class="btn-icon" aria-label="Attach files" data-toast="Mockup: attach files">' + icon('paperclip') + '</button>' +
            '<span class="composer-model mono">' + esc(conv.model) + '</span>' +
            '<button type="button" class="btn btn-primary composer-send" data-toast="Mockup: sends the message">' + icon('send', 13) + 'Send</button>' +
          '</div>' +
        '</div>' +
      '</section>'
    );
  }

  // ─── Fallback renderers until page.js and scenes/pane.js land ─────────
  var fallbackPane = {
    fallback: true,
    render: function (root, opts) {
      var node = el('<div class="part-pending" data-pending-part="pane">Browser pane chrome pending (scene-pane) · tab ' + esc((opts && opts.tab) || 'orders') + '</div>');
      root.appendChild(node);
      return { pane: node, page: node, overlay: node };
    },
  };
  var fallbackPage = {
    fallback: true,
    render: function (root, pageId) {
      root.insertAdjacentHTML('beforeend', '<div class="part-pending" data-pending-part="page">Sample page pending (sample-page): ' + esc(pageId) + '</div>');
    },
  };

  // ─── Events ───────────────────────────────────────────────────────────
  function onClick(e) {
    var t = e.target.closest('[data-go], [data-jump], [data-toast], [data-control], [data-modal-close]');
    if (!t || t.disabled || t.getAttribute('aria-disabled') === 'true') return;
    if (t.hasAttribute('data-control')) {
      e.preventDefault();
      setControl(t.getAttribute('data-control'), t.getAttribute('data-value'));
      return;
    }
    var text = t.getAttribute('data-toast');
    if (t.hasAttribute('data-jump')) {
      e.preventDefault();
      jump(t.getAttribute('data-jump'));
      return;
    }
    if (t.hasAttribute('data-go')) {
      e.preventDefault();
      go(t.getAttribute('data-go'), text ? { toast: text } : null);
      return;
    }
    if (t.hasAttribute('data-modal-close')) {
      e.preventDefault();
      closeModal();
    }
    if (text) {
      e.preventDefault();
      toast(text);
    }
  }

  function onKey(e) {
    if (e.key === 'Tab') {
      trapFocus(e);
      return;
    }
    if (e.key !== 'Escape') return;
    var jumpList = document.getElementById('mock-jump');
    if (jumpList && jumpList.open) {
      jumpList.open = false;
      return;
    }
    e.preventDefault();
    if (modal) {
      if (modal.escTo) go(modal.escTo);
      else closeModal();
      return;
    }
    var entry = registry[Mock.state.s];
    var target = entry && entry.def.escTo;
    if (typeof target === 'function') target = target(makeCtx(Mock.state.s, false));
    if (target) go(target);
    else if (Mock.state.s !== START) back();
  }

  // ─── Public API ───────────────────────────────────────────────────────
  var Mock = {
    STATE_CATALOG: STATE_CATALOG,
    catalog: catalogById,
    state: readHash(),
    registerScene: function (sceneId, states) {
      Object.keys(states || {}).forEach(function (id) {
        var row = catalogById[id];
        if (!row) {
          console.error('Mock.registerScene(' + sceneId + '): unknown state id "' + id + '"');
          return;
        }
        if (row.scene !== sceneId) {
          console.error('Mock.registerScene(' + sceneId + '): "' + id + '" belongs to scene ' + row.scene);
          return;
        }
        registry[id] = { scene: sceneId, def: states[id] };
      });
      if (started) render();
    },
    isRegistered: function (id) {
      return Boolean(registry[id]);
    },
    go: go,
    back: back,
    fixtures: fixtures,
    renderState: renderState,
    frame: { render: frameRender },
    pane: fallbackPane,
    page: fallbackPage,
    openModal: openModal,
    closeModal: closeModal,
    toast: toast,
    ui: { esc: esc, icon: icon, keys: keys, keycap: keycap, style: style, el: el },
    start: function () {
      if (started) return;
      started = true;
      document.addEventListener('click', onClick);
      document.addEventListener('keydown', onKey);
      window.addEventListener('hashchange', onHashChange);
      buildJumpList();
      render();
    },
  };

  function buildJumpList() {
    var list = document.getElementById('mock-jump-list');
    if (!list) return;
    var groups = {};
    var order = [];
    STATE_CATALOG.forEach(function (row, i) {
      var g = row.id.split('.')[0];
      if (!groups[g]) {
        groups[g] = [];
        order.push(g);
      }
      groups[g].push({ row: row, n: i + 1 });
    });
    list.innerHTML = order
      .map(function (g) {
        return (
          '<li class="mock-jump-group"><p class="eyebrow">' + esc(g) + '</p><ul>' +
          groups[g]
            .map(function (item) {
              return (
                '<li><a href="#" data-jump="' + item.row.id + '"><span class="mono">' + item.row.id + '</span>' +
                '<span class="mock-jump-title">' + esc(item.row.title) + (item.row.variant ? ' · ' + esc(item.row.variant) : '') + '</span></a></li>'
              );
            })
            .join('') +
          '</ul></li>'
        );
      })
      .join('');
  }

  window.Mock = Mock;
})();
