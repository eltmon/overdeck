/* Home redesign mockups: icon sprite, app shell, the Home composer, mock interactions.
   Mockup-only code. Nothing here talks to a server. */
(function () {
  const params = new URLSearchParams(location.search);
  if (params.get('theme') === 'dark') document.documentElement.classList.add('dark');

  /* ── Icons (lucide paths) ─────────────────────────────── */
  const P = {
    plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
    chev: '<path d="m6 9 6 6 6-6"/>',
    mic: '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/>',
    send: '<path d="m3 3 3 9-3 9 19-9Z"/><path d="M6 12h16"/>',
    folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>',
    talk: '<path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4c0-1.1.9-2 2-2h8a2 2 0 0 1 2 2z"/><path d="M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    warn: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
    x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
    help: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
    arrow: '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
    merge: '<circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 0 0 9 9"/>',
    pause: '<rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
    moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
    enter: '<polyline points="9 10 4 15 9 20"/><path d="M20 4v7a4 4 0 0 1-4 4H4"/>',
    book: '<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>',
    activity: '<path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/>',
    more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
    folderPlus: '<path d="M12 10v6"/><path d="M9 13h6"/><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    menu: '<path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h16"/>',
    gear: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
    globe: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
    copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  };
  window.icon = (name, cls = '') => `<svg class="i ${cls}" viewBox="0 0 24 24" aria-hidden="true">${P[name]}</svg>`;
  const claudeMark = '<svg class="claude-mark" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><path d="M12 2.5l1.3 6.2 4.9-4-3.1 5.5 6.4-.6-5.9 2.4 5.9 2.4-6.4-.6 3.1 5.5-4.9-4L12 21.5l-1.3-6.2-4.9 4 3.1-5.5-6.4.6 5.9-2.4-5.9-2.4 6.4.6-3.1-5.5 4.9 4z"/></svg>';
  const ringMark = '<svg width="20" height="20" viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="11" fill="none" stroke="currentColor" stroke-width="3"/><circle cx="16" cy="16" r="4" fill="currentColor"/><circle cx="24.5" cy="9" r="3.2" fill="currentColor"/></svg>';

  /* ── Shared data ───────────────────────────────────────── */
  const PROJECTS = [
    ['overdeck', 3], ['mind-your-now', 23], ['botland', 1], ['myn-cli', 1], ['tindra', 1], ['okf', 0], ['krux', 0],
    ['auricle', 0], ['botstogether', 0], ['DFAI', 0], ['eltmon-video', 0], ['lexerra', 0], ['orca', 0], ['tally', 0],
  ];
  window.MOCK = { PROJECTS };

  /* ── Shell ─────────────────────────────────────────────── */
  function shell(mode, fresh) {
    const needs = fresh ? '' : `<a class="tb-btn needs" href="#needs"><span class="dot needs"></span><span class="long">Needs you ·</span> 5</a>`;
    const agents = fresh ? '' : `<button class="tb-btn"><span class="dot live"></span>9 <span class="long">agents working</span>${icon('chev', 'i-12')}</button>`;
    return `
    <header class="topbar">
      <button class="icon-btn menu-toggle" aria-label="Open navigation">${icon('menu')}</button>
      <div class="brand">${ringMark}<span>Overdeck</span></div>
      <span class="crumb">Home</span>
      <div class="search">${icon('search', 'i-14')}<span>Search issues, conversations, commands…</span><span class="keycap">Ctrl K</span></div>
      <div class="topbar-right">${agents}${needs}
        <button class="icon-btn" data-theme-toggle aria-label="Switch light or dark">${icon(document.documentElement.classList.contains('dark') ? 'sun' : 'moon')}</button>
      </div>
    </header>
    <nav class="sidebar" aria-label="Main">
      <div class="side-project"><span class="sq">–</span>Choose a project<span style="margin-left:auto" class="muted">${icon('chev', 'i-14')}</span></div>
      <a class="side-item active" href="#">${house()}Home</a>
      <a class="side-item" href="#">${icon('activity')}Flywheel<span class="tail">running</span></a>
      <a class="side-item" href="#">${icon('book')}Order books</a>
      <a class="side-item" href="#">${icon('more')}More<span class="tail">${icon('chev', 'i-12')}</span></a>
      <div class="side-new"><b>${icon('plus', 'i-14')}New conversation <span class="keycap" style="margin-left:auto">N</span></b><small>Fable 5 · High</small></div>
      <div class="side-foot">${icon('gear', 'i-14')}<span class="mono">v0.94.0</span><span style="margin-left:auto">${icon('help', 'i-14')}</span></div>
    </nav>`;
  }
  function house() { return '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>'; }

  /* ── Composer ──────────────────────────────────────────── */
  function composer(mode, opts = {}) {
    const project = opts.project === undefined ? 'overdeck' : opts.project;
    const projectBtn = project
      ? `<span class="in">In</span><span class="lbl">${project}</span>`
      : `<span class="lbl">Not in a project</span>`;
    const placeholder = project ? 'Ask anything, or describe what to build. @ files, / commands' : 'Ask anything, or describe what to build. / commands';
    const talk = mode === 'simple'
      ? `<button class="linkish" data-route="talk">${icon('talk', 'i-12')} Not sure yet? Talk it through first</button>` : '';
    const keys = mode === 'advanced'
      ? `<span class="route"><span class="keycap">⌃↵</span> terminal</span><span class="route"><span class="keycap">⌘⇧↵</span> Codex</span>` : '';
    return `
    <div class="composer-wrap" id="home-composer">
      <div class="composer">
        <label class="sr-only" for="composer-input">Message</label>
        <textarea id="composer-input" rows="1" placeholder="${placeholder}">${opts.text || ''}</textarea>
        <div class="composer-bar">
          <button class="cbtn square" title="Attach files" aria-label="Attach files">${icon('plus')}</button>
          <button class="cbtn project" data-menu="project" aria-haspopup="menu" aria-expanded="false" title="Where the work runs">${icon('folder', 'i-14')}${projectBtn}${icon('chev', 'i-12 chev')}</button>
          <button class="cbtn model" data-menu="model" aria-haspopup="menu" aria-expanded="false">${claudeMark}<span class="lbl">Claude Fable 5 (1M context)</span><span class="warn" title="Costs more per message than most models">${icon('warn', 'i-12')}</span>${icon('chev', 'i-12 chev')}</button>
          <button class="cbtn" data-menu="effort" aria-haspopup="menu" aria-expanded="false">Thinking: high${icon('chev', 'i-12 chev')}</button>
          <span class="spacer"></span>
          <button class="cbtn" style="width:30px;padding:0;justify-content:center" title="Voice input (Ctrl+Shift+M)" aria-label="Voice input">${icon('mic')}</button>
          <div class="send"><button class="go" title="Start a conversation (Enter)" aria-label="Start a conversation">${icon('send', 'i-14')}</button><button class="more" data-menu="route" aria-haspopup="menu" aria-expanded="false" aria-label="Other ways to send">${icon('chev', 'i-12')}</button></div>
        </div>
      </div>
      <div class="composer-hint">
        <span class="route" data-hint>${icon('enter', 'i-12')} <span data-hint-text>starts a conversation ${project ? `in <b>${project}</b>` : 'in your home folder'}</span></span>
        ${keys}
        <span class="right">${talk}</span>
      </div>
      ${projectMenu(mode, project)}
      ${modelMenu()}
      ${effortMenu()}
      ${routeMenu(mode, project)}
    </div>`;
  }

  function projectMenu(mode, current) {
    const items = PROJECTS.slice(0, 8).map(([name, n]) =>
      `<button class="mi" data-pick-project="${name}">${icon('folder', 'i-14')}${name}${name === current ? `<span class="check">${icon('check', 'i-14')}</span>` : n ? `<span class="tail">${n} active</span>` : ''}</button>`).join('');
    return `<div class="menu" data-for="project" role="menu" aria-label="Choose a project" style="left:36px;top:calc(100% - 30px);width:300px">
      <div class="menu-search">${icon('search', 'i-14')}<input placeholder="Find a project…" aria-label="Find a project"><span class="keycap">${PROJECTS.length}</span></div>
      <div class="menu-label">Recent</div>
      ${items}
      <button class="mi dim">${icon('more', 'i-14')}Show all ${PROJECTS.length} projects</button>
      <hr>
      <button class="mi" data-pick-project="">${house()}<span>${mode === 'simple' ? 'Not in a project' : 'No project (home folder)'}<span class="sub">Good for questions that don't touch code</span></span>${current ? '' : `<span class="check">${icon('check', 'i-14')}</span>`}</button>
      <button class="mi" data-toast="Opens the Add-project dialog over Home">${icon('folderPlus', 'i-14')}Add a project…</button>
    </div>`;
  }
  function modelMenu() {
    const row = (name, sub, on, warn) => `<button class="mi">${claudeMark}<span>${name}<span class="sub">${sub}</span></span>${warn ? `<span class="warn" style="color:var(--state-needs-you)">${icon('warn', 'i-12')}</span>` : ''}${on ? `<span class="check">${icon('check', 'i-14')}</span>` : ''}</button>`;
    return `<div class="menu" data-for="model" role="menu" style="left:150px;top:calc(100% - 30px);width:300px">
      <div class="menu-label">Claude Code</div>
      ${row('Claude Fable 5 (1M context)', 'Costs more per message than most models', true, true)}
      ${row('Claude Opus 5.5', 'Strong all-rounder', false)}
      ${row('Claude Sonnet 5.5', 'Fast, lower cost', false)}
      <hr><div class="menu-label">Other agents</div>
      <button class="mi">${icon('terminal', 'i-14')}<span>GPT-5.5 via Codex<span class="sub">Runs in the Codex harness</span></span></button>
      <button class="mi dim">${icon('more', 'i-14')}All models…</button>
    </div>`;
  }
  function effortMenu() {
    return `<div class="menu" data-for="effort" role="menu" style="left:370px;top:calc(100% - 30px);min-width:200px">
      ${['low', 'medium', 'high', 'xhigh', 'max'].map((l) => `<button class="mi">Thinking: ${l}${l === 'high' ? `<span class="check">${icon('check', 'i-14')}</span>` : ''}</button>`).join('')}
    </div>`;
  }
  function routeMenu(mode, project) {
    const where = project ? `in ${project}` : 'in your home folder';
    return `<div class="menu" data-for="route" role="menu" style="right:0;top:calc(100% - 30px);width:330px">
      <div class="menu-label">When you send</div>
      <button class="mi hl">${icon('talk', 'i-14')}<span>Start a conversation<span class="sub">Claude Fable 5 answers ${where}</span></span><span class="tail keycap">↵</span></button>
      ${mode === 'simple' ? `<button class="mi">${icon('talk', 'i-14')}<span>Talk it through first<span class="sub">Discuss the idea. It files an issue only when you say so.</span></span></button>` : ''}
      <button class="mi">${icon('terminal', 'i-14')}<span>Run in a terminal<span class="sub">Runs the text as a command ${where}</span></span><span class="tail keycap">⌃↵</span></button>
      <button class="mi">${icon('terminal', 'i-14')}<span>Ask Codex<span class="sub">Starts a Codex conversation instead</span></span><span class="tail keycap">⌘⇧↵</span></button>
    </div>`;
  }

  /* ── Mount ─────────────────────────────────────────────── */
  window.mountHome = function ({ mode, file, states = ['busy', 'fresh', 'composer', 'typed'] }) {
    const state = (location.hash || '#busy').slice(1);
    document.body.dataset.state = states.includes(state) ? state : states[0];
    const fresh = document.body.dataset.state === 'fresh';
    document.body.insertAdjacentHTML('afterbegin', shell(mode, fresh));
    document.querySelectorAll('i[data-icon]').forEach((el) => { el.outerHTML = icon(el.dataset.icon, el.dataset.cls || 'i-14'); });
    document.querySelectorAll('[data-composer]').forEach((slot) => {
      const st = document.body.dataset.state;
      slot.outerHTML = composer(mode, {
        project: fresh ? null : 'overdeck',
        text: st === 'typed' ? "Add a 'Copy link' button to the issue header, next to the PR badge" : '',
      });
    });

    // Mode toggle links keep state + theme
    document.querySelectorAll('[data-mode-link]').forEach((a) => {
      a.href = `${a.dataset.modeLink}.html${location.search}${location.hash}`;
    });

    // Mock state bar
    const labels = { busy: 'Busy day', fresh: 'Fresh install', composer: 'Picking a project', typed: 'Typing' };
    const bar = document.createElement('div');
    bar.className = 'mock-bar';
    bar.innerHTML = states.map((s) => `<a href="#${s}" class="${s === document.body.dataset.state ? 'on' : ''}">${labels[s] || s}</a>`).join('')
      + `<span class="sep"></span><a href="index.html">All mockups</a>`;
    document.body.appendChild(bar);
    window.addEventListener('hashchange', () => { if (states.includes(location.hash.slice(1))) location.reload(); });

    const toast = document.createElement('div');
    toast.className = 'toast'; toast.setAttribute('role', 'status');
    document.body.appendChild(toast);
    let tt;
    window.mockToast = (msg) => { toast.textContent = msg; toast.classList.add('show'); clearTimeout(tt); tt = setTimeout(() => toast.classList.remove('show'), 2200); };

    wire();
    const st = document.body.dataset.state;
    if (fresh) {
      const ht = document.querySelector('[data-hint-text]');
      if (ht) ht.innerHTML = 'starts a conversation in your home folder, once Claude is signed in (step 1 below)';
    }
    const ta = document.getElementById('composer-input');
    if (st === 'composer') { ta && ta.focus({ preventScroll: true }); openMenu('project'); }
    if (st === 'typed') { ta && ta.focus({ preventScroll: true }); ta && ta.setSelectionRange(ta.value.length, ta.value.length); syncTyped(); openMenu('route'); }
    autosize();
  };

  function openMenu(name) {
    document.querySelectorAll('.menu').forEach((m) => m.classList.toggle('open', m.dataset.for === name && !m.classList.contains('open')));
    document.querySelectorAll('[data-menu]').forEach((b) => b.setAttribute('aria-expanded', String(b.dataset.menu === name && document.querySelector(`.menu[data-for="${name}"]`).classList.contains('open'))));
  }
  function closeMenus() { document.querySelectorAll('.menu.open').forEach((m) => m.classList.remove('open')); document.querySelectorAll('[data-menu]').forEach((b) => b.setAttribute('aria-expanded', 'false')); }
  function autosize() {
    const ta = document.getElementById('composer-input');
    if (!ta) return;
    ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 200) + 'px';
  }
  function syncTyped() {
    const ta = document.getElementById('composer-input');
    const send = document.querySelector('.send');
    if (!ta || !send) return;
    send.classList.toggle('ready', ta.value.trim().length > 0);
  }

  function wire() {
    document.addEventListener('click', (e) => {
      const m = e.target.closest('[data-menu]');
      if (m) { e.stopPropagation(); openMenu(m.dataset.menu); return; }
      const pick = e.target.closest('[data-pick-project]');
      if (pick) {
        const name = pick.dataset.pickProject;
        const btn = document.querySelector('.cbtn.project');
        btn.innerHTML = `${icon('folder', 'i-14')}${name ? `<span class="in">In</span><span class="lbl">${name}</span>` : '<span class="lbl">Not in a project</span>'}${icon('chev', 'i-12 chev')}`;
        const ht = document.querySelector('[data-hint-text]');
        if (ht) ht.innerHTML = `starts a conversation ${name ? `in <b>${name}</b>` : 'in your home folder'}`;
        const ta = document.getElementById('composer-input');
        ta.placeholder = name ? 'Ask anything, or describe what to build. @ files, / commands' : 'Ask anything, or describe what to build. / commands';
        closeMenus(); ta.focus();
        return;
      }
      const t = e.target.closest('[data-toast]');
      if (t) { mockToast('Mockup: ' + t.dataset.toast); closeMenus(); return; }
      if (e.target.closest('.send .go')) { mockToast('Mockup: would start a conversation and open it'); return; }
      if (e.target.closest('[data-route="talk"]')) { mockToast('Mockup: would start a discuss-first conversation'); return; }
      if (e.target.closest('[data-theme-toggle]')) {
        const p = new URLSearchParams(location.search);
        if (document.documentElement.classList.contains('dark')) p.delete('theme'); else p.set('theme', 'dark');
        location.search = p.toString();
        return;
      }
      const more = e.target.closest('[data-expand]');
      if (more) {
        const open = more.dataset.open !== '1';
        more.dataset.open = open ? '1' : '0';
        document.querySelectorAll(`[data-group="${more.dataset.expand}"]`).forEach((el) => { el.hidden = !open; });
        more.textContent = open ? 'Show fewer' : more.dataset.label;
        return;
      }
      const dead = e.target.closest('a[href="#"]');
      if (dead) { e.preventDefault(); if (!e.target.closest('summary')) mockToast('Mockup: would open ' + (dead.textContent.trim().slice(0, 60) || 'this')); return; }
      const act = e.target.closest('.t-act .btn, .row-actions .btn, .answer .btn, .quiet-strip .linkish, .act .btn, .act .linkish, [data-act]');
      if (act) { mockToast(`Mockup: "${act.textContent.trim()}"`); return; }
      if (!e.target.closest('.menu')) closeMenus();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeMenus();
      const ta = document.getElementById('composer-input');
      if (!ta) return;
      // type-to-focus, like today's Home
      if (document.activeElement === document.body && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) ta.focus();
      if (document.activeElement === ta && e.key === 'Enter') {
        const codex = (e.metaKey || e.ctrlKey) && e.shiftKey;
        if (e.shiftKey && !codex) return; // Shift+Enter: new line
        e.preventDefault();
        if (!ta.value.trim()) return;
        mockToast(codex ? 'Mockup: would ask Codex' : e.ctrlKey ? 'Mockup: would run this in a terminal' : 'Mockup: would start a conversation and open it');
      }
    });
    document.addEventListener('input', (e) => { if (e.target.id === 'composer-input') { autosize(); syncTyped(); } });
  }
})();
