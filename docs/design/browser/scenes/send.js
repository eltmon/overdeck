// Delivery (PRD §6 rows 30–32, §5 D-12): the one Send-to popover over the
// notes tray, the composer with a note chip and screenshot, and the sent turn
// in the conversation. Chips follow the composer attachment card structure of
// chat/citations/CitationChips.tsx and chat/ComposerAttachmentStrip.tsx.
(function () {
  'use strict';

  var ui = Mock.ui;
  var esc = ui.esc;
  var icon = ui.icon;

  var CSS = [
    /* Send-to popover (floating) */
    '.send-pop { position: absolute; z-index: 12; width: 320px; padding: 6px; }',
    '.send-pop-title { padding: 6px 8px 2px; font-size: 13px; font-weight: 600; }',
    '.send-pop-sub { padding: 0 8px 6px; font-size: 11.5px; color: var(--muted-foreground); }',
    '.send-row { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 34px; padding: 5px 8px; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--foreground); font-size: 12.5px; text-align: left; text-decoration: none; cursor: pointer; }',
    '.send-row:hover, .send-row.is-active { background: var(--accent); }',
    '.send-row .icon { color: var(--muted-foreground); }',
    '.send-row-label { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.send-row-state { font-size: 11.5px; color: var(--muted-foreground); }',
    '.send-pop-foot { margin-top: 4px; padding: 8px 8px 4px; border-top: 1px solid var(--border); font-size: 12px; }',

    /* Composer chip and thumbnail (composerImageCard) */
    '.note-card { position: relative; display: flex; align-items: center; gap: 8px; max-width: 320px; padding: 4px 8px; border: 1px solid var(--border); border-radius: 8px; background: var(--card); font-size: 12px; text-align: left; color: var(--foreground); cursor: pointer; }',
    '.note-card:hover { background: color-mix(in srgb, var(--muted) 60%, var(--card)); }',
    '.note-card[aria-expanded="true"] { border-color: var(--ring); }',
    '.note-card-icon { display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; border-radius: 4px; background: color-mix(in srgb, var(--ring) 10%, transparent); color: var(--ring); }',
    '.note-card-meta { display: flex; flex-direction: column; min-width: 0; line-height: 1.3; }',
    '.note-card-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }',
    '.note-card-sub { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--font-mono); font-size: 11px; color: var(--muted-foreground); }',
    '.shot-thumb { position: relative; display: inline-block; flex: 0 0 auto; width: 56px; height: 36px; border: 1px solid var(--border); border-radius: 4px; overflow: hidden; background: var(--site-bg); }',
    '.shot-thumb::before { content: ""; position: absolute; left: 0; right: 0; top: 0; height: 7px; background: var(--site-nav-bg); }',
    '.shot-thumb::after { content: ""; position: absolute; right: 6px; top: 17px; width: 14px; height: 6px; border-radius: 1px; background: var(--site-brand); }',
    '.shot-card { display: flex; align-items: center; gap: 8px; padding: 4px 8px; border: 1px solid var(--border); border-radius: 8px; background: var(--card); font-size: 12px; }',
    '.envelope-pop { position: absolute; z-index: 12; width: 460px; max-height: 420px; overflow: auto; padding: 10px; }',
    '.envelope-pop .code { font-size: 11.5px; line-height: 1.5; }',
    '.envelope-head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; font-size: 12.5px; font-weight: 500; }',
    '.envelope-head .btn-icon { margin-left: auto; }',

    /* Sent turn */
    '.notes-turn { align-self: flex-end; display: flex; flex-direction: column; gap: 8px; max-width: 560px; padding: 10px 12px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--secondary); }',
    '.notes-turn details > summary { display: flex; align-items: center; gap: 8px; cursor: pointer; list-style: none; font-weight: 500; }',
    '.notes-turn details > summary::-webkit-details-marker { display: none; }',
    '.notes-turn details > summary .icon { color: var(--muted-foreground); }',
    '.notes-turn details[open] > summary { margin-bottom: 8px; }',
    '.notes-turn-foot { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--muted-foreground); }',
  ].join('\n');

  function fx() {
    return Mock.fixtures();
  }

  function pageUrl() {
    return fx().tabs[0].url;
  }

  function chipLabel() {
    return fx().notes.length + ' notes · ' + pageUrl().replace(/^https?:\/\//, '');
  }

  // The text an agent receives (PRD §6 row 31): page, then each note.
  function envelope() {
    var lines = ['Page: ' + pageUrl(), 'Profile: Default · viewport 826 × 785', ''];
    fx().notes.forEach(function (n) {
      lines.push(n.n + '. ' + n.intent + ' · ' + n.priority);
      lines.push('   ' + n.comment);
      lines.push('   targets: ' + n.targets.join(', '));
      lines.push('   selector: ' + n.selector);
      lines.push('   source: ' + n.source);
      lines.push('');
    });
    lines.push('screenshot: attached');
    return lines.join('\n');
  }

  // ─── 30 send.popover ──────────────────────────────────────────────────
  function renderPopover(root) {
    ui.style('send', CSS);
    Mock.renderState('design.tray', root);
    var f = fx();
    var overlay = root.querySelector('.browser-overlay');
    var anchor = root.querySelector('[data-send-all]');
    var convs = f.conversations;
    var rows =
      '<p class="eyebrow" style="padding:6px 8px 2px">Conversations</p>' +
      convs
        .map(function (c, i) {
          var live = c.status === 'running';
          var attrs = i === 0 ? ' data-go="send.sent"' : ' data-toast="Mockup: sends the notes to ' + esc(c.title) + '"';
          return (
            '<a href="#" class="send-row' + (i === 0 ? ' is-active' : '') + '"' + attrs + '>' +
              '<span class="dot ' + (live ? 'dot-live' : 'dot-idle') + '" title="' + (live ? 'Running' : 'Idle') + '"></span>' +
              '<span class="send-row-label">' + esc(c.title) + '</span>' +
              '<span class="send-row-state' + (live ? ' text-live' : '') + '">' + (live ? 'running' : 'idle') + '</span></a>'
          );
        })
        .join('') +
      '<p class="eyebrow" style="padding:8px 8px 2px">Issue agents</p>' +
      '<a href="#" class="send-row" data-toast="Mockup: sends the notes to ' + esc(f.issue.agent.label) + '">' +
        '<span class="dot dot-live" title="Running"></span><span class="send-row-label mono">' + esc(f.issue.agent.label) + '</span><span class="send-row-state text-live">running</span></a>' +
      '<div class="menu-sep"></div>' +
      '<a href="#" class="send-row" data-toast="Mockup: starts a new conversation with the notes">' + icon('plus', 13) + '<span class="send-row-label">New conversation</span></a>';
    var pop = ui.el(
      '<div class="popover send-pop" role="dialog" aria-label="Send notes">' +
        '<p class="send-pop-title">Send ' + f.notes.length + ' notes to</p>' +
        '<p class="send-pop-sub">Agents working on <span class="mono">' + esc(f.ownerScope) + '</span></p>' +
        rows +
        '<div class="send-pop-foot"><a href="#" data-go="send.composer-chip">Attach to the composer instead</a></div>' +
      '</div>'
    );
    overlay.appendChild(pop);
    if (anchor) {
      var o = overlay.getBoundingClientRect();
      var a = anchor.getBoundingClientRect();
      pop.style.left = Math.round(Math.max(8, Math.min(a.right - o.left - pop.offsetWidth, o.width - pop.offsetWidth - 8))) + 'px';
      pop.style.top = Math.round(Math.max(8, a.top - o.top - pop.offsetHeight - 8)) + 'px';
    }
  }

  // ─── 31 send.composer-chip ────────────────────────────────────────────
  function renderComposerChip(root) {
    ui.style('send', CSS);
    var frame = Mock.frame.render(root, { stage: 'conversation', paneTabs: [{ label: 'Browser', icon: 'globe', go: 'pane.page' }] });
    frame.attachments.innerHTML =
      '<button type="button" class="note-card" data-envelope-toggle aria-expanded="false" title="Preview what the agent receives">' +
        '<span class="note-card-icon">' + icon('note', 15) + '</span>' +
        '<span class="note-card-meta"><span class="note-card-name">' + esc(chipLabel()) + '</span><span class="note-card-sub">Design Mode notes · click to preview</span></span>' +
      '</button>' +
      '<div class="shot-card"><span class="shot-thumb" role="img" aria-label="Screenshot of the orders page"></span>' +
        '<span class="note-card-meta"><span class="note-card-name">orders.png</span><span class="note-card-sub">826 × 785</span></span>' +
        '<button type="button" class="btn-icon" aria-label="Remove the screenshot" data-toast="Mockup: removes the screenshot">' + icon('x', 12) + '</button></div>';
    var input = frame.composer.querySelector('.composer-input');
    input.innerHTML = '<span>Apply these notes, then reload the Orders tab so I can check it.</span>';
    frame.composer.insertAdjacentHTML('beforebegin', '<p class="muted" style="margin:0 16px 6px;font-size:12px">The notes are attached; nothing is sent until you press Send. <a href="#" data-go="pane.page">Back to the browser</a></p>');
  }

  // Chip click: show the envelope preview (a popover, not a state).
  document.addEventListener('click', function (e) {
    if (e.target.closest('.envelope-pop') && !e.target.closest('[data-envelope-close]')) return;
    var chip = e.target.closest('[data-envelope-toggle]');
    var open = document.querySelector('.envelope-pop');
    if (open) {
      open.remove();
      var shown = document.querySelector('[data-envelope-toggle]');
      if (shown) shown.setAttribute('aria-expanded', 'false');
      if (chip) return;
    }
    if (!chip) return;
    chip.setAttribute('aria-expanded', 'true');
    var pop = ui.el(
      '<div class="popover envelope-pop" role="dialog" aria-label="What the agent receives">' +
        '<div class="envelope-head">' + icon('note', 14) + 'What the agent receives' +
          '<button type="button" class="btn-icon" aria-label="Close" data-envelope-close>' + icon('x', 12) + '</button></div>' +
        '<pre class="code">' + esc(envelope()) + '</pre>' +
      '</div>'
    );
    var composer = chip.closest('.composer');
    composer.style.position = 'relative';
    composer.appendChild(pop);
    pop.style.left = '8px';
    pop.style.bottom = 'calc(100% + 8px)';
  });

  // ─── 32 send.sent ─────────────────────────────────────────────────────
  function renderSent(root) {
    ui.style('send', CSS);
    var f = fx();
    var frame = Mock.frame.render(root, { stage: 'conversation', paneTabs: [{ label: 'Browser', icon: 'globe', go: 'pane.page' }] });
    frame.timeline.insertAdjacentHTML(
      'beforeend',
      '<div class="notes-turn">' +
        '<details><summary>' + icon('note', 14) + f.notes.length + ' notes from the browser<span class="muted mono" style="font-weight:400;font-size:11.5px">' + esc(pageUrl().replace(/^https?:\/\//, '')) + '</span>' + icon('chevron-down', 12) + '</summary>' +
          '<pre class="code">' + esc(envelope()) + '</pre></details>' +
        '<div class="notes-turn-foot"><span class="shot-thumb" role="img" aria-label="Screenshot of the orders page"></span>orders.png · 826 × 785' +
          '<a href="#" data-go="pane.page" style="margin-left:auto">Open the browser</a></div>' +
      '</div>' +
      '<div class="turn turn-agent"><p class="turn-working text-live">Working · reading 3 notes</p></div>'
    );
    Mock.toast('Sent to ' + f.conversations[0].title);
  }

  Mock.registerScene('send', {
    'send.popover': { render: renderPopover, escTo: 'design.tray' },
    'send.composer-chip': { render: renderComposerChip, escTo: 'pane.page' },
    'send.sent': { render: renderSent, escTo: 'pane.page' },
  });
})();
