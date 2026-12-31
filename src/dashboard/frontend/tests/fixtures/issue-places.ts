/**
 * PAN-8027: one seed in which every place that shows an issue has at least one, so that a spec can walk through them.
 *
 * The store comes from the snapshot cache and `/ws/rpc` is closed; each list that has its own route is answered here.
 * What is not answered comes from the isolated server, which has no project and no agent. The Usage page reads the
 * cost archive of `usageHome`, whose sessions belong to PAN-101 and PAN-102.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { openOnIssues } from './left-lists.js';
import { pollNeedsYouRoutes } from './needs-you-feeds.js';
import { pollStatusRoutes } from './page-status.js';
import { minutesAgo, snapshotEntry, type SeededIssue } from './simple-issue.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../../../..');
const ROOT = '/home/dev/overdeck';
const MODEL = 'claude-opus-5-6';
const FLYWHEEL = JSON.parse(readFileSync(path.join(HERE, 'flywheel-board-status.json'), 'utf8')) as {
  inFlight: Array<{ issueId: string; title: string }>;
  shipped: { merges: Array<{ issueId: string; title: string }> };
  lastTick: { needsYouItems: object[] };
};

export const PROJECT = { key: 'overdeck', name: 'overdeck', path: ROOT, githubRepo: 'acme/overdeck', issuePrefixes: ['PAN'], linearTeam: 'PAN', tracker: 'github', issueTracker: 'github' };
const trackerPage = (number: number) => `https://github.com/acme/overdeck/issues/${number}`;
/** PAN-8088: a request of the Flywheel whose address, and a link in whose text, are the tracker page of an own issue. */
export const ASKED = { issue: 'PAN-130', title: 'Approve the plan of PAN-130', url: trackerPage(130) };
export const EPIC = 'PAN-190';
export const CONVERSATION = { id: 8027, name: 'walk-through', title: 'Talk about the open issues' };
export const FLYWHEEL_CARD = FLYWHEEL.inFlight[0]!.issueId;
export const FLYWHEEL_SHIPPED = FLYWHEEL.shipped.merges[0]!.issueId;

/** The Flywheel status with more requests behind those of the file. */
export const flywheelStatusAsking = (...items: object[]) => ({ ...FLYWHEEL, lastTick: { ...FLYWHEEL.lastTick, needsYouItems: [...FLYWHEEL.lastTick.needsYouItems, ...items] } });
export const flywheelRequest = (title: string, url: string, context: string) => ({
  text: `${title} <${url}>`, context, firstRaisedTick: 39, firstRaisedAt: '2026-11-14T18:30:00.000Z', firstRaisedMessageId: 'm39',
});
export const ASKED_REQUEST = flywheelRequest(ASKED.title, ASKED.url, `The plan of [${ASKED.issue}](${ASKED.url}) waits for you.`);

const NAMES = ['Remember the last open project', 'Show the size of a download', 'Keep the draft of a message', 'Sort the projects by name', 'Name the file in the error'];
/** The number makes each title one of its kind. */
export const titleOf = (id: string): string => {
  const number = Number(id.split('-')[1]);
  return `${NAMES[number % NAMES.length]} (${number})`;
};

const pr = (number: number, over: object = {}) => ({
  url: `https://github.com/acme/overdeck/pull/${number}`, number, state: 'open', reviewState: 'none', checks: 'green', mergeable: true, ...over,
});

/** What the pages sort by: an issue in each step, and thirty that wait, so that the lists scroll. */
const ISSUES: SeededIssue[] = ([
  { id: 'PAN-101', issue: { state: 'in_progress', status: 'In Progress' }, agents: [{ id: 'agent-pan-101' }], derived: { state: 'working', agentLive: true } },
  { id: 'PAN-102', issue: { state: 'in_review', status: 'In Review' }, derived: { state: 'in-review', pr: pr(902) } },
  { id: 'PAN-103', issue: { state: 'in_review', status: 'In Review' }, derived: { state: 'ready', pr: pr(903, { reviewState: 'approved', approvedAtHead: true }) } },
  { id: 'PAN-104', issue: { state: 'in_review', status: 'In Review' }, derived: { state: 'in-review', pr: pr(904, { reviewState: 'approved', checks: 'red' }) } },
  { id: 'PAN-105', issue: { state: 'in_progress', status: 'In Progress' }, derived: { state: 'working', attention: 'needs-you' } },
  { id: 'PAN-106', issue: { hasPlan: true }, derived: { state: 'planned', planWritten: true } },
  { id: 'PAN-107', issue: { state: 'done', status: 'Done', completedAt: minutesAgo(30), updatedAt: minutesAgo(30) }, derived: { state: 'closed', pr: pr(907, { state: 'merged' }) } },
  ...Array.from({ length: 30 }, (_, index) => ({ id: `PAN-${110 + index}`, issue: { hasPlan: index % 2 === 0 }, derived: { state: index % 2 === 0 ? 'planned' : 'backlog' } })),
  ...[...FLYWHEEL.inFlight, ...FLYWHEEL.shipped.merges].map(({ issueId }) => ({ id: issueId })),
] as SeededIssue[]).map((issue) => ({ title: titleOf(issue.id), ...issue }));

const WORKSPACES = ISSUES.filter(({ id }) => /^PAN-1\d\d$/.test(id)).map(({ id, title, derived }, index) => ({
  id: `ws-${id.toLowerCase()}`, projectId: 'overdeck', kind: 'issue', origin: 'pipeline', name: `feature-${id.toLowerCase()}`, issueId: id, isFavorite: false, isArchived: false, title,
  lastAccessedAt: Date.now() - index * 60_000, memoryPhase: null, projectName: 'overdeck', memberProjects: ['overdeck', 'web'],
  pipeline: { state: derived?.state ?? 'backlog', landedCount: 0, requiredCount: 2 },
}));

const LEFT_ISSUES = ISSUES.filter(({ id }) => /^PAN-1\d\d$/.test(id)).map(({ id, title }) => ({
  issueId: id, title, projectName: 'overdeck', branch: `feature/${id.toLowerCase()}`, status: 'open', stateLabel: 'Todo', agentStatus: null,
  hasPlanning: false, hasPrd: false, hasState: false, isShadow: false, sessions: [], createdAt: minutesAgo(600), resourceSources: ['workspace'],
  resourceDetails: { hasWorkspace: true, localBranchCount: 1, remoteBranchCount: 0, tmuxSessionCount: 0, prs: [], hasXbrief: false, hasTasks: false, dockerContainerCount: 0,
    conversations: id === 'PAN-101' ? [{ id: 8031, name: 'about-101', title: 'How the list is stored', status: 'active' }] : [] },
}));

const COMMITS = Array.from({ length: 40 }, (_, index) => ({
  sha: index.toString(16).padStart(40, 'a'), shortSha: index.toString(16).padStart(9, 'a'), subject: `Change number ${index} of the week`,
  authoredAt: minutesAgo(5 + index * 4), by: { kind: 'agent', id: `agent-pan-${110 + (index % 30)}`, title: `PAN-${110 + (index % 30)}` },
}));

const service = (id: string, name: string) => ({ id, name, status: 'running', state: 'running', cpuPercent: 4, memoryBytes: 4e8, memoryUsage: '400 MB', memoryLimit: '8 GB' });
const heldAgent = (paneId: string, issueId: string | null, over: object = {}) => ({
  paneId, agentId: `agent-${(issueId ?? paneId).toLowerCase()}`, issueId, role: 'work', state: 'working', model: MODEL, harness: 'claude-code', workspace: ROOT, lastActivity: minutesAgo(2), memoryBytes: 1e9, conversation: null, ...over,
});
const RESOURCES = {
  updatedAt: minutesAgo(0), containers: [], agents: [],
  held: {
    issues: ISSUES.slice(0, 30).map(({ id, title }, index) => ({
      issueId: id, title, liveAgents: [heldAgent(`w${index}:p1`, id)], finishedCount: 0, finishedMemoryBytes: 0, paneCount: 1, stack: null, flyMachine: null, workspacePath: null, remoteAgents: [], memoryBytes: 1e9, usdPerHour: null,
    })),
    conversations: [], finished: [heldAgent('w90:p1', 'PAN-135', { state: 'done' })], unmanagedPanes: [], liveAgentCount: 30,
  },
  paid: {
    machines: [{ provider: 'fly-machine', id: 'm1', name: 'machine-m1', appName: 'workspaces', state: 'started', size: 'shared-cpu-2x', memoryMb: 2048, region: 'iad', createdAt: minutesAgo(180), owner: { kind: 'issue', id: 'PAN-102' }, remoteAgentLive: false, ownerHasLiveAgent: true, usdPerHour: 0.02, usdMonthToDate: 1.5 }],
    priceSource: 'fly', error: null, refreshedAt: minutesAgo(1), remoteAgents: [],
  },
  stacks: [{
    id: 'PAN-103', issueId: 'PAN-103', issueTitle: titleOf('PAN-103'), composeProject: 'feature-pan-103', serviceCount: 2, services: [service('c-api', 'feature-pan-103-api'), service('c-web', 'feature-pan-103-web')],
    aggregates: { cpuPercent: 8, memoryBytes: 8e8, diskBytes: 5e9 }, state: 'ready', idleMinutes: 18,
  }],
  reclaimCandidates: [], reclaimTotals: { ramBytes: 0, diskBytes: 0 }, coreServices: [], hostProcesses: [], diskBreakdown: null,
};

const RESERVATIONS = ['PAN-104', 'PAN-111'].map((issueId, index) => ({
  id: `l${index}`, agentId: `agent-${issueId.toLowerCase()}`, issueId, role: 'work', estimateUsd: 5, recordedUsd: 1.2, heldUsd: 3.8, status: 'open', settleReason: null, agentState: 'running',
  checkpoint: 'not-due', checkpointAt: null, deadlineAt: null, reservedAt: minutesAgo(50), settledAt: null,
}));

const TICKETS = ISSUES.slice(5, 30).map(({ id, title }) => ({
  key: id, title, url: trackerPage(Number(id.split('-')[1])), projectKey: 'overdeck', trackerStatus: 'Todo', assignee: null, state: 'not-started', stateText: 'Not started', agentLive: false,
  pullRequests: [], pullRequestsIncomplete: false, found: [], mentions: [], leftOut: [], optional: null, replaced: null,
}));
const NO_TICKETS = { unknown: 0, finished: 0, blocked: 0, 'needs-you': 0, 'in-progress': 0, 'merged-not-finished': 0 };
const COUNTS = { total: TICKETS.length, byState: { ...NO_TICKETS, 'not-started': TICKETS.length } };
const EPIC_READ = {
  key: EPIC, tracker: 'github', title: 'Open an issue from everywhere', url: 'https://github.com/acme/overdeck/issues/190', trackerStatus: 'Todo', finished: false,
  children: TICKETS, childrenTruncated: false, counts: COUNTS, needed: COUNTS, signal: { name: 'not-started', count: TICKETS.length }, kept: { id: 1 }, attached: [], foundCount: 0,
  prSearch: { state: 'done', done: 1, total: 1, errors: [], unsupportedKeys: [] }, readAt: minutesAgo(1), stale: false,
};

/** A batch that a newer one replaces: a click on the chip of a member opens the issue (PAN-8072). */
const BATCH = {
  name: 'uat/overdeck-otter-1', status: 'superseded', baseSha: 'a41c9e2ffff', createdAt: minutesAgo(20), updatedAt: minutesAgo(12),
  members: [{ issueId: 'PAN-102', title: titleOf('PAN-102'), branch: 'feature/pan-102', mergeOrder: 1, acceptanceCriteria: [] }],
  heldOut: [], resolutions: [], versionSyncConfigured: false, shipStatus: null, statusReason: 'main moved on', voidedBy: null, stack: { status: 'absent', frontendUrl: 'https://uat.example' },
};
const BOARD = {
  masterEnabled: true,
  projects: [{
    projectKey: 'overdeck', projectName: 'overdeck', repo: 'acme/overdeck', forge: 'github', polyrepo: null, enabled: true, override: null, mode: 'auto', cooldownMinutes: 5, window: null,
    notices: [], strikes: [], recent: [], batches: [BATCH], cars: [{
      issueId: 'PAN-103', title: titleOf('PAN-103'), branch: 'feature/pan-103', prs: [{ label: '#903', url: 'https://github.com/acme/overdeck/pull/903' }],
      state: 'ready', step: null, blockers: [], policy: null, effectivePolicy: 'auto', policyWritable: true, route: 'auto-merge', autoMergeRowId: null,
      readyAt: minutesAgo(9), mergeAt: null, notes: null, uatNotes: null, liveBatch: null,
    }],
  }],
};

const APPROVE = {
  entries: [{
    id: 'm-1', kind: 'message', service: 'slack', status: 'waiting', revision: 1, writerId: 'u1', writerName: 'Mia', placeLabel: '#dev', text: 'Can the list also show the date?', quoted: null, thread: null,
    files: 0, repeats: 1, arrivedAt: minutesAgo(10), answerFirst: false, answers: null, lastError: null,
    target: { issueId: 'PAN-106', conversation: null, projectKey: 'overdeck', projects: [], issueTitle: titleOf('PAN-106'), issueUrl: 'https://github.com/acme/overdeck/issues/106', conversationTitle: null, projectName: 'overdeck', ended: false, model: MODEL, plan: null },
  }],
  decided: [], othersCanWrite: true, noticeSeen: true,
};

const FEED = ISSUES.slice(0, 30).map(({ id, title }, index) => ({
  kind: 'issue', key: `issue:${id}`, issueId: id, projectKey: 'overdeck', title, summary: 'Work agent started.', stage: 'working', at: minutesAgo(5 + index),
  trail: [{ stage: 'planned', at: minutesAgo(90 + index) }, { stage: 'working', at: minutesAgo(5 + index) }], needsYou: false, prNumber: null, retry: null, link: null,
}));

const ORDERED = ISSUES.slice(7, 30).map(({ id }) => id);
const BOOKS = [{
  id: 'book-active', name: 'December intake', status: 'ready', phase: 'active', queuePosition: 1, finished: false, settings: { laneAConcurrency: 1, posture: 'open' }, createdAt: minutesAgo(900), updatedAt: minutesAgo(900),
  items: ORDERED.map((issue, index) => ({ issue, lane: 'A', order: index + 1, prereqs: [], reVerify: false, addedAt: minutesAgo(900), addedBy: 'operator' })),
  progress: { total: ORDERED.length, landed: 0, drained: false, items: ORDERED.map((issue) => ({ issue, closed: false, parked: false, terminal: false })) },
}];

const CONVERSATION_ROW = {
  ...CONVERSATION, tmuxSession: `conv-${CONVERSATION.name}`, status: 'active', cwd: ROOT, issueId: null, createdAt: minutesAgo(60), endedAt: null, lastAttachedAt: minutesAgo(30), lastActivityAt: minutesAgo(1),
  sessionAlive: true, isFavorited: false, isWorking: false, harness: 'claude-code', model: MODEL, startedBy: 'operator',
};
const MESSAGES = {
  messages: [
    { id: 'u1', role: 'user', text: 'What is next?', createdAt: minutesAgo(20) },
    ...Array.from({ length: 12 }, (_, index) => ({ id: `a${index}`, role: 'assistant', text: `Step ${index} is done.\n\nI also wrote down why, so that the next person can go on from here.`, createdAt: minutesAgo(19 - index), completedAt: minutesAgo(19 - index) })),
    { id: 'last', role: 'assistant', text: 'Start with PAN-106, then `PAN-111`. The text is UTF-8, and #123 is a pull request.\n\nEach of them is small. See [PAN-112](https://github.com/acme/overdeck/issues/112).', createdAt: minutesAgo(3), completedAt: minutesAgo(2) },
  ],
  workLog: [], subagents: [], streaming: false, window: { cursor: null, hasOlder: false, transcript: '1:8027' },
};

/** The Backlog page: thirty issues in pickup order, of which the first twenty are in the forecast. */
const RANKED = ISSUES.slice(7, 37).map(({ id, title }, index) => ({
  issueId: id, title, rank: index + 1, place: index + 1, line: index + 1, wait: null, frees: [], blockers: [], heldZones: [], size: 'M', importance: 'medium', score: 90 - index, condition: 'ok',
  dependsOn: [], effectiveZones: [], suggestedZones: [], why: 'Small and useful.', gate: 'auto', planning: 'planned', isEpic: false, inPipeline: false, hasPrd: false, ready: true,
  state: { ready: true, planned: true, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: true, objection: false, epic: false, gate: 'auto' },
}));
const SEQUENCE = { nodes: RANKED, edges: [], zones: [], unranked: [], project: 'overdeck', autoPickupBacklog: false, slots: { inUse: 4, free: 1 } };
const planned = RANKED.slice(0, 20).map(({ issueId, title }) => ({ issue: issueId, title, size: 'M' }));
const FORECAST = {
  n: 5, inFlight: [], waves: [0, 5, 10, 15].map((from) => planned.slice(from, from + 5)),
  lanes: { makespan: 12, blocks: planned.map((node, index) => ({ ...node, lane: index % 5, start: Math.floor(index / 5) * 3, end: Math.floor(index / 5) * 3 + 3 })) },
};

/** The Agents page: one agent of an issue that another agent started, and the news of God View (PAN-8031). */
const directoryEntry = (id: string, issueId: string, over: object = {}) => ({
  id, kind: 'agent', label: `work · ${issueId}`, location: 'local', projectKey: 'overdeck', issueId, issueTitle: titleOf(issueId), parentId: null, role: 'work', harness: 'claude-code', model: MODEL,
  state: 'working', startedAt: minutesAgo(40), lastActivityAt: minutesAgo(1), costUsd: 1.2, source: 'overdeck', transcript: { route: 'agent', agentId: id }, ...over,
});
const DIRECTORY = {
  generatedAt: minutesAgo(0), windowHours: 24,
  entries: [directoryEntry('agent-pan-101', 'PAN-101', { parentId: 'agent-pan-102' }), directoryEntry('agent-pan-102', 'PAN-102')],
};
const NEWS = ['PAN-101', 'PAN-102', 'PAN-120'].map((issueId, index) => ({
  id: `news-${index}`, timestamp: minutesAgo(3 + index), source: 'work', level: 'info', message: `Work started on: ${titleOf(issueId)}`, issueId, agentId: null,
}));

/** The environment of a dashboard whose Usage page has costs, and the plan limits for the store. */
export function usageHome(): { scratch: string; env: Record<string, string>; planUsage: unknown } {
  const scratch = mkdtempSync(path.join(tmpdir(), 'pan-8027-'));
  const costs = path.join(scratch, 'home', '.overdeck', 'costs');
  mkdirSync(costs, { recursive: true });
  const shift = Date.now() - 6 * 3_600_000 - Date.parse('2026-12-05T12:00:00.000Z');
  const events = readFileSync(path.join(REPO_ROOT, 'tests/fixtures/usage/events.jsonl'), 'utf8').trim().split('\n').map((line) => {
    const event = JSON.parse(line) as { ts?: string };
    return JSON.stringify(event.ts ? { ...event, ts: new Date(Date.parse(event.ts) + shift).toISOString() } : event);
  });
  writeFileSync(path.join(costs, 'events.jsonl'), `${events.join('\n')}\n`);
  const plans = path.join(scratch, 'plan-usage');
  mkdirSync(plans);
  execFileSync(process.execPath, [path.join(REPO_ROOT, 'tests/fixtures/plan-usage/generate.mjs'), plans]);
  return { scratch, env: { HOME: path.join(scratch, 'home') }, planUsage: JSON.parse(readFileSync(path.join(plans, 'pooled.json'), 'utf8')) as unknown };
}

/** Before the first `goto`. */
export async function seedIssuePlaces(page: Page, { mode = 'advanced', leftColumn = false, liveTab = false, backlog = false, planUsage, theme = 'light', issues = [] }: { mode?: 'simple' | 'advanced'; leftColumn?: boolean; liveTab?: boolean; backlog?: boolean; planUsage?: unknown; theme?: 'light' | 'dark';
  /** In the place of the seeded issue with the same number. */
  issues?: readonly SeededIssue[];
} = {}): Promise<void> {
  // Loop shows ten Todo rows. Tie equal priorities so a clock tick cannot push PAN-120 out of the first ten.
  const updatedAt = minutesAgo(5);
  const entry = snapshotEntry(ISSUES.map((seed) => {
    const chosen = issues.find(({ id }) => id === seed.id) ?? seed;
    return { ...chosen, issue: { updatedAt, ...chosen.issue } };
  }));
  await page.addInitScript(({ entry, uiMode, collapsed, live, look }) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry));
    localStorage.setItem('overdeck:ui-mode', uiMode);
    localStorage.setItem('overdeck.ui.theme', look);
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', String(collapsed));
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    if (live) localStorage.setItem('overdeck:convo-dock', JSON.stringify({ items: [{ issueId: 'PAN-101', addedAt: 1 }], expanded: true }));
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  }, { entry: { ...entry, data: { ...entry.data, ...(planUsage ? { planUsage } : {}) } }, uiMode: mode, collapsed: !leftColumn, live: liveTab, look: theme });
  await openOnIssues(page, ['', '__all-projects__', 'overdeck'], { workspacesOpen: true });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await pollStatusRoutes(page);
  await pollNeedsYouRoutes(page);
  // Resources is an experimental page.
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...await response.json() as object, experimental: { experimentalFeatures: true } } });
  });
  const answers: ReadonlyArray<readonly [string | RegExp, unknown]> = [
    ['**/api/registered-projects', [PROJECT]],
    ['**/api/prerequisites*', { platform: 'linux', allRequiredFound: true, checks: [] }],
    ['**/api/settings/conversation-search/status', { enabled: false }],
    ['**/api/usage/window-issues?*', { issues: [{ issueId: 'PAN-101', kind: 'issue', cost: 4.2 }] }],
    ['**/api/sync-status', { needed: false, banner: false }],
    ['**/api/issues/resource-allocated*', LEFT_ISSUES],
    // What the search window looks through.
    ['**/api/issues?*', entry.data.issues],
    ['**/api/pipeline/membership*', { status: 'ok' }],
    [/\/api\/workspace-registry(\?.*)?$/, { workspaces: WORKSPACES }],
    ['**/api/conversations', [CONVERSATION_ROW]],
    [/\/api\/conversations\/(8027|walk-through)$/, CONVERSATION_ROW],
    ['**/api/conversations/*/messages*', MESSAGES],
    ['**/api/conversations/*/diffs*', { summaries: [] }],
    ['**/api/conversations/pending-input', []],
    ['**/api/agents/*/conversation?*', { messages: [], workLog: [], streaming: false }],
    ['**/api/questions', { questions: [], endedIds: [] }],
    [/\/api\/projects\/[^/]+\/changes\?since=7d$/, { projectKey: 'overdeck', branch: 'main', commits: COMMITS }],
    ['**/api/projects/overdeck/issue-tracker', { status: 'ready', tracker: 'github', issuesUrl: 'https://github.com/acme/overdeck/issues' }],
    ['**/api/resources', RESOURCES],
    ['**/api/budgets/holds?reservations=1', { holds: [], reservations: RESERVATIONS }],
    [/\/api\/epics$/, { epics: [] }],
    [/\/api\/epics\/.+$/, EPIC_READ],
    ['**/api/merge-train/board*', BOARD],
    ['**/api/to-approve', APPROVE],
    ['**/api/activity/feed*', { rows: FEED }],
    [/\/api\/orders(\?.*)?$/, { books: BOOKS, project: 'overdeck' }],
    ['**/api/flywheel/status', flywheelStatusAsking(ASKED_REQUEST)],
    ['**/api/agent-directory?*', DIRECTORY],
    ['**/api/activity?*', NEWS],
    // Only for the Backlog page, because the project home has a list of it too.
    ...(backlog ? [
      ['**/api/backlog/sequence*', SEQUENCE], ['**/api/backlog/forecast*', FORECAST], ['**/api/backlog/sequencer-status*', { running: false, total: 0, processed: 0, startedAt: null }],
    ] as const : []),
  ];
  for (const [url, json] of answers) await page.route(url, (route) => (route.request().method() === 'GET' ? route.fulfill({ json }) : route.fallback()));
}
