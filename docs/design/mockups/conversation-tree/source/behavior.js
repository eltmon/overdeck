// ── Behavior: pages supply render() ────────────────────────────────────────────────────────────────
const toast = (text) => { const t = document.getElementById('toast'); t.textContent = text; t.classList.add('on'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('on'), 2200); };
function select(id) { const c = byId.get(id); if (!c) return; S.sel = id; S.multi.clear(); S.anchor = id; c.unread = false; window.onOpen?.(id); render(id); }
function reveal(id) { pathOf(byId.get(id)).slice(0, -1).forEach((c) => S.open.add(c.id)); select(id); }
const toggle = (id) => { S.open.has(id) ? S.open.delete(id) : S.open.add(id); render(); };
function pick(id, range, list) {
  if (parentOf(byId.get(id))) return select(id);
  if (range && S.anchor) {
    const ids = [...list.querySelectorAll('[data-id]')].map((r) => r.dataset.id).filter((x) => byId.has(x) && !parentOf(byId.get(x)));
    const [i, j] = [ids.indexOf(rootOf(byId.get(S.anchor)).id), ids.indexOf(id)].sort((a, b) => a - b);
    ids.slice(Math.max(i, 0), j + 1).forEach((x) => S.multi.add(x));
  } else { S.multi.has(id) ? S.multi.delete(id) : S.multi.add(id); S.anchor = id; }
  render();
}
function perform(a, id, el) {
  const c = byId.get(id);
  if (a === 'toggle') return toggle(id);
  if (a === 'pick') return pick(id);
  if (a === 'menu') return openMenu(id, el);
  if (a === 'stop') { c.st = 'ended'; c.ago = 'now'; toast('Agent stopped'); }
  if (a === 'fav') c.fav = !c.fav;
  if (a === 'settle') { c.settled = !c.settled; toast(c.settled ? 'Settled' : 'Moved to Inbox'); }
  if (a === 'beside') toast('Opens beside the current pane');
  render();
}
let menuFrom = null;
function openMenu(id, el) {
  hideCard();
  const c = byId.get(id), menu = document.getElementById('menu');
  const root = !parentOf(c), rows = c.machine
    ? [['copy', 'Copy link', 'link'], null, ['archive', 'Archive', 'none', 'off'], ['x', 'Hide this machine', 'say']]
    : [['info', 'Full name and details', 'details'], ['columns-2', 'Open beside', 'beside'], ...(root ? [['square', c.settled ? 'Unsettle' : 'Settle', 'settle'], ['calendar-clock', 'Snooze', 'say'], ['check', 'Select', 'pick']] : []), ['star', c.fav ? 'Remove from favorites' : 'Add to favorites', 'fav'], ...(alive(c) ? [['x', 'Stop agent', 'stop']] : []), null, ...(c.p && !c.lane ? [['folder-input', 'Move to main list', 'say']] : []), ...(nextOf(c).length ? [['folder-input', 'Detach all successors', 'say']] : []), ['pencil', 'Rename', 'say'], ['share-2', 'Hand off to new conversation', 'say'], ['git-branch-plus', 'Create summary fork', 'say'], ['copy', 'Copy link', 'link'], null, ['archive', 'Archive', 'archive', 'red']];
  menu.innerHTML = rows.map((r) => (r ? `<button role="menuitem" data-m="${r[2]}" class="${r[3] || ''}" ${r[3] === 'off' ? 'aria-disabled="true" title="Studio-Laptop is offline"' : ''}>${icon(r[0], 14)}${r[1]}</button>` : '<hr>')).join('');
  menu.dataset.id = id; menuFrom = el.closest('.list') ? [el.closest('.list').dataset.p, id] : null;
  menu.setAttribute('aria-label', `Actions for ${c.t}`); menu.hidden = false;
  const r = el.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(r.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(r.bottom + 4, innerHeight - menu.offsetHeight - 8))}px`;
  menu.querySelector('button').focus();
}
function closeMenu(back = true) { const m = document.getElementById('menu'); if (m.hidden) return; m.hidden = true; if (back && menuFrom) document.querySelector(`.list[data-p="${menuFrom[0]}"] [data-id="${menuFrom[1]}"]`)?.focus({ preventScroll: true }); }
function showCard(id, row, pinned = true) {
  showCard.pinned = pinned;
  const c = byId.get(id), card = document.getElementById('card'); if (!c || !row) return;
  const parent = parentOf(c), rel = !parent ? '' : c.critic ? 'Critic of' : c.lane ? 'Lane of' : 'Continued from';
  const facts = [['Status', STATUS[c.st] + (c.tool ? `: ${c.tool.toLowerCase()}` : '')], c.lane && ['Lane', `${ROLE[c.role]} ${c.key}, iteration ${c.it}`], c.lane && ['Run', c.run], c.verdict && ['Verdict', verdictText(c.verdict)], c.latestVerdict && ['Critic says', verdictText(c.latestVerdict)], c.report && ['Report', c.report], ['Model', `${c.m} in ${HARNESS[c.h]}`], ['Last activity', c.ago], c.add && ['Changes', `+${c.add} −${c.del}`], c.cost && ['Cost', `$${c.cost.toFixed(2)}`], c.tok && ['Tokens', c.tok], c.branch && ['Branch', c.branch], c.machine && ['Machine', `${c.machine}, offline, no saved copy`], c.fallback && ['Handoff', `Failed (${c.fallback}). It started from a summary instead.`], c.archived && ['Archived', 'Yes']].filter(Boolean);
  card.innerHTML = `<strong>${esc(c.t)}</strong>${parent ? `<ol class="path">${pathOf(c).slice(0, -1).map((x) => `<li>${esc(x.t)}</li>`).join('')}<li class="me">${rel} the line above</li></ol>` : ''}<dl>${facts.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`;
  card.hidden = false; showCard.at = performance.now();
  const r = row.getBoundingClientRect(), f = (row.closest('.frame') || row.closest('.list')).getBoundingClientRect(), w = card.offsetWidth, hgt = card.offsetHeight;
  const side = f.right + w + 8 < innerWidth ? f.right + 6 : f.left - w - 6 > 0 ? f.left - w - 6 : null;
  card.style.left = `${side ?? Math.max(8, Math.min(r.left, innerWidth - w - 8))}px`;
  card.style.top = `${side === null ? (r.bottom + hgt + 12 < innerHeight ? r.bottom + 6 : Math.max(8, r.top - hgt - 6)) : Math.max(8, Math.min(r.top, innerHeight - hgt - 8))}px`;
}
const hideCard = () => { showCard.pinned = false; document.getElementById('card').hidden = true; clearTimeout(hideCard.t); };

document.addEventListener('click', (e) => {
  const at = (s) => e.target.closest(s);
  if (!at('#menu')) closeMenu(false);
  if (!at('#card')) hideCard();
  let x;
  if ((x = at('[data-set]'))) { const v = x.dataset.v; S[x.dataset.set] = v === 'true' ? true : v === 'false' ? false : isNaN(v) ? v : Number(v); return render(S.sel); }
  if ((x = at('[data-panel]'))) { const k = x.dataset.panel; if (narrow()) S.solo = k; else if (S.show.has(k)) { if (S.show.size > 1) S.show.delete(k); } else S.show.add(k); return render(S.sel); }
  if ((x = at('[data-lanes]'))) { if (x.dataset.lanes === '1') { S.open.add('pol'); render('pol'); document.querySelectorAll('.list').forEach((l) => { const r = l.querySelector('[data-id="pol"]'); if (r) l.scrollTop += r.getBoundingClientRect().top - l.getBoundingClientRect().top; }); } else { S.open.delete('pol'); render('pol'); } return; }
  if (at('[data-reset]')) return location.reload();
  if ((x = at('[data-tab]'))) { S.tab = x.dataset.tab; return render(); }
  if ((x = at('[data-bulk]'))) {
    const k = x.dataset.bulk, count = plural(S.multi.size, 'conversation');
    if (k === 'settle' || k === 'unsettle') { S.multi.forEach((id) => { byId.get(id).settled = k === 'settle'; }); toast(k === 'settle' ? `Settled ${count}` : `Moved ${count} to Inbox`); }
    if (k === 'snooze') toast(`Snoozed ${count}`);
    S.multi.clear(); return render();
  }
  if ((x = at('[data-m]'))) {
    const m = x.dataset.m, id = document.getElementById('menu').dataset.id; if (m === 'none') return;
    const from = menuFrom; closeMenu();
    if (m === 'details') return showCard(id, document.querySelector(`.list[data-p="${from[0]}"] [data-id="${id}"]`));
    if (m === 'link') return toast('Link copied');
    if (m === 'archive') { const c = byId.get(id); if (c.p) c.archived = true; else c.gone = true; if (S.sel === id) S.sel = c.p || 'exp3'; render(); return toast('Archived'); }
    if (m === 'say') return toast(`${x.textContent}: not part of this mockup`);
    return perform(m, id, x);
  }
  if ((x = at('[data-toggle]'))) return toggle(x.dataset.toggle);
  if ((x = at('[data-go]'))) return reveal(x.dataset.go);
  const row = at('[data-id]'); if (!row || !row.closest('.list')) return;
  if ((x = at('[data-act]'))) return perform(x.dataset.act, row.dataset.id, x);
  if (!byId.has(row.dataset.id)) return toggle(row.dataset.id);
  if (e.ctrlKey || e.metaKey || e.shiftKey || (S.multi.size && !parentOf(byId.get(row.dataset.id)))) return pick(row.dataset.id, e.shiftKey, row.closest('.list'));
  select(row.dataset.id);
});
document.addEventListener('mousedown', (e) => { if (e.shiftKey && e.target.closest('.list')) e.preventDefault(); });
document.addEventListener('contextmenu', (e) => { const r = e.target.closest('.list [data-id]'); if (r && byId.has(r.dataset.id) && !byId.get(r.dataset.id).archived) { e.preventDefault(); openMenu(r.dataset.id, r); } });
document.addEventListener('change', (e) => { if (e.target.matches('[data-sort]')) { S.sort = e.target.value; render(); } });
document.addEventListener('mouseover', (e) => {
  const row = e.target.closest('.list:not(.p-today) .row');
  if (row?.dataset.id !== S.hover) { S.hover = row?.dataset.id || null; light(S.hover || S.sel); if (!showCard.pinned) hideCard(); }
  if (row && !(showCard.pinned && !document.getElementById('card').hidden) && byId.has(row.dataset.id) && e.target.closest('.t,.key,.lt') && matchMedia('(hover:hover)').matches) { clearTimeout(hideCard.t); hideCard.t = setTimeout(() => showCard(row.dataset.id, row, false), 550); }
});
document.addEventListener('focusin', (e) => { const r = e.target.closest('.list:not(.p-today) .row'); if (r) light(r.dataset.id); });
document.addEventListener('keydown', (e) => {
  const menu = document.getElementById('menu');
  if (!menu.hidden) {
    const all = [...menu.querySelectorAll('button')], i = all.indexOf(document.activeElement);
    if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); closeMenu(); }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); all[(i + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length].focus(); }
    return;
  }
  if (e.key === 'Escape') { hideCard(); if (S.multi.size) { S.multi.clear(); render(); } return; }
  const row = e.target.closest('.list:not(.p-today) .row'); if (!row || e.target !== row) return;
  const list = row.closest('.list'), rows = [...list.querySelectorAll('.row')], i = rows.indexOf(row), id = row.dataset.id, level = Number(row.dataset.level);
  const go = (r) => { if (!r) return; rows.forEach((x) => { x.tabIndex = -1; }); r.tabIndex = 0; r.focus(); r.scrollIntoView({ block: 'nearest' }); };
  const open = row.getAttribute('aria-expanded');
  const keys = {
    ArrowDown: () => go(rows[i + 1]), ArrowUp: () => go(rows[i - 1]), Home: () => go(rows[0]), End: () => go(rows.at(-1)),
    ArrowRight: () => (open === 'false' ? toggle(id) : Number(rows[i + 1]?.dataset.level) > level && go(rows[i + 1])),
    ArrowLeft: () => (open === 'true' ? toggle(id) : go(rows.slice(0, i).reverse().find((r) => Number(r.dataset.level) < level))),
    Enter: () => (byId.has(id) ? select(id) : toggle(id)), ' ': () => (byId.has(id) ? pick(id) : toggle(id)),
    i: () => (document.getElementById('card').hidden ? showCard(id, row) : hideCard()), ContextMenu: () => byId.has(id) && openMenu(id, row),
  };
  const k = e.key === 'F10' && e.shiftKey ? 'ContextMenu' : e.key;
  if (keys[k] && !e.ctrlKey && !e.metaKey) { e.preventDefault(); if (k.startsWith('Arrow')) hideCard(); keys[k](); }
});
document.addEventListener('scroll', (e) => { if (e.target.classList?.contains('list')) { if (performance.now() - (showCard.at || -999) > 300) hideCard(); closeMenu(false); } }, true);

/** Darkens the line from one row up to its parents, and the line down to its own children. */
function light(id) {
  document.querySelectorAll('.lit').forEach((x) => x.classList.remove('lit'));
  document.querySelectorAll('.list:not(.p-today)').forEach((list) => {
    const rows = [...list.querySelectorAll('.row')], at = rows.findIndex((r) => r.dataset.id === id);
    if (at < 0) return;
    const lv = (r) => Number(r.dataset.level), mark = (r, sel) => r.querySelectorAll(sel).forEach((x) => x.classList.add('lit'));
    if (list.dataset.p !== 'a') return;
    let want = lv(rows[at]);
    if (want) mark(rows[at], `.e[data-k="${want}"]`);
    for (let j = at - 1; j >= 0 && want > 0; j--) {
      if (lv(rows[j]) < want) { mark(rows[j], '.stub'); want = lv(rows[j]); if (want) mark(rows[j], `.e[data-k="${want}"]`); } else mark(rows[j], `.v[data-k="${want}"]:not(.stub)`), lv(rows[j]) === want && mark(rows[j], `.v.half[data-k="${want}"]`);
      if (lv(rows[j]) > want) mark(rows[j], `.v[data-k="${want}"]`);
    }
    const mine = lv(rows[at]);
    mark(rows[at], '.stub');
    let lastKid = at;
    for (let j = at + 1; j < rows.length && lv(rows[j]) > mine; j++) if (lv(rows[j]) === mine + 1) lastKid = j;
    for (let j = at + 1; j <= lastKid; j++) mark(rows[j], `[data-k="${mine + 1}"]:not(.stub)`);
  });
}
