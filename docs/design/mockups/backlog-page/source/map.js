// The focus map. It draws one issue or one epic with its blockers above, its dependents below and the issues that share its
// code area in a band. It always runs from top to bottom and always fits the width it is given.
const BOX_H = 48;

/** Which issues belong on the map of this focus. `deep` also follows blockers of blockers and dependents of dependents. */
function hood(focus, deep) {
  const f = get(focus); const lev = new Map(); const edges = [];
  const walk = (x, dir, d, trail) => {
    if (trail.has(x.n)) return;
    const near = dir < 0 ? blockersOf(x, true).filter((b) => b.on || x === f).map((b) => get(b.from)) : dependentsOf(x, x === f);
    for (const y of near) {
      const at = lev.get(y.n);
      if (y !== f && (at === undefined || Math.sign(at) === dir)) {
        if (at === undefined || Math.abs(at) < d) lev.set(y.n, dir * d);
        if (deep) walk(y, dir, d + 1, new Set([...trail, x.n]));
      }
    }
  };
  if (f.st === 'e') {
    const inside = kids(focus);
    const depth = (x, seen = new Set()) => (seen.has(x.n) ? 0 : 1 + Math.max(-1, ...blockersOf(x).map((b) => get(b.from)).filter((b) => b.epic === focus).map((b) => depth(b, new Set([...seen, x.n])))));
    inside.forEach((x) => lev.set(x.n, depth(x)));
    const outside = new Set(inside.flatMap((x) => blockersOf(x, true).map((b) => b.from)).filter((n) => get(n).epic !== focus));
    outside.forEach((n) => lev.set(n, -1));
    const last = Math.max(0, ...lev.values());
    inside.flatMap((x) => dependentsOf(x)).filter((y) => y.epic !== focus && !lev.has(y.n)).forEach((y) => lev.set(y.n, last + 1));
  } else {
    walk(f, -1, 1, new Set()); walk(f, 1, 1, new Set()); lev.set(focus, 0);
  }
  for (const n of lev.keys()) for (const b of blockersOf(get(n), true)) {
    const own = !b.viaEpic || (f.st === 'e' ? false : true);
    if (lev.has(b.from) && own && lev.get(b.from) < lev.get(n) && (b.on || n === focus || b.from === focus || f.st === 'e')) edges.push({ from: b.from, to: n, soft: !b.on });
  }
  // A blocker of the whole epic is one line into the epic's frame, not one line per child.
  const epicEdges = f.st === 'e' ? db.edges.filter((e) => e.to === focus && !e.dismissed && get(e.from)).map((e) => e.from) : [];
  const bands = [];
  if (f.st !== 'e') for (const z of areas(f)) {
    const mates = view.order.filter((x) => x !== f && !lev.has(x.n) && areas(x).includes(z) && !['k', 'v'].includes(x.st) && !bands.some((b) => b.mates.includes(x.n)));
    mates.sort((a, b) => inFlight(b) - inFlight(a) || (a.pos ?? 0) - (b.pos ?? 0));
    bands.push({ zone: z, mates: mates.map((x) => x.n) });
  }
  return { f, lev, edges, bands, epicEdges };
}

function mapBox(n, focus, sel, style, cls = '') {
  const x = get(n); const v = view.by.get(n);
  return `<button class="box ${cls} ${n === focus ? 'focus' : ''} ${n === sel ? 'sel' : ''}" data-box="${n}" data-tone="${v.tone}" style="${style}" title="${esc(`${id(n)} ${x.title}: ${v.head}${v.rest}`)}"><span class="l1"><span class="id">${id(n)}</span><span class="t">${esc(x.title)}</span></span><span class="l2 status" data-tone="${v.tone}"><i class="dot"></i><span class="statusText"><b>${v.head}</b>${v.rest}</span></span></button>`;
}

/** Map style "Lines": rows of wide, flat boxes; a line that passes a row gets its own slot in that row, so no line crosses a box. */
function linesMap(focus, sel, W, deep) {
  const { f, lev, edges, bands, epicEdges } = hood(focus, deep);
  const epic = f.st === 'e';
  const per = Math.max(1, Math.floor((W - 24 + 14) / (244 + 14)));
  const levels = [...new Set(lev.values())].sort((a, b) => a - b);
  const last = epic ? Math.max(-1, ...kids(focus).map((x) => lev.get(x.n))) : 0;
  const rows = [];
  const chunk = (list, extra) => { for (let i = 0; i < list.length; i += per) rows.push({ items: list.slice(i, i + per).map((n) => ({ n })), ...extra, first: i === 0, end: i + per >= list.length }); };
  const MATES = per === 1 ? 3 : 2 * per - 2; // fills whole rows: the issue, its mates, then "and n more"
  const cut = (mates) => (mates.length > MATES + 1 ? [...mates.slice(0, MATES), -(mates.length - MATES)] : mates);
  for (const l of levels) {
    const here = [...lev].filter(([, a]) => a === l).map(([n]) => n).sort((a, b) => (get(a).pos ?? 0) - (get(b).pos ?? 0));
    if (epic || l !== 0) { chunk(here, { frame: epic && l >= 0 && l <= last }); continue; }
    // A band needs company: a mate beside the issue, or one that is already on the map as a blocker or dependent.
    const full = bands.map((b) => ({ ...b, linked: [...lev.keys()].filter((n) => n !== focus && areas(get(n)).includes(b.zone)) })).filter((b) => b.mates.length || b.linked.length);
    if (!full.length) { chunk([focus], {}); continue; }
    full.forEach((b, i) => { const list = [...(i === 0 ? [focus] : []), ...cut(b.mates)]; if (list.length) chunk(list, { band: b.zone, fixed: true, linked: b.linked, alone: b.mates.length === 0, zi: i }); });
  }
  const rowOf = new Map(); rows.forEach((r, i) => r.items.forEach((it) => rowOf.set(it.n, i)));
  const paths = edges.filter((e) => rowOf.get(e.from) < rowOf.get(e.to)).map((e, k) => {
    const via = []; for (let r = rowOf.get(e.from) + 1; r < rowOf.get(e.to); r += 1) { const d = { d: k, from: e.from, to: e.to }; rows[r].items.push(d); via.push(d); }
    return { ...e, via };
  });
  const at = (it) => rows.findIndex((r) => r.items.includes(it));
  const items = rows.flatMap((r) => r.items); const boxItem = (n) => items.find((it) => it.n === n);
  const near = (it, up) => paths.flatMap((p) => { const chain = [boxItem(p.from), ...p.via, boxItem(p.to)]; const i = chain.indexOf(it); return i < 0 ? [] : [chain[i + (up ? -1 : 1)]].filter(Boolean); });
  const place = () => rows.forEach((r) => {
    const box = r.items.filter((i) => !i.d && i.d !== 0); const gap = 14; const lanes = r.items.length - box.length;
    const room = W - 24 - gap * (r.items.length - 1) - lanes * 8; const bw = Math.min(400, room / Math.max(1, box.length));
    let x = (W - (bw * box.length + lanes * 8 + gap * (r.items.length - 1))) / 2;
    r.items.forEach((i) => { i.w = i.d === undefined ? bw : 8; i.x = x; x += i.w + gap; });
  });
  place();
  for (let s = 0; s < 8; s += 1) {
    const seq = s % 2 ? [...rows].reverse() : rows;
    seq.forEach((r) => {
      const c = new Map(r.items.map((it) => { const ns = near(it, s % 2 === 0); return [it, ns.length ? ns.reduce((a, b) => a + b.x + b.w / 2, 0) / ns.length : it.x + it.w / 2]; }));
      if (r.fixed) { const b = r.items.filter((i) => i.d === undefined); const d = r.items.filter((i) => i.d !== undefined).sort((a, z) => c.get(a) - c.get(z)); r.items = [...d.filter((i) => c.get(i) < W / 2), ...b, ...d.filter((i) => c.get(i) >= W / 2)]; } else r.items.sort((a, b) => c.get(a) - c.get(b));
    });
    place();
  }
  let y = 6; let deco = ''; let tags = ''; let open = null;
  const close = () => { if (!open) return; deco += `<div class="${open.cls}" style="top:${open.y}px;height:${y - open.y}px"></div>`; tags += `<span class="tag ${open.cls === 'band' ? 'onband' : ''}" style="top:${open.y + 6}px">${open.label}</span>`; open = null; };
  rows.forEach((r, i) => {
    const key = r.band ? `z${r.zi}` : r.frame ? 'e' : null;
    if (open && open.key !== key) { y += 12; close(); }
    if (i > 0) y += r.band && rows[i - 1].band === r.band ? (r.items.some((it) => it.d !== undefined) ? 28 : 12) : 36;
    if (key && !open) {
      open = r.band ? { key, y, cls: 'band', label: `<b>${esc(zoneTitle(r.band))}</b> ${r.alone ? `shared with ${id(r.linked[0])}${r.linked.length > 1 ? ` and ${r.linked.length - 1} more` : ''}` : 'one at a time'}` } : { key, y, cls: 'eframe', label: `<b>${id(focus)} ${esc(f.title)}</b> ${kids(focus).length} open child issues` };
      y += 30;
    }
    r.y = y; y += BOX_H;
  });
  if (open) { y += 12; close(); }
  const H = y + 8;
  // Ports: lines leave and enter a box spread over its middle, in the order of where they go.
  const port = (it, list, me, other, mid0 = 0.5) => { const s = [...list].sort((a, b) => other(a) - other(b)); const i = s.indexOf(me); return it.x + it.w * (mid0 + (s.length > 1 ? (i / (s.length - 1) - 0.5) * Math.min(0.5, 0.14 * s.length) : 0)); };
  const mid = (it) => it.x + it.w / 2; let svg = ''; let pills = '';
  for (const p of paths) {
    const a = boxItem(p.from); const b = boxItem(p.to); const ra = rows[at(a)]; const rb = rows[at(b)];
    const nextOf = (q) => mid(q.via[0] || boxItem(q.to)); const prevOf = (q) => mid(q.via[q.via.length - 1] || boxItem(q.from));
    let x = port(a, paths.filter((q) => q.from === p.from), p, nextOf); let py = ra.y + BOX_H; let d = `M${x},${py}`;
    const curve = (nx, ny) => { const m = (py + ny) / 2; d += `C${x},${m} ${nx},${m} ${nx},${ny}`; x = nx; py = ny; };
    p.via.forEach((v) => { const r = rows[at(v)]; curve(mid(v), r.y - 2); py = r.y + BOX_H + 2; d += `L${x},${py}`; });
    const bx = port(b, paths.filter((q) => q.to === p.to), p, prevOf, rb.band ? 0.74 : 0.5); const px = x; const pyy = py; curve(bx, rb.y - 3);
    const hot = sel === p.from || sel === p.to;
    svg += `<path d="${d}" class="${p.soft ? 'soft' : ''} ${hot ? 'hot' : ''}" data-e="${p.from} ${p.to}" marker-end="url(#${hot ? 'ah' : 'a'})"/>`;
    if (p.soft) pills += `<button class="guess" data-guess="${p.from}-${p.to}" style="left:${Math.min(W - 40, Math.max(40, (px + bx) / 2))}px;top:${(pyy + rb.y) / 2}px" title="The sequencer is not sure that ${id(p.to)} must wait for ${id(p.from)}. Open to confirm or dismiss it.">Guess</button>`;
  }
  epicEdges.filter((n) => boxItem(n)).forEach((n) => { const a = boxItem(n); const r = rows[at(a)]; const f0 = rows.find((q) => q.frame); svg += `<path class="${sel === n ? 'hot' : ''}" d="M${mid(a)},${r.y + BOX_H}L${mid(a)},${f0.y - 33}" marker-end="url(#a)"/>`; });
  const boxes = rows.flatMap((r) => r.items.filter((i) => i.d === undefined).map((i) => (i.n < 0 ? `<span class="box more" style="left:${i.x}px;top:${r.y}px;width:${i.w}px">and ${-i.n} more in this area</span>` : mapBox(i.n, focus, sel, `left:${i.x}px;top:${r.y}px;width:${i.w}px`)))).join('');
  const lonely = !epic && lev.size === 1 ? `<p class="mapnote">No issue must land before it, and none waits for it.${bands.some((b) => b.mates.length) ? ' It only shares a code area.' : ''}</p>` : '';
  return `${lonely}<div class="map" style="height:${H}px;width:${W}px" role="group" aria-label="Map of ${id(focus)}">${deco}<svg width="${W}" height="${H}" aria-hidden="true"><defs><marker id="a" viewBox="0 0 8 8" refX="6" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M1 1 6 4 1 7"/></marker><marker id="ah" viewBox="0 0 8 8" refX="6" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M1 1 6 4 1 7"/></marker></defs>${svg}</svg>${tags}${boxes}${pills}</div>`;
}

/** Map style "Turns": no lines. Each step down is a later turn, and two issues of one code area never share a turn. */
function turnsMap(focus, sel, deep) {
  const { f, lev, bands } = hood(focus, deep);
  const names = [...lev.keys(), ...bands.flatMap((b) => b.mates)];
  const turn = new Map(); const why = new Map(); const taken = new Map(); const never = [];
  const list = view.order.filter((x) => names.includes(x.n));
  list.filter(inFlight).forEach((x) => { turn.set(x.n, 0); why.set(x.n, null); areas(x).forEach((z) => taken.set(`${z}0`, x.n)); });
  for (const x of list.filter((y) => !inFlight(y))) {
    const wait = blockersOf(x);
    const bad = 'kov'.includes(x.st) ? x.n : wait.map((b) => b.from).find((n) => never.includes(n) || 'kov'.includes(get(n).st));
    if (bad) { never.push(x.n); why.set(x.n, bad === x.n ? null : `After ${id(bad)}, which is ${stateWords(get(bad))}`); continue; }
    let t = 1; let w = 'Nothing holds it back';
    wait.forEach((b) => { const s = turn.has(b.from) ? turn.get(b.from) + 1 : 1; if (s >= t) { t = s; w = `After ${id(b.from)} lands`; } });
    for (let go = true; go;) { go = false; for (const z of areas(x)) { const o = taken.get(`${z}${t}`) ?? (t === 1 ? taken.get(`${z}0`) : undefined); if (taken.has(`${z}${t}`)) { t += 1; w = `After ${id(o)}, same area: ${zoneTitle(z)}`; go = true; } else if (t === 1 && o !== undefined) w = `After ${id(o)}, same area: ${zoneTitle(z)}`; } }
    areas(x).forEach((z) => taken.set(`${z}${t}`, x.n)); turn.set(x.n, t);
    const v = view.by.get(x.n); if (t === 1 && v.group === 'zone') w = `After ${id(v.holder)}, same area: ${zoneTitle(v.zone)}`;
    why.set(x.n, w);
  }
  const s = get(sel) || f; const up = new Set(blockersOf(s).map((b) => b.from)); const down = new Set(dependentsOf(s).map((d) => d.n));
  const box = (n) => {
    const x = get(n); const v = view.by.get(n); const pre = { u: 'Needs a plan. ', x: 'Not released. ', q: 'Queued. ' }[x.st] || '';
    const rel = n === s.n ? '' : up.has(n) ? 'must land first' : down.has(n) ? `waits for ${id(s.n)}` : '';
    const words = why.get(n) ? `<b>${pre}${why.get(n)}</b>` : `<b>${v.head}</b>${v.rest}`;
    return `<button class="box flow ${n === focus ? 'focus' : ''} ${n === s.n ? 'sel' : ''} ${rel ? 'rel' : ''}" data-box="${n}" data-tone="${v.tone}" title="${esc(`${id(n)} ${x.title}`)}"><span class="l1"><span class="id">${id(n)}</span><span class="t">${esc(x.title)}</span></span><span class="l2 status" data-tone="${why.get(n) ? (pre.startsWith('Not') ? 'need' : 'wait') : v.tone}"><i class="dot"></i><span class="statusText">${words}</span>${rel ? `<span class="reltag">${rel}</span>` : ''}</span></button>`;
  };
  const max = Math.max(0, ...turn.values()); let html = '';
  for (let t = 0; t <= max; t += 1) {
    const here = list.filter((x) => turn.get(x.n) === t); if (!here.length) continue;
    html += `<section class="turn"><h4>${t === 0 ? 'Running now' : `Turn ${t}`} <span>${t === 0 ? '' : t === 1 ? 'the first that can start' : 'when the turn above has landed'}</span></h4><div class="tgrid">${here.map((x) => box(x.n)).join('')}</div></section>`;
  }
  if (never.length) html += `<section class="turn"><h4>No turn yet <span>held by a decision, not by work</span></h4><div class="tgrid">${never.map(box).join('')}</div></section>`;
  return `<div class="turns" role="group" aria-label="Turns around ${id(focus)}">${html}</div>`;
}
