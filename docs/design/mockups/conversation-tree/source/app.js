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
  const laneRow = (c, spine, depth, lastInGroup) => {
    const ks = lanesOf(c);
    return item(c, { level: depth, cls: `b lane d${depth} ${spine ? 'spine' : ''} ${lastInGroup && !ks.length ? 'end' : ''}`, style: `--d:${depth}`, open: null,
      body: `<i class="bar"></i>${glyph(c, 11)}<span class="main"><span class="l1">${unread(c)}<span class="role">${ROLE[c.role]}</span>${key(c)}${badge(c)}${model(c)}</span></span>` })
      + ks.map((k, j) => laneRow(k, spine, depth + 1, lastInGroup && j === ks.length - 1)).join('');
  };
  const member = (c, i, root) => {
    const nexts = nextOf(c), lanes = lanesOf(c), arch = archivedOf(c), first = i === 0;
    const has = nexts.length > 0 || lanes.length > 0 || arch.length > 0, open = has && isOpen(c.id);
    const next = open ? nexts[0] : null, sides = open ? nexts.slice(1) : [];
    const inThread = !first || nexts.length > 0;
    const isLatest = latestOf(root) === c;
    const allLanes = lanes.flatMap((k) => [k, ...below(k)]);
    const sumText = first && nexts.length ? counts(c) : !open && has ? counts(c) : allLanes.length ? counts(c, allLanes) : '';
    let h = item(c, { level: first ? 0 : 1, cls: `b member ${inThread ? 'thread' : ''} ${first ? 'first' : ''} ${next ? '' : 'last'} ${isLatest ? 'newest' : inThread ? 'older' : ''}`, open: has ? open : null,
      body: `${inThread ? '<i class="up"></i><i class="down"></i>' : ''}${chevron(open, !has)}${glyph(c)}<span class="main"><span class="l1">${title(c)}${star(c)}</span>${meta(c, latestTag(c) + (first ? '' : `<a class="cont" data-go="${c.p}" title="Continued from ${esc(byId.get(c.p).t)}">Continued</a>`))}${note(c)}${sumText ? `<button class="sum" tabindex="-1" data-act="toggle">${sumText}</button>` : ''}</span>` });
    if (!open) return h;
    const spine = Boolean(next);
    h += lanes.map((k, j) => laneRow(k, spine, 1, j === lanes.length - 1)).join('');
    if (arch.length) {
      const o = isOpen(`arch:${c.id}`);
      h += archLine(c, 1, `b lane d1 ${spine ? 'spine' : ''} ${o ? '' : 'end'}`, '--d:1', '<i class="bar"></i>');
      if (o) h += arch.map((k, j) => item(k, { level: 2, cls: `b lane d2 ${spine ? 'spine' : ''} ${j === arch.length - 1 ? 'end' : ''}`, style: '--d:2', body: `<i class="bar"></i><span class="st">${icon('archive', 11)}</span><span class="main"><span class="l1">${title(k)}${model(k)}</span></span>` })).join('');
    }
    h += sides.map((k) => laneRow(k, spine, 1, true)).join('');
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

// ── Behaviour ────────────────────────────────────────────────────────────────
const toast = (text) => { const t = document.getElementById('toast'); t.textContent = text; t.classList.add('on'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('on'), 2200); };
function select(id) { const c = byId.get(id); if (!c) return; S.sel = id; S.multi.clear(); S.anchor = id; c.unread = false; render(id); }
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
  const r = row.getBoundingClientRect(), f = row.closest('.frame').getBoundingClientRect(), w = card.offsetWidth, hgt = card.offsetHeight;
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
let wasNarrow = narrow();
addEventListener('resize', () => { if (narrow() !== wasNarrow) { wasNarrow = narrow(); render(); } });
if (narrow()) S.width = 390;
render('exp3');
