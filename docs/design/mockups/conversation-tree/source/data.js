// Invented conversations. Every panel renders this one array.
// st: working | background | compacting | idle | ended | needs | stalled | spawnfailed | offline
const M = { opus: ['claude', 'Opus 5.5'], fable: ['claude', 'Fable 5.2'], sonnet: ['claude', 'Sonnet 5.6'], gpt: ['codex', 'GPT-6.3 Astra'], kimi: ['pi', 'Kimi K3'] };
const HARNESS = { claude: 'Claude Code', codex: 'Codex', pi: 'Pi' };
let n = 0;
const conv = (id, t, model, st, ago, x = {}) => ({ id, no: 401 + n, order: n++, t, h: M[model][0], m: M[model][1], st, ago, ...x });
const lane = (id, role, key, it, t, model, st, ago, x = {}) => conv(id, t, model, st, ago, { lane: true, role, key, it, ...x, run: x.run || 'settings-polish' });

const CONVS = [
  conv('ask', 'Choose how long exported files are kept', 'opus', 'needs', '6m', { cost: 1.84, add: 12, del: 3, tok: '1.1M', branch: 'feature/demo-118', unread: true }),

  conv('exp0', 'Plan the export pipeline rework', 'fable', 'ended', '3d', { cost: 4.12, tok: '2.6M', branch: 'main' }),
  conv('exp1', 'Build the export queue and its retry rules', 'opus', 'ended', '2d', { p: 'exp0', cost: 9.37, add: 640, del: 88, tok: '6.0M', branch: 'feature/demo-112' }),
  conv('exp2', 'Fix the export queue after the review findings', 'opus', 'idle', '5h', { p: 'exp1', cost: 5.05, add: 210, del: 154, tok: '3.3M', branch: 'feature/demo-112', unread: true }),
  conv('exp3', 'Check exports on a large workspace and prepare the release note', 'fable', 'working', '1m', { p: 'exp2', cost: 2.48, add: 37, del: 9, tok: '1.4M', branch: 'feature/demo-112', tool: 'Running command', pr: 231 }),
  lane('expA', 'builder', 'large-csv-export', 1, 'Export a workspace with 40,000 rows and record the peak memory', 'kimi', 'working', '2m', { p: 'exp3', cost: 0.62, tok: '410k', run: 'export-check' }),
  lane('expB', 'builder', 'resume-after-restart', 1, 'Stop the server during an export and confirm that the export resumes', 'kimi', 'ended', '18m', { p: 'exp3', cost: 0.71, tok: '455k', run: 'export-check', report: 'done' }),

  conv('pol', 'Run the keyboard and layout polish pass on the Settings pages', 'fable', 'working', 'now', { cost: 38.6, add: 1420, del: 611, tok: '24M', branch: 'feature/demo-97', tool: 'Running agent', fav: true }),
  lane('b1', 'builder', 'sidebar-focus-order', 2, 'Keep keyboard focus in reading order when the sidebar collapses', 'opus', 'working', '1m', { p: 'pol', cost: 3.1, add: 96, del: 40, tok: '2.0M', branch: 'lane/sidebar-focus-order', latestVerdict: ['NOT_YET', 2] }),
  lane('c1', 'critic', 'sidebar-focus-order', 1, 'Judge the sidebar focus order against the reference app', 'gpt', 'ended', '24m', { p: 'pol', critic: 'b1', cost: 0.9, tok: '600k', report: 'done', verdict: ['NOT_YET', 2] }),
  lane('b2', 'builder', 'settings-search-empty-state', 1, 'Write the empty state for a settings search that finds nothing', 'opus', 'ended', '41m', { p: 'pol', cost: 1.7, add: 58, del: 12, tok: '1.2M', report: 'done', latestVerdict: ['WOWED', 0] }),
  lane('c2', 'critic', 'settings-search-empty-state', 1, 'Judge the empty state copy and spacing', 'gpt', 'ended', '33m', { p: 'pol', critic: 'b2', cost: 0.6, tok: '390k', report: 'done', verdict: ['WOWED', 0] }),
  lane('b3', 'builder', 'provider-key-form-validation', 1, 'Show provider key errors beside the field that caused them', 'sonnet', 'ended', '12m', { p: 'pol', cost: 1.2, add: 74, del: 31, tok: '900k', report: 'blocked', unread: true }),
  lane('b4', 'builder', 'theme-picker-contrast', 3, 'Bring every theme picker label to readable contrast in dark mode', 'opus', 'background', '3m', { p: 'pol', cost: 4.4, add: 131, del: 97, tok: '2.9M', latestVerdict: ['pending', null] }),
  lane('c4', 'critic', 'theme-picker-contrast', 3, 'Measure theme picker contrast on all four palettes', 'gpt', 'working', '1m', { p: 'pol', critic: 'b4', cost: 0.4, tok: '280k', verdict: ['pending', null] }),
  lane('b5', 'builder', 'long-model-names', 1, 'Stop long model names from pushing the save button off screen', 'kimi', 'ended', '52m', { p: 'pol', cost: 0.8, add: 22, del: 9, tok: '530k', report: 'failed' }),
  lane('b6', 'builder', 'notification-toggle-labels', 1, 'Rewrite the notification switches so each label names its effect', 'sonnet', 'ended', '1h', { p: 'pol', cost: 0.9, add: 40, del: 38, tok: '610k', report: 'done', latestVerdict: ['PASS', 0], unread: true }),
  lane('c6', 'critic', 'notification-toggle-labels', 1, 'Judge the notification labels with a first-time reader in mind', 'gpt', 'ended', '55m', { p: 'pol', critic: 'b6', cost: 0.5, tok: '340k', report: 'done', verdict: ['PASS', 0] }),
  lane('b7', 'builder', 'phone-section-picker', 2, 'Replace the settings tab row with a section picker on phones', 'opus', 'stalled', '38m', { p: 'pol', cost: 2.6, add: 188, del: 70, tok: '1.8M' }),
  lane('b8', 'builder', 'restore-defaults-confirmation', 1, 'Say exactly what Restore defaults will change before it runs', 'sonnet', 'ended', '1h', { p: 'pol', cost: 1.1, add: 63, del: 14, tok: '760k', report: 'done', latestVerdict: ['WOWED', 0] }),
  lane('c8', 'critic', 'restore-defaults-confirmation', 1, 'Judge the Restore defaults dialog', 'gpt', 'ended', '58m', { p: 'pol', critic: 'b8', cost: 0.5, tok: '310k', report: 'done', verdict: ['WOWED', 0] }),
  lane('b9', 'builder', 'shortcut-table-column-widths', 1, 'Hold the shortcut table columns still while the list is filtered', 'kimi', 'spawnfailed', '1h', { p: 'pol' }),
  lane('b10', 'builder', 'machine-list-offline-rows', 1, 'Explain why an offline machine cannot be edited', 'sonnet', 'idle', '27m', { p: 'pol', cost: 0.7, add: 19, del: 4, tok: '480k' }),
  lane('b11', 'builder', 'budget-input-currency', 2, 'Accept a comma or a point in the budget field', 'opus', 'compacting', '2m', { p: 'pol', cost: 3.8, add: 77, del: 52, tok: '2.7M', latestVerdict: ['DEFECTS', 4] }),
  lane('c11', 'critic', 'budget-input-currency', 1, 'Try the budget field with six regional number formats', 'gpt', 'ended', '19m', { p: 'pol', critic: 'b11', cost: 0.7, tok: '450k', report: 'done', verdict: ['DEFECTS', 4] }),
  lane('b12', 'builder', 'section-anchor-links', 1, 'Give every settings section a link that can be copied', 'kimi', 'ended', '2h', { p: 'pol', cost: 0.6, add: 45, del: 6, tok: '400k', report: 'done', latestVerdict: ['pending', null] }),
  lane('c12', 'critic', 'section-anchor-links', 1, 'Judge how a copied section link opens on a phone', 'gpt', 'working', '2m', { p: 'pol', critic: 'b12', cost: 0.3, tok: '210k', verdict: ['pending', null] }),
  lane('v1', 'verifier', 'full-page-regression', 1, 'Compare all Settings pages with the screenshots from before the run', 'gpt', 'working', '4m', { p: 'pol', cost: 1.3, tok: '880k', verdict: ['pending', null] }),
  lane('p1', 'play', 'first-week-user', 1, 'Use Settings as a person in their first week and write down every pause', 'fable', 'idle', '15m', { p: 'pol', cost: 1.9, tok: '1.0M', report: 'done' }),

  conv('views0', 'Create and review the saved views requirements', 'gpt', 'idle', '2d', { cost: 2.96, tok: '1.9M', branch: 'feature/demo-124' }),
  conv('viewsZ', 'Sketch saved views for a phone screen', 'sonnet', 'ended', '2d', { p: 'views0', cost: 0.94, add: 31, del: 0, tok: '610k', branch: 'feature/demo-124' }),
  conv('views1', 'Review the saved views requirements for issues that span several projects', 'fable', 'ended', '2d', { p: 'views0', branch: 'feature/demo-124', fallback: 'handoff-request-failed', unread: true }),
  conv('viewsX', 'Review the saved views requirements (first try)', 'fable', 'ended', '2d', { p: 'views0', archived: true, cost: 0.31, tok: '190k' }),
  conv('viewsY', 'Review the saved views requirements (wrong branch)', 'opus', 'ended', '2d', { p: 'views0', archived: true, cost: 0.44, tok: '250k' }),

  conv('off', 'Compare terminal fonts on the laptop display', 'opus', 'offline', 'Dec 7', { machine: 'Studio-Laptop', branch: 'main' }),
  conv('date', 'Repair the date picker test that fails at midnight', 'sonnet', 'ended', '4h', { cost: 1.12, add: 42, del: 9, tok: '720k', branch: 'feature/demo-120', pr: 229, unread: true }),
  conv('guide', 'Write the import guide for people who move from a spreadsheet', 'kimi', 'idle', 'yesterday', { cost: 0.88, add: 96, del: 2, tok: '560k', branch: 'feature/demo-109' }),

  conv('done1', 'Rename the workspace menu entries', 'sonnet', 'ended', 'Dec 18', { settled: true, cost: 0.52, add: 18, del: 18, tok: '330k' }),
  conv('done2', 'Find out why the build cache was cold', 'gpt', 'ended', 'Dec 16', { settled: true, cost: 1.4, tok: '910k' }),
];
