// The pickup model of PRD pan-6393 sections 2, 3, 6 and 7. Every list, map and forecast on the page reads from here.
const id = (n) => `FRN-${n}`;
const zoneTitle = (z) => ZONES.find((r) => r[0] === z)[1];
const ENFORCE = 70;
const LANES = [['building', 'Building'], ['review', 'In review'], ['ready', 'Ready to merge'], ['stalled', 'Stalled']];
const GROUPS = [['next', 'Starts next'], ['blocked', 'Waiting for another issue'], ['zone', 'Waiting for a code area'], ['queued', 'Queued'], ['notReleased', 'Not released'], ['needsPlan', 'Needs a plan'], ['held', 'Held']];
const LANE_OF = { b: 'building', r: 'review', m: 'ready', s: 'stalled' };
let db;
function reset(state = 'busy') {
  db = {
    state, edges: EDGES.map(([from, to, src]) => ({ from, to, src, on: src === 'issue' || src === 'you' || src >= ENFORCE })), landed: [],
    nodes: ISSUES.map(([n, title, size, age, st, rank, epic, z, why, rest, head, tone, cond]) => ({
      n, title, size, age, st, rank, epic, why, rest, head, tone, cond: cond || 'ok',
      zones: z ? z.split(',').map((e) => { const [zone, pct] = e.split('~'); return { zone, src: pct ? Number(pct) : 'plan', on: !pct || Number(pct) >= ENFORCE }; }) : [],
    })),
  };
  // "Nothing can start": the same backlog, but nobody has released a planned issue and there is no active order book.
  if (state === 'quiet') db.nodes.forEach((x) => { if (x.st === 'p') x.st = 'x'; if (x.st === 'q') x.st = 'u'; });
}
const get = (n) => db.nodes.find((x) => x.n === n);
const inFlight = (x) => Boolean(LANE_OF[x.st]);
const areas = (x) => (x.st === 'e' ? [] : x.zones.filter((z) => z.on && !z.out).map((z) => z.zone));
const kids = (n) => db.nodes.filter((x) => x.epic === n);
const SIZE_T = { XS: 1, S: 2, M: 4, L: 7, XL: 12 };

/** Enforced (or, with `all`, also suggested) open blockers of an issue; a blocker of its epic counts too. */
function blockersOf(x, all = false) {
  return db.edges.filter((e) => !e.dismissed && (e.on || all) && (e.to === x.n || (x.epic && e.to === x.epic)) && get(e.from))
    .map((e) => ({ ...e, edge: e, viaEpic: e.to !== x.n }));
}
const dependentsOf = (x, all = false) => db.nodes.filter((y) => y.st !== 'e' && blockersOf(y, all).some((e) => e.from === x.n));

/** Rank, plus priority inheritance: a blocker takes the place of the most valuable issue that waits for it. */
function pickupOrder() {
  const open = db.nodes.filter((x) => x.st !== 'e');
  const memo = new Map();
  const key = (x, seen = new Set()) => {
    if (memo.has(x.n)) return memo.get(x.n);
    if (seen.has(x.n)) return x.rank ?? 999;
    seen.add(x.n);
    const k = Math.min(x.rank ?? 999, ...dependentsOf(x).filter((d) => !'kv'.includes(d.st)).map((d) => key(d, seen)));
    memo.set(x.n, k);
    return k;
  };
  const out = []; const placed = new Set(); let rest = [...open];
  while (rest.length) {
    const free = rest.filter((x) => blockersOf(x).every((b) => placed.has(b.from) || !rest.some((r) => r.n === b.from)));
    const best = (free.length ? free : rest).sort((a, b) => key(a) - key(b) || (a.rank ?? 999) - (b.rank ?? 999) || a.n - b.n)[0];
    out.push(best); placed.add(best.n); rest = rest.filter((x) => x !== best);
  }
  return out;
}

const SHORT = { building: 'being built now', review: 'in review', ready: 'ready to merge', stalled: 'stalled', next: 'next in line', blocked: 'not started yet', zone: 'not started yet', queued: 'not planned yet', notReleased: 'not released', needsPlan: 'not planned yet', held: 'on hold' };
const stateWords = (x) => (x.st === 'k' ? 'parked' : x.st === 'o' ? 'waiting for your decision' : x.st === 'v' ? 'ruled out' : SHORT[view.by.get(x.n).group]);

/** One verdict per issue, first match wins. Returns { order, by: Map(n -> {group, tone, head, rest, action, pos}) }. */
let view;
function compute() {
  const order = pickupOrder();
  const by = new Map(); const holder = new Map(); let line = 0;
  const flying = db.nodes.filter(inFlight);
  for (const x of flying) {
    areas(x).forEach((z) => holder.set(z, x.n));
    by.set(x.n, { group: LANE_OF[x.st], tone: x.tone || 'live', head: x.head || 'Building', rest: x.head ? `: ${x.rest}` : `, ${x.rest}` });
  }
  view = { order, by, holder, free: SLOTS - flying.length };
  order.filter((x) => !inFlight(x)).forEach((x, i) => { x.pos = i + 1; });
  for (const x of db.nodes.filter((y) => y.st === 'e')) { x.pos = null; by.set(x.n, { group: 'held', tone: 'wait', head: 'Epic', rest: ': its child issues are built instead' }); }
  for (const x of order) {
    if (inFlight(x)) continue;
    const v = {
      v: { group: 'held', tone: 'wait', head: 'Never start', rest: ': ruled out by hand' },
      k: { group: 'held', tone: 'wait', head: 'Parked', rest: ': skipped until you unpark it', action: 'unpark' },
      o: { group: 'held', tone: 'need', head: 'Your decision', rest: ': the planner objected to it', action: 'decide' },
      q: { group: 'queued', tone: 'wait', head: 'Queued', rest: `: in order book ${BOOK}` },
      u: { group: 'needsPlan', tone: 'wait', head: 'Needs a plan', rest: ': nobody has planned it yet', action: 'plan' },
      x: { group: 'notReleased', tone: 'need', head: 'Not released', rest: ': nobody has told it to start', action: 'release' },
    }[x.st];
    if (v) { by.set(x.n, v); continue; }
    const wait = blockersOf(x);
    if (wait.length) { by.set(x.n, { group: 'blocked', tone: 'wait', wait: wait.map((b) => b.from) }); continue; }
    const busy = areas(x).find((z) => holder.has(z));
    if (busy) { by.set(x.n, { group: 'zone', tone: 'wait', head: 'Waiting', zone: busy, holder: holder.get(busy) }); continue; }
    line += 1;
    areas(x).forEach((z) => holder.set(z, x.n));
    by.set(x.n, { group: 'next', tone: 'wait', head: 'Starts next', line, rest: line === 1 ? ': first in line' : `: number ${line} in line` });
  }
  for (const [n, v] of by) {
    if (v.group === 'blocked') {
      const held = v.wait.map(get).find((b) => 'kov'.includes(b.st));
      const first = held || get(v.wait[0]);
      v.head = `Waiting for ${id(first.n)}`;
      v.rest = `: ${stateWords(first)}${v.wait.length > 1 ? `, and ${v.wait.length - 1} more` : ''}`;
      if (held) { v.tone = 'need'; v.stuck = held.n; }
    }
    if (v.group === 'zone') {
      const h = get(v.holder); const hv = by.get(v.holder);
      v.rest = hv.group === 'next' ? `: ${id(h.n)} goes first in ${zoneTitle(v.zone)}` : hv.group === 'stalled' ? `: ${id(h.n)} holds ${zoneTitle(v.zone)}, stalled` : `: ${id(h.n)} is working in ${zoneTitle(v.zone)}`;
    }
  }
}
const rowsOf = (group) => (LANES.some(([k]) => k === group) ? db.nodes.filter((x) => view.by.get(x.n).group === group) : [...view.order, ...db.nodes.filter((x) => x.st === 'e')].filter((x) => view.by.get(x.n).group === group));

/** The full answer to "why is this not running?", in sentences. */
function explain(x) {
  const v = view.by.get(x.n); const out = [];
  const zones = areas(x).filter((z) => view.holder.has(z) && view.holder.get(z) !== x.n && !blockersOf(x).some((b) => b.from === view.holder.get(z)));
  const blockSentence = (b) => { const y = get(b.from); return `${id(y.n)} must land first${b.viaEpic ? `, because all of ${id(x.epic)} waits for it` : ''}. It is ${stateWords(y)}.`; };
  const zoneSentence = (z) => { const h = view.holder.get(z); const hv = view.by.get(h); return hv.group === 'next' ? `${id(h)} is ahead of it in ${zoneTitle(z)}. Only one issue works in a code area at a time.` : `${id(h)} is ${hv.group === 'stalled' ? 'stalled but still holds' : 'working in'} ${zoneTitle(z)}. This one can start when ${id(h)} lands.`; };
  if (inFlight(x)) return [{ building: 'It is running. An agent is building it.', review: x.tone === 'stuck' ? 'It is in review and its checks fail.' : 'It is running. The review is not finished.', ready: 'It is built, approved and green. It waits for you to merge it.', stalled: 'It was started, but no agent is working on it. It still holds its code area.' }[v.group]];
  if (v.group === 'next') out.push(view.free > 0 ? 'Nothing holds it back. It starts as soon as the Flywheel looks again.' : `Nothing holds it back. All ${SLOTS} agent slots are in use, and it is ${v.line === 1 ? 'the first to start' : `number ${v.line} to start`} when one opens.`);
  if (x.st === 'e') return ['An epic is never started. Its child issues are built instead.'];
  if (x.st === 'x') out.push('It has a plan, but nobody has released it. It starts by itself only after you release it.');
  if (x.st === 'u') out.push('It has no plan yet, and an issue without a plan never starts by itself.');
  if (x.st === 'q') out.push(`It is in the active order book, ${BOOK}, and its plan is not written yet.`);
  if (x.st === 'k') out.push('You parked it. It is skipped until you unpark it.');
  if (x.st === 'o') out.push('The planner objected to it and waits for your decision.');
  if (x.st === 'v') return ['You ruled it out. It never starts.'];
  const stuck = (b) => 'kov'.includes(get(b.from).st);
  const wait = blockersOf(x).sort((a, b) => stuck(b) - stuck(a));
  const facts = [...wait.map(blockSentence), ...zones.map(zoneSentence)];
  if (facts.length && !['blocked', 'zone', 'next'].includes(v.group)) out.push(`After that it still waits: ${facts[0]}`, ...facts.slice(1)); else out.push(...facts);
  return out;
}

/** What changes when this issue lands: which waiting issues become startable. */
function unlocks(x) {
  if (x.st === 'e') return [];
  const before = new Map([...view.by].map(([n, v]) => [n, v.group]));
  const saved = db.nodes; const old = view;
  db.nodes = db.nodes.filter((y) => y !== x);
  const pos = saved.map((y) => y.pos);
  compute();
  const freed = [...view.by].filter(([n, v]) => v.group === 'next' && ['blocked', 'zone'].includes(before.get(n))).map(([n]) => n);
  db.nodes = saved; view = old; saved.forEach((y, i) => { y.pos = pos[i]; });
  return freed;
}

/** The forecast: play the queue through the slots, one landing at a time. */
function forecast() {
  const blocks = []; const slotEnd = Array(SLOTS).fill(0); const landed = new Map(); const zoneBusy = new Map(); const reason = new Map();
  const flying = db.nodes.filter((x) => inFlight(x));
  flying.forEach((x, i) => {
    const left = { b: Math.max(1, SIZE_T[x.size] * 0.6), r: 1.5, m: 1, s: SIZE_T[x.size] }[x.st];
    blocks.push({ x, slot: i, start: 0, end: left, now: true }); slotEnd[i] = left; landed.set(x.n, left); areas(x).forEach((z) => zoneBusy.set(z, { end: left, n: x.n }));
  });
  let todo = view.order.filter((x) => ['next', 'blocked', 'zone'].includes(view.by.get(x.n).group)); const never = [];
  for (let t = 0, guard = 0; todo.length && guard < 400; guard += 1) {
    let started = false;
    for (const x of todo) {
      const wait = blockersOf(x).find((b) => !landed.has(b.from) || landed.get(b.from) > t);
      if (wait) { reason.set(x.n, { kind: 'after', n: wait.from }); continue; }
      const z = areas(x).find((a) => zoneBusy.has(a) && zoneBusy.get(a).end > t);
      if (z) { reason.set(x.n, { kind: 'area', n: zoneBusy.get(z).n, zone: z }); continue; }
      const slot = slotEnd.findIndex((e) => e <= t);
      if (slot < 0) continue;
      const end = t + SIZE_T[x.size];
      blocks.push({ x, slot, start: t, end, reason: reason.get(x.n) }); slotEnd[slot] = end; landed.set(x.n, end); areas(x).forEach((a) => zoneBusy.set(a, { end, n: x.n }));
      todo = todo.filter((y) => y !== x); started = true; break;
    }
    if (started) continue;
    const later = [...landed.values()].filter((e) => e > t);
    if (!later.length) break;
    t = Math.min(...later);
  }
  never.push(...todo);
  return { blocks, never, end: Math.max(...blocks.map((b) => b.end), 1) };
}
