/* PAN-6143 mockup: Loop page interactions. Mockup-only; nothing talks to a server.
   Issue titles and IDs are realistic but illustrative. */
(function () {
  const params = new URLSearchParams(location.search);
  if (params.get('theme') === 'dark') document.documentElement.classList.add('dark');
  document.getElementById('theme').onclick = () => document.documentElement.classList.toggle('dark');

  /* ── Data ─────────────────────────────────────────────── */
  const ISSUES = {
    needs: [
      { id: 'MIN-1209', p: 'mind-your-now', t: 'Kaia: reloading for an app update mid-reply kills the reply', w: 'Planner asked a question', q: 'q1' },
      { id: 'PAN-6150', p: 'overdeck', t: 'Linear agent: register the Linear app and run a live end-to-end check', w: 'Plan waits for your approval', q: 'q2' },
      { id: 'PAN-6044', p: 'overdeck', t: 'Browser P8: profiles, scopes and per-machine partitions', w: 'Asks to run a command', q: 'q3' },
    ],
    prog: [
      { id: 'PAN-6143', p: 'overdeck', t: 'Issues → Queue → PRs: one landing view for the core loop', w: 'Planning', live: true },
      { id: 'PAN-6056', p: 'overdeck', t: 'Plan usage S3: the Usage page replaces the Costs page', w: 'Ready to merge', pr: 6107 },
      { id: 'PAN-6118', p: 'overdeck', t: 'Notifications show only the issue id; include the title', w: 'In review', live: true, pr: 6113 },
      { id: 'MIN-1211', p: 'mind-your-now', t: 'Bot sign-in recipes and plugin READMEs', w: 'In review', live: true, pr: 412 },
      { id: 'PAN-6141', p: 'overdeck', t: 'Slack bot: @mention Overdeck to start work, approvals by DM', w: 'Working · task 4 of 9', live: true, pr: 6111 },
      { id: 'PAN-6039', p: 'overdeck', t: 'Browser P9: downloads and the file chooser', w: 'Fixing failed checks', stuck: true, pr: 6099 },
    ],
    todo: [
      { id: 'PAN-1711', p: 'overdeck', t: 'Root-cause and fix dashboard event-loop stalls under load', w: 'Plan is written · 7 tasks' },
      { id: 'MIN-1141', p: 'mind-your-now', t: 'iOS StoreKit tests fail: Products.storekit returns no products', w: 'Plan is written · 4 tasks' },
      { id: 'MIN-1036', p: 'mind-your-now', t: 'Next Task surface: Today card, Later action, native home', w: 'Plan is written · 11 tasks' },
      { id: 'PAN-6144', p: 'overdeck', t: "False Needs-you: a finalized planner shows 'waiting for your answer'", w: 'Ready to start · rank 2' },
      { id: 'KRUX-41', p: 'krux', t: 'Meeting agent: speaker labels drift after a reconnect', w: 'Ready to start · rank 5' },
    ],
    todoMore: 14,
    backlog: [
      { id: 'PAN-6140', p: 'overdeck', t: 'Linear agent delegation: delegate or @mention Overdeck in Linear', w: 'Backlog · rank 9' },
      { id: 'PAN-6139', p: 'overdeck', t: 'Epic: Slack and Linear entry points', w: 'Backlog · epic' },
      { id: 'BOT-88', p: 'bot-land', t: 'Bot Land: leaderboard shows stale scores after a season reset', w: 'Backlog' },
      { id: 'LEX-12', p: 'lexerra', t: 'Import: Word tables lose their column widths', w: 'Backlog' },
      { id: 'MIN-1190', p: 'mind-your-now', t: 'Habits: streak resets at midnight UTC, not local midnight', w: 'Backlog' },
      { id: 'PAN-5998', p: 'overdeck', t: 'Costs: show savings against API list price per plan', w: 'Backlog' },
    ],
    backlogTotal: 981,
  };

  const QUEUE = [
    { key: 'q1', kind: 'question', issue: 'MIN-1209', who: 'Planner · claude-opus-5-5', since: '4m',
      ask: 'Should a reload during a reply keep the partial reply, or drop it and retry?',
      opts: [['Keep the partial reply', 'Show what arrived, mark it cut off'], ['Drop it and retry', 'Kaia re-asks the model after the reload'], ['Ask the user', 'Show a "continue?" button']] },
    { key: 'q2', kind: 'plan', issue: 'PAN-6150', who: 'Planner · claude-opus-5-5', since: '12m', ask: 'Plan ready: 9 tasks, 2 need a closer look. Approve to start work.' },
    { key: 'q3', kind: 'perm', issue: 'PAN-6044', who: 'Work agent · claude-sonnet-5-5', since: '1m', ask: 'Wants to run a command', cmd: 'npm run build -- --filter dashboard' },
    { key: 'q4', kind: 'pane', conv: 'Upgrade Hermes, add channel history', who: 'Conversation · codex', since: '9m', ask: 'A permission prompt is open in its terminal. Answer it there.' },
    { key: 'q5', kind: 'secret', issue: 'PAN-6140', who: 'Work agent · claude-opus-5-5', since: '20m', ask: 'Asks for a secret: LINEAR_WEBHOOK_SECRET' },
    { key: 'q6', kind: 'flywheel', who: 'Flywheel', since: 'just now', ask: 'Claude weekly at 81%: the plan is near its usage limit.' },
  ];

  const PRS = [
    { g: 'Ready to merge', rows: [
      { n: 6107, id: 'PAN-6056', t: 'Plan usage S3: the Usage page replaces the Costs page', checks: 'ok', review: 'Approved', merge: true },
      { n: 418, id: 'MIN-1163', t: 'Custom public API docs for Mind Your Now', checks: 'ok', review: 'Approved', merge: true, mr: true } ] },
    { g: 'In review', rows: [
      { n: 6113, id: 'PAN-6118', t: 'Notifications show only the issue id; include the title', checks: 'pend', review: 'Review running', live: true },
      { n: 412, id: 'MIN-1211', t: 'Bot sign-in recipes and plugin READMEs', checks: 'ok', review: 'Review running', live: true, mr: true } ] },
    { g: 'Needs fixes', rows: [
      { n: 6099, id: 'PAN-6039', t: 'Browser P9: downloads and the file chooser', checks: 'bad', review: '2 checks failed · agent is fixing', stuck: true },
      { n: 6102, id: 'PAN-6031', t: 'Composer: paste images into a queued message', checks: 'ok', review: 'Changes requested · agent is fixing' } ] },
    { g: 'Being built', rows: [
      { n: 6111, id: 'PAN-6141', t: 'Slack bot: @mention Overdeck to start work', checks: 'pend', review: 'Draft', live: true } ] },
    { g: 'Outside the pipeline', rows: [
      { n: 1075, id: 'MIN-1075', t: 'Launch copy: remove unsupported claims', checks: 'ok', review: 'Never reviewed: no workspace', stuck: true, mr: true } ] },
    { g: 'Merged this week', done: true, rows: [
      { n: 6108, id: 'PAN-6058', t: 'Order books: reorder issues by drag', checks: 'ok', review: 'Merged 2h ago' },
      { n: 6059, id: 'PAN-6033', t: 'Home one-sheet layout for Simple and Advanced', checks: 'ok', review: 'Merged yesterday' },
      { n: 6053, id: 'PAN-6032', t: 'Home composer: the compact conversation composer', checks: 'ok', review: 'Merged yesterday' } ], more: 21 },
  ];

  /* ── Rendering ────────────────────────────────────────── */
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const state = () => document.body.dataset.state;
  const kc = (k) => `<span class="kc">${k}</span>`;

  function issueRow(r, group) {
    let dot = 'dot', word = `<span>${esc(r.w)}</span>`, act = '';
    if (group === 'needs') { dot = 'dot needs'; word = `<span class="w-needs">${esc(r.w)}</span>`; act = `<button class="btn hover-only" data-act="goto-queue" data-q="${r.q}">Answer ${kc('→')}</button>`; }
    else if (group === 'prog') {
      dot = r.stuck ? 'dot stuck' : r.live ? 'dot live pulse' : r.w === 'Ready to merge' ? 'dot needs' : 'dot';
      word = `<span class="${r.stuck ? 'w-stuck' : r.live ? 'w-live' : 'w-needs'}">${esc(r.w)}</span>`;
      if (r.pr) act = `<button class="btn quiet hover-only" data-act="goto-pr" data-n="${r.pr}">PR ${kc('→')}</button>`;
    } else { act = `<button class="btn hover-only" data-act="start">Start ${kc('S')}</button>`; }
    return `<div class="it" tabindex="-1" data-issue="${r.id}" data-group="${group}">
      <span class="lead"><span class="${dot}"></span></span>
      <div><div class="k"><span class="id">${r.id}</span><span>${esc(r.p)}</span>·${word}</div>
      <button class="t" data-act="open">${esc(r.t)}</button></div>
      <div class="acts">${act}</div></div>`;
  }

  function renderIssues() {
    const el = document.getElementById('issues');
    if (state() === 'fresh') {
      el.innerHTML = `<div class="empty"><b>No issues yet</b>Add a project with GitHub or Linear issues, or file one from a conversation. They show up here grouped by what they need.</div>
        <div style="display:flex;gap:8px;justify-content:center"><button class="btn primary">Add a project</button><button class="btn">Clone from GitHub</button></div>`;
      return 0;
    }
    const needs = state() === 'quiet' ? [] : ISSUES.needs;
    let h = '';
    h += `<div class="grp"><b>Needs you</b> ${needs.length}<span class="tail faint">answer in the queue</span></div>`;
    h += needs.length ? needs.map((r) => issueRow(r, 'needs')).join('') : `<div class="empty" style="padding:12px">Nothing is waiting on you.</div>`;
    h += `<div class="grp"><b>In progress</b> ${ISSUES.prog.length}<span class="tail faint">an agent is on it</span></div>` + ISSUES.prog.map((r) => issueRow(r, 'prog')).join('');
    h += `<div class="grp"><b>Todo</b> ${ISSUES.todo.length + ISSUES.todoMore}<span class="tail faint">planned or marked ready</span></div>` + ISSUES.todo.map((r) => issueRow(r, 'todo')).join('') + `<button class="show-more">Show ${ISSUES.todoMore} more</button>`;
    h += `<div class="grp"><b>Backlog</b> ${ISSUES.backlogTotal}<span class="tail faint">ranked by your backlog sequence</span></div><label class="filter"><span>⌕</span><input placeholder="Filter the backlog by title, ID or label"></label>` + ISSUES.backlog.map((r) => issueRow(r, 'backlog')).join('') + `<button class="show-more">Show 50 more</button>`;
    el.innerHTML = h;
    return needs.length + ISSUES.prog.length + ISSUES.todo.length + ISSUES.todoMore + ISSUES.backlogTotal;
  }

  function queueRow(q) {
    const subject = q.issue ? `<span class="id">${q.issue}</span>` : `<span>${esc(q.conv || '')}</span>`;
    let word = 'Question', body = `<div class="b">${esc(q.ask)}</div>`, acts = '', extra = '';
    if (q.kind === 'question') {
      extra = `<div class="opts">${q.opts.map((o, i) => `<button class="opt" data-opt="${i}"><span class="n">${i + 1}</span><span>${esc(o[0])}<small>${esc(o[1])}</small></span></button>`).join('')}</div>
        <div class="answer-row"><input placeholder="Or type your own answer (R)" data-reply><button class="btn primary" data-act="send">Send ${kc('↵')}</button></div>`;
    } else if (q.kind === 'plan') {
      word = 'Plan approval';
      extra = `<div class="answer-row"><button class="btn primary" data-act="approve">Approve ${kc('A')}</button><button class="btn" data-act="open">Read the plan</button></div><div class="answer-row"><input placeholder="Or ask for changes (R)" data-reply><button class="btn" data-act="send">Send</button></div>`;
    } else if (q.kind === 'perm') {
      word = 'Permission';
      body = `<div class="b">${esc(q.ask)}</div><div class="cmd">${esc(q.cmd)}</div>`;
      acts = `<button class="btn primary" data-act="allow">Allow once ${kc('A')}</button><button class="btn" data-act="deny">Deny</button>`;
    } else if (q.kind === 'pane') {
      word = 'Permission';
      acts = `<button class="btn" data-act="open">Open its terminal ${kc('↵')}</button>`;
    } else if (q.kind === 'secret') {
      word = 'Secret request';
      acts = `<button class="btn" data-act="open">Enter it ${kc('↵')}</button>`;
    } else if (q.kind === 'flywheel') {
      word = 'Flywheel';
      acts = `<button class="btn" data-act="open">Open ${kc('↵')}</button>`;
    }
    return `<div class="it" tabindex="-1" data-q="${q.key}" data-kind="${q.kind}" ${q.issue ? `data-issue="${q.issue}"` : ''}>
      <span class="lead"><span class="dot needs"></span></span>
      <div><div class="k"><span class="w-needs">${word}</span>·${subject}·<span>${esc(q.who)}</span>·<span>${q.since}</span></div>
      ${body}${extra}${acts ? `<div class="answer-row">${acts}</div>` : ''}</div><div class="acts"></div></div>`;
  }

  let answered = new Set();
  function renderQueue() {
    const el = document.getElementById('queue');
    const items = state() === 'busy' ? QUEUE.filter((q) => !answered.has(q.key)) : [];
    if (!items.length) {
      el.innerHTML = state() === 'fresh'
        ? `<div class="empty"><b>Nothing to answer yet</b>When an agent asks a question, wants a plan approved or needs a permission, it lands here. You answer without leaving this page.</div>`
        : `<div class="empty"><b>Nothing is waiting on you</b>Agents are working. New questions appear here, and the top bar's Needs-you count goes up.</div>`;
      return 0;
    }
    el.innerHTML = items.map(queueRow).join('');
    return items.length;
  }

  function prRow(r, done) {
    const glyph = r.checks === 'ok' ? '<span class="ok">✓ checks passed</span>' : r.checks === 'bad' ? '<span class="bad">✕ checks failed</span>' : '<span class="pend">◷ checks running</span>';
    const dot = done ? 'dot done' : r.stuck ? 'dot stuck' : r.merge ? 'dot needs' : r.live ? 'dot live pulse' : 'dot';
    const num = r.mr ? `!${r.n}` : `#${r.n}`;
    return `<div class="it" tabindex="-1" data-pr="${r.n}" data-issue="${r.id}">
      <span class="lead"><span class="${dot}"></span></span>
      <div><div class="k"><span class="id">${num}</span><span class="id">${r.id}</span></div>
      <button class="t" data-act="open">${esc(r.t)}</button>
      <div class="prl">${done ? '<span class="w-done">merged</span>' : glyph}<span class="${r.stuck ? 'w-stuck' : ''}">${esc(r.review)}</span></div></div>
      <div class="acts">${r.merge ? `<button class="btn primary" data-act="merge">Merge</button>` : `<button class="btn quiet hover-only" data-act="open">Open ${kc('↵')}</button>`}</div></div>`;
  }

  function renderPrs() {
    const el = document.getElementById('prs');
    if (state() === 'fresh') {
      el.innerHTML = `<div class="empty"><b>No pull requests yet</b>Start an issue and its pull request appears here: drafted, reviewed, checked, then ready for you to merge.</div>`;
      return 0;
    }
    let n = 0;
    el.innerHTML = PRS.map((g) => { n += g.rows.length + (g.more || 0); return `<div class="grp"><b>${g.g}</b> ${g.rows.length + (g.more || 0)}</div>` + g.rows.map((r) => prRow(r, g.done)).join('') + (g.more ? `<button class="show-more">Show ${g.more} more</button>` : ''); }).join('');
    return n;
  }

  function render() {
    const counts = [renderIssues(), renderQueue(), renderPrs()];
    document.querySelectorAll('[data-cnt]').forEach((e) => { e.textContent = counts[+e.dataset.cnt]; });
    document.querySelectorAll('[data-needs-count]').forEach((e) => { e.textContent = counts[1]; });
    focusCol(cur.col, true);
  }

  /* ── Selection and keyboard ───────────────────────────── */
  const cur = { col: 1, idx: [0, 0, 0] };
  const cols = () => [...document.querySelectorAll('.col')];
  const itemsOf = (c) => [...cols()[c].querySelectorAll('.it')];

  function focusCol(c, keep) {
    cur.col = Math.max(0, Math.min(2, c));
    cols().forEach((el, i) => el.classList.toggle('focused', i === cur.col));
    document.querySelectorAll('.col-tabs button').forEach((b, i) => b.classList.toggle('on', i === cur.col));
    select(cur.idx[cur.col], keep);
  }
  function select(i, keep) {
    document.querySelectorAll('.it.sel').forEach((e) => e.classList.remove('sel'));
    const items = itemsOf(cur.col);
    if (!items.length) return;
    cur.idx[cur.col] = Math.max(0, Math.min(items.length - 1, i));
    const el = items[cur.idx[cur.col]];
    el.classList.add('sel');
    if (!keep) el.scrollIntoView({ block: 'nearest' });
  }
  const selected = () => itemsOf(cur.col)[cur.idx[cur.col]];

  function toast(msg) {
    const t = document.getElementById('toast');
    t.textContent = msg; t.classList.add('show');
    clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('show'), 2600);
  }

  function openDrawer(el) {
    const id = el.dataset.issue;
    const title = el.querySelector('.t')?.textContent || el.querySelector('.b')?.textContent || '';
    if (!id) { toast('Opens the conversation in the Command Deck, where its terminal can answer the prompt.'); return; }
    if (el.dataset.kind === 'secret') { toast(`Opens the secret dialog for ${id}. The value never goes through chat.`); return; }
    document.getElementById('dv-kind').textContent = `${id}${el.dataset.pr ? ` · PR #${el.dataset.pr}` : ''}`;
    document.getElementById('dv-title').textContent = title;
    document.getElementById('dv-checks').innerHTML = el.dataset.pr ? '<li><span class="ok">✓</span> typecheck</li><li><span class="ok">✓</span> lint</li><li><span class="pend">◷</span> test (frontend subset)</li>' : '';
    document.body.classList.add('drawer-open');
  }
  function closeAll() { document.body.classList.remove('drawer-open'); document.getElementById('confirm').classList.remove('open'); }

  function resolveQueue(el, msg) {
    answered.add(el.dataset.q);
    const issue = el.dataset.issue;
    const ni = ISSUES.needs.findIndex((r) => r.id === issue);
    if (ni >= 0) { const [r] = ISSUES.needs.splice(ni, 1); ISSUES.prog.unshift({ ...r, w: 'Working', live: true }); }
    toast(msg);
    render();
  }

  function act(name, el) {
    if (name === 'open') return openDrawer(el);
    if (name === 'start') {
      const g = el.dataset.group, id = el.dataset.issue;
      const list = g === 'todo' ? ISSUES.todo : ISSUES.backlog;
      const i = list.findIndex((r) => r.id === id); const [r] = list.splice(i, 1);
      const planned = (r.w || '').startsWith('Plan is written');
      ISSUES.prog.unshift({ ...r, w: planned ? 'Working · starting' : 'Planning', live: true });
      if (g === 'backlog') ISSUES.backlogTotal -= 1;
      toast(planned ? `Starting work on ${id} (same as pan start).` : `Planning ${id} first; work starts by itself when the plan is done (pan start).`);
      return render();
    }
    if (name === 'goto-queue') { const qi = itemsOf(1).findIndex((e) => e.dataset.q === el.dataset.q); cur.idx[1] = qi; return focusCol(1); }
    if (name === 'goto-pr') { const pi = itemsOf(2).findIndex((e) => e.dataset.pr === el.dataset.n); cur.idx[2] = pi; return focusCol(2); }
    if (name === 'approve') return resolveQueue(el, 'Plan approved. The work agent starts.');
    if (name === 'allow') return resolveQueue(el, 'Allowed once. The agent carries on.');
    if (name === 'deny') return resolveQueue(el, 'Denied. The agent is told no and carries on.');
    if (name === 'send') {
      const typed = el.querySelector('[data-reply]')?.value.trim();
      const opt = el.querySelector('.opt.on');
      if (!typed && !opt) return toast('Pick an answer with 1–3, or type one.');
      return resolveQueue(el, `Sent: "${typed || opt.querySelector('span:not(.n)').firstChild.textContent}"`);
    }
    if (name === 'merge') {
      const c = document.getElementById('confirm');
      document.getElementById('cf-title').textContent = `Merge ${el.querySelector('.id').textContent} into main?`;
      c.classList.add('open'); c.querySelector('[data-ok]').focus();
      c.querySelector('[data-ok]').onclick = () => { closeAll(); toast('Merging through the merge door. The row moves to Merged when it lands.'); };
    }
  }

  document.addEventListener('click', (e) => {
    const it = e.target.closest('.it');
    if (it) { const c = +it.closest('.col').dataset.col; const i = itemsOf(c).indexOf(it); cur.idx[c] = i; focusCol(c, true); }
    const opt = e.target.closest('.opt');
    if (opt) { opt.parentElement.querySelectorAll('.opt').forEach((o) => o.classList.toggle('on', o === opt)); return; }
    const a = e.target.closest('[data-act]');
    if (a && it) return act(a.dataset.act, it);
    if (e.target.closest('[data-close]') || e.target.closest('[data-cancel]')) return closeAll();
    const tab = e.target.closest('[data-tab]'); if (tab) return focusCol(+tab.dataset.tab);
    const jump = e.target.closest('[data-jump]'); if (jump) return focusCol(1);
  });

  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const inField = e.target.matches('input, textarea');
    if (e.key === 'Escape') { if (inField) e.target.blur(); closeAll(); return; }
    if (inField) { if (e.key === 'Enter') { const it = e.target.closest('.it'); if (it) act('send', it); } return; }
    if (document.body.classList.contains('drawer-open')) return;
    const k = e.key.toLowerCase();
    const el = selected();
    if (k === 'arrowleft' || k === 'h') { focusCol(cur.col - 1); e.preventDefault(); }
    else if (k === 'arrowright' || k === 'l') { focusCol(cur.col + 1); e.preventDefault(); }
    else if (k === 'arrowdown' || k === 'j') { select(cur.idx[cur.col] + 1); e.preventDefault(); }
    else if (k === 'arrowup' || k === 'k') { select(cur.idx[cur.col] - 1); e.preventDefault(); }
    else if (!el) return;
    else if (k === 'enter') {
      if (cur.col === 1 && el.dataset.kind === 'question' && el.querySelector('.opt.on')) act('send', el); else act('open', el);
    } else if (k === 's' && cur.col === 0 && (el.dataset.group === 'todo' || el.dataset.group === 'backlog')) act('start', el);
    else if (k === 'a' && cur.col === 1 && el.dataset.kind === 'plan') act('approve', el);
    else if (k === 'a' && cur.col === 1 && el.dataset.kind === 'perm') act('allow', el);
    else if (k === 'r' && cur.col === 1) { const r = el.querySelector('[data-reply]'); if (r) { r.focus(); e.preventDefault(); } }
    else if (/^[1-9]$/.test(k) && cur.col === 1) {
      const opts = el.querySelectorAll('.opt'); const o = opts[+k - 1];
      if (o) opts.forEach((x) => x.classList.toggle('on', x === o));
    }
  });

  /* ── States ───────────────────────────────────────────── */
  function setState() {
    const st = (location.hash || '#busy').slice(1);
    document.body.dataset.state = ['busy', 'quiet', 'fresh'].includes(st) ? st : 'busy';
    document.querySelectorAll('[data-st]').forEach((a) => a.classList.toggle('on', a.dataset.st === document.body.dataset.state));
    cur.col = document.body.dataset.state === 'busy' ? 1 : 0;
    render();
  }
  addEventListener('hashchange', setState);
  setState();
})();
