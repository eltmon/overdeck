// ── State, kept in the URL hash so every option is a link ──
const $ = (s, r = document) => r.querySelector(s); const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const I = (n) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICONS[n] || ''}</svg>`;
const MARK = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="2.6"/><circle cx="12" cy="12" r="3" fill="currentColor"/><circle cx="18" cy="6" r="3.2" fill="currentColor" stroke="var(--background)" stroke-width="1.6"/></svg>';
const DEF = { dir: 'a', map: 'auto', theme: 'light', size: 'desktop', data: 'busy', tab: 'main', sel: 236, full: 0, scope: 'epic', sub: 'waves' };
const S = { ...DEF, q: '', sort: 'rank', desc: false, chip: 'all', cond: '', open: true, rail: false, back: [], more: {}, shut: {} };
new URLSearchParams(location.hash.slice(1)).forEach((v, k) => { if (k in DEF) S[k] = typeof DEF[k] === 'number' ? Number(v) : v; if (k === 'open') S.open = v === '1'; });
const realNarrow = innerWidth < 760;
const narrow = () => S.size === 'phone' || innerWidth < 760;
if (narrow() && !location.hash.includes('open=1')) S.open = false;
if (S.data === 'none') { S.open = false; S.sel = 212; }
reset(S.data); compute();
const saveHash = () => { const p = Object.keys(DEF).filter((k) => S[k] !== DEF[k] && S[k] !== null).map((k) => `${k}=${S[k]}`); if (narrow() && S.open) p.push('open=1'); history.replaceState(null, '', `#${p.join('&')}`); };
const mapStyle = () => (S.map !== 'auto' ? S.map : S.dir === 'b' ? 'turns' : 'lines');

const DIRS = {
  a: { name: 'A. List with a map beside it', rec: true, good: 'It is the Project Home table at full size, so there is nothing new to learn. Every row says why it is not running, and every column sorts.', cost: 'The panel takes a third of the page, so on a laptop the number, size and age columns hide while it is open. You see who blocks a code area one issue at a time.' },
  b: { name: 'B. Code areas', good: 'It shows at once which parts of the product are busy, which are free, and who is next in each.', cost: 'There is no single order to read, and nothing to sort. An issue that needs two areas shows twice, and waits for another issue are harder to spot.' },
  c: { name: 'C. Map first', good: 'It is the best view of an epic: the order, the bottleneck and what opens up next are one picture.', cost: 'Most issues have no links, so their map is almost empty. The list is squeezed to a narrow rail without columns, and a phone shows only a slice of the map.' },
};
const MAPS = {
  lines: ['Lines', 'Arrows run from each blocker down to the issue that waits for it. The code area is a grey band. Best for following a chain; a large epic has more arrows to read.'],
  turns: ['Turns', 'No arrows. Each step down is a later turn, and each box says in words what it comes after. Best on a phone and for large epics; you select a box to see its chain.'],
};

// ── Frame and mockup controls ──
const seg = (key, opts) => `<div class="seg">${opts.map(([v, t]) => `<button data-set="${key}:${v}" aria-pressed="${String(key === 'map' ? mapStyle() : S[key]) === v}">${t}</button>`).join('')}</div>`;
function chrome() {
  document.documentElement.classList.toggle('dark', S.theme === 'dark'); document.body.classList.toggle('phone', S.size === 'phone');
  $('#demo').innerHTML = `<div class="grp"><span>Page</span>${seg('dir', [['a', 'A List + map'], ['b', 'B Code areas'], ['c', 'C Map first']])}</div><div class="grp"><span>Map style</span>${seg('map', [['lines', 'Lines'], ['turns', 'Turns']])}</div><div class="grp"><span>Theme</span>${seg('theme', [['light', 'Light'], ['dark', 'Dark']])}</div><div class="grp onlywide"><span>Screen</span>${seg('size', [['desktop', 'Desktop'], ['phone', 'Phone']])}</div><div class="grp"><span>Backlog</span>${seg('data', [['busy', 'Busy'], ['quiet', 'Nothing can start'], ['none', 'Not ranked']])}</div><button class="link" data-act="about">Compare and decide</button>`;
  const d = DIRS[S.dir]; const wasOpen = $('#note details')?.open ?? !realNarrow;
  $('#note').innerHTML = `<details ${wasOpen ? 'open' : ''}><summary>${d.name} ${d.rec ? '<span>(recommended)</span>' : ''}</summary><ul><li><b>Strong:</b> ${d.good}</li><li><b>Weak:</b> ${d.cost}</li></ul></details>`;
  $('#top').innerHTML = `<span class="brand">${MARK}Overdeck</span><span class="crumb trunc">fernway <span class="mut">/ Backlog</span></span><span class="search">${I('search')}<span class="trunc">Search issues, conversations, commands…</span></span><span class="pill"><i class="dot live"></i>9 agents working</span><span class="pill need"><i class="dot need"></i>Needs you · 3</span>`;
  const nav = [['house', 'Project home'], ['folder-tree', 'Files'], ['layout-grid', 'Work'], ['list-ordered', 'Backlog', 1], ['activity', 'Flywheel'], ['book-open', 'Order books'], ['gauge', 'Usage']];
  $('#side').innerHTML = `<div class="sw"><span class="tile">FE</span><span class="lbl">fernway</span></div>${nav.map(([i, t, on]) => `<div class="nav ${on ? 'on' : ''}">${I(i)}<span class="lbl">${t}</span></div>`).join('')}`;
}

// ── Shared pieces ──
const backlogCount = () => db.nodes.filter((x) => !inFlight(x)).length;
function header() {
  const first = { a: 'List', b: 'Areas', c: 'Map' }[S.dir];
  return `<div class="hd"><h1>Backlog</h1><div class="seg2" role="group" aria-label="View">${[['main', first], ['forecast', 'Forecast']].map(([v, t]) => `<button data-set="tab:${v}" aria-pressed="${S.tab === v}">${t}</button>`).join('')}</div><span class="meta">${db.nodes.length} open issues in fernway${S.data === 'none' ? '' : ', ranked 2 hours ago'}</span><div class="acts">${S.data === 'none' ? '' : '<button class="btn up" data-toast="A pass started. It reads only the issues that changed since the last one.">Update changed</button>'}<button class="iconbtn" data-act="pagemenu" aria-label="More backlog actions">${I('ellipsis')}</button></div></div>`;
}
function facts() {
  const c = (g) => rowsOf(g).length; const next = rowsOf('next'); const nr = c('notReleased'); const fly = db.nodes.filter(inFlight).length;
  const fig = (act, v, s) => `<button class="fig" data-go="${act}"><span class="v">${v}</span><span class="s">${s}</span></button>`;
  const more = next.slice(1).map((x) => id(x.n));
  return `<div class="figs">${fig('building', `<i class="dot live"></i><b>${fly}</b> in progress`, `${LANES.map(([k, t]) => [c(k), { ready: 'to merge', review: 'in review' }[k] || t.toLowerCase()]).filter(([n]) => n).map(([n, t]) => `${n} ${t}`).join(' · ')}`)}${next.length
    ? fig('next', `<b>${id(next[0].n)}</b> starts next`, `${view.free > 0 ? 'A slot is free' : 'When a slot opens'}${more.length ? `, then ${more.slice(0, 2).join(' and ')}` : ''}`)
    : fig('notReleased', '<b>Nothing</b> starts next', nr ? 'No issue is released and free to start' : 'Everything left waits for other work')}${fig('waiting', `<b>${c('blocked') + c('zone')}</b> waiting`, `${c('blocked')} for another issue · ${c('zone')} for a code area`)}${fig('notReleased', `${nr ? '<i class="dot need"></i>' : ''}<b>${nr}</b> need your release`, 'Planned, but nobody released them')}</div>`;
}
const statusHtml = (v, extra = '') => `<span class="status" data-tone="${v.tone}" title="${esc(v.head + v.rest)}"><i class="dot"></i><span class="statusText"><b>${v.head}</b>${esc(v.rest)}</span>${extra}</span>`;
const hit = (t) => { const q = S.q.trim().toLowerCase(); const i = q ? t.toLowerCase().indexOf(q) : -1; return i < 0 ? esc(t) : `${esc(t.slice(0, i))}<mark class="mark">${esc(t.slice(i, i + q.length))}</mark>${esc(t.slice(i + q.length))}`; };
const matches = (x) => { const h = `${id(x.n)} ${x.title}`.toLowerCase(); return S.q.trim().toLowerCase().split(/\s+/).every((w) => h.includes(w)) && (!S.cond || (S.cond === 'unranked' ? x.rank === null : x.cond === S.cond)); };
const ACTION = { release: 'Start', plan: 'Plan…', unpark: 'Unpark', decide: 'Decide' };
const current = (n) => `aria-current="${S.sel === n && (S.open || S.dir === 'c')}"`;
function row(x) {
  const v = view.by.get(x.n);
  const act = v.action ? `<button class="action ${v.action === 'release' ? 'actionStrong' : ''}" data-do="${v.action === 'release' ? 'start' : v.action}" data-n="${x.n}">${ACTION[v.action]}</button>` : '';
  return `<div class="cols row" role="button" tabindex="0" data-row="${x.n}" ${current(x.n)} aria-label="${esc(`${id(x.n)} ${x.title}: ${v.head}${v.rest}`)}"><span class="num rankCell">${x.pos && x.rank !== null ? x.pos : '–'}</span><span class="id">${hit(id(x.n))}</span><span class="title">${hit(x.title)}</span>${statusHtml(v, act)}<span class="num right sizeCell">${x.size}</span><span class="num right ageCell">${x.age}</span><button class="dots" data-menu="${x.n}" aria-label="Actions for ${id(x.n)}">${I('ellipsis')}</button></div>`;
}

// ── Direction A: the list ──
const COLS = [['rank', '#'], ['id', 'Issue'], ['title', 'Title'], ['status', 'Status'], ['size', 'Size', 1], ['age', 'Age', 1]];
const ageDays = (a) => (a === 'today' ? 0 : parseFloat(a) * (a.endsWith('mo') ? 30 : a.endsWith('d') ? 1 : a.endsWith('h') ? 0.04 : 0.001));
function sorted(rows) {
  if (S.sort === 'rank' && !S.desc) return rows;
  const g = [...LANES, ...GROUPS].map(([k]) => k); const z = ['XS', 'S', 'M', 'L', 'XL'];
  const key = { rank: (x) => x.pos ?? 999, id: (x) => x.n, title: (x) => x.title.toLowerCase(), status: (x) => g.indexOf(view.by.get(x.n).group), size: (x) => z.indexOf(x.size), age: (x) => ageDays(x.age) }[S.sort];
  return [...rows].sort((a, b) => { const p = key(a); const q = key(b); return (p < q ? -1 : p > q ? 1 : 0) * (S.desc ? -1 : 1) || a.n - b.n; });
}
const CHIPS = [['all', 'All'], ['next', 'Starts next', ['next']], ['waiting', 'Waiting', ['blocked', 'zone']], ['queued', 'Queued', ['queued']], ['notReleased', 'Not released', ['notReleased']], ['needsPlan', 'Needs a plan', ['needsPlan']], ['held', 'Held', ['held']]];
const SAY = { next: () => (view.free > 0 ? 'A slot is free' : `All ${SLOTS} agent slots are in use. # counts the waiting issues too`), blocked: () => 'The other issue must land first', zone: () => 'One issue at a time in each area', notReleased: () => 'They start only after you release them' };
function toolbar() {
  const custom = S.sort !== 'rank' || S.desc; const conds = [['refine', 'Needs a clearer description'], ['stale', 'Could be closed'], ['unranked', 'Not ranked yet']];
  return `<div class="stick"><div class="toolbar"><label class="find">${I('search')}<input type="search" data-q value="${esc(S.q)}" placeholder="Filter the pipeline and backlog" aria-label="Filter issues by id or title"></label><select class="sel" data-cond aria-label="Show"><option value="">Every issue</option>${conds.map(([v, t]) => `<option value="${v}" ${S.cond === v ? 'selected' : ''}>${t} (${db.nodes.filter((x) => (v === 'unranked' ? x.rank === null : x.cond === v)).length})</option>`).join('')}</select>${custom ? '<button class="lk mut" data-sort="rank">Pickup order</button>' : ''}<label class="sortSelect">Sort<select class="sel" data-sortsel aria-label="Sort issues">${COLS.map(([k, t]) => `<option value="${k}" ${S.sort === k ? 'selected' : ''}>${k === 'rank' ? 'Pickup order' : t}</option>`).join('')}</select></label></div><div class="cols head" role="row">${COLS.map(([k, t, r]) => `<span role="columnheader" class="${r ? 'right' : ''}" aria-sort="${S.sort === k ? (S.desc ? 'descending' : 'ascending') : 'none'}"><button data-sort="${k}">${t}${S.sort === k ? I(S.desc ? 'arrow-down' : 'arrow-up') : ''}</button></span>`).join('')}<span></span></div></div>`;
}
function listView() {
  const lanes = LANES.map(([k, t]) => [k, t, sorted(rowsOf(k).filter(matches))]).filter((l) => l[2].length);
  let html = `<div class="card">${toolbar()}${lanes.map(([k, t, r]) => `<div class="lane" id="g-${k}"><b>${t}</b> · ${r.length}</div>${r.map(row).join('')}`).join('') || `<div class="state">${S.q || S.cond ? 'No issue in flight matches.' : 'No issues in flight.'}</div>`}`;
  if (S.data === 'none') return `${html}<div class="bar" style="border:0"><h3>Backlog</h3></div><div class="state" style="padding-bottom:18px"><span>This project's backlog is not ranked yet, so nothing says what starts next. The first pass reads ${backlogCount()} open issues.</span><button class="btn strong" data-toast="The first pass started. The list fills in when it finishes.">Rank the backlog</button></div></div>`;
  const pass = GROUPS.map(([k, t]) => [k, t, rowsOf(k).filter(matches)]); const all = pass.flatMap((g) => g[2]);
  const chip = CHIPS.find(([k]) => k === S.chip); const flat = S.chip !== 'all' && S.chip !== 'waiting' ? true : S.sort !== 'rank' || S.desc;
  const shown = pass.filter(([k]) => !chip[2] || chip[2].includes(k));
  html += `<div class="bar" id="g-backlog"><h3>Backlog <span>${all.length}</span></h3>${CHIPS.map(([k, t, gs]) => { const n = gs ? pass.filter((g) => gs.includes(g[0])).reduce((a, g) => a + g[2].length, 0) : all.length; return `<button class="chip" data-chip="${k}" aria-pressed="${S.chip === k}">${k === 'notReleased' && n ? '<i class="dot need" style="width:6px;height:6px"></i>' : ''}${t}<span>${n}</span></button>`; }).join('')}</div>`;
  const rows = shown.flatMap((g) => g[2]);
  if (!rows.length) html += `<div class="state">${S.q || S.cond ? 'No backlog issue matches.' : `No backlog issue is in ${chip[1]}.`}<button class="lk" data-act="clear">Show all</button></div>`;
  else if (flat) html += sorted(rows).map(row).join('');
  else html += shown.filter((g) => g[2].length).map(([k, t, r]) => `<div class="lane" id="g-${k}"><b>${t}</b> · ${r.length}${SAY[k] ? `<span class="say">${SAY[k]()}</span>` : ''}</div>${r.map(row).join('')}`).join('');
  return `${html}</div>`;
}

// ── Direction B: code areas ──
function areaView() {
  if (S.data === 'none') return listView();
  const cards = ZONES.map(([z, t]) => {
    const all = view.order.filter((x) => areas(x).includes(z) && !['k', 'v'].includes(x.st));
    const now = all.filter((x) => inFlight(x) && matches(x)); const line = all.filter((x) => matches(x) && ['next', 'blocked', 'zone'].includes(view.by.get(x.n).group)); const later = S.q ? 0 : all.filter((x) => ['queued', 'notReleased', 'needsPlan', 'held'].includes(view.by.get(x.n).group)).length;
    return { z, t, now, line, later };
  }).filter((a) => a.now.length + a.line.length + a.later).sort((a, b) => b.now.length + b.line.length * 2 - a.now.length - a.line.length * 2);
  const ar = (x, i) => { const v = view.by.get(x.n); return `<div class="ar ${i < 0 ? 'now' : ''}" role="button" tabindex="0" data-row="${x.n}" ${current(x.n)}><span class="num">${i < 0 ? '' : i + 1}</span><span class="id">${id(x.n)}</span><span class="title">${esc(x.title)}</span>${statusHtml(v)}<button class="dots" data-menu="${x.n}" aria-label="Actions for ${id(x.n)}">${I('ellipsis')}</button></div>`; };
  const card = (a) => {
    const n = S.more[a.z] ? 99 : 4; const first = a.line.find((x) => view.by.get(x.n).group === 'next');
    const hv = a.now[0] && view.by.get(a.now[0].n);
    const say = hv ? { tone: hv.tone, head: { building: 'Busy', review: 'Busy', ready: 'Busy until you merge', stalled: 'Held by a stalled issue' }[hv.group], rest: '' } : first ? { tone: 'wait', head: 'Free', rest: `, ${id(first.n)} goes next` } : { tone: 'wait', head: 'Free', rest: a.line.length ? ', but its line waits for other work' : '' };
    return `<section class="area"><header><h3>${t(a)}</h3>${statusHtml(say)}</header>${a.now.map((x) => ar(x, -1)).join('')}${a.line.slice(0, n).map(ar).join('')}${a.line.length > n || a.later || !a.line.length ? `<div class="ft">${a.line.length > n ? `<button class="lk" data-more="${a.z}">Show ${a.line.length - n} more in line</button>. ` : ''}${!a.line.length ? 'Nobody is in line. ' : ''}${a.later ? `${a.later} more ${a.later > 1 ? 'are' : 'is'} not ready: no plan or no release.` : ''}</div>` : ''}</section>`;
  };
  const t = (a) => a.t;
  const rest = [['queued', 'Queued'], ['notReleased', 'Not released'], ['needsPlan', 'Needs a plan'], ['held', 'Held']].map(([k, n]) => [k, n, rowsOf(k).filter(matches)]).filter((g) => g[2].length);
  return `<label class="find" style="margin-bottom:12px">${I('search')}<input type="search" data-q value="${esc(S.q)}" placeholder="Filter the areas" aria-label="Filter issues by id or title"></label><div class="areas">${cards.map(card).join('')}</div><h3 class="h3" id="g-rest">Not in any line yet</h3><div class="card">${rest.map(([k, n, r]) => `<button class="lane" id="g-${k}" data-shut="${k}" aria-expanded="${Boolean(S.shut[k])}" style="width:100%">${I(S.shut[k] ? 'chevron-down' : 'chevron-right')}<b>${n}</b> · ${r.length}${SAY[k] ? `<span class="say">${SAY[k]()}</span>` : ''}</button>${S.shut[k] || S.q ? r.map(row).join('') : ''}`).join('')}</div>`;
}

// ── The issue panel: why, map, corrections ──
const srcWords = (s) => (s === 'issue' ? 'Written in the issue' : s === 'you' ? 'You added it' : s === 'plan' ? 'From the files in its plan' : `The sequencer is ${s}% sure`);
const btn = (act, n, text, cls = '') => `<button class="btn ${cls}" data-do="${act}" data-n="${n}">${text}</button>`;
function doButtons(x) {
  const g = view.by.get(x.n).group; const out = [];
  if (g === 'ready') out.push(btn('land', x.n, 'Merge', 'pri'));
  if (x.st === 'x') out.push(btn('release', x.n, 'Release, start in its turn', 'strong'));
  if (['next', 'blocked', 'zone', 'notReleased'].includes(g)) out.push(btn('start', x.n, 'Start now'));
  if (x.st === 'u' || x.st === 'q') out.push(btn('plan', x.n, 'Plan…', 'strong')); if (x.st === 'k') out.push(btn('unpark', x.n, 'Unpark', 'strong')); if (x.st === 'o') out.push(btn('decide', x.n, 'Decide', 'strong'));
  out.push(`<button class="btn" data-toast="The issue opens in its drawer, as it does on Project Home.">Open issue</button>`);
  return `<div class="do">${out.join('')}</div>`;
}
function whyHtml(x) {
  const freed = unlocks(x); const s = explain(x);
  return `<div class="why">${s.map((p) => `<p>${p}</p>`).join('')}${freed.length ? `<p class="then">When it lands, ${freed.map(id).join(' and ')} can start.</p>` : ''}</div>`;
}
function waitsHtml(x) {
  if (S.data === 'none') return '';
  if (x.st === 'e') { const k = kids(x.n); return `<section class="sec"><h3>Child issues</h3>${k.map((y) => `<div class="fix"><div class="w"><span><button class="lk" data-pick="${y.n}">${id(y.n)}</button> ${esc(y.title)}</span><small>${view.by.get(y.n).head}${view.by.get(y.n).rest}</small></div></div>`).join('')}</section>`; }
  if (inFlight(x)) return '';
  const all = blockersOf(x, true); const sure = all.filter((b) => b.on); const soft = all.filter((b) => !b.on);
  const line = (b, bs) => { const y = get(b.from); return `<div class="fix"><div class="w"><span title="${esc(y.title)}"><button class="lk" data-pick="${y.n}">${id(y.n)}</button> ${esc(y.title)}</span><small>${b.viaEpic ? `All of ${id(x.epic)} waits for it` : srcWords(b.src)}</small></div>${bs}</div>`; };
  const ref = (b) => `${b.edge.from}-${b.edge.to}`;
  const options = db.nodes.filter((y) => y !== x && !all.some((b) => b.from === y.n) && y.st !== 'v').sort((a, b) => a.n - b.n);
  return `<section class="sec"><h3>Must land first</h3>${sure.map((b) => line(b, btn('dismiss', ref(b), 'Not needed'))).join('')}${soft.map((b) => line(b, btn('confirm', ref(b), 'Confirm') + btn('dismiss', ref(b), 'Dismiss'))).join('')}${all.length ? '' : '<p class="none">No other issue.</p>'}${soft.length ? '<p class="sub">A guess under 70% does not hold the issue back until you confirm it.</p>' : ''}<div class="add"><select class="sel" data-adddep="${x.n}" aria-label="Add an issue that must land first"><option value="">Add an issue that must land first…</option>${options.map((y) => `<option value="${y.n}">${id(y.n)} ${esc(y.title)}</option>`).join('')}</select></div></section>`;
}
function zonesHtml(x) {
  if (x.st === 'e' || S.data === 'none') return '';
  const mine = x.zones.filter((z) => !z.out); const h = (z) => { const n = view.holder.get(z); return n && n !== x.n ? `, held by ${id(n)}` : ''; };
  return `<section class="sec"><h3>Code areas</h3>${mine.map((z) => `<div class="fix"><div class="w"><span title="${esc(ZONES.find((r) => r[0] === z.zone)[2])}">${z.on ? '' : 'Maybe '}${zoneTitle(z.zone)}</span><small>${srcWords(z.src)}${z.on ? h(z.zone) : ''}</small></div>${z.on ? '' : btn('zoneyes', `${x.n}-${z.zone}`, 'Confirm')}${btn('zoneno', `${x.n}-${z.zone}`, z.on ? 'Remove' : 'Dismiss')}</div>`).join('') || '<p class="none">None. It can run beside anything.</p>'}<div class="add"><select class="sel" data-addzone="${x.n}" aria-label="Add a code area"><option value="">Add a code area…</option>${ZONES.filter(([z]) => !mine.some((m) => m.zone === z)).map(([z, t]) => `<option value="${z}">${t}</option>`).join('')}</select></div></section>`;
}
function placeHtml(x) {
  if (inFlight(x) || x.st === 'e' || S.data === 'none') return '';
  const pulled = dependentsOf(x).filter((d) => x.rank && (d.rank ?? 999) < x.rank).sort((a, b) => a.rank - b.rank)[0];
  return `<section class="sec"><h3>Its place</h3><p>${x.rank === null ? 'Not ranked yet. The next pass reads it.' : `Number ${x.pos} in pickup order. ${esc(x.why)}${pulled ? ` It moved up from ${x.rank} because ${id(pulled.n)} waits for it.` : ''}`}</p></section>`;
}
const epicLine = (x) => (x.epic ? `<p class="sub">Part of <button class="lk" data-pick="${x.epic}">${id(x.epic)} ${get(x.epic).title}</button></p>` : '');
const slot = (focus, deep) => `<div class="mapslot" data-focus="${focus}" data-deep="${deep ? 1 : ''}"></div>`;
function panel() {
  const x = get(S.sel); if (!x || !S.open) return '';
  const back = S.back.length ? `<button class="iconbtn" data-act="back" aria-label="Back to ${id(S.back.at(-1))}" title="Back to ${id(S.back.at(-1))}">${I('arrow-left')}</button>` : '';
  const m = S.full ? '' : `<section class="sec"><h3>${x.st === 'e' ? 'Its order' : 'Around it'}<button class="btn r" data-act="full">${I('maximize')}Full map</button></h3><div style="padding-top:6px">${slot(x.n, false)}</div></section>`;
  return `<aside class="panel scroll" aria-label="${id(x.n)}"><div class="ph">${back}<span class="id">${id(x.n)}</span>${statusHtml(view.by.get(x.n))}<button class="iconbtn" data-act="close" aria-label="Close">${I('x')}</button></div><h2>${esc(x.title)}</h2>${epicLine(x)}${whyHtml(x)}${doButtons(x)}${m}${waitsHtml(x)}${zonesHtml(x)}${placeHtml(x)}</aside>`;
}

// ── The full map (direction C, and "Full map" in A and B) ──
function mapPage() {
  const x = get(S.sel); const epic = x.st === 'e' ? x.n : x.epic; const whole = epic && (x.st === 'e' || S.scope === 'epic'); const focus = whole ? epic : x.n;
  const f = get(focus); const lines = mapStyle() === 'lines';
  const back = S.dir === 'c' ? (narrow() ? '<button class="btn" data-act="rail">All issues</button>' : '') : `<button class="btn" data-act="unfull">${I('arrow-left')}Back to the ${S.dir === 'a' ? 'list' : 'areas'}</button>`;
  const key = lines && S.data !== 'none' ? `<div class="key"><span><svg viewBox="0 0 24 8"><path d="M0 4H24"/></svg>must land first</span><span><svg viewBox="0 0 24 8"><path d="M0 4H24" stroke-dasharray="4 4"/></svg>a guess, does not hold it back</span>${whole ? '' : '<span><i></i>same code area, one at a time</span>'}</div>` : '';
  return `<div class="maphd">${back}<h2>${whole ? (lines ? 'The whole epic' : `${id(focus)} ${esc(f.title)}`) : `Around ${id(focus)}`}</h2>${epic && x.st !== 'e' && S.data !== 'none' ? `<div class="r"><div class="seg2" role="group" aria-label="Map shows">${[['epic', 'Whole epic'], ['issue', `Only ${id(x.n)}`]].map(([v, t]) => `<button data-set="scope:${v}" aria-pressed="${S.scope === v}">${t}</button>`).join('')}</div></div>` : ''}</div>${slot(focus, true)}${key}`;
}
function mapFirst() {
  const x = get(S.sel);
  const groups = [['epics', 'Epics', db.nodes.filter((y) => y.st === 'e')], ...LANES.map(([k, t]) => [k, t, rowsOf(k)]), ...GROUPS.map(([k, t]) => [k, t, rowsOf(k).filter((y) => y.st !== 'e')])].map((g) => [g[0], g[1], g[2].filter(matches)]).filter((g) => g[2].length && !(S.data === 'none' && GROUPS.some(([k]) => k === g[0])));
  const shut = (k) => (S.shut[k] ?? ['needsPlan', 'held', 'queued'].includes(k)) && !S.q;
  const rail = !narrow() || S.rail ? `<div class="rail"><div class="toolbar"><label class="find">${I('search')}<input type="search" data-q value="${esc(S.q)}" placeholder="Find an issue" aria-label="Find an issue"></label>${narrow() ? `<button class="iconbtn" data-act="rail" aria-label="Close the list">${I('x')}</button>` : ''}</div><div class="list scroll" data-keep="rail">${groups.map(([k, t, r]) => `<button class="lane" id="g-${k}" data-shutc="${k}" aria-expanded="${!shut(k)}">${I(shut(k) ? 'chevron-right' : 'chevron-down')}<b>${t}</b> · ${r.length}</button>${shut(k) ? '' : r.map((y) => `<div class="rr" role="button" tabindex="0" data-row="${y.n}" ${current(y.n)}><span class="id">${hit(id(y.n))}</span><span class="title">${hit(y.title)}</span>${y.st === 'e' ? '' : statusHtml(view.by.get(y.n))}</div>`).join('')}`).join('') || '<div class="state">No issue matches.</div>'}</div></div>` : '';
  return `${rail}<div class="mapcol"><div class="pg scroll" data-keep="map">${mapPage()}</div><section class="strip scroll" aria-label="${id(x.n)}" data-keep="strip"><div class="g"><div><h2><span class="id">${id(x.n)}</span> ${esc(x.title)}</h2>${whyHtml(x)}${doButtons(x)}</div><div>${x.st === 'e' ? '' : waitsHtml(x)}</div><div>${zonesHtml(x)}${placeHtml(x)}</div></div></section></div>`;
}

// ── Forecast: Waves and Lanes, each delayed block says why ──
const reasonWords = (r) => (!r ? '' : r.kind === 'after' ? `After ${id(r.n)} lands` : `After ${id(r.n)}, same area: ${zoneTitle(r.zone)}`);
function forecastView() {
  if (S.data === 'none') return '<div class="card"><div class="state">There is no forecast until the backlog is ranked.</div></div>';
  const fc = forecast(); const queue = fc.blocks.filter((b) => !b.now);
  const top = `<div class="maphd"><div class="seg2" role="group" aria-label="Forecast shape">${[['waves', 'Waves'], ['lanes', 'Lanes']].map(([v, t]) => `<button data-set="sub:${v}" aria-pressed="${S.sub === v}">${t}</button>`).join('')}</div><span class="mut">${queue.length ? `A model of ${SLOTS} agent slots. Sizes stand in for time, so read the order, not the hours.` : ''}</span></div>`;
  if (!queue.length) return `${top}<div class="card"><div class="state">Nothing is due to start. ${rowsOf('notReleased').length} planned issues wait for your release.<button class="btn strong" data-go="notReleased">Show them</button></div></div>`;
  const never = fc.never.length ? `<section class="turn"><h4>No turn yet <span>held by a decision, not by work</span></h4><div class="tgrid">${fc.never.map((x) => fbox(x, view.by.get(x.n).head, 'need', view.by.get(x.n).rest)).join('')}</div></section>` : '';
  if (S.sub === 'lanes') return `${top}<div class="gantt scroll">${Array.from({ length: SLOTS }, (_, s) => `<div class="gl"><span>Slot ${s + 1}</span><div>${fc.blocks.filter((b) => b.slot === s).map((b) => `<button class="gb ${b.now ? 'now' : ''} ${S.sel === b.x.n && S.open ? 'sel' : ''}" data-pick="${b.x.n}" style="left:${(b.start / fc.end) * 100}%;width:calc(${((b.end - b.start) / fc.end) * 100}% - 4px)" title="${esc(`${id(b.x.n)} ${b.x.title}. ${reasonWords(b.reason)}`)}"><span><span class="id" style="display:inline">${id(b.x.n)}</span>${b.end - b.start > 1.6 ? ` ${esc(b.x.title)}` : ''}</span><small>${b.now ? view.by.get(b.x.n).head : reasonWords(b.reason) || 'When a slot opens'}</small></button>`).join('')}</div></div>`).join('')}</div><div style="margin-top:14px">${never}</div>`;
  const done = new Set(); const waves = []; let left = queue.map((b) => b.x).sort((a, b) => a.pos - b.pos); const why = new Map();
  while (left.length) {
    const used = new Map(waves.length ? [] : db.nodes.filter(inFlight).flatMap((x) => areas(x).map((z) => [z, x.n]))); const w = [];
    for (const x of left) {
      const b = blockersOf(x).find((e) => !done.has(e.from)); if (b) { why.set(x.n, { kind: 'after', n: b.from }); continue; }
      const z = areas(x).find((a) => used.has(a)); if (z) { why.set(x.n, { kind: 'area', n: used.get(z), zone: z }); continue; }
      if (w.length < SLOTS) { w.push(x); areas(x).forEach((a) => used.set(a, x.n)); }
    }
    if (!waves.length) db.nodes.filter(inFlight).forEach((x) => done.add(x.n));
    w.forEach((x) => done.add(x.n)); waves.push(w); left = left.filter((x) => !w.includes(x));
  }
  const sec = (h, s, list) => `<section class="turn"><h4>${h} <span>${s}</span></h4><div class="tgrid">${list}</div></section>`;
  return `${top}${sec('Running now', '', db.nodes.filter(inFlight).map((x) => { const v = view.by.get(x.n); return fbox(x, v.head, v.tone, v.rest); }).join(''))}${waves.map((w, i) => sec(`Wave ${i + 1}`, i ? 'when the wave above has landed' : 'as slots open', w.map((x) => fbox(x, reasonWords(why.get(x.n)) || 'Nothing holds it back', 'wait')).join(''))).join('')}${never}`;
}
const fbox = (x, words, tone, rest = '') => `<button class="box flow ${S.sel === x.n && S.open ? 'sel' : ''}" data-pick="${x.n}" title="${esc(`${id(x.n)} ${x.title}. ${words}`)}"><span class="l1"><span class="id">${id(x.n)}</span><span class="t">${esc(x.title)}</span></span><span class="l2 status" data-tone="${tone}"><i class="dot"></i><span class="statusText"><b>${esc(words)}</b>${esc(rest)}</span></span></button>`;

// ── Render ──
function fillMaps() {
  $$('.mapslot').forEach((el) => {
    const f = Number(el.dataset.focus); const W = Math.floor(el.clientWidth); if (!W || !get(f)) return;
    el.innerHTML = S.data === 'none' ? '<p class="mapnote">The map appears after the first ranking pass.</p>' : mapStyle() === 'lines' ? linesMap(f, S.sel, W, Boolean(el.dataset.deep)) : turnsMap(f, S.sel, Boolean(el.dataset.deep));
  });
}
function render(opts = {}) {
  if (!get(S.sel)) S.sel = view.order[0]?.n;
  chrome();
  const keep = Object.fromEntries($$('[data-keep]').map((e) => [e.dataset.keep, e.scrollTop]));
  const act = document.activeElement; const fk = act?.closest('#app') ? Object.entries(act.dataset).map(([k, v]) => `[data-${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}="${CSS.escape(v)}"]`).join('') : ''; const caret = act?.selectionStart;
  document.body.classList.toggle('still', Boolean($('.panel')));
  let body;
  if (S.tab === 'forecast') body = `<div class="pg scroll" data-keep="fc">${forecastView()}</div>${panel()}`;
  else if (S.dir === 'c') body = mapFirst();
  else body = `<div class="pg scroll" data-keep="${S.full ? 'map' : 'list'}">${S.full ? mapPage() : S.dir === 'a' ? listView() : areaView()}</div>${panel()}`;
  $('#main').innerHTML = `${header()}${S.data === 'none' ? '<div class="figs" style="padding:5px;display:block"></div>' : facts()}<div class="bd">${body}</div>`;
  fillMaps();
  $$('[data-keep]').forEach((e) => { if (keep[e.dataset.keep] && !opts.top) e.scrollTop = keep[e.dataset.keep]; });
  if (fk) { const el = $(`#app ${fk}`); el?.focus({ preventScroll: true }); if (caret != null && el?.setSelectionRange) try { el.setSelectionRange(caret, caret); } catch { /* not a text field */ } }
  saveHash();
}

// ── Actions ──
let undoState = null; let toastTimer;
function toast(text, undo) {
  const t = $('#toast'); t.hidden = false; t.innerHTML = `<span>${text}</span>${undo ? '<button data-act="undo">Undo</button>' : ''}`;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 7000);
}
function change(fn, text) { const before = JSON.stringify(db); const said = fn(); if (said === false) return; undoState = before; compute(); render(); toast(typeof text === 'function' ? text() : text, true); }
const nowSays = (n) => { const x = get(n); const v = view.by.get(n); return `${id(n)} is now: ${v.head}${v.rest}.${x && v.group === 'next' && view.free <= 0 ? ' It starts when a slot opens.' : ''}`; };
function pick(n, fromMap) {
  if (n !== S.sel && fromMap && S.open) S.back.push(S.sel); else if (!fromMap) S.back = [];
  S.sel = n; S.open = true; S.rail = false; render(); const p = $('.panel'); if (p) p.scrollTop = 0;
}
const waitsFor = (a, b, seen = new Set()) => { if (a === b) return true; if (seen.has(a)) return false; seen.add(a); const x = get(a); return x ? blockersOf(x).some((e) => waitsFor(e.from, b, seen)) : false; };
const DO = {
  start(n) { const x = get(n); const v = view.by.get(n); const warn = v.group === 'blocked' ? ` although ${id(v.wait[0])} has not landed` : v.group === 'zone' ? ` although ${id(v.holder)} works in the same area` : ''; change(() => { x.st = 'b'; x.head = ''; x.rest = 'starting'; x.age = 'now'; }, `${id(n)} started${warn}.`); },
  release(n) { change(() => { get(n).st = 'p'; }, () => nowSays(n)); },
  unpark(n) { change(() => { get(n).st = 'p'; }, () => nowSays(n)); },
  park(n) { change(() => { get(n).st = 'k'; }, `${id(n)} is parked. It is skipped until you unpark it.`); },
  plan(n) { change(() => { get(n).st = 'x'; }, `${id(n)} was planned (the mockup skips the planning). It still needs your release.`); },
  decide(n) { change(() => { get(n).st = 'x'; }, `The objection on ${id(n)} is settled. It still needs your release.`); },
  land(n) {
    let started;
    change(() => { const x = get(n); const was = inFlight(x); db.nodes = db.nodes.filter((y) => y !== x); if (was) { compute(); started = view.free > 0 && rowsOf('next')[0]; if (started) { started.st = 'b'; started.rest = 'starting'; started.age = 'now'; } } if (S.sel === n) S.sel = started ? started.n : S.back.pop() || rowsOf('blocked')[0]?.n; S.back = S.back.filter((b) => b !== n); }, () => `${id(n)} landed.${started ? ` ${id(started.n)} started in its slot.` : ''}`);
  },
  confirm(ref) { const [a, b] = ref.split('-').map(Number); if (waitsFor(a, b)) { toast(`${id(a)} already waits for ${id(b)}, so this would be a circle.`); return; } change(() => { const e = db.edges.find((q) => q.from === a && q.to === b); e.on = true; e.src = 'you'; }, () => nowSays(b)); },
  dismiss(ref) { const [a, b] = ref.split('-').map(Number); change(() => { db.edges.find((q) => q.from === a && q.to === b).dismissed = true; }, () => (get(b).st === 'e' ? `${id(b)} no longer waits for ${id(a)}.` : nowSays(b))); },
  zoneyes(ref) { const [n, z] = ref.split('-'); change(() => { const e = get(Number(n)).zones.find((q) => q.zone === z); e.on = true; e.src = 'you'; }, () => nowSays(Number(n))); },
  zoneno(ref) { const [n, z] = ref.split('-'); change(() => { get(Number(n)).zones.find((q) => q.zone === z).out = true; }, () => nowSays(Number(n))); },
};
function openMenu(at, html) { const m = $('#menu'); m.innerHTML = html; m.hidden = false; const r = m.getBoundingClientRect(); m.style.left = `${Math.max(8, Math.min(at.x, innerWidth - r.width - 8))}px`; m.style.top = `${Math.max(8, Math.min(at.y, innerHeight - r.height - 8))}px`; $('button', m)?.focus(); }
function issueMenu(n, at) {
  const x = get(n); const g = view.by.get(n).group; const i = (d, t) => `<button role="menuitem" data-do="${d}" data-n="${n}">${t}</button>`;
  const pickup = [x.st === 'x' && i('release', 'Release, start in its turn'), ['next', 'blocked', 'zone', 'notReleased', 'needsPlan', 'queued'].includes(g) && i('park', 'Park'), x.st === 'k' && i('unpark', 'Unpark')].filter(Boolean);
  openMenu(at, `${pickup.length ? `<p>Pickup</p>${pickup.join('')}<hr>` : ''}${['next', 'blocked', 'zone', 'notReleased'].includes(g) ? i('start', 'Start now') : ''}<button role="menuitem" data-mapof="${n}">Show on the map</button><button role="menuitem" data-toast="The issue opens in its drawer, as it does on Project Home.">Open issue</button>${inFlight(x) || x.st === 'e' ? '' : `<button role="menuitem" data-toast="${id(n)} is in order book ${BOOK}.">Add to order book ${BOOK}</button>`}${x.st === 'e' ? '<button role="menuitem" data-toast="This opens the preview that the epic dialog already has.">Make an order book from it…</button>' : `<hr><p>Mockup only</p>${i('land', 'Pretend it lands')}`}`);
}
const go = (g) => {
  if (S.tab !== 'main') S.tab = 'main'; S.full = 0; if (S.dir === 'a') { S.chip = g === 'waiting' || g === 'notReleased' ? g : 'all'; S.q = ''; S.cond = ''; } if (S.dir === 'b' && g === 'notReleased') S.shut.notReleased = true; if (S.dir === 'c') { if (narrow()) S.rail = true; S.shut[g] = false; }
  render(); const el = $(`#g-${S.dir === 'a' && S.chip !== 'all' ? 'backlog' : g === 'waiting' ? 'blocked' : g}`) || $('#g-backlog') ; el?.scrollIntoView({ block: 'start' }); if (S.dir === 'b' && g !== 'notReleased') $('.pg').scrollTop = 0;
};

addEventListener('click', (ev) => {
  const t = ev.target.closest('button,[data-row],a'); const menu = $('#menu'); const inMenu = ev.target.closest('#menu'); if (!inMenu || t) menu.hidden = true;
  if (!t) return; const d = t.dataset;
  if (d.set) { const [k, v] = d.set.split(':'); if (k === 'data') { S.data = v; reset(v); compute(); S.back = []; S.chip = 'all'; S.sel = v === 'none' ? 212 : 236; S.open = v !== 'none' && !narrow(); } else S[k] = v; if (k === 'size') { S.open = v !== 'phone'; S.rail = false; } if (k === 'dir') { S.full = 0; S.tab = 'main'; S.rail = false; S.chip = 'all'; S.q = ''; S.cond = ''; if (!narrow()) S.open = true; } if (k === 'tab') S.full = 0; render({ top: k === 'dir' || k === 'tab' || k === 'size' }); return; }
  if (d.menu) { const r = t.getBoundingClientRect(); issueMenu(Number(d.menu), { x: r.right - 210, y: r.bottom + 4 }); return; }
  if (d.do) { DO[d.do](/^\d+$/.test(d.n) ? Number(d.n) : d.n); return; }
  if (d.mapof) { S.sel = Number(d.mapof); S.open = !narrow(); S.back = []; S.tab = 'main'; S.rail = false; if (S.dir !== 'c') S.full = 1; render({ top: true }); return; }
  if (d.toast) { toast(d.toast); return; }
  if (d.guess) { pick(Number(d.guess.split('-')[1]), true); $$('.fix').find((f) => $('[data-do=confirm]', f))?.scrollIntoView({ block: 'center' }); $('.fix [data-do=confirm]')?.focus(); return; }
  if (d.box || d.pick) { pick(Number(d.box || d.pick), true); return; }
  if (d.row) { pick(Number(d.row)); return; }
  if (d.go) { go(d.go); return; }
  if (d.sort) { if (S.sort === d.sort && t.closest('.head')) S.desc = !S.desc; else { S.sort = d.sort; S.desc = false; } render(); return; }
  if (d.chip) { S.chip = d.chip; render(); return; }
  if (d.more) { S.more[d.more] = true; render(); return; }
  if (d.shut) { S.shut[d.shut] = !S.shut[d.shut]; render(); return; }
  if (d.shutc) { S.shut[d.shutc] = t.getAttribute('aria-expanded') === 'true'; render(); return; }
  const A = { about: () => about(), closeabout: () => $('#about').close(), close: () => { S.open = false; S.back = []; render(); }, back: () => { S.sel = S.back.pop(); render(); }, full: () => { S.full = 1; if (narrow()) S.open = false; render({ top: true }); }, unfull: () => { S.full = 0; render(); }, rail: () => { S.rail = !S.rail; render(); }, clear: () => { S.q = ''; S.cond = ''; S.chip = 'all'; render(); },
    undo: () => { db = JSON.parse(undoState); compute(); render(); $('#toast').hidden = true; },
    pagemenu: () => { const r = t.getBoundingClientRect(); openMenu({ x: r.right - 230, y: r.bottom + 4 }, '<button role="menuitem" data-toast="A pass started. It reads only the issues that changed since the last one.">Update changed issues</button><button role="menuitem" data-toast="A full pass started. It reads every open issue, so it takes longer and costs more.">Rank every issue again</button><button role="menuitem" data-toast="This opens the list of code areas: name, paths, add, delete.">Edit code areas…</button><hr><button role="menuitem" data-toast="The page asks before it deletes the ranking. Your own corrections are deleted with it.">Delete the ranking…</button>'); } }[d.act];
  A?.();
});
addEventListener('contextmenu', (ev) => { const r = ev.target.closest('[data-row],[data-box]'); if (!r) return; ev.preventDefault(); issueMenu(Number(r.dataset.row || r.dataset.box), { x: ev.clientX, y: ev.clientY }); });
addEventListener('input', (ev) => { if ('q' in ev.target.dataset) { S.q = ev.target.value; render(); } });
addEventListener('change', (ev) => {
  const { dataset: d, value: v } = ev.target; if (!v && !('cond' in d)) return;
  if ('cond' in d) { S.cond = v; render(); } else if ('sortsel' in d) { S.sort = v; S.desc = false; render(); }
  else if (d.adddep) { const n = Number(d.adddep); const a = Number(v); if (waitsFor(a, n)) { ev.target.value = ''; toast(`${id(a)} already waits for ${id(n)}, so this would be a circle.`); } else change(() => { db.edges = db.edges.filter((e) => !(e.from === a && e.to === n)); db.edges.push({ from: a, to: n, src: 'you', on: true }); }, () => nowSays(n)); }
  else if (d.addzone) { const x = Number(d.addzone); change(() => { const y = get(x); y.zones = y.zones.filter((z) => z.zone !== v); y.zones.push({ zone: v, src: 'you', on: true }); }, () => nowSays(x)); }
});
addEventListener('keydown', (ev) => {
  if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.matches('[data-row]')) { ev.preventDefault(); pick(Number(ev.target.dataset.row)); }
  if (ev.key === 'Escape' && !$('#about').open) { if (!$('#menu').hidden) $('#menu').hidden = true; else if (S.open && S.dir !== 'c') { S.open = false; render(); } }
  if (['ArrowDown', 'ArrowUp'].includes(ev.key) && ev.target.closest('#menu,[data-row]')) { ev.preventDefault(); const list = $$(ev.target.closest('#menu') ? '#menu button' : '#main [data-row]'); list[list.indexOf(ev.target) + (ev.key === 'ArrowDown' ? 1 : -1)]?.focus(); }
});
addEventListener('mouseover', (ev) => { const b = ev.target.closest?.('.map .box[data-box]'); $$('.map.hov').forEach((m) => { m.classList.remove('hov'); $$('path.on', m).forEach((p) => p.classList.remove('on')); }); if (!b) return; const m = b.closest('.map'); const ps = $$('path[data-e]', m).filter((p) => p.dataset.e.split(' ').includes(b.dataset.box)); if (ps.length) { m.classList.add('hov'); ps.forEach((p) => p.classList.add('on')); } });
let lastW = innerWidth; addEventListener('resize', () => { if (innerWidth !== lastW) { lastW = innerWidth; render(); } });

function about() {
  const went = [['List, DAG and Forecast tabs', 'List and Forecast stay. The DAG tab becomes the map of one issue or epic.'], ['Project picker', 'The project comes from the sidebar, as on every project page.'], ['Update changed, Re-rank all, Clear', 'Update changed stays in the header. The other two are in its menu, with plainer names.'], ['Pass running and pass failed lines', 'They stay as they are, directly under the header. Not drawn here.'], ['Status chips and In pipeline', 'The same chips as Project Home. In pipeline becomes the rows at the top.'], ['Needs refinement, Stale, Not ranked yet', 'The menu beside the filter box, with counts.'], ['Importance and Has PRD filters', 'Dropped. Pickup does not use them, and the pickup order already includes importance.'], ['Rationale side panel', 'The issue panel, under Its place.'], ['Add to an order book', 'The right-click menu of a row.'], ['Waves and Lanes', 'Forecast. Each delayed block now says what it waits for.']];
  $('#about').innerHTML = `<header><h2 id="about-h">Compare and decide</h2><button class="iconbtn" data-act="closeabout" aria-label="Close">${I('x')}</button></header>
  <p><b style="font-weight:600">My recommendation is A with the Lines map.</b> The page must first answer "why is this not running", and A does that in every row before you click. It extends the table that Project Home already uses, so the two pages cannot drift apart. The full map of C is one click away inside A.</p>
  <p>Choose B instead if waits for a code area turn out to be most of the waits you act on. Choose C if you mainly plan by epic.</p>
  <h3>The page</h3><div class="tw"><table><tr><th style="width:21%">Direction</th><th>Strong</th><th>Weak</th></tr>${Object.values(DIRS).map((d) => `<tr><th>${d.name}${d.rec ? ' (recommended)' : ''}</th><td>${d.good}</td><td>${d.cost}</td></tr>`).join('')}</table></div>
  <h3>The map</h3><p>Both styles run from top to bottom, use wide, flat boxes and always fit the width. Either one works in every direction; use Map style in the dark bar.</p><div class="tw"><table>${Object.entries(MAPS).map(([k, [n, t]]) => `<tr><th style="width:21%">${n}${k === 'lines' ? ' (recommended)' : ''}</th><td>${t}</td></tr>`).join('')}</table></div>
  <h3>Two differences from the plan, for you to approve</h3><ul style="list-style:disc;padding-left:18px;max-width:80ch"><li><b style="font-weight:500">Starts next keeps its line when every slot is busy.</b> The plan calls these issues "Waiting for a free agent slot", so on a busy project Starts next would be empty. Here they stay in Starts next with their number in line, and the header says that all slots are in use.</li><li><b style="font-weight:500">The shared table gets one more width.</b> Between 640 and 1000 pixels it keeps one line per issue and hides the number, size and age. Today it changes to two lines there. Project Home would change with it.</li></ul>
  <h3>Things to try</h3><ul style="list-style:disc;padding-left:18px"><li>Open FRN-236 and confirm the guess about FRN-219. Its sentence and its map change.</li><li>Press Merge on FRN-203. The slot goes to the first issue in line.</li><li>Open FRN-261. It is stuck because its blocker is parked, which only you can change.</li><li>Open FRN-287. It is a dull issue that moved up because a valuable one waits for it.</li></ul>
  <h3>Where everything on today's page went</h3><div class="tw"><table>${went.map(([a, b]) => `<tr><th style="width:34%">${a}</th><td>${b}</td></tr>`).join('')}</table></div>`;
  $('#about').showModal(); $('#about').scrollTop = 0;
}
if (location.hash.includes('about')) { render(); about(); } else render();
document.fonts?.ready.then(fillMaps);
