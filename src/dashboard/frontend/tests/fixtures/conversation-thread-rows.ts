/**
 * PAN-7110: `/api/conversations` payloads for the conversation-thread list.
 *
 * `threadRows()` carries the content of the PAN-6953 mockup
 * (`docs/design/mockups/conversation-tree/source/data.js`): the export chain
 * `exp0` to `exp3` with two lanes, a launcher with 22 lanes and critics, `views0`
 * with two successors (one a failed handoff), an offline linked row, a needs-you
 * row, a favorite and two settled rows. The mockup's two archived children of
 * `views0` are not in the payload, because the list read leaves archived rows
 * out; `views0` carries `archivedChildCount: 2` instead.
 *
 * `manyRows(n)` builds `n` rows of roots, chains of three and launchers with
 * two lanes, for the list speed measurements.
 *
 * Every timestamp is relative to `Date.now()` at call time.
 */

export const THREAD_PROJECT = { key: 'alpha', name: 'Alpha', path: '/workspaces/alpha' } as const;

type Model = 'opus' | 'fable' | 'sonnet' | 'gpt' | 'kimi';
type State = 'working' | 'background' | 'compacting' | 'idle' | 'ended' | 'needs' | 'stalled' | 'spawnfailed' | 'offline';
type LaneRole = 'builder' | 'critic' | 'verifier' | 'play';
type Verdict = [value: string, defects: number | null];

const MODELS: Record<Model, { harness: string; model: string }> = {
  opus: { harness: 'claude-code', model: 'claude-opus-5-5' },
  fable: { harness: 'claude-code', model: 'claude-fable-5-2' },
  sonnet: { harness: 'claude-code', model: 'claude-sonnet-5-6' },
  gpt: { harness: 'codex', model: 'gpt-6.3-astra' },
  kimi: { harness: 'pi', model: 'kimi-k3' },
};

interface Spec {
  name: string;
  title: string;
  model: Model;
  state: State;
  /** Minutes since the last activity. */
  ago: number;
  parent?: string;
  cost?: number;
  add?: number;
  del?: number;
  tokens?: number;
  branch?: string;
  tool?: string;
  pr?: number;
  favorite?: boolean;
  settled?: boolean;
  fallback?: string;
  machine?: string;
  archivedChildren?: number;
  lane?: { role: LaneRole; key: string; iteration: number; run: string; criticOf?: string; report?: 'done' | 'blocked' | 'failed'; verdict?: Verdict; latestVerdict?: Verdict };
}

export type ConversationPayload = Record<string, unknown>;

const H = 60;
const D = 24 * H;

function toPayload(specs: readonly Spec[], firstId: number, now: number): ConversationPayload[] {
  const ids = new Map(specs.map((spec, i) => [spec.name, firstId + i]));
  const titles = new Map(specs.map((spec) => [spec.name, spec.title]));
  const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  return specs.map((spec, i) => {
    const live = !['ended', 'spawnfailed', 'offline'].includes(spec.state);
    const { harness, model } = MODELS[spec.model];
    const row: ConversationPayload = {
      id: firstId + i,
      name: spec.name,
      title: spec.title,
      tmuxSession: `conv-${spec.name}`,
      status: live ? 'active' : 'ended',
      cwd: THREAD_PROJECT.path,
      issueId: null,
      // Creation follows list order, so a successor is always newer than its source.
      createdAt: at(spec.ago + specs.length - i),
      endedAt: live ? null : at(spec.ago),
      lastAttachedAt: null,
      lastActivityAt: at(spec.ago),
      sessionAlive: live,
      harness,
      model,
      startedBy: spec.lane ? 'agent' : 'operator',
      isWorking: spec.state === 'working',
      currentTool: spec.tool ?? null,
      totalCost: spec.cost,
      totalTokens: spec.tokens,
      branch: spec.branch ?? null,
      isFavorited: spec.favorite ?? false,
    };
    if (spec.state === 'background') row.runningBackgroundTaskCount = 1;
    if (spec.state === 'compacting') row.compacting = true;
    if (spec.state === 'stalled') row.stalledSince = at(spec.ago);
    if (spec.state === 'spawnfailed') row.spawnError = 'Spawn failed: the provider refused the request (quota exhausted).';
    if (spec.state === 'needs') {
      row.pendingInputCount = 1;
      row.pendingInputKinds = ['permissionRequest'];
      row.approvalWaitingSince = at(spec.ago);
    }
    if (spec.add !== undefined || spec.del !== undefined) {
      row.changeTotals = { files: 3, additions: spec.add ?? 0, deletions: spec.del ?? 0, uncommittedFiles: 1, commitsLocal: 1 };
    }
    if (spec.pr !== undefined) {
      row.pullRequest = {
        host: 'github.com', repository: 'demo/app', number: spec.pr, url: `https://github.com/demo/app/pull/${spec.pr}`,
        source: 'branch', linkedAt: at(spec.ago), dismissedAt: null, snapshot: null,
      };
      row.pullRequestCount = 1;
    }
    if (spec.settled) {
      row.settledAt = at(spec.ago);
      row.settleReason = 'manual';
    }
    if (spec.fallback) row.forkFallbackReason = spec.fallback;
    if (spec.archivedChildren) row.archivedChildCount = spec.archivedChildren;
    if (spec.machine) {
      Object.assign(row, {
        name: `@env-laptop/${spec.name}`, origin: 'linked', environmentId: 'env-laptop', remoteName: spec.name,
        machineLabel: spec.machine, machineState: 'offline', machineLastSeenAt: at(spec.ago),
        savedCopyName: null, releasedTo: null,
      });
    }
    if (spec.parent) {
      row.parentConversationId = ids.get(spec.parent) ?? null;
      row.parentConversationName = spec.parent;
      row.originalParentLabel = titles.get(spec.parent) ?? null;
    }
    if (spec.lane) {
      const { lane } = spec;
      Object.assign(row, { laneKey: lane.key, laneRole: lane.role, laneIteration: lane.iteration, gauntletRun: lane.run });
      if (lane.criticOf) row.criticOfConversationId = ids.get(lane.criticOf) ?? null;
      if (lane.report) row.laneReport = { seq: 1, at: at(spec.ago), status: lane.report };
      if (lane.verdict) row.laneVerdict = { value: lane.verdict[0], defects: lane.verdict[1] };
      if (lane.latestVerdict) {
        const critic = specs.find((other) => other.lane?.criticOf === spec.name);
        row.laneLatestVerdict = {
          value: lane.latestVerdict[0], defects: lane.latestVerdict[1],
          criticId: critic ? ids.get(critic.name) ?? null : null, criticRoute: critic ? `/conv/${critic.name}` : '',
        };
      }
    }
    return row;
  });
}

type LaneOptions = Omit<NonNullable<Spec['lane']>, 'role' | 'key' | 'iteration' | 'run'> & { run?: string };

function lane(
  name: string, role: LaneRole, key: string, iteration: number, title: string, model: Model, state: State, ago: number,
  extra: Omit<Spec, 'name' | 'title' | 'model' | 'state' | 'ago' | 'lane'> & LaneOptions,
): Spec {
  const { criticOf, report, verdict, latestVerdict, run, ...rest } = extra;
  return { name, title, model, state, ago, ...rest, lane: { role, key, iteration, run: run ?? 'settings-polish', criticOf, report, verdict, latestVerdict } };
}

const THREAD_SPECS: readonly Spec[] = [
  { name: 'ask', title: 'Choose how long exported files are kept', model: 'opus', state: 'needs', ago: 6, cost: 1.84, add: 12, del: 3, tokens: 1_100_000, branch: 'feature/demo-118' },

  { name: 'exp0', title: 'Plan the export pipeline rework', model: 'fable', state: 'ended', ago: 3 * D, cost: 4.12, tokens: 2_600_000, branch: 'main' },
  { name: 'exp1', title: 'Build the export queue and its retry rules', model: 'opus', state: 'ended', ago: 2 * D, parent: 'exp0', cost: 9.37, add: 640, del: 88, tokens: 6_000_000, branch: 'feature/demo-112' },
  { name: 'exp2', title: 'Fix the export queue after the review findings', model: 'opus', state: 'idle', ago: 5 * H, parent: 'exp1', cost: 5.05, add: 210, del: 154, tokens: 3_300_000, branch: 'feature/demo-112' },
  { name: 'exp3', title: 'Check exports on a large workspace and prepare the release note', model: 'fable', state: 'working', ago: 1, parent: 'exp2', cost: 2.48, add: 37, del: 9, tokens: 1_400_000, branch: 'feature/demo-112', tool: 'Bash', pr: 231 },
  lane('expA', 'builder', 'large-csv-export', 1, 'Export a workspace with 40,000 rows and record the peak memory', 'kimi', 'working', 2, { parent: 'exp3', cost: 0.62, tokens: 410_000, run: 'export-check' }),
  lane('expB', 'builder', 'resume-after-restart', 1, 'Stop the server during an export and confirm that the export resumes', 'kimi', 'ended', 18, { parent: 'exp3', cost: 0.71, tokens: 455_000, run: 'export-check', report: 'done' }),

  { name: 'pol', title: 'Run the keyboard and layout polish pass on the Settings pages', model: 'fable', state: 'working', ago: 0, cost: 38.6, add: 1420, del: 611, tokens: 24_000_000, branch: 'feature/demo-97', tool: 'Agent', favorite: true },
  lane('b1', 'builder', 'sidebar-focus-order', 2, 'Keep keyboard focus in reading order when the sidebar collapses', 'opus', 'working', 1, { parent: 'pol', cost: 3.1, add: 96, del: 40, tokens: 2_000_000, branch: 'lane/sidebar-focus-order', latestVerdict: ['NOT_YET', 2] }),
  lane('c1', 'critic', 'sidebar-focus-order', 1, 'Judge the sidebar focus order against the reference app', 'gpt', 'ended', 24, { parent: 'pol', criticOf: 'b1', cost: 0.9, tokens: 600_000, report: 'done', verdict: ['NOT_YET', 2] }),
  lane('b2', 'builder', 'settings-search-empty-state', 1, 'Write the empty state for a settings search that finds nothing', 'opus', 'ended', 41, { parent: 'pol', cost: 1.7, add: 58, del: 12, tokens: 1_200_000, report: 'done', latestVerdict: ['WOWED', 0] }),
  lane('c2', 'critic', 'settings-search-empty-state', 1, 'Judge the empty state copy and spacing', 'gpt', 'ended', 33, { parent: 'pol', criticOf: 'b2', cost: 0.6, tokens: 390_000, report: 'done', verdict: ['WOWED', 0] }),
  lane('b3', 'builder', 'provider-key-form-validation', 1, 'Show provider key errors beside the field that caused them', 'sonnet', 'ended', 12, { parent: 'pol', cost: 1.2, add: 74, del: 31, tokens: 900_000, report: 'blocked' }),
  lane('b4', 'builder', 'theme-picker-contrast', 3, 'Bring every theme picker label to readable contrast in dark mode', 'opus', 'background', 3, { parent: 'pol', cost: 4.4, add: 131, del: 97, tokens: 2_900_000, latestVerdict: ['pending', null] }),
  lane('c4', 'critic', 'theme-picker-contrast', 3, 'Measure theme picker contrast on all four palettes', 'gpt', 'working', 1, { parent: 'pol', criticOf: 'b4', cost: 0.4, tokens: 280_000, verdict: ['pending', null] }),
  lane('b5', 'builder', 'long-model-names', 1, 'Stop long model names from pushing the save button off screen', 'kimi', 'ended', 52, { parent: 'pol', cost: 0.8, add: 22, del: 9, tokens: 530_000, report: 'failed' }),
  lane('b6', 'builder', 'notification-toggle-labels', 1, 'Rewrite the notification switches so each label names its effect', 'sonnet', 'ended', H, { parent: 'pol', cost: 0.9, add: 40, del: 38, tokens: 610_000, report: 'done', latestVerdict: ['PASS', 0] }),
  lane('c6', 'critic', 'notification-toggle-labels', 1, 'Judge the notification labels with a first-time reader in mind', 'gpt', 'ended', 55, { parent: 'pol', criticOf: 'b6', cost: 0.5, tokens: 340_000, report: 'done', verdict: ['PASS', 0] }),
  lane('b7', 'builder', 'phone-section-picker', 2, 'Replace the settings tab row with a section picker on phones', 'opus', 'stalled', 38, { parent: 'pol', cost: 2.6, add: 188, del: 70, tokens: 1_800_000 }),
  lane('b8', 'builder', 'restore-defaults-confirmation', 1, 'Say exactly what Restore defaults will change before it runs', 'sonnet', 'ended', H, { parent: 'pol', cost: 1.1, add: 63, del: 14, tokens: 760_000, report: 'done', latestVerdict: ['WOWED', 0] }),
  lane('c8', 'critic', 'restore-defaults-confirmation', 1, 'Judge the Restore defaults dialog', 'gpt', 'ended', 58, { parent: 'pol', criticOf: 'b8', cost: 0.5, tokens: 310_000, report: 'done', verdict: ['WOWED', 0] }),
  lane('b9', 'builder', 'shortcut-table-column-widths', 1, 'Hold the shortcut table columns still while the list is filtered', 'kimi', 'spawnfailed', H, { parent: 'pol' }),
  lane('b10', 'builder', 'machine-list-offline-rows', 1, 'Explain why an offline machine cannot be edited', 'sonnet', 'idle', 27, { parent: 'pol', cost: 0.7, add: 19, del: 4, tokens: 480_000 }),
  lane('b11', 'builder', 'budget-input-currency', 2, 'Accept a comma or a point in the budget field', 'opus', 'compacting', 2, { parent: 'pol', cost: 3.8, add: 77, del: 52, tokens: 2_700_000, latestVerdict: ['DEFECTS', 4] }),
  lane('c11', 'critic', 'budget-input-currency', 1, 'Try the budget field with six regional number formats', 'gpt', 'ended', 19, { parent: 'pol', criticOf: 'b11', cost: 0.7, tokens: 450_000, report: 'done', verdict: ['DEFECTS', 4] }),
  lane('b12', 'builder', 'section-anchor-links', 1, 'Give every settings section a link that can be copied', 'kimi', 'ended', 2 * H, { parent: 'pol', cost: 0.6, add: 45, del: 6, tokens: 400_000, report: 'done', latestVerdict: ['pending', null] }),
  lane('c12', 'critic', 'section-anchor-links', 1, 'Judge how a copied section link opens on a phone', 'gpt', 'working', 2, { parent: 'pol', criticOf: 'b12', cost: 0.3, tokens: 210_000, verdict: ['pending', null] }),
  lane('v1', 'verifier', 'full-page-regression', 1, 'Compare all Settings pages with the screenshots from before the run', 'gpt', 'working', 4, { parent: 'pol', cost: 1.3, tokens: 880_000, verdict: ['pending', null] }),
  lane('p1', 'play', 'first-week-user', 1, 'Use Settings as a person in their first week and write down every pause', 'fable', 'idle', 15, { parent: 'pol', cost: 1.9, tokens: 1_000_000, report: 'done' }),

  { name: 'views0', title: 'Create and review the saved views requirements', model: 'gpt', state: 'idle', ago: 2 * D, cost: 2.96, tokens: 1_900_000, branch: 'feature/demo-124', archivedChildren: 2 },
  { name: 'viewsZ', title: 'Sketch saved views for a phone screen', model: 'sonnet', state: 'ended', ago: 2 * D, parent: 'views0', cost: 0.94, add: 31, del: 0, tokens: 610_000, branch: 'feature/demo-124' },
  { name: 'views1', title: 'Review the saved views requirements for issues that span several projects', model: 'fable', state: 'ended', ago: 2 * D, parent: 'views0', branch: 'feature/demo-124', fallback: 'handoff-request-failed' },

  { name: 'off', title: 'Compare terminal fonts on the laptop display', model: 'opus', state: 'offline', ago: 16 * D, branch: 'main', machine: 'Studio-Laptop' },
  { name: 'date', title: 'Repair the date picker test that fails at midnight', model: 'sonnet', state: 'ended', ago: 4 * H, cost: 1.12, add: 42, del: 9, tokens: 720_000, branch: 'feature/demo-120', pr: 229 },
  { name: 'guide', title: 'Write the import guide for people who move from a spreadsheet', model: 'kimi', state: 'idle', ago: D, cost: 0.88, add: 96, del: 2, tokens: 560_000, branch: 'feature/demo-109' },

  { name: 'done1', title: 'Rename the workspace menu entries', model: 'sonnet', state: 'ended', ago: 5 * D, settled: true, cost: 0.52, add: 18, del: 18, tokens: 330_000 },
  { name: 'done2', title: 'Find out why the build cache was cold', model: 'gpt', state: 'ended', ago: 7 * D, settled: true, cost: 1.4, tokens: 910_000 },
];

/** The mockup's conversations as a list payload. Ids start at 1 in list order. */
export function threadRows(): ConversationPayload[] {
  return toPayload(THREAD_SPECS, 1, Date.now());
}

const MANY_MODELS: readonly Model[] = ['opus', 'fable', 'sonnet', 'gpt', 'kimi'];
const MANY_STATES: readonly State[] = ['ended', 'idle', 'working', 'ended', 'background', 'ended', 'stalled'];

/**
 * `count` rows in blocks of ten: three roots, a chain of three, a launcher
 * with two lanes, and one more root. The last block is cut to fit `count`.
 */
export function manyRows(count: number): ConversationPayload[] {
  const specs: Spec[] = [];
  for (let block = 0; specs.length < count; block++) {
    const n = (i: number) => `many-${block}-${i}`;
    const base = { model: MANY_MODELS[block % MANY_MODELS.length]!, cost: 0.4 + (block % 9), tokens: 120_000 * (1 + (block % 7)), branch: `feature/demo-${block}` };
    const ago = block * 37;
    const state = (i: number) => MANY_STATES[(block + i) % MANY_STATES.length]!;
    specs.push(
      { ...base, name: n(0), title: `Investigate the flaky upload test, run ${block}`, state: state(0), ago: ago + 1, add: 12 + block, del: 3 },
      { ...base, name: n(1), title: `Write the migration note for the settings store, part ${block}`, state: state(1), ago: ago + 2 },
      { ...base, name: n(2), title: `Review the queue retry rules against the incident report ${block}`, state: state(2), ago: ago + 3, pr: 1000 + block },
      { ...base, name: n(3), title: `Plan the export rework, step ${block}`, state: 'ended', ago: ago + 9 },
      { ...base, name: n(4), title: `Build the export queue for step ${block}`, state: 'ended', ago: ago + 8, parent: n(3) },
      { ...base, name: n(5), title: `Fix the export queue after review, step ${block}`, state: state(5), ago: ago + 4, parent: n(4) },
      { ...base, name: n(6), title: `Run the layout polish pass, batch ${block}`, state: state(6), ago: ago + 5 },
      lane(n(7), 'builder', `focus-order-${block}`, 1, `Keep focus in reading order, batch ${block}`, 'kimi', 'ended', ago + 6, { parent: n(6), report: 'done', run: `polish-${block}` }),
      lane(n(8), 'critic', `focus-order-${block}`, 1, `Judge the focus order, batch ${block}`, 'gpt', 'ended', ago + 6, { parent: n(6), criticOf: n(7), report: 'done', verdict: ['PASS', 0], run: `polish-${block}` }),
      { ...base, name: n(9), title: `Repair the date picker test, case ${block}`, state: state(9), ago: ago + 7, add: 4, del: 1 },
    );
  }
  return toPayload(specs.slice(0, count), 1000, Date.now());
}

/** The mockup's two archived children of `views0`, as `GET /api/conversations/views0/archived-children` returns them. */
export function threadArchivedRows(): ConversationPayload[] {
  const now = Date.now();
  const parentId = THREAD_SPECS.findIndex((spec) => spec.name === 'views0') + 1;
  return toPayload([
    { name: 'viewsX', title: 'Review the saved views requirements (first try)', model: 'fable', state: 'ended', ago: 2 * D + 30, parent: 'views0', cost: 0.31, tokens: 190_000 },
    { name: 'viewsY', title: 'Review the saved views requirements (wrong branch)', model: 'opus', state: 'ended', ago: 2 * D + 20, parent: 'views0', cost: 0.44, tokens: 250_000 },
  ], 900, now).map((row) => ({ ...row, parentConversationId: parentId, parentConversationName: 'views0', archivedAt: new Date(now - D * 60_000).toISOString() }));
}
