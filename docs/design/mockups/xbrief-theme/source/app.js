// ── The theme page: real dashboard screens around direction B ────────────────
S.look = 'xbrief'; S.screen = 'home'; S.view = 'chat'; S.item = 'retry'; S.nav = false; S.feed = innerWidth >= 1360; S.section = 'appearance';
S.prefs = { sounds: true, digest: false, locked: true };
const SCREENS = [['home', 'Project home'], ['conv', 'Conversation'], ['issue', 'Issue'], ['settings', 'Settings'], ['dialog', 'Dialog'], ['menu', 'Menu'], ['states', 'States and contrast']];
const btn = (label, { i, cls = '', attrs = '', only = false } = {}) => `<button class="btn ${cls}" ${attrs} ${only ? `aria-label="${label}" title="${label}"` : ''}>${i ? icon(i, 14) : ''}${only ? '' : `<span>${label}</span>`}</button>`;
const tag = (text, tone = '') => `<span class="tag ${tone}">${text}</span>`;
const say = (text) => `data-say="${text}"`;
const MARK = `<svg class="mark" width="22" height="22" viewBox="0 0 32 32" fill="none" aria-hidden="true"><mask id="mk"><rect width="32" height="32" fill="white"/><circle cx="26.8" cy="9.2" r="5.4" fill="black"/></mask><circle cx="16" cy="16" r="12.5" stroke="currentColor" stroke-width="4" mask="url(#mk)"/><circle cx="16" cy="16" r="4.5" fill="currentColor"/><circle cx="26.8" cy="9.2" r="3.4" fill="currentColor"/></svg>`;

const PIPE = [
  ['Needs you', [['DEMO-118', 'Let people choose how long exported files are kept', 'needs', 'Waiting on your answer', 'Opus 5.5']]],
  ['Building', [['DEMO-112', 'Rework the export pipeline so large workspaces finish', 'live', 'Building', 'Fable 5.2'], ['DEMO-97', 'Keyboard and layout polish for every Settings page', 'live', 'Building', 'Opus 5.5'], ['DEMO-109', 'Import guide for people who move from a spreadsheet', 'stuck', 'Stalled 38m', 'Kimi K3']]],
  ['In review', [['DEMO-120', 'Date picker test fails at midnight', 'review', 'Reviewing', 'Sonnet 5.6'], ['DEMO-124', 'Saved views that span several projects', 'wait', 'Waiting for checks', 'GPT-6.3 Astra']]],
  ['Landed this week', [['DEMO-101', 'Rename the workspace menu entries', 'done', 'Merged', 'Sonnet 5.6']]],
];
const dotOf = (s) => (s === 'done' ? icon('check', 13, 'c-done') : s === 'stuck' ? icon('circle-alert', 13, 'c-stuck') : `<i class="sd ${s}"></i>`);

function header() {
  const crumb = { home: 'Home', conv: byId.get(S.sel)?.t, issue: 'DEMO-112', settings: 'Settings', states: 'States and contrast' }[shownScreen()];
  return `<header class="chrome"><button class="ib only-phone" data-nav aria-label="Open navigation" aria-expanded="${S.nav}">${icon('menu', 17)}</button><span class="logo">${MARK}<b>Overdeck</b></span><span class="crumb"><b>atlas</b><i>/</i><span>${esc(crumb)}</span></span>
  <button class="find" ${say('Search is not part of this mockup')}>${icon('search', 14)}<span>Search issues, conversations, commands…</span><kbd>Ctrl K</kbd></button>
  <button class="pill" ${say('5 agents working')}><i class="sd live"></i><span>5 agents working</span>${icon('chevron-down', 12)}</button><button class="pill need" data-screen="conv" data-open="ask"><i class="sd needs"></i><span>Needs you · 1</span></button>
  <span class="ibs"><button class="ib" data-set="dark" data-v="${!S.dark}" aria-label="${S.dark ? 'Use light mode' : 'Use dark mode'}" title="${S.dark ? 'Light mode' : 'Dark mode'}">${icon(S.dark ? 'moon' : 'sun', 15)}</button><button class="ib ${S.feed ? 'on' : ''}" data-feed aria-pressed="${S.feed}" aria-label="Activity feed" title="Activity feed">${icon('history', 15)}</button></span></header>`;
}
function sidebar() {
  // A conversation is only marked as open while its screen is open.
  const open = S.sel; if (shownScreen() !== 'conv') S.sel = null; const tree = dirB(); S.sel = open;
  const nav = [['home', 'house', 'Project home'], ['', 'folder-tree', 'Files', '<kbd>Ctrl Shift E</kbd>'], ['issue', 'layout-grid', 'Work', '<span class="ct"><i class="sd needs"></i>1</span>'], ['', 'activity', 'Flywheel', '<span class="ct">running</span>'], ['', 'book-open', 'Order books'], ['', 'gauge', 'Usage']];
  return `<aside class="side ${S.nav ? 'show' : ''}"><button class="proj" data-pop="project"><span class="pm">AT</span><span><b>atlas</b><small>~/Projects/atlas</small></span>${icon('chevrons-up-down', 14)}</button>
  <nav aria-label="Project">${nav.map(([k, i, t, x]) => `<button class="nv ${k && k === shownScreen() ? 'on' : ''}" ${k ? `data-screen="${k}"` : say(`${t}: not part of this mockup`)} ${k && k === shownScreen() ? 'aria-current="page"' : ''}>${icon(i, 15)}<span>${t}</span>${x || ''}</button>`).join('')}</nav>
  <div class="newc"><button data-say="New conversation: not part of this mockup">${icon('plus', 15)}<span><b>New conversation</b><small>${brand({ h: 'claude' }, 10)} Fable 5.2 · High</small></span><kbd>N</kbd></button><button data-pop="new" aria-label="New conversation options" aria-haspopup="menu">${icon('chevron-down', 14)}</button></div>
  <div class="treebox" data-w="${narrow() ? 390 : 240}"><div class="list p-b ${narrow() ? 'phone' : ''} ${S.multi.size ? 'picking' : ''}" data-p="b" role="tree" aria-multiselectable="true" aria-label="Conversations">${tree}</div></div>
  <footer class="foot"><button class="ib ${S.screen === 'settings' ? 'on' : ''}" data-screen="settings" aria-label="Settings" title="Settings">${icon('settings', 15)}</button><button class="ib" ${say('Network: not part of this mockup')} aria-label="Network">${icon('network', 15)}</button><span class="ver">v0.0.0</span><span class="usage"><span>Week</span><i class="meter"><i style="width:62%"></i></i><b class="num">62%</b></span></footer></aside>`;
}
const tabs = () => `<div class="tabs" role="tablist"><button role="tab" class="tab ${shownScreen() === 'home' ? 'on' : ''}" aria-selected="${shownScreen() === 'home'}" data-screen="home">${icon('house', 13)}Home</button><button role="tab" class="tab ${shownScreen() === 'conv' ? 'on' : ''}" aria-selected="${shownScreen() === 'conv'}" data-screen="conv">${icon('bot', 13)}<span>${esc(byId.get(S.sel).t)}</span></button><button role="tab" class="tab ${shownScreen() === 'issue' ? 'on' : ''}" aria-selected="${shownScreen() === 'issue'}" data-screen="issue">${icon('git-branch', 13)}<span>DEMO-112</span></button><button class="ib" ${say('New tab: not part of this mockup')} aria-label="New tab">${icon('plus', 14)}</button></div>`;
const shownScreen = () => (S.screen === 'dialog' ? 'home' : S.screen === 'menu' ? 'conv' : S.screen);

const VIEWS = {
  home: () => `${tabs()}<div class="page"><section class="hero"><span class="pm big">AT</span><div><h1>atlas</h1><p class="mt"><span>${icon('folder-git-2', 13)}demo/atlas</span><span class="num">${icon('git-branch', 13)}main</span><span>${icon('check', 13, 'c-done')}CI passing</span></p></div><div class="cta">${btn('Start an issue…', { i: 'list-plus', attrs: 'data-dialog="issue" id="start"' })}${btn('New conversation', { i: 'plus', cls: 'pri', attrs: say('New conversation: not part of this mockup') })}</div></section>
  <dl class="stats">${[['5', 'working', '2 building, 3 conversations', 'live'], ['1', 'needs you', 'a question about exports', 'needs'], ['2', 'in review', 'checks are running', ''], ['7', 'landed', 'this week', ''], ['$64.18', 'spent', 'this week', '']].map(([v, k, s, d]) => `<div><dt>${d ? `<i class="sd ${d}"></i>` : ''}<b>${v}</b> ${k}</dt><dd>${s}</dd></div>`).join('')}</dl>
  <div class="tools">${[['files', 'Files'], ['file-diff', 'Changes'], ['terminal', 'Terminal'], ['globe', 'Browser']].map(([i, t]) => `<button class="tool" ${say(`${t}: not part of this mockup`)}>${icon(i, 14)}${t}</button>`).join('')}</div>
  <h2><i class="sd needs"></i>Needs you</h2><div class="ask"><div><code>DEMO-118</code><b>How long should exported files be kept?</b><p>Work on this issue pauses until you answer. Everything else keeps going.</p></div>${btn('Open', { attrs: 'data-screen="conv" data-open="ask"' })}</div>
  <h2>Pipeline <small>3 building · 2 in review</small></h2><div class="box"><div class="filter"><label class="field">${icon('search', 14)}<input placeholder="Filter the pipeline and backlog" aria-label="Filter the pipeline" data-filter></label><label class="sort">Sort <select aria-label="Sort"><option>Pickup order</option><option>Newest</option></select></label></div><div id="pipe">${pipe('')}</div></div></div>`,

  conv: () => {
    const c = byId.get(S.sel), chat = S.view === 'chat';
    return `${tabs()}<div class="cv"><div class="cvh"><div class="cvt">${glyph(c, 14)}<h1>${esc(c.t)}</h1><span class="segs" role="group" aria-label="View"><button data-view="chat" aria-pressed="${chat}">Conversation</button><button data-view="term" aria-pressed="${!chat}">Terminal</button></span><button class="btn" data-dialog="archive">${icon('archive', 14)}<span class="hide-s">Archive</span></button><button class="btn" id="more" data-act2="more" aria-label="More actions" aria-haspopup="menu">${icon('ellipsis', 15)}</button></div><p class="mt"><span>${esc(STATUS[c.st])}</span><span>${brand(c)} ${c.m}</span>${c.branch ? `<span class="num">${icon('git-branch', 12)}${c.branch}</span>` : ''}${c.cost ? `<span class="num cost">$${c.cost.toFixed(2)}</span>` : ''}${c.p && !c.lane ? `<a data-go="${c.p}">Continued from ${esc(byId.get(c.p).t)}</a>` : ''}</p></div>
    ${chat ? `<div class="msgs"><div class="you">Check the export on the biggest workspace we have. If it holds, write the release note.</div>
    <div class="ag"><p>I started two lanes. One exports 40,000 rows and records the peak memory. The other stops the server halfway and checks that the export resumes.</p><p>The resume check passed: the export continued from row <code>18,400</code> and wrote no row twice.</p></div>
    <div class="toolbox">${[['terminal', 'Bash', 'npm run export:check -- --rows 40000', 'live'], ['files', 'Read', 'src/export/queue.ts', ''], ['pencil', 'Edit', 'docs/release-notes.md', '']].map(([i, t, d, s]) => `<button ${say(`${t}: ${d}`)}>${s ? icon('loader-circle', 13, 'live spin') : icon(i, 13)}<b>${t}</b><code>${d}</code>${icon('chevron-right', 12)}</button>`).join('')}</div>
    <div class="ag"><p>Here is the part of the queue that decides when to retry:</p><pre><code><i class="x-k">export function</i> <i class="x-f">nextRetry</i>(attempt: <i class="x-t">number</i>) {
  <i class="x-c">// Wait longer after each failure, up to one minute.</i>
  <i class="x-k">return</i> Math.min(<i class="x-n">60_000</i>, <i class="x-n">500</i> * <i class="x-n">2</i> ** attempt);
}</code></pre><div class="diffs"><div class="del"><span>−</span>const delay = 5_000;</div><div class="add"><span>+</span>const delay = nextRetry(attempt);</div></div><p>The <a data-screen="issue">issue page</a> lists what is left.</p></div><div class="working">${icon('loader-circle', 13, 'live spin')}Working: running command</div></div>
    <div class="comp"><textarea rows="2" placeholder="Ask anything. @ files, $ skills, / commands" aria-label="Message"></textarea><div><button class="btn" aria-label="Add" ${say('Add: not part of this mockup')}>${icon('plus', 14)}</button><button class="ghost" data-pop="model">${brand({ h: 'claude' })}<span>Fable 5.2</span>${icon('chevron-down', 12)}</button><button class="ghost hide-s" ${say('Thinking: not part of this mockup')}>Thinking: high${icon('chevron-down', 12)}</button><span class="sp"></span><button class="btn" aria-label="Dictate" ${say('Dictation: not part of this mockup')}>${icon('mic', 14)}</button><button class="btn pri" id="send" aria-label="Send" disabled>${icon('send', 14)}</button></div></div>`
    : `<pre class="term" tabindex="0" aria-label="Terminal"><b>atlas</b> <i class="a-b">feature/demo-112</i> $ npm run export:check -- --rows 40000
<i class="a-d">&gt; atlas@0.0.0 export:check</i>

  <i class="a-g">✓</i> queue starts empty               <i class="a-d">12 ms</i>
  <i class="a-g">✓</i> 40,000 rows in one file          <i class="a-d">8.4 s</i>
  <i class="a-y">!</i> peak memory 412 MB, limit 512 MB
  <i class="a-r">✗</i> resume after a second restart    <i class="a-d">timeout</i>
  <i class="a-c">i</i> log: <i class="a-m">tmp/export-check.log</i>

<b>atlas</b> <i class="a-b">feature/demo-112</i> $ <i class="cur"> </i></pre>`}</div>`;
  },

  issue: () => {
    const items = [['queue', 'Build the export queue', 'done', [], ['Given an empty queue, when an export starts, then it runs at once.', 'Given two exports, when both start, then the second one waits.']], ['retry', 'Retry a failed export with a growing delay', 'live', ['queue'], ['Given a failed export, when it retries, then the delay doubles each time.', 'Given ten failures, when the next delay is set, then it is one minute at most.', 'Given a success, when the next export fails, then the delay starts again from the beginning.']], ['resume', 'Resume an export after the server restarts', 'wait', ['retry'], ['Given a restart, when the server is back, then no row is written twice.']], ['note', 'Write the release note', 'wait', ['retry', 'resume'], ['Given a reader who never saw the bug, then the note says what changed for them.']]];
    const cur = items.find((x) => x[0] === S.item), after = items.filter((x) => x[3].includes(S.item));
    const br = (k, last) => `<div class="br ${last ? 'last' : ''}"><button data-item="${k}"><i class="o"></i><span>${items.find((x) => x[0] === k)[1]}</span>${icon('chevron-right', 12)}</button></div>`;
    return `${tabs()}<div class="page iss"><div class="ih"><p class="mt"><code>DEMO-112</code><span>demo/atlas</span></p><h1>Rework the export pipeline so large workspaces finish</h1><ol class="steps">${[['Started', 'done'], ['Writing code', 'now'], ['Checking', ''], ['Ready', '']].map(([t, s]) => `<li class="${s}" ${s === 'now' ? 'aria-current="step"' : ''}><i>${s === 'done' ? icon('check', 11) : ''}</i>${t}</li>`).join('')}</ol></div>
    <div class="cols"><div><div class="card now">${icon('loader-circle', 17, 'live spin')}<div><b>Writing code</b><p>The agent is working on item 2 of 4.</p></div>${btn('Tell the agent something', { attrs: 'data-focus="#tell"' })}</div>
    <h2>Plan <small>4 items · 1 done</small></h2><div class="plan" role="listbox" aria-label="Plan items">${items.map(([k, t, s], j) => `<button role="option" class="pi ${k === S.item ? 'on' : ''}" aria-selected="${k === S.item}" data-item="${k}"><span class="num">0${j + 1}</span><span>${t}</span>${s === 'done' ? tag('Done', 'done') : s === 'live' ? tag('Working', 'live') : tag('Not started')}</button>`).join('')}</div>
    <div class="card item"><h3>${cur[1]}</h3><h4>Acceptance criteria <small>${cur[4].length}</small></h4><ul>${cur[4].map((x, j) => { const ok = cur[2] === 'done' || (cur[2] === 'live' && j === 0); return `<li>${icon(ok ? 'circle-check' : 'circle-dashed', 15, ok ? 'c-done' : 'c-mute')}<span>${x}</span></li>`; }).join('')}</ul></div>
    <label class="tell"><input id="tell" placeholder="Say something to the agent" aria-label="Say something to the agent"><button class="btn pri" ${say('Sent to the agent')}>Send</button></label></div>
    <aside class="facts"><h3>Details</h3><dl><dt>Status</dt><dd>${tag('Building', 'live')}</dd><dt>Model</dt><dd>${brand({ h: 'claude' })} Fable 5.2</dd><dt>Branch</dt><dd class="num">feature/demo-112</dd><dt>Pull request</dt><dd><a ${say('Pull request #231')}>#231</a></dd><dt>Cost</dt><dd class="num cost">$21.02</dd></dl>
    <h3>Dependencies</h3>${cur[3].length ? `<p class="cap2">Depends on ${cur[3].length}</p><div class="deps up">${cur[3].map((k) => br(k)).join('')}</div>` : ''}<div class="cur2"><i class="o in"></i>${cur[1]}</div>${after.length ? `<div class="deps down">${after.map((x, j) => br(x[0], j === after.length - 1)).join('')}</div><p class="cap2">Unlocks ${after.length}</p>` : ''}</aside></div></div>`;
  },

  settings: () => {
    const nav = [['appearance', 'palette', 'Appearance'], ['models', 'route', 'Model routing'], ['', 'key-round', 'Providers'], ['', 'shield-check', 'Permissions'], ['', 'terminal', 'Coding agents'], ['', 'bell', 'Notifications'], ['', 'mic', 'Voice']];
    const sw = (k, t, d, off) => `<div class="setr"><div><b id="s-${k}">${t}</b><p>${d}</p></div><button role="switch" class="sw" aria-checked="${S.prefs[k]}" aria-labelledby="s-${k}" ${off ? 'disabled' : `data-sw="${k}"`}><i></i></button></div>`;
    const prev = (look, name, text) => `<label class="lookc ${S.look === look ? 'on' : ''}"><input type="radio" name="look" value="${look}" ${S.look === look ? 'checked' : ''}><span class="mini ${S.dark ? 'dark' : ''}" data-theme="${look}" aria-hidden="true"><i class="m1"></i><i class="m2"><i></i><i class="s"></i><i></i></i><i class="m3"><i></i><i></i><i class="b"></i></i></span><b>${name}</b><small>${text}</small></label>`;
    const body = S.section === 'models' ? `<h2>Model routing</h2><p class="lead">Choose the model for each kind of work.</p><div class="card set">${[['Expensive', 'Fable 5.2', 'Strongest. Plans and reviews use it.'], ['Mid', 'Opus 5.5', 'Balanced default.'], ['Cheap', 'Sonnet 5.6', 'Fast. Used for checks.']].map(([t, m, d]) => `<label class="fld"><b>${t}</b><select><option>${m}</option><option>GPT-6.3 Astra</option><option>Kimi K3</option></select><small>${d}</small></label>`).join('')}</div>`
      : `<h2>Appearance</h2><p class="lead">The theme changes the whole dashboard. Light and dark apply to every theme.</p><fieldset class="looks"><legend class="sr">Theme</legend>${prev('broadsheet', 'Broadsheet', 'Warm grays, blue actions')}${prev('xbrief', 'xBRIEF', 'Navy header, mint selection')}</fieldset>
      <div class="card set"><div class="setr"><div><b>Mode</b><p>Use light, dark, or what this computer uses.</p></div><span class="segs" role="group" aria-label="Mode"><button data-set="dark" data-v="false" aria-pressed="${!S.dark}">Light</button><button data-set="dark" data-v="true" aria-pressed="${S.dark}">Dark</button></span></div>${sw('sounds', 'Sounds', 'Play a sound when an agent needs you.')}${sw('digest', 'Weekly summary', 'Send a summary every Monday.')}${sw('locked', 'Telemetry', 'Your administrator set this.', true)}
      <label class="fld"><b>Terminal font size</b><input value="4" inputmode="numeric" aria-invalid="true" aria-describedby="tfe"><small class="err" id="tfe">${icon('circle-alert', 12)}Enter a size from 9 to 24.</small></label><label class="fld"><b>Machine name</b><input value="Studio-Laptop" disabled><small>Set on the machine itself.</small></label></div><div class="acts2">${btn('Restore defaults…', { cls: 'red', attrs: 'data-dialog="restore"' })}</div>`;
    return `<div class="page sett"><div class="seth"><h1>Settings</h1><span>Changes save automatically</span></div><div class="setc"><nav aria-label="Settings">${nav.map(([k, i, t]) => `<button class="nv ${k === S.section ? 'on' : ''}" ${k ? `data-section="${k}"` : say(`${t}: not part of this mockup`)} ${k === S.section ? 'aria-current="page"' : ''}>${icon(i, 15)}<span>${t}</span></button>`).join('')}</nav><div class="setb">${body}</div></div></div>`;
  },

  states: () => {
    const kinds = [['Primary', 'pri'], ['Normal', ''], ['Destructive', 'red']], st = [['Rest', ''], ['Hover', 'is-hover'], ['Pressed', 'is-press'], ['Focus', 'is-focus'], ['Disabled', 'dis']];
    return `<div class="page states"><h1>States and contrast</h1><p class="lead">Each state is held still here. The same styles run on every screen.</p>
    <h2>Buttons</h2><div class="scroll"><table class="grid2"><thead><tr><th></th>${st.map(([t]) => `<th>${t}</th>`).join('')}</tr></thead><tbody>${kinds.map(([t, c]) => `<tr><th>${t}</th>${st.map(([n, s]) => `<td><button class="btn ${c} ${s}" ${s === 'dis' ? 'disabled' : ''}>${c === 'red' ? 'Archive' : 'Start work'}</button></td>`).join('')}</tr>`).join('')}<tr><th>Field</th>${st.map(([n, s]) => (s === 'is-press' ? '<td></td>' : `<td><input class="inp ${s}" value="atlas" aria-label="Field, ${n}" ${s === 'dis' ? 'disabled' : ''}></td>`)).join('')}</tr></tbody></table></div>
    <h2>Selection and status</h2><p class="lead">Selection is a filled row with a bar at its left edge. Status is always an icon, a dot or a labeled tag.</p><div class="box two">${[['Rest', ''], ['Hover', 'is-hover'], ['Focus', 'is-focus'], ['Selected', 'on'], ['Selected with focus', 'on is-focus'], ['Disabled', 'dis']].map(([t, s]) => `<div class="pi ${s}"><span>${t}</span><span class="tagz">${icon('loader-circle', 13, 'live')}${tag('Working', 'live')}${icon('check', 13, 'c-done')}${tag('Done', 'done')}${tag('Needs you', 'needs')}${tag('Failed', 'stuck')}</span></div>`).join('')}</div>
    <h2>Status tags</h2><p class="tagz wrap">${tag('Working', 'live')}${tag('Needs you', 'needs')}${tag('Failed', 'stuck')}${tag('Waiting')}${tag('Done', 'done')}${tag('Reviewing', 'review')}<span class="num cost">$21.02</span></p>
    <h2>Measured contrast</h2><p class="lead">Text needs at least 4.5 to 1. Focus rings and the selection bar need at least 3 to 1.</p><div class="scroll"><table class="ratios"><thead><tr><th>Pair</th><th>Sample</th><th>Ratio</th><th>Needs</th></tr></thead><tbody id="ratios"></tbody></table></div>${S.look === 'broadsheet' && S.dark ? '<p class="lead">The 4.4 on the main button is the value that ships today. This mockup copies it.</p>' : ''}</div>`;
  },
};
const pipe = (q) => PIPE.map(([g, rows]) => [g, rows.filter((r) => r.join(' ').toLowerCase().includes(q.toLowerCase()))]).filter(([, r]) => r.length).map(([g, rows]) => `<div class="grp">${g}<span> · ${rows.length}</span></div>${rows.map(([id, t, s, w, m]) => `<div class="pr2"><button class="prow" data-screen="${s === 'needs' ? 'conv' : 'issue'}" ${s === 'needs' ? 'data-open="ask"' : ''}><code>${id}</code><span class="pt">${t}</span><span class="ps">${dotOf(s)}<span class="s-${s}">${w}</span><span>${m}</span></span></button><button class="ib" data-pop="issue" aria-label="Actions for ${id}" aria-haspopup="menu">${icon('ellipsis', 15)}</button></div>`).join('')}`).join('') || '<p class="none">No issue matches.</p>';

const feed = () => `<aside class="feed" aria-label="Activity feed"><h2>${icon('history', 14)}Activity feed<button class="ib" data-feed aria-label="Close activity feed">${icon('x', 14)}</button></h2>${[['DEMO-118', 'How long should exported files be kept?', 'Needs you', 'needs', '6m'], ['DEMO-112', 'The resume check passed.', 'Working', 'live', '18m'], ['DEMO-120', 'Review started.', 'Reviewing', 'review', '24m'], ['DEMO-109', 'The agent stopped responding.', 'Stalled', 'stuck', '38m'], ['DEMO-101', 'Merged into main.', 'Done', 'done', '2h']].map(([id, t, w, s, a]) => `<button class="fi" data-screen="issue"><span><code>${id}</code>${tag(w, s)}<time class="num">${a}</time></span><b>${t}</b></button>`).join('')}</aside>`;

// ── Dialogs and menus ────────────────────────────────────────────────────────
const DIALOGS = {
  issue: ['Start an issue', 'An agent plans the work first. You approve the plan before it writes code.', `<label class="fld"><b>Title</b><input id="dt" placeholder="What should change?"></label><label class="fld"><b>Description</b><textarea rows="4" placeholder="Say what you see today and what you want instead."></textarea></label><label class="fld"><b>Model</b><select><option>Fable 5.2</option><option>Opus 5.5</option><option>Kimi K3</option></select></label><label class="ck"><input type="checkbox" checked><span>Show me the plan before work starts</span></label>`, 'Start issue', 'pri', 'Issue started'],
  archive: ['Archive this conversation?', 'This ends the session and moves the conversation to the archive. You can restore it later.', '', 'Archive', 'red', 'Mockup: nothing was archived'],
  restore: ['Restore default settings?', 'Appearance, sounds and the weekly summary go back to their first values. Models and keys stay as they are.', '', 'Restore defaults', 'red', 'Mockup: nothing was restored'],
};
let back = null;
function openDialog(k, from) {
  const [t, d, body, ok, cls, done] = DIALOGS[k], s = document.getElementById('scrim'); back = from || document.activeElement;
  s.innerHTML = `<div class="modal ${body ? '' : 'small'}" role="${body ? 'dialog' : 'alertdialog'}" aria-modal="true" aria-labelledby="mt" aria-describedby="md"><header><h2 id="mt">${t}</h2><button class="ib" data-close aria-label="Close">${icon('x', 15)}</button></header><p id="md">${d}</p>${body}<footer>${btn('Cancel', { attrs: 'data-close' })}${btn(ok, { cls, attrs: `data-close data-say="${done}" id="ok" ${k === 'issue' ? 'disabled' : ''}` })}</footer></div>`;
  s.hidden = false; (s.querySelector('#dt') || s.querySelector('footer .btn')).focus();
}
function closeDialog() { const s = document.getElementById('scrim'); if (s.hidden) return; s.hidden = true; const id = back?.id; (id && document.getElementById(id) || back)?.focus?.(); if (S.screen === 'dialog') S.screen = 'home', strip(); }
const MENUS = {
  more: [['pencil', 'Rename'], ['star', 'Add to favorites'], ['share-2', 'Hand off to new conversation'], ['git-branch-plus', 'Create summary fork'], null, ['monitor-smartphone', 'Continue on another device', 'dis'], ['copy', 'Copy link', '', 'Ctrl L'], null, ['archive', 'Archive', 'red']],
  issue: [['external-link', 'Open'], ['columns-2', 'Open beside'], ['copy', 'Copy link'], null, ['lock', 'Merge', 'dis', 'checks running'], ['x', 'Stop agent', 'red']],
  new: [['bot', 'With this project'], ['git-branch', 'On a new branch'], ['terminal', 'Terminal only']],
  project: [['check', 'atlas'], ['', 'harbor'], ['', 'field-notes'], null, ['plus', 'Add a project']],
  model: [['check', 'Fable 5.2'], ['', 'Opus 5.5'], ['', 'GPT-6.3 Astra'], ['', 'Kimi K3']],
};
let popFrom = null;
function openPop(k, el) {
  const m = document.getElementById('menu2'); popFrom = el;
  m.innerHTML = MENUS[k].map((r) => (r ? `<button role="menuitem" class="${r[2] === 'dis' ? 'off' : r[2] || ''}" ${r[2] === 'dis' ? 'aria-disabled="true"' : say(`${r[1]}: not part of this mockup`)}>${r[0] ? icon(r[0], 14) : '<span class="noi"></span>'}<span>${r[1]}</span>${r[3] ? `<kbd>${r[3]}</kbd>` : ''}</button>` : '<hr>')).join('');
  m.hidden = false; m.setAttribute('aria-label', 'Actions');
  const r = el.getBoundingClientRect();
  m.style.left = `${Math.max(8, Math.min(k === 'more' || k === 'issue' ? r.right - m.offsetWidth : r.left, innerWidth - m.offsetWidth - 8))}px`;
  m.style.top = `${Math.max(8, r.bottom + 6 + m.offsetHeight > innerHeight ? r.top - m.offsetHeight - 6 : r.bottom + 6)}px`;
  m.querySelector('button').focus();
}
function closePop(focus = true) { const m = document.getElementById('menu2'); if (m.hidden) return; m.hidden = true; if (focus) popFrom?.focus?.(); if (S.screen === 'menu') S.screen = 'conv', strip(); }

// ── Measured contrast ────────────────────────────────────────────────────────
const cv = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
const rgb = (...layers) => { cv.fillStyle = '#fff'; cv.fillRect(0, 0, 1, 1); layers.forEach((c) => { cv.fillStyle = c; cv.fillRect(0, 0, 1, 1); }); return [...cv.getImageData(0, 0, 1, 1).data].slice(0, 3); };
const lum = (c) => { const v = c.map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
function measure() {
  const probe = document.createElement('i'); document.body.append(probe);
  const val = (v) => { probe.style.color = ''; probe.style.color = `var(${v})`; return getComputedStyle(probe).color; };
  const rows = [['Text on the page', '--foreground', '--page', 4.5], ['Quiet text on the page', '--muted-foreground', '--page', 4.5], ['Quiet text on navigation', '--muted-foreground', '--nav', 4.5], ['Text on the header', '--chrome-fg', '--chrome', 4.5], ['Quiet text on the header', '--chrome-muted', '--chrome', 4.5], ['Text on a selected row', '--sel-fg', '--sel', 4.5], ['Text on the main button', '--primary-foreground', '--primary', 4.5], ['Link on the page', '--link', '--page', 4.5], ['Working', '--state-live-foreground', '--page', 4.5], ['Needs you', '--state-needs-you-foreground', '--page', 4.5], ['Failed', '--state-stuck-foreground', '--page', 4.5], ['Done', '--state-done-foreground', '--page', 4.5], ['Focus ring on the page', '--ring', '--page', 3], ['Focus ring on navigation', '--ring', '--nav', 3], ...(S.look === 'xbrief' ? [['Selection bar on a selected row', '--rail', '--sel', 3]] : [])];
  document.getElementById('ratios').innerHTML = rows.map(([t, f, b, min]) => { const r = ratio(rgb(val(b), val(f)), rgb(val(b))); return `<tr><td>${t}</td><td><span class="smp" style="background:var(${b});color:var(${f})">Aa 123</span></td><td class="num">${r.toFixed(1)}</td><td>${min} ${r >= min ? icon('check', 13, 'c-done') : icon('x', 13, 'c-stuck')}</td></tr>`; }).join('');
  probe.remove();
}

// ── Render and wiring ────────────────────────────────────────────────────────
const narrow = () => innerWidth < 860;
function strip() {
  document.getElementById('mock').innerHTML = `<b>Mockup</b><span class="g"><button data-set="look" data-v="xbrief" aria-pressed="${S.look === 'xbrief'}">xBRIEF</button><button data-set="look" data-v="broadsheet" aria-pressed="${S.look === 'broadsheet'}">Today</button></span><span class="g"><button data-set="dark" data-v="false" aria-pressed="${!S.dark}">Light</button><button data-set="dark" data-v="true" aria-pressed="${S.dark}">Dark</button></span><span class="g">${SCREENS.map(([k, t]) => `<button data-screen="${k}" aria-pressed="${S.screen === k}">${t}</button>`).join('')}</span>`;
}
let lastScreen = '';
function render() {
  const root = document.documentElement; root.classList.toggle('dark', S.dark); root.dataset.theme = S.look;
  strip();
  const app = document.getElementById('app'), sc = shownScreen(), list = app.querySelector('.list')?.scrollTop, main = app.querySelector('.scr')?.scrollTop;
  const a = document.activeElement, key = a?.closest?.('.list') ? `.list [data-id="${CSS.escape(a.dataset.id || '')}"]` : ['data-item', 'data-section', 'data-view', 'data-sw', 'data-feed'].map((k) => a?.hasAttribute?.(k) && `#app .scr [${k}="${a.getAttribute(k)}"]`).find(Boolean);
  app.innerHTML = `${header()}<div class="shell">${sidebar()}<main class="scr">${VIEWS[sc]()}</main>${S.feed && !narrow() ? feed() : ''}</div>`;
  const l = app.querySelector('.list'); l.scrollTop = list || 0;
  const cur = l.querySelector(`.row[data-id="${S.sel}"]`) || l.querySelector('.row'); if (cur) cur.tabIndex = 0;
  if (lastScreen === sc) app.querySelector('.scr').scrollTop = main || 0; lastScreen = sc;
  if (key) app.querySelector(key)?.focus({ preventScroll: true });
  if (sc === 'states') measure();
}
window.onOpen = () => { S.screen = 'conv'; S.nav = false; };
const go = (k) => { closePop(false); document.getElementById('scrim').hidden = true; S.screen = k; S.nav = false; render(); if (k === 'dialog') openDialog('issue', document.getElementById('start')); if (k === 'menu') openPop('more', document.getElementById('more')); };
document.addEventListener('click', (e) => {
  const at = (s) => e.target.closest(s); let x;
  if (!at('#menu2') && !at('[data-pop],[data-act2],[data-screen="menu"]')) closePop(false);
  if ((x = at('[data-close]')) || e.target.id === 'scrim') closeDialog();
  if ((x = at('[data-say]'))) { toast(x.dataset.say); closePop(); }
  if ((x = at('[data-open]'))) { byId.get(x.dataset.open).unread = false; S.sel = x.dataset.open; }
  if ((x = at('[data-screen]'))) return go(x.dataset.screen);
  if ((x = at('[data-dialog]'))) return openDialog(x.dataset.dialog, x);
  if ((x = at('[data-pop]'))) return openPop(x.dataset.pop, x);
  if ((x = at('[data-act2]'))) return openPop('more', x);
  if ((x = at('[data-item]'))) { S.item = x.dataset.item; return render(); }
  if ((x = at('[data-section]'))) { S.section = x.dataset.section; return render(); }
  if ((x = at('[data-view]'))) { S.view = x.dataset.view; return render(); }
  if ((x = at('[data-sw]'))) { S.prefs[x.dataset.sw] = !S.prefs[x.dataset.sw]; return render(); }
  if (at('[data-feed]')) { S.feed = !S.feed; return render(); }
  if (at('[data-nav]')) { S.nav = !S.nav; return render(); }
  if ((x = at('[data-focus]'))) document.querySelector(x.dataset.focus).focus();
  if (S.nav && !at('.side')) { S.nav = false; render(); }
});
document.addEventListener('change', (e) => { if (e.target.name === 'look') { S.look = e.target.value; render(); document.querySelector(`[name=look][value=${S.look}]`).focus(); } });
document.addEventListener('input', (e) => {
  if (e.target.matches('[data-filter]')) document.getElementById('pipe').innerHTML = pipe(e.target.value);
  if (e.target.matches('.comp textarea')) document.getElementById('send').disabled = !e.target.value.trim();
  if (e.target.id === 'dt') document.getElementById('ok').disabled = !e.target.value.trim();
});
document.addEventListener('keydown', (e) => {
  const m = document.getElementById('menu2'), s = document.getElementById('scrim');
  if (!m.hidden) {
    const all = [...m.querySelectorAll('button')], i = all.indexOf(document.activeElement);
    if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); closePop(); }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); all[(i + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length].focus(); }
  } else if (!s.hidden) {
    if (e.key === 'Escape') closeDialog();
    if (e.key === 'Tab') { const f = [...s.querySelectorAll('button:not(:disabled),input,select,textarea')], i = f.indexOf(document.activeElement); if ((e.shiftKey && i <= 0) || (!e.shiftKey && i === f.length - 1)) { e.preventDefault(); f[e.shiftKey ? f.length - 1 : 0].focus(); } }
  } else if (e.key === 'Escape' && S.nav) { S.nav = false; render(); }
});
let was = narrow();
addEventListener('resize', () => { if (narrow() !== was) { was = narrow(); render(); } });
render();
