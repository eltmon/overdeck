// ── Render ───────────────────────────────────────────────────────────────────
const RENDER = { today, a: dirA, b: dirB, c: dirC };
const narrow = () => innerWidth < 760;
const shown = () => (narrow() ? [S.solo] : Object.keys(PANELS).filter((k) => S.show.has(k)));
function controls() {
  const seg = (label, name, opts) => `<fieldset><legend>${label}</legend>${opts.map(([v, t]) => `<button data-set="${name}" data-v="${v}" aria-pressed="${String(S[name]) === String(v)}">${t}</button>`).join('')}</fieldset>`;
  const lanes = isOpen('pol');
  document.getElementById('controls').innerHTML = seg('Theme', 'dark', [[false, 'Light'], [true, 'Dark']]) + seg('Look', 'look', [['broadsheet', 'Broadsheet'], ['ledger', 'Ledger']]) + seg('Width', 'width', [[240, '240'], [320, '320'], [420, '420'], [390, 'Phone 390']])
    + `<fieldset><legend>Show</legend>${Object.entries(PANELS).map(([k, p]) => `<button data-panel="${k}" aria-pressed="${shown().includes(k)}">${p.name.split(' · ').pop()}</button>`).join('')}</fieldset>`
    + `<fieldset><legend>21 lanes</legend><button data-lanes="0" aria-pressed="${!lanes}">Closed</button><button data-lanes="1" aria-pressed="${lanes}">Open</button></fieldset>`
    + '<button class="reset" data-reset>Reset</button>';
}
function listChrome() {
  const favs = CONVS.filter((c) => c.fav && !c.gone).length;
  return `<div class="bar2"><button data-tab="all" class="${S.tab === 'all' ? 'on' : ''}">All</button><button data-tab="fav" class="${S.tab === 'fav' ? 'on' : ''}">Favorites${favs ? `<span class="fc">${favs}</span>` : ''}</button><select data-sort aria-label="Sort conversations">${[['activity', 'Last activity'], ['created', 'Created'], ['alpha', 'Alphabetical']].map(([v, t]) => `<option value="${v}" ${S.sort === v ? 'selected' : ''}>${t}</option>`).join('')}</select></div>`
    + (S.multi.size ? `<div class="bulk" role="toolbar" aria-label="Selected conversations"><span>${S.multi.size} selected</span><button data-bulk="settle">Settle</button><button data-bulk="unsettle">Unsettle</button><button data-bulk="snooze">Snooze</button><button data-bulk="clear">Clear</button></div>` : '');
}
function render(reveal) {
  document.documentElement.classList.toggle('dark', S.dark);
  document.documentElement.dataset.theme = S.look;
  controls();
  const main = document.getElementById('panels');
  const scroll = Object.fromEntries([...main.querySelectorAll('.list')].map((l) => [l.dataset.p, l.scrollTop]));
  const act0 = document.activeElement, focus = act0 && act0.closest('.list') ? [act0.closest('.list').dataset.p, act0.dataset.id] : null;
  main.innerHTML = shown().map((k) => `<section class="panel" data-w="${S.width}" style="--w:${S.width}px"><div class="about"><h2>${PANELS[k].name}</h2><p>${PANELS[k].best}</p><p class="cost">${PANELS[k].cost}</p></div><div class="frame ${S.width === 390 ? 'phone' : ''}">${listChrome()}<div class="list p-${k} ${S.multi.size ? 'picking' : ''}" data-p="${k}" ${k === 'today' ? '' : 'role="tree" aria-multiselectable="true" aria-label="Conversations"'}>${RENDER[k]()}</div></div></section>`).join('');
  main.querySelectorAll('.list').forEach((l) => {
    l.scrollTop = scroll[l.dataset.p] || 0;
    const stop = l.querySelector(`.row[data-id="${S.sel}"]`) || l.querySelector('.row');
    if (stop) stop.tabIndex = 0;
    if (reveal) l.querySelector(`[data-id="${reveal}"]`)?.scrollIntoView({ block: 'nearest' });
  });
  if (focus?.[1]) main.querySelector(`.list[data-p="${focus[0]}"] [data-id="${CSS.escape(focus[1])}"]`)?.focus({ preventScroll: true });
  light(S.sel);
}
let wasNarrow = narrow();
addEventListener('resize', () => { if (narrow() !== wasNarrow) { wasNarrow = narrow(); render(); } });
if (narrow()) S.width = 390;
render('exp3');
