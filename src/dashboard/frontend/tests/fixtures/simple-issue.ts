/**
 * PAN-7978: the simple issue page on an isolated dashboard, with a store the spec chooses.
 *
 * `/ws/rpc` is closed and the store comes from the snapshot cache. An init script runs on every load, so what "the
 * server" says after a reload is set with `serverSays`: the init script prefers that copy. The copy lives in
 * localStorage, so a second page of the same context sees it too.
 */
import type { Page } from '@playwright/test';
import type { AgentSnapshot, DashboardSnapshot, DerivedIssueState } from '@overdeck/contracts';
import { pollNeedsYouRoutes } from './needs-you-feeds.js';
import { pollStatusRoutes } from './page-status.js';

const NEXT = 'pan-7978-next';

export interface SeededIssue {
  id: string;
  title?: string;
  /** The tracker's side of the issue: `state`, `labels`, `hasPlan`, `url`. */
  issue?: Record<string, unknown>;
  derived?: Omit<DerivedIssueState, 'issueId'>;
  agents?: Array<Partial<AgentSnapshot> & { id: string }>;
}

export const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

export function snapshotEntry(issues: readonly SeededIssue[]) {
  const timestamp = new Date().toISOString();
  const agents = issues.flatMap(({ id, agents: own = [] }) => own.map((agent) => ({
    issueId: id, role: 'work', status: 'running', model: 'claude-opus-5-5', startedAt: minutesAgo(40), lastActivity: minutesAgo(1), ...agent,
  })));
  const data = {
    sequence: 1,
    timestamp,
    specialists: [],
    agents,
    backendPanes: agents.filter((agent) => agent.status === 'running').map((agent) => ({
      id: `pane-${agent.id}`, issue: agent.issueId, role: agent.role, harness: 'claude-code', model: 'claude-opus-5-5', state: 'working',
    })),
    derivedIssueStates: issues.flatMap(({ id, derived }) => (derived ? [{ issueId: id, ...derived }] : [])),
    issues: issues.map(({ id, title = 'Remember the last open project', issue }) => ({
      id, identifier: id, title, createdAt: minutesAgo(120), updatedAt: minutesAgo(5), status: 'Todo', state: 'todo', priority: 3, labels: [],
      url: `https://github.com/acme/demo/issues/${id.split('-')[1]}`, source: 'github', ...issue,
    })),
  };
  return { data: data as unknown as DashboardSnapshot, timestamp, issuesStripped: false };
}

/** Before the first `goto`: seed the store, close the event stream and stay in simple mode. */
export async function seedSimplePage(page: Page, issues: readonly SeededIssue[]): Promise<void> {
  await page.addInitScript(({ entry, next }) => {
    localStorage.setItem('pan-snapshot-cache-v1', localStorage.getItem(next) ?? JSON.stringify(entry));
    localStorage.setItem('overdeck:ui-mode', 'simple');
    localStorage.setItem('overdeck.ui.sidebarCollapsed', 'true');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  }, { entry: snapshotEntry(issues), next: NEXT });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await pollStatusRoutes(page);
  // The real server knows no question of a seeded agent.
  await pollNeedsYouRoutes(page);
  await freePickupRoute(page);
  await page.route('**/api/agents/*/conversation?*', (route) => route.fulfill({ json: TRANSCRIPT }));
  await page.route('**/api/agents/*/output?*', (route) => route.fulfill({ json: { output: 'Which project should open first?\n> ' } }));
}

/** No issue waits for another one, so a start does not ask and the top shows a filled "Start work". A route that a spec adds later wins. */
export async function freePickupRoute(page: Page): Promise<void> {
  await page.route('**/api/backlog/issue-state?*', (route) => route.fulfill({
    json: {
      issueId: new URL(route.request().url()).searchParams.get('issueId'), gate: 'auto', planning: null, inSequence: false, rank: null, condition: null,
      autoPickupBacklog: false, activeBookMember: false, constraint: null, constraintSentence: null, constraintUnread: false,
      state: { ready: false, planned: true, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: false, objection: false, gate: 'auto', epic: false },
    },
  }));
}

/** What the page finds after its next load. */
export async function serverSays(page: Page, issues: readonly SeededIssue[]): Promise<void> {
  await page.evaluate(({ entry, next }) => localStorage.setItem(next, JSON.stringify(entry)), { entry: snapshotEntry(issues), next: NEXT });
}

/** One entry of every kind the feed shows. */
const TRANSCRIPT = {
  streaming: false,
  messages: [
    { id: 'u1', role: 'user', text: '# Working on Issue: PAN-1\n\n## Rules\n\nRead the plan first.', createdAt: minutesAgo(39) },
    { id: 'a1', role: 'assistant', text: `I will read the code first. ${'Then I write the test that shows the problem. '.repeat(12)}`, createdAt: minutesAgo(30) },
    { id: 'u2', role: 'user', text: 'Use the project list of the sidebar.', createdAt: minutesAgo(20) },
  ],
  workLog: [
    { id: 'w1', createdAt: minutesAgo(25), label: 'Edited', tone: 'tool', changedFiles: ['src/dashboard/frontend/src/lib/openProjects.ts'] },
    { id: 'w2', createdAt: minutesAgo(10), label: 'Ran', tone: 'error', command: 'npm test' },
  ],
};

export const simplePage = (page: Page) => page.locator('[data-component="simple-issue-page"]');
