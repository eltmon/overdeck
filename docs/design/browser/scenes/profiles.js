// Profiles (PRD §6 rows 33–34): the omnibox profile chip's menu and the
// new-profile dialog. A tab's profile is fixed when the tab opens, so
// switching profile changes new tabs only.
(function () {
  'use strict';

  var ui = Mock.ui;
  var esc = ui.esc;
  var icon = ui.icon;

  var CSS = [
    '.profile-menu { width: 300px; }',
    '.profile-item-meta { display: flex; flex-direction: column; min-width: 0; line-height: 1.3; }',
    '.profile-item-sub { font-size: 11.5px; color: var(--muted-foreground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.profile-check { display: inline-flex; width: 14px; flex: 0 0 14px; }',
    '.profile-new { width: 380px; padding: 0; }',
    '.profile-new-head { padding: 12px 14px 4px; font-size: 14px; font-weight: 600; }',
    '.profile-new-body { display: flex; flex-direction: column; gap: 12px; padding: 8px 14px 12px; }',
    '.radio-list { display: flex; flex-direction: column; gap: 2px; }',
    '.radio-row { display: flex; align-items: flex-start; gap: 8px; padding: 5px 6px; border-radius: var(--radius-sm); font-size: 12.5px; cursor: pointer; }',
    '.radio-row:hover { background: var(--accent); }',
    '.radio-row input { margin: 3px 0 0; accent-color: var(--foreground); }',
    '.radio-row .muted { font-size: 11.5px; }',
    '.profile-new-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 10px 14px 12px; border-top: 1px solid var(--border); }',
  ].join('\n');

  function fx() {
    return Mock.fixtures();
  }

  function anchorUnderChip(h, node) {
    var chip = h.toolbar.querySelector('.profile-chip');
    chip.setAttribute('aria-expanded', 'true');
    h.toolbar.appendChild(node);
    var bar = h.toolbar.getBoundingClientRect();
    var c = chip.getBoundingClientRect();
    var left = Math.min(c.left - bar.left, bar.width - node.offsetWidth - 6);
    node.style.left = Math.round(Math.max(6, left)) + 'px';
    node.style.top = Math.round(c.bottom - bar.top + 6) + 'px';
  }

  // ─── 33 profiles.menu ─────────────────────────────────────────────────
  function renderMenu(root) {
    ui.style('profiles', CSS);
    var h = Mock.pane.render(root, { tab: 'orders' });
    var f = fx();
    var kinds = { persistent: 'saved on this machine', ephemeral: 'cleared when its last tab closes', imported: '', managed: '' };
    var items = f.profiles
      .map(function (p) {
        var on = p.id === f.activeProfile;
        var sub = p.kind === 'imported' ? p.source : p.kind === 'managed' ? 'managed for workspace ' + p.name : kinds[p.kind];
        var cookies = p.cookies ? ' · ' + p.cookies.toLocaleString('en-US') + ' cookies' : '';
        var attrs = on ? ' data-go="pane.page"' : ' data-go="pane.page" data-toast="New tabs open in ' + esc(p.name) + '; this tab keeps Default"';
        return (
          '<a href="#" class="menu-item" role="menuitemradio" aria-checked="' + on + '" data-profile="' + esc(p.id) + '"' + attrs + '>' +
            '<span class="profile-check">' + (on ? icon('check') : '') + '</span>' +
            '<span class="profile-item-meta"><span>' + esc(p.name) + (p.kind === 'managed' ? ' <span class="badge" style="margin-left:4px">managed</span>' : '') + '</span>' +
            '<span class="profile-item-sub">' + esc(sub + cookies) + '</span></span></a>'
        );
      })
      .join('');
    var menu = ui.el(
      '<div class="menu profile-menu" role="menu" aria-label="Profile">' +
        '<p class="eyebrow menu-label">Profile for new tabs</p>' + items +
        '<div class="menu-sep"></div>' +
        '<a href="#" class="menu-item" role="menuitem" data-go="profiles.new">' + icon('plus') + '<span class="menu-item-label">New profile…</span></a>' +
        '<a href="#" class="menu-item" role="menuitem" data-go="import.source">' + icon('cookie') + '<span class="menu-item-label">Import cookies…</span></a>' +
        '<a href="#" class="menu-item" role="menuitem" data-go="settings.clear-confirm" data-clear-profile="' + esc(f.activeProfile) + '">' + icon('trash') + '<span class="menu-item-label">Clear this profile\'s data…</span></a>' +
        '<a href="#" class="menu-item" role="menuitem" data-go="settings.profiles">' + icon('settings') + '<span class="menu-item-label">Profile settings…</span></a>' +
        '<p class="menu-label muted" style="font-size:11.5px">This tab keeps the profile it opened with.</p>' +
      '</div>'
    );
    anchorUnderChip(h, menu);
  }

  // ─── 34 profiles.new ──────────────────────────────────────────────────
  function renderNew(root) {
    ui.style('profiles', CSS);
    var h = Mock.pane.render(root, { tab: 'orders' });
    var f = fx();
    function radio(name, value, label, sub, checked) {
      return (
        '<label class="radio-row"><input type="radio" name="' + name + '" value="' + value + '"' + (checked ? ' checked' : '') + '>' +
          '<span><span>' + label + '</span>' + (sub ? '<br><span class="muted">' + sub + '</span>' : '') + '</span></label>'
      );
    }
    var dialog = ui.el(
      '<div class="popover profile-new" role="dialog" aria-label="New profile">' +
        '<p class="profile-new-head">New profile</p>' +
        '<div class="profile-new-body">' +
          '<label class="field"><span class="field-label">Name</span><input class="input" value="ACME QA" aria-label="Profile name"></label>' +
          '<div class="field"><span class="field-label">Start from</span><div class="radio-list" data-start-from>' +
            radio('start', 'empty', 'Empty', 'No cookies, no history', true) +
            radio('start', 'import', 'Import cookies from a browser', 'Opens the import wizard next', false) +
          '</div></div>' +
          '<div class="field"><span class="field-label">Use for</span><div class="radio-list">' +
            radio('use', 'tab', 'This tab only', 'Reopens this tab in the new profile', false) +
            radio('use', 'project', 'New tabs in <span class="mono">' + esc(f.project) + '</span>', '', false) +
            radio('use', 'workspace', 'New tabs in <span class="mono">' + esc(f.ownerScope) + '</span>', '', true) +
          '</div></div>' +
        '</div>' +
        '<div class="profile-new-foot">' +
          '<a href="#" class="btn" data-go="profiles.menu">Cancel</a>' +
          '<a href="#" class="btn btn-primary" data-create data-go="pane.page" data-toast="Profile ACME QA created; new tabs in feature-acme-42 use it">Create</a>' +
        '</div>' +
      '</div>'
    );
    anchorUnderChip(h, dialog);
    // "Import cookies from a browser" makes Create continue into the wizard.
    dialog.querySelector('[data-start-from]').addEventListener('change', function (e) {
      var create = dialog.querySelector('[data-create]');
      if (e.target.value === 'import') {
        create.setAttribute('data-go', 'import.source');
        create.removeAttribute('data-toast');
        create.textContent = 'Create and import…';
      } else {
        create.setAttribute('data-go', 'pane.page');
        create.setAttribute('data-toast', 'Profile ACME QA created; new tabs in feature-acme-42 use it');
        create.textContent = 'Create';
      }
    });
  }

  Mock.registerScene('profiles', {
    'profiles.menu': { render: renderMenu, escTo: 'pane.page' },
    'profiles.new': { render: renderNew, escTo: 'profiles.menu' },
  });
})();
