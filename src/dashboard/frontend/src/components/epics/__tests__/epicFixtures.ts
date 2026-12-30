/** An epic in the shape of `GET /api/epics/:key`, and a server and page around it, for the tests of the epic page. */
import { createElement, type ReactElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { vi } from 'vitest';
import type {
  EpicAttachedPullRequest, EpicFoundPullRequest, EpicItem, EpicListedPullRequest, EpicMention, EpicPullRequestPreview, EpicReadResponse, EpicSummary,
  EpicTicket, EpicTicketStateName, EpicWait,
} from '@overdeck/contracts';

import type { Conversation } from '../../CommandDeck/conversation-types';
import type { WorkspaceRegistryRow } from '../../frame/workspaceRows';
import { EpicPage } from '../EpicPage';

export const prUrl = (repo: string, number: number) => `https://github.com/acme/${repo}/pull/${number}`;

export function pullRequest(repo: string, number: number, over: Partial<EpicListedPullRequest> = {}): EpicListedPullRequest {
  return {
    url: prUrl(repo, number), repository: `acme/${repo}`, number, title: `${repo} ${number}`, state: 'open', isDraft: false, headRef: `branch-${number}`,
    adopted: false, checks: 'passing', review: 'none', mergeable: true, waits: [], ...over,
  };
}

/** Approved, passing and mergeable. */
export const readyPr = (repo: string, number: number, over: Partial<EpicListedPullRequest> = {}) =>
  pullRequest(repo, number, { review: 'approved', ready: true, ...over });
export const mergedPr = (repo: string, number: number) => pullRequest(repo, number, { state: 'merged', checks: null, review: null, mergeable: null });

export function preview(repo: string, number: number, over: Partial<EpicPullRequestPreview> = {}): EpicPullRequestPreview {
  return {
    url: prUrl(repo, number), repository: `acme/${repo}`, number, title: `${repo} ${number}`, author: 'ada', state: 'open', isDraft: false,
    headRef: `branch-${number}`, stale: false, ...over,
  };
}

let nextId = 100;
/** `from` waits for `to`. A stored address is lower case. */
export function wait(from: EpicListedPullRequest, to: EpicPullRequestPreview, over: Partial<EpicWait> = {}): EpicWait {
  return {
    id: ++nextId, waitingUrl: from.url.toLowerCase(), pullRequest: { ...to, url: to.url.toLowerCase() }, ticket: null, until: 'merged', done: false,
    status: 'open', statusText: 'Still open', confirmedAt: null, ...over,
  };
}

export function mention(repo: string, number: number, over: Partial<EpicMention> = {}): EpicMention {
  return {
    url: prUrl(repo, number), repository: `acme/${repo}`, number, title: `${repo} ${number}`, state: 'open', headRef: `branch-${number}`, author: 'ada',
    matchedBy: ['body'], ...over,
  };
}
export const found = (repo: string, number: number, over: Partial<EpicMention> = {}): EpicFoundPullRequest =>
  ({ ...mention(repo, number, { matchedBy: ['branch'], ...over }), confirmed: false });

const STATE_TEXT: Record<EpicTicketStateName, string> = {
  unknown: 'Status unknown: Jira did not answer', finished: 'Closed', blocked: 'Blocked', 'needs-you': 'Approved, waits for the merge', 'in-progress': 'In review',
  'merged-not-finished': 'Merged, In QA', 'not-started': 'Not started',
};

export function ticket(key: string, state: EpicTicketStateName, over: Partial<EpicTicket> = {}): EpicTicket {
  return {
    key, title: `Title of ${key}`, url: `https://tracker.test/browse/${key}`, projectKey: 'web', trackerStatus: 'To Do', assignee: null, state,
    stateText: STATE_TEXT[state], agentLive: false, pullRequests: [], pullRequestsIncomplete: false, found: [], mentions: [], leftOut: [],
    optional: null, replaced: null, ...over,
  };
}

export function loose(id: number, pr: EpicListedPullRequest, state: EpicTicketStateName, stateText = STATE_TEXT[state]): EpicAttachedPullRequest {
  return { id, author: 'ada', pullRequest: { ...pr, itemId: id }, state, stateText };
}

function countsOf(tickets: readonly EpicTicket[]): EpicReadResponse['counts'] {
  const byState = Object.fromEntries(Object.keys(STATE_TEXT).map((name) => [name, 0])) as Record<EpicTicketStateName, number>;
  for (const { state } of tickets) byState[state] += 1;
  return { total: tickets.length, byState };
}

/** The epic FERRY-200 in Jira. The counts follow from the tickets. */
export function epicOf(children: EpicTicket[] | 'unsupported', over: Partial<EpicReadResponse> = {}): EpicReadResponse {
  const tickets = children === 'unsupported' ? [] : children;
  return {
    key: 'FERRY-200', tracker: children === 'unsupported' ? 'gitlab' : 'jira', title: 'Group bookings for ferries', url: 'https://tracker.test/browse/FERRY-200',
    trackerStatus: 'In progress', finished: false, children, childrenTruncated: false, counts: countsOf(tickets),
    needed: countsOf(tickets.filter((child) => !child.optional && !child.replaced)), signal: { name: 'in-progress', count: 0 }, kept: null, attached: [],
    foundCount: tickets.reduce((sum, child) => sum + child.found.length, 0),
    prSearch: { state: 'done', done: 2, total: 2, errors: [], unsupportedKeys: [] }, readAt: '2026-12-24T10:00:00.000Z', stale: false, ...over,
  };
}

export function summary(key: string, over: Partial<EpicSummary> = {}): EpicSummary {
  return {
    key, id: ++nextId, title: `Epic ${key}`, url: `https://tracker.test/browse/${key}`, tracker: 'jira', finished: false,
    counts: countsOf([]), needed: countsOf([]), signal: { name: 'in-progress', count: 0 }, ticketKeys: [], readAt: '2026-12-24T10:00:00.000Z', waits: [], ...over,
  };
}

export function conversation(name: string, over: Partial<Conversation> = {}): Conversation {
  return {
    id: ++nextId, name, tmuxSession: name, status: 'active', cwd: '/w/web', issueId: null, createdAt: '2026-12-20T10:00:00Z', endedAt: null, lastAttachedAt: null,
    sessionAlive: true, title: `Title of ${name}`, harness: 'claude-code', model: 'claude-opus-5-6', ...over,
  };
}

export const item = (id: number, over: Partial<EpicItem> = {}): EpicItem =>
  ({ id, epicKey: 'FERRY-200', kind: 'kept', subject: 'FERRY-200', target: null, until: null, confirmedAt: null, createdAt: '2026-12-24T10:00:00.000Z', ...over });

export interface EpicWrite { method: string; url: string; body: unknown }

/** What the fake server answers. A test changes it between polls. */
export interface FakeServer {
  epic: EpicReadResponse;
  /** Answers `GET /api/epics/:key` in place of `epic`. */
  epicResponse: (() => Response) | null;
  epics: EpicSummary[];
  conversations: Conversation[];
  pendingInput: unknown[];
  agentRequests: unknown[];
  registry: Array<Partial<WorkspaceRegistryRow>>;
  costs: Array<{ issueId: string; totalCost: number }>;
  /** Every request that is not a GET. */
  writes: EpicWrite[];
  /** Every read of the epic. */
  reads: string[];
  /** Answers a write; without an answer it is 200 with an empty item list. */
  onWrite: (write: EpicWrite) => Response | undefined;
}

export function stubServer(epic: EpicReadResponse, over: Partial<FakeServer> = {}): FakeServer {
  const server: FakeServer = {
    epic, epicResponse: null, epics: [], conversations: [], pendingInput: [], agentRequests: [], registry: [], costs: [], writes: [], reads: [],
    onWrite: () => undefined, ...over,
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method !== 'GET') {
      const write = { method, url, body: init?.body ? JSON.parse(String(init.body)) as unknown : undefined };
      server.writes.push(write);
      return server.onWrite(write) ?? Response.json({ item: null, created: false, pullRequest: null, items: [], removed: item(1), issueId: null });
    }
    if (url === '/api/epics') return Response.json({ epics: server.epics });
    if (url.startsWith('/api/epics/')) {
      server.reads.push(url);
      return server.epicResponse?.() ?? Response.json(server.epic);
    }
    if (url === '/api/conversations') return Response.json(server.conversations);
    if (url === '/api/conversations/pending-input') return Response.json(server.pendingInput);
    if (url === '/api/agent-requests') return Response.json({ requests: server.agentRequests });
    if (url === '/api/workspace-registry') return Response.json({ workspaces: server.registry });
    if (url === '/api/costs/by-issue') return Response.json({ issues: server.costs });
    if (/^\/api\/conversations\/.+\/messages$/.test(url)) return Response.json({ messages: [] });
    return Response.json({});
  }));
  return server;
}

/** In a client without retries, as in a new tab. */
export function renderInApp(element: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return { client, ...render(createElement(QueryClientProvider, { client }, element)) };
}

export function renderEpicPage() {
  const onOpenAllWorkspaces = vi.fn();
  return { onOpenAllWorkspaces, ...renderInApp(createElement(EpicPage, { epicKey: 'FERRY-200', onOpenAllWorkspaces })) };
}

/** The Undo of the last toast. Use with `vi.mock('sonner')`. */
export function lastToast(toast: { mock: { calls: unknown[][] } }): { text: string; undo?: () => void } {
  const [text, options] = toast.mock.calls.at(-1) as [string, { action?: { label: string; onClick: () => void } } | undefined];
  return { text, undo: options?.action?.onClick };
}
