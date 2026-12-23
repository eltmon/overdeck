// ── State shared by every panel, so one click compares all of them ───────────
const byId = new Map(CONVS.map((c) => [c.id, c]));
const S = {
  dark: matchMedia('(prefers-color-scheme: dark)').matches, look: 'broadsheet', width: 320,
  show: new Set(['today', 'a', 'b', 'c']), solo: 'a',
  open: new Set(CONVS.map((c) => c.id).filter((id) => id !== 'pol')), // #7107: successor groups open, lanes-only groups closed
  sel: 'exp3', multi: new Set(), anchor: null, tab: 'all', sort: 'activity', hover: null,
};
const PANELS = {
  today: { name: 'Today', best: 'What ships now, with the real sizes and colors.', cost: 'Archived children and unread are not shown at all.' },
  a: { name: 'A · Branches', best: 'Best at exact parentage: one unbroken line from each child to its parent.', cost: 'A long chain of successors moves right and shortens its titles.' },
  b: { name: 'B · Thread', best: 'Best at continued work: successors share one line and one left edge.', cost: 'A second successor of the same conversation needs a side branch.' },
  c: { name: 'C · Families', best: 'Best at big lane runs: the parent stays in view, and problems come first.', cost: 'It reorders rows, and it changes how the list scrolls.' },
};
const ROLE = { builder: 'Builder', critic: 'Critic', verifier: 'Verifier', play: 'Play' };
const alive = (c) => ['working', 'background', 'compacting', 'idle', 'needs', 'stalled'].includes(c.st);
const live = (c) => ['working', 'background', 'compacting'].includes(c.st);
const problem = (c) => ['needs', 'stalled', 'spawnfailed'].includes(c.st) || ['blocked', 'failed'].includes(c.report);
const STATUS = { working: 'Working', background: 'Waiting on 1 background task', compacting: 'Compacting', idle: 'Idle', ended: 'Ended', needs: 'Needs your input', stalled: 'Agent stalled', spawnfailed: 'Spawn failed', offline: 'Offline' };
const activity = (c) => ({ working: 'Working', compacting: 'Working', background: 'Waiting', needs: 'Needs you', stalled: 'Stalled', spawnfailed: 'Spawn failed', offline: c.ago })[c.st] || c.ago;
const esc = (s) => String(s).replace(/[&<>"]/g, (x) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[x]);
const icon = (name, size = 12, cls = '') => `<svg class="i ${cls}" width="${size}" height="${size}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const brand = (c, size = 11) => `<svg class="i" width="${size}" height="${size}" aria-hidden="true"><use href="#b-${c.h}"/></svg>`;
const plural = (k, one, many = one + 's') => `${k} ${k === 1 ? one : many}`;

// ── Tree ─────────────────────────────────────────────────────────────────────
const parentOf = (c) => byId.get(c.critic || c.p) || null;
const order = (a, b) => Number(alive(b)) - Number(alive(a)) || a.order - b.order; // today's sibling order
const kids = (c) => CONVS.filter((k) => parentOf(k) === c && !k.archived && !k.gone).sort(order);
const lanesOf = (c) => kids(c).filter((k) => k.lane);
const nextOf = (c) => kids(c).filter((k) => !k.lane);
const archivedOf = (c) => CONVS.filter((k) => parentOf(k) === c && k.archived);
const below = (c) => kids(c).flatMap((k) => [k, ...below(k)]);
const rootOf = (c) => (parentOf(c) ? rootOf(parentOf(c)) : c);
const pathOf = (c) => (parentOf(c) ? [...pathOf(parentOf(c)), c] : [c]);
const latestOf = (root) => below(root).filter((c) => !c.lane).sort((a, b) => Number(alive(b)) - Number(alive(a)) || b.order - a.order)[0] || null;
function roots() {
  const list = CONVS.filter((c) => !parentOf(c) && !c.gone && !c.archived && (S.tab === 'all' || c.fav));
  if (S.sort === 'alpha') list.sort((a, b) => a.t.localeCompare(b.t));
  if (S.sort === 'created') list.sort((a, b) => b.no - a.no);
  const needs = (c) => [c, ...below(c)].some((k) => k.st === 'needs');
  return { needs: list.filter(needs), inbox: list.filter((c) => !needs(c) && !c.settled), settled: list.filter((c) => !needs(c) && c.settled) };
}
function counts(c, all = below(c)) {
  const lanes = all.filter((k) => k.lane), next = all.filter((k) => !k.lane);
  const working = all.filter((k) => k.st === 'working' || k.st === 'compacting').length, needs = all.filter((k) => k.st === 'needs').length, reported = lanes.filter((k) => k.report).length;
  return [next.length && plural(next.length, 'successor'), lanes.length && plural(lanes.length, 'lane'), working && `${working} working`, needs && `${needs} needs you`, reported && `${reported} reported`].filter(Boolean).join(' · ');
}

// ── Shared row pieces ────────────────────────────────────────────────────────
function glyph(c, size = 12) {
  const g = {
    working: icon('loader-circle', size, 'live spin'), compacting: icon('scissors', size, 'live'), background: icon('hourglass', size, 'live'),
    needs: icon('triangle-alert', size, 'needs pulse'), stalled: icon('circle-alert', size, 'stuck'), spawnfailed: icon('circle-alert', size, 'stuck'),
    idle: '<i class="dot full"></i>', ended: '<i class="dot"></i>', offline: '<i class="dot"></i>',
  }[c.st];
  return `<span class="st" title="${esc(STATUS[c.st])}"><span class="sr">${esc(STATUS[c.st])}. </span>${g}</span>`;
}
const model = (c) => `<span class="model" title="Harness ${HARNESS[c.h]} · Model ${c.m}">${brand(c)}<span class="mn">${c.m}</span></span>`;
const verdictText = ([v, d], raw) => { const t = raw ? v : v.replace('_', ' '); return v === 'pending' ? 'PENDING' : d ? `${t} ${d}` : t; };
function badge(c) {
  const v = c.verdict || c.latestVerdict;
  if (c.report && !(c.verdict && ['critic', 'verifier'].includes(c.role)) && !(c.latestVerdict && c.report === 'done')) return `<span class="badge ${{ done: 'done', blocked: 'needs', failed: 'stuck' }[c.report]}">${c.report.toUpperCase()}</span>`;
  if (v) return `<span class="badge ${['WOWED', 'PASS'].includes(v[0]) ? 'done' : ''}" title="${c.latestVerdict ? 'Newest critic verdict' : 'Verdict'}">${verdictText(v)}</span>`;
  return '';
}
const pr = (c) => (c.pr ? `<span class="pr" title="Pull request #${c.pr}, open, checks passing">${icon('git-pull-request', 10)}#${c.pr}</span>` : '');
const machine = (c) => (c.machine ? `<span class="chip" title="Runs on ${c.machine}, which is offline">${icon('monitor-smartphone', 10)}<span>${c.machine}</span></span>` : '');
const money = (c) => (c.cost ? `<span class="num" title="Total cost">$${c.cost.toFixed(2)}</span>` : '');
const diff = (c) => (c.add ? `<span class="num" title="Lines added and removed">+${c.add} −${c.del}</span>` : '');
const unread = (c) => (c.unread ? '<span class="unread" title="Unread"><span class="sr">Unread. </span></span>' : '');
const act = (c) => { const t = activity(c); return `<span class="${/\d/.test(t) ? 'num' : ''}">${t}</span>`; };
const latestTag = (c) => (latestOf(rootOf(c)) === c ? '<span class="latest">Latest</span>' : '');
function meta(c, lead = '', noModel = false) {
  const items = c.machine ? [machine(c), act(c)] : [act(c), pr(c), money(c), diff(c)];
  return `<span class="l2"><span class="items">${lead}${items.join('')}</span>${noModel ? '' : model(c)}</span>`;
}
const note = (c) => (c.machine ? '<span class="note"><span>Offline, no saved copy</span></span>' : c.fallback ? `<span class="note" title="Fallback: ${c.fallback}">${icon('info', 10)}<span>Handoff failed. Started from a summary instead.</span></span>` : '');
const from = (c) => (c.p && !c.lane ? `<span class="from">Continued from <a data-go="${c.p}" title="${esc(byId.get(c.p).t)}">${esc(byId.get(c.p).t)}</a></span>` : '');
const title = (c) => `<span class="t">${unread(c)}<span class="tt">${esc(c.t)}</span></span>`;
const key = (c) => `<span class="key" title="${esc(`${ROLE[c.role]} ${c.key}, iteration ${c.it}`)}">${esc(c.key)}</span>`;
const star = (c) => (c.fav ? `<span class="fav" title="Favorite">${icon('star', 11, 'fill')}</span>` : '');
function actions(c) {
  const b = (a, i, label, x = '') => `<button tabindex="-1" data-act="${a}" class="${x}" title="${label}" aria-label="${label}: ${esc(c.t)}">${icon(i, 13)}</button>`;
  if (c.archived) return '';
  return `<span class="acts">${parentOf(c) ? '' : b('settle', c.settled ? 'square-check-big' : 'square', c.settled ? 'Unsettle' : 'Settle', 'wide')}${alive(c) ? b('stop', 'x', 'Stop agent') : ''}${b('fav', 'star', c.fav ? 'Remove from favorites' : 'Add to favorites', c.fav ? 'on wide' : 'wide')}${b('beside', 'columns-2', 'Open beside', 'wide')}${b('menu', 'ellipsis-vertical', 'More actions', 'kebab')}</span>`;
}
const chevron = (open, hidden) => `<span class="chev ${open ? 'open' : ''}" ${hidden ? '' : 'data-act="toggle"'}>${hidden ? '' : icon('chevron-right', 12)}</span>`;
function item(c, { level, cls = '', style = '', open = null, body, pre = '', group }) {
  const on = S.sel === c.id, multi = S.multi.has(c.id);
  return `<div role="treeitem" class="row ${cls} ${on ? 'sel' : ''} ${multi ? 'multi' : ''} ${c.archived ? 'arch' : ''} ${c.machine ? 'off' : ''} ${c.unread ? 'is-unread' : ''}" data-id="${c.id}" data-level="${level}" aria-level="${level + 1}" aria-selected="${on || multi}" ${open === null ? '' : `aria-expanded="${open}"`} tabindex="-1" style="${style}">${pre}${S.multi.size && !parentOf(c) ? `<span class="pick" data-act="pick">${icon(multi ? 'square-check-big' : 'square', 13)}</span>` : ''}${body}${actions(c)}</div>`;
}
const isOpen = (id) => S.open.has(id);
const archLine = (c, level, cls, style, pre = '') => {
  const k = `arch:${c.id}`, open = S.open.has(k);
  return `<div role="treeitem" class="row archline ${cls}" data-id="${k}" data-level="${level}" aria-level="${level + 1}" aria-expanded="${open}" tabindex="-1" style="${style}">${pre}${chevron(open)}<span class="main"><span class="quiet">${plural(archivedOf(c).length, 'archived conversation')}</span></span></div>`;
};

// ── Today: ConversationRow.tsx and its CSS, rebuilt ──────────────────────────
function today() {
  const flat = (c) => {
    const slots = `<span class="grid"><span class="${/\d/.test(activity(c)) ? 'num' : ''}">${c.st === 'stalled' ? c.ago : activity(c)}</span><span class="num">${c.add ? `+${c.add} −${c.del}` : ''}</span><span class="num r">${c.cost ? `$${c.cost.toFixed(2)}` : ''}</span><span class="tail">${pr(c)}${c.machine ? `${machine(c)}<span>· offline · no saved copy</span>` : ''}</span></span>`;
    return `<button class="tflat ${S.sel === c.id || S.multi.has(c.id) ? 'tsel' : ''} ${c.machine ? 'toff' : ''} ${c.fav ? 'tfav' : ''}" data-id="${c.id}" title="${c.id}">${alive(c) ? `<span class="tstop" data-act="stop" title="Stop agent">${icon('x', 11)}</span>` : ''}<span data-act="settle" class="tbox" title="Settle">${icon(c.settled ? 'square-check-big' : 'square', 11)}</span>${glyph(c)}<span class="tmain"><span class="tline"><span class="tname">${esc(c.t)}</span>${model(c)}</span>${slots}</span><span class="tacts"><span data-act="beside" title="Open beside">${icon('columns-2', 11)}</span><span data-act="menu" title="More actions">${icon('ellipsis-vertical', 11)}</span></span><span class="tstar ${c.fav ? 'on' : ''}" data-act="fav" title="Favorite">${icon('star', 11, c.fav ? 'fill' : '')}</span></button>`;
  };
  const nested = (c, natural, root) => {
    const depth = Math.min(natural, 2), sel = S.sel === c.id ? 'tsel' : '';
    const flat3 = natural > 2, tail = `<span class="tacts"><span data-act="menu" title="More actions">${icon('ellipsis-vertical', 10)}</span></span><span class="tstar" data-act="fav" title="Favorite">${icon('star', 10)}</span>`;
    if (!c.lane) {
      return `<div class="td${depth}"><button class="tnest tsucc ${sel}" data-id="${c.id}" title="${c.id}">${glyph(c, 10)}<span class="tmain"><span class="tname">${esc(c.t)}</span><span class="tprov">${model(c)}</span>${c.fallback ? `<span class="tprov"><span>Fallback: ${c.fallback}</span></span>` : ''}</span>${tail}</button><div class="tcap"><a data-go="${c.p}">Continued from ${esc(byId.get(c.p).t)}</a>${latestOf(root) === c ? '<b>Latest</b>' : ''}</div></div>`;
    }
    const cap = flat3 ? `<div class="tcap"><span>${c.critic ? 'critic' : 'lane'} of #${parentOf(c).no} · ${c.run}</span></div>` : '';
    return `<div class="td${depth}"><button class="tnest tlane ${sel}" data-id="${c.id}" title="${c.id}">${glyph(c, 10)}<span class="tlc"><span class="tkey">${ROLE[c.role][0]} ${c.key} i${c.it}</span><span class="tlabel" title="${esc(c.t)}">${esc(c.t)}</span>${c.report && !c.verdict ? `<span class="badge ${{ done: 'done', blocked: 'needs', failed: 'stuck' }[c.report]}">${c.report.toUpperCase()}</span>` : ''}${c.verdict || c.latestVerdict ? `<span class="badge ${['WOWED', 'PASS'].includes((c.verdict || c.latestVerdict)[0]) ? 'done' : ''}">${verdictText(c.verdict || c.latestVerdict, true)}</span>` : ''}${c.branch ? `<span class="chip">${icon('git-branch-plus', 10)}<span>${c.branch}</span></span>` : ''}${c.st === 'spawnfailed' ? `<span class="tfail">${icon('circle-alert', 10)}Spawn failed</span>` : ''}</span>${model(c)}${tail}</button>${cap}</div>`;
  };
  const walk = (c, d, root) => kids(c).map((k) => nested(k, d, root) + walk(k, d + 1, root)).join('');
  const group = (c) => {
    const text = counts(c);
    return flat(c) + (text ? `<button class="ttoggle" data-toggle="${c.id}" aria-expanded="${isOpen(c.id)}">${icon(isOpen(c.id) ? 'chevron-down' : 'chevron-right', 12)}${text}</button>${isOpen(c.id) ? walk(c, 1, c) : S.sel && rootOf(byId.get(S.sel)) === c && S.sel !== c.id && !byId.get(S.sel).archived ? nested(byId.get(S.sel), pathOf(byId.get(S.sel)).length - 1, c) : ''}` : '');
  };
  return sections(group);
}

function sections(render) {
  const r = roots();
  const empty = !r.needs.length && !r.inbox.length && !r.settled.length;
  const open = S.open.has('settled');
  return (r.needs.length ? `<div class="sec needs-t">Needs you<span> · ${r.needs.length}</span></div>${r.needs.map(render).join('')}` : '')
    + `<div class="gap"></div>${r.inbox.map(render).join('')}`
    + (r.settled.length ? `<button class="sec" data-toggle="settled" aria-expanded="${open}">${open ? '▾' : '▸'} Settled<span> · ${r.settled.length}</span></button>${open ? r.settled.map(render).join('') : ''}` : '')
    + (empty ? '<p class="empty">No favorites yet. Star a conversation to keep it here.</p>' : '');
}

// ── A · Branches: every row draws its own lines, so the virtual list can keep it ──
function rails(ups, level, last, stub) {
  let h = '';
  ups.forEach((on, k) => { if (on) h += `<i class="v" data-k="${k + 1}" style="--k:${k + 1}"></i>`; });
  if (level) h += `<i class="e" data-k="${level}" style="--k:${level}"></i>${last ? '' : `<i class="v half" data-k="${level}" style="--k:${level}"></i>`}`;
  if (stub) h += `<i class="v stub" data-k="${level + 1}" style="--k:${level + 1}"></i>`;
  return `<span class="rails" aria-hidden="true">${h}</span>`;
}
function dirA() {
  const node = (c, level, ups, last) => {
    const ks = kids(c), arch = archivedOf(c), has = ks.length > 0 || arch.length > 0, open = has && isOpen(c.id);
    const total = open || !has ? '' : counts(c);
    const summary = has && (!level || total) ? `<button class="sum" tabindex="-1" data-act="toggle">${level ? total : counts(c)}</button>` : '';
    const body = `${chevron(open, !has)}${glyph(c)}<span class="main">${c.lane
      ? `<span class="l1">${unread(c)}${key(c)}${badge(c)}</span><span class="lt">${esc(c.t)}</span>${meta(c, `<span>${ROLE[c.role]} <span class="wide">iteration</span> ${c.it}</span>`)}`
      : `<span class="l1">${title(c)}${star(c)}</span>${meta(c, latestTag(c))}${from(c)}${note(c)}`}${summary}</span>`;
    let h = item(c, { level, cls: `a ${has ? 'has' : 'leaf'}`, style: `--d:${level}`, open: has ? open : null, body, pre: rails(ups, level, last, open) });
    if (!open) return h;
    const next = level ? [...ups, !last] : [];
    ks.forEach((k, j) => { h += node(k, level + 1, next, j === ks.length - 1 && !arch.length); });
    if (arch.length) {
      const o = isOpen(`arch:${c.id}`), l = level + 1;
      h += archLine(c, l, 'a has', `--d:${l}`, rails(next, l, true, o));
      if (o) arch.forEach((k, j) => { h += item(k, { level: l + 1, cls: 'a leaf', style: `--d:${l + 1}`, pre: rails([...next, false], l + 1, j === arch.length - 1, false), body: `${chevron(false, true)}<span class="st">${icon('archive', 11)}</span><span class="main"><span class="l1">${title(k)}</span>${meta(k)}</span>` }); });
    }
    return h;
  };
  return sections((c) => node(c, 0, [], true));
}

// ── B · Thread: successors stay on one spine, lanes hang off their launcher ──
function dirB() {
  // depth is how far a row is indented (1 or 2); lv is its real tree level.
  const laneRow = (c, spine, depth, lastInGroup, lv) => {
    const ks = lanesOf(c);
    return item(c, { level: lv, cls: `b lane d${depth} ${spine ? 'spine' : ''} ${lastInGroup && !ks.length ? 'end' : ''}`, style: `--d:${depth}`, open: null,
      body: `<i class="bar"></i>${glyph(c, 11)}<span class="main"><span class="l1">${unread(c)}<span class="role">${ROLE[c.role]} ${c.it}</span>${key(c)}${badge(c)}${model(c)}</span></span>` })
      + ks.map((k, j) => laneRow(k, spine, 2, lastInGroup && j === ks.length - 1, lv + 1)).join('');
  };
  // A second successor of the same conversation leaves the thread as a side branch.
  const sideRow = (c, spine, depth, last, lv) => {
    const ks = kids(c);
    return item(c, { level: lv, cls: `b lane fork d${depth} ${spine ? 'spine' : ''} ${last && !ks.length ? 'end' : ''}`, style: `--d:${depth}`, open: null,
      body: `<i class="bar"></i>${glyph(c, 11)}<span class="main"><span class="l1">${title(c)}</span>${meta(c, '<span>Side branch</span>')}${note(c)}</span>` })
      + ks.map((k, j) => (k.lane ? laneRow : sideRow)(k, spine, 2, last && j === ks.length - 1, lv + 1)).join('');
  };
  const member = (c, i, root) => {
    const nexts = nextOf(c), lanes = lanesOf(c), arch = archivedOf(c), first = i === 0;
    const has = nexts.length > 0 || lanes.length > 0 || arch.length > 0, open = has && isOpen(c.id);
    const top = latestOf(root), main = nexts.find((k) => k === top || below(k).includes(top)) || nexts[0];
    const next = open ? main : null, sides = open ? nexts.filter((k) => k !== main) : [], lv = first ? 0 : 1;
    const inThread = !first || nexts.length > 0;
    const isLatest = latestOf(root) === c;
    const allLanes = lanes.flatMap((k) => [k, ...below(k)]);
    const sumText = first && nexts.length ? counts(c) : !open && has ? counts(c) : allLanes.length ? counts(c, allLanes) : '';
    let h = item(c, { level: lv, cls: `b member ${inThread ? 'thread' : ''} ${first ? 'first' : ''} ${next ? '' : 'last'} ${isLatest ? 'newest' : inThread ? 'older' : ''}`, open: has ? open : null,
      body: `${inThread ? '<i class="up"></i><i class="down"></i>' : ''}${chevron(open, !has)}${glyph(c)}<span class="main"><span class="l1">${title(c)}${star(c)}</span>${meta(c, latestTag(c) + (first ? '' : `<a class="cont" data-go="${c.p}" title="Continued from ${esc(byId.get(c.p).t)}">Continued</a>`))}${note(c)}${sumText ? `<button class="sum" tabindex="-1" data-act="toggle">${sumText}</button>` : ''}</span>` });
    if (!open) return h;
    const spine = Boolean(next);
    h += lanes.map((k, j) => laneRow(k, spine, 1, !sides.length && !arch.length && j === lanes.length - 1, lv + 1)).join('');
    h += sides.map((k, j) => sideRow(k, spine, 1, !arch.length && j === sides.length - 1, lv + 1)).join('');
    if (arch.length) {
      const o = isOpen(`arch:${c.id}`);
      h += archLine(c, lv + 1, `b lane d1 ${spine ? 'spine' : ''} ${o ? '' : 'end'}`, '--d:1', '<i class="bar"></i>');
      if (o) h += arch.map((k, j) => item(k, { level: lv + 2, cls: `b lane fork d2 ${spine ? 'spine' : ''} ${j === arch.length - 1 ? 'end' : ''}`, style: '--d:2', body: `<i class="bar"></i><span class="st">${icon('archive', 11)}</span><span class="main"><span class="l1">${title(k)}</span>${meta(k)}</span>` })).join('');
    }
    return next ? h + member(next, i + 1, root) : h;
  };
  return sections((c) => `<div class="fam-gap" role="presentation">${member(c, 0, c)}</div>`);
}

// ── C · Families: one box per family, sticky parent, problems first ──────────
function dirC() {
  const laneCell = (c, level) => {
    const ks = lanesOf(c);
    return item(c, { level, cls: 'c lane', body: `${glyph(c)}<span class="main"><span class="l1">${unread(c)}${key(c)}${badge(c)}</span><span class="lt">${esc(c.t)}</span>${meta(c, `<span>${ROLE[c.role]} <span class="wide">iteration</span> ${c.it}</span>`)}</span>` })
      + ks.map((k) => item(k, { level: level + 1, cls: 'c lane sub', body: `${glyph(k, 11)}<span class="main"><span class="l1">${unread(k)}<span class="role">${ROLE[k.role]} ${k.it}</span>${badge(k)}${model(k)}</span></span>` })).join('');
  };
  const laneGroups = (c, level) => {
    const units = lanesOf(c), sets = [['Needs attention', units.filter(problem)], ['Working', units.filter((k) => !problem(k) && live(k))], ['Reported', units.filter((k) => !problem(k) && !live(k) && k.report)], ['Not reported', units.filter((k) => !problem(k) && !live(k) && !k.report)]];
    return sets.filter(([, list]) => list.length).map(([name, list]) => {
      const id = `set:${c.id}:${name}`, big = units.length > 6, open = !big || (name === 'Reported' ? S.open.has(id) : !S.open.has(id));
      const cells = list.map((k) => `<div class="cell" role="presentation">${laneCell(k, big ? level + 1 : level)}</div>`).join('');
      const total = list.length + list.flatMap(below).length;
      return big ? `<div role="treeitem" class="row c set" data-id="${id}" data-level="${level}" aria-level="${level + 1}" aria-expanded="${open}" tabindex="-1">${chevron(open)}<span class="main">${name}<span class="cnt">${plural(total, 'lane')}</span></span></div>${open ? cells : ''}` : cells;
    }).join('');
  };
  return sections((c) => {
    const all = below(c), arch = archivedOf(c);
    const has = all.length || arch.length, open = has && isOpen(c.id);
    const head = item(c, { level: 0, cls: `c ${has ? 'head' : 'single'}`, open: has ? open : null, body: `${chevron(open, !has)}${glyph(c)}<span class="main"><span class="l1">${title(c)}${star(c)}</span>${meta(c)}${has ? `<button class="sum" tabindex="-1" data-act="toggle">${counts(c) || plural(arch.length, 'archived conversation')}</button>` : ''}</span>` });
    if (!has) return head;
    const next = all.filter((k) => !k.lane).sort((x, y) => y.order - x.order);
    const members = next.map((k) => {
      const inner = lanesOf(k).length ? `<div class="inset" role="presentation"><div class="cap">Lanes it started</div>${laneGroups(k, 2)}</div>` : '';
      return item(k, { level: 1, cls: `c member ${latestOf(c) === k ? 'newest' : ''}`, body: `${chevron(false, true)}${glyph(k)}<span class="main"><span class="l1">${title(k)}${star(k)}</span>${meta(k, latestTag(k))}${from(k)}${note(k)}</span>` }) + inner;
    }).join('');
    const a = arch.length ? archLine(c, 1, 'c', '') + (isOpen(`arch:${c.id}`) ? arch.map((k) => item(k, { level: 2, cls: 'c member', body: `${chevron(false, true)}<span class="st">${icon('archive', 11)}</span><span class="main"><span class="l1">${title(k)}</span>${meta(k)}${from(k)}</span>` })).join('') : '') : '';
    return `<div class="family ${open ? 'open' : ''}" role="presentation">${head}${open ? `<div class="body" role="presentation">${laneGroups(c, 1)}${members}${a}</div>` : ''}</div>`;
  });
}
