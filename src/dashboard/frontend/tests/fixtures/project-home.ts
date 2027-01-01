/**
 * Shared seed for the project Home specs (PAN-6898): one registered project
 * whose Home is busy or quiet, with fixed answers for every read Home makes.
 *
 * The store is seeded through the `pan-snapshot-cache-v1` localStorage entry and
 * `/ws/rpc` is closed, so no bootstrap can replace it (the pattern of
 * pan-4523-river-bands.spec.ts). Editors are read over `/ws/rpc`, so none shows.
 * Without the stream the page never hears of all agents, so its "Needs you" facts
 * settle after 5 s as not complete (PAN-7795).
 */
import { expect, type Page } from '@playwright/test';
import { pollStatusRoutes } from './page-status.js';

export const PROJECT_KEY = 'overdeck';
export const HOME = '[data-testid="project-home"]';

export interface HomeSeed {
  theme: 'light' | 'dark';
  project?: 'busy' | 'quiet';
  ci?: 'success' | 'failure';
  release?: 'success' | 'failure';
  /** The frame beside the pane; both default to the widest pane. */
  leftColumn?: 'open' | 'collapsed';
  activityFeed?: 'open' | 'closed';
  /** Open the no-project deck instead of the project's. */
  noProject?: boolean;
  /** Issues of the project in the store, newest first; `state` is the derived state (PAN-6899). */
  issues?: Array<{ id: string; title: string; state: string }>;
  /** PAN-6977: restore the work dock open on the Changes tab at 340 px. */
  dock?: 'open';
  /** PAN-6977: PAN-101 (busy project only) waits on the operator, so Needs you shows one row. */
  needsYou?: boolean;
  /** PAN-7198: PAN-101 (busy project only) was started without a plan. */
  plan?: 'missing';
  /** PAN-7198: a live pane carries PAN-101, so its plan refreshes every 5 seconds. */
  agentLive?: true;
  /** PAN-6977: the pipeline membership read fails, so the left column shows its banner. */
  membership?: 'error';
  /** PAN-6977: a saved split of the left column's lists, in percent. */
  listsSplit?: number;
  /** PAN-7647: the issues have an open date and a present step with a known begin. A row leaves out a time it does not know. */
  times?: true;
}

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const ISSUES = [
  { id: 'PAN-101', title: 'One webhook-fed GitHub reader per machine', state: 'working', stateLabel: 'In Progress' },
  { id: 'PAN-102', title: 'Phone app: keep the transcript open when the relay link drops', state: 'in-review', stateLabel: 'In Review', pr: 6883 },
  { id: 'PAN-103', title: 'Worktrees: read the source repository from the registered project', state: 'in-review', stateLabel: 'In Review', pr: 6881 },
];

function feature({ id, title, stateLabel }: (typeof ISSUES)[number], times: boolean) {
  return {
    ...(times ? { createdAt: minutesAgo(600) } : {}),
    issueId: id,
    title,
    projectName: PROJECT_KEY,
    branch: `feature/${id.toLowerCase()}`,
    status: 'open',
    stateLabel,
    agentStatus: null,
    hasPlanning: false,
    hasPrd: false,
    hasState: false,
    isShadow: false,
    sessions: [],
  };
}

function snapshot(busy: boolean, ci: 'success' | 'failure', issues: NonNullable<HomeSeed['issues']>, needsYou: boolean, pan101: Pick<HomeSeed, 'plan' | 'agentLive'>, times: boolean) {
  const timesOf = (state: string) => (times ? { times: { spans: [{ step: state === 'in-review' ? 'review' : 'build', from: Date.now() - 40 * 60_000 }] } } : {});
  const derived = [
    // No registered project has this prefix, so these wait outside the project.
    ...['ZZZ-1', 'ZZZ-2', 'ZZZ-3'].map((issueId) => ({ issueId, state: 'working', attention: 'needs-you' })),
    ...(busy ? ISSUES.map(({ id, state, pr }) => ({ issueId: id, state, ...timesOf(state), ...(needsYou && id === 'PAN-101' ? { attention: 'needs-you' } : {}), ...(id === 'PAN-101' ? pan101 : {}), ...(pr ? { pr: { number: pr, url: `https://github.test/pull/${pr}`, state: 'open', reviewState: 'none', checks: 'pending', mergeable: true } } : {}) })) : []),
    ...issues.map(({ id, state }) => ({ issueId: id, state, ...timesOf(state) })),
  ];
  return {
    sequence: 1,
    timestamp: minutesAgo(0),
    specialists: [],
    backendPanes: [],
    issues: issues.map(({ id, title }, i) => ({
      id, identifier: id, title, createdAt: minutesAgo(60 * (i + 1)), updatedAt: minutesAgo(60 * (i + 1)), status: 'Todo', state: 'todo',
      priority: 3, labels: [], url: `https://github.test/issues/${id.split('-')[1]}`, source: 'github',
    })),
    derivedIssueStates: derived,
    agents: busy
      ? [
          { id: 'agent-pan-101', issueId: 'PAN-101', role: 'work', status: 'running', model: 'claude-opus-5-5', startedAt: minutesAgo(40), lastActivity: minutesAgo(1) },
          { id: 'agent-pan-102-review', issueId: 'PAN-102', role: 'review', status: 'running', model: 'claude-opus-5-5', startedAt: minutesAgo(9), lastActivity: minutesAgo(1) },
        ]
      : [],
    ciByProjectKey: {
      [PROJECT_KEY]: {
        projectKey: PROJECT_KEY,
        repo: 'eltmon/overdeck',
        branch: 'main',
        headSha: '0123456789abcdef',
        suites: { '1': { status: 'completed', conclusion: ci, htmlUrl: 'https://github.test/runs/1' } },
        updatedAt: minutesAgo(12),
      },
    },
  };
}

/** Newest first: 46 work commits (30 via PRs) and 34 bookkeeping commits, a few minutes apart. */
function commits() {
  return Array.from({ length: 80 }, (_, i) => {
    const bookkeeping = i % 7 < 3 && i < 79;
    return {
      sha: i.toString(16).padStart(40, 'a'),
      shortSha: i.toString(16).padStart(9, 'a'),
      subject: bookkeeping
        ? ['chore(workspace): backlog sequence', 'chore(orders): add PAN-104 to 2026-12-19-intake', 'chore(workspace): flywheel state'][i % 3]
        : i % 3 === 0 ? `docs: correct the Home notes, part ${i}` : `PAN-${100 + i}: Keep the pipeline list steady while issues load (#${6800 + i})`,
      authoredAt: minutesAgo(5 + i * 4),
      by: bookkeeping ? { kind: 'unattributed' } : { kind: 'agent', id: `agent-pan-${100 + i}`, title: `PAN-${100 + i}` },
    };
  });
}

async function routeHome(page: Page, busy: boolean, release: 'success' | 'failure', { membership, times }: HomeSeed): Promise<void> {
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [{
    key: PROJECT_KEY, name: PROJECT_KEY, path: '/home/dev/Projects/overdeck', linearTeam: 'PAN', githubRepo: 'eltmon/overdeck', issuePrefixes: ['PAN'],
  }] }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: busy ? ISSUES.map((issue) => feature(issue, times === true)) : [] }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.route(/\/api\/projects\/[^/]+\/changes\?since=7d$/, (route) =>
    route.fulfill({ json: { projectKey: PROJECT_KEY, branch: 'main', commits: busy ? commits() : [] } }));
  await page.route('**/api/projects/*/release-status', (route) => route.fulfill({ json: {
    projectKey: PROJECT_KEY,
    available: true,
    repo: 'eltmon/overdeck',
    releaseWorkflow: 'release.yml',
    runs: [{ id: 1, displayTitle: 'Release v0.97.0', tag: 'v0.97.0', status: 'completed', conclusion: release, htmlUrl: 'https://github.test/runs/2', createdAt: minutesAgo(130), updatedAt: minutesAgo(120) }],
    latestRunJobs: [],
    npmPackages: [],
    githubRelease: null,
  } }));
  await page.route('**/api/costs/summary*', (route) =>
    route.fulfill({ json: busy ? { week: { totalCost: 5163.2 }, today: { totalCost: 964.1 } } : { week: { totalCost: 0 }, today: { totalCost: 0 } } }));
  await page.route('**/api/github/identities', (route) => route.fulfill({ json: {
    ghLogin: null,
    appSlug: 'overdeck-agent',
    owners: [{ owner: 'eltmon', projects: [{ key: PROJECT_KEY, name: PROJECT_KEY, repo: 'eltmon/overdeck', mode: 'app', actor: 'overdeck-agent[bot]', detail: 'Through the GitHub App.' }] }],
  } }));
  // The isolated server does not know the routed project, so these reads would show errors beside the band.
  await page.route(/\/api\/[^?]*maps(\?[^/]*)?$/, (route) => route.fulfill({ json: { projectKey: PROJECT_KEY, defaultMap: null, maps: [] } }));
  await page.route('**/api/pipeline/membership*', (route) => (membership === 'error'
    ? route.fulfill({ status: 500, json: { error: 'Pipeline membership snapshot failed to load' } })
    : route.fulfill({ json: { status: 'ok' } })));
  await pollStatusRoutes(page);
  await page.route('**/api/sync-status', (route) => route.fulfill({ json: { banner: false } }));
  await page.route('**/api/merge-train/board*', (route) => route.fulfill({ json: { masterEnabled: true, projects: [{
    projectKey: PROJECT_KEY, projectName: PROJECT_KEY, repo: 'eltmon/overdeck', forge: 'github', polyrepo: null,
    enabled: true, override: null, mode: 'auto', cooldownMinutes: 5, window: null, notices: [], strikes: [], recent: [], batches: [], cars: [],
  }] } }));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

/** Open Home on the seeded project and wait until everything the band shows has loaded. */
export async function openSeededHome(page: Page, baseUrl: string, seed: HomeSeed): Promise<void> {
  const busy = (seed.project ?? 'busy') === 'busy';
  const release = seed.release ?? 'success';
  await page.addInitScript(
    ({ theme, collapsed, feed, cache, dock, listsSplit, projectKey }) => {
      localStorage.setItem('overdeck.ui.theme', theme);
      localStorage.setItem('overdeck.ui.leftColumnCollapsed', collapsed);
      localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', feed);
      localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(cache));
      if (dock) localStorage.setItem(`overdeck.dock.${projectKey}`, JSON.stringify({ open: true, tab: 'changes', width: 340 }));
      if (listsSplit !== null) {
        localStorage.setItem('overdeck.ui.leftColumnListsSplit', String(listsSplit));
        localStorage.setItem('overdeck.ui.leftLists', JSON.stringify({ layout: 'both' }));
      }
    },
    {
      theme: seed.theme,
      collapsed: String(seed.leftColumn !== 'open'),
      feed: String(seed.activityFeed === 'open'),
      cache: { data: snapshot(busy, seed.ci ?? 'success', seed.issues ?? [], seed.needsYou === true, { ...(seed.plan ? { plan: seed.plan } : {}), ...(seed.agentLive ? { agentLive: true } : {}) }, seed.times === true), timestamp: minutesAgo(0), issuesStripped: false },
      dock: seed.dock === 'open',
      listsSplit: seed.listsSplit ?? null,
      projectKey: PROJECT_KEY,
    },
  );
  await routeHome(page, busy, release, seed);
  await page.goto(`${baseUrl}/command-deck/${seed.noProject ? '__no-project__' : PROJECT_KEY}`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => document.getElementById('pan-recovery-overlay')?.remove());
  const home = page.locator(HOME);
  await expect(home).toBeVisible({ timeout: 30_000 });
  if (seed.noProject) return;
  await expect(home.getByRole('link', { name: 'eltmon/overdeck' })).toBeVisible({ timeout: 30_000 });
  await expect(home.getByRole('button', { name: release === 'success' ? /^v0\.97\.0, / : 'v0.97.0 release failed' })).toBeVisible();
  await expect(home.getByText('overdeck-agent[bot]')).toBeVisible();
  // The last text of the "Needs you" fact, so that nothing moves while a spec measures.
  const needsYou = !busy ? 'All quiet: no agents working, not everything that needs you here could be read'
    : seed.needsYou ? 'and 3+ outside this project' : 'not complete, not everything could be read';
  await expect(home.getByRole('group', { name: 'Project facts' })).toContainText(needsYou, { timeout: 15_000 });
  // PAN-8285: without a memory the panel comes when the page stops waiting for the stream, 10 s after it opened.
  if (busy && seed.needsYou) await expect(home.getByTestId('needs-you-row')).toHaveCount(1, { timeout: 15_000 });
  await expect(home.locator('[data-fact="Spend this week"]')).toContainText(busy ? '$5.16K' : '$0.00');
  await page.evaluate(() => document.fonts.ready);
}
