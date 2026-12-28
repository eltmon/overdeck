/**
 * PAN-7807: `GET` and `POST /api/issue-homes` over a real registry and real records; the credential,
 * the labels and the refresh are test doubles.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { seedSharedPrefix } from '../../../../../tests/helpers/shared-prefix.js';
import { forgetStoredHome, issueMembersPath, readStoredHome } from '../../../../lib/issue-home-record.js';
import type { DashboardCredential } from '../dashboard-auth.js';
import { createIssueHomesRouteLayer, refreshRows, type IssueHomesRouteDeps } from '../issue-homes.js';

const issues = vi.hoisted(() => ({ getCachedTrackerIssues: vi.fn(), patchIssue: vi.fn(), scheduleDerivedStateRefreshForIssues: vi.fn(), getTrackerIssue: vi.fn() }));
vi.mock('../../services/issue-service-singleton.js', () => ({ getSharedIssueService: () => issues, isSharedIssueServiceStarted: () => true }));

const TICKETS = ['ACME-1', 'ACME-2', 'ACME-3'];
const operator: DashboardCredential = { kind: 'internal-token' };
function token(agentId: string, agentKind: 'agent' | 'conversation', role?: string): DashboardCredential {
  return { kind: 'token', tokenId: 't1', scopes: ['read:state', 'tell', 'operate'], agentId, agentKind, ...(role ? { role } : {}) };
}

let root: string;
let cleanup: () => void;
let refresh: ReturnType<typeof vi.fn>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-7807-issue-homes-'));
  const project = (key: string, prefix: string) => ({ name: `${key} app`, path: join(root, key), issue_prefix: prefix, tracker: 'jira' as const });
  cleanup = seedSharedPrefix({ analytics: project('analytics', 'ACME'), monolith: project('monolith', 'ACME'), other: project('other', 'OTH') });
  refresh = vi.fn();
});
afterEach(() => {
  cleanup();
  for (const issue of TICKETS) {
    rmSync(issueMembersPath(issue), { force: true });
    forgetStoredHome(issue);
  }
  rmSync(root, { recursive: true, force: true });
});

const workspace = (key: string, issue: string) => mkdirSync(join(root, key, 'workspaces', `feature-${issue.toLowerCase()}`), { recursive: true });
const storedHome = (issue: string) => { const stored = readStoredHome(issue); return stored.kind === 'home' ? stored.home : stored.kind; };

async function call(credential: DashboardCredential | null, method: string, path: string, body?: unknown) {
  const deps: IssueHomesRouteDeps = {
    credential: () => credential,
    rejectMutation: () => null,
    conversationProject: (name) => (name === 'monolith-chat' ? 'monolith' : name === 'other-chat' ? 'other' : null),
    labelsOf: (issueId) => (issueId === 'ACME-2' ? ['Analytics'] : []),
    refresh,
  };
  const init: RequestInit = { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(createIssueHomesRouteLayer(deps)),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )));
  const bytes = (response.body as { body?: Uint8Array } | null)?.body;
  return { status: response.status, body: JSON.parse(bytes ? new TextDecoder().decode(bytes) : '{}') as Record<string, any> };
}
const post = (credential: DashboardCredential | null, homes: unknown) => call(credential, 'POST', '/api/issue-homes', { homes });

describe('GET /api/issue-homes', () => {
  it('answers the sharers, every known home, and the status and suggestion of the asked tickets', async () => {
    await post(operator, { 'ACME-1': 'monolith' });

    expect(await call(operator, 'GET', '/api/issue-homes?issues=acme-1,ACME-2,ACME-3,OTH-1,PAN-9')).toEqual({
      status: 200,
      body: {
        shared: { ACME: [{ key: 'analytics', name: 'analytics app' }, { key: 'monolith', name: 'monolith app' }] },
        homes: { 'ACME-1': 'monolith' },
        tickets: {
          'ACME-1': { status: 'home', home: 'monolith' },
          'ACME-2': {
            status: 'missing', sharers: [{ key: 'analytics', name: 'analytics app' }, { key: 'monolith', name: 'monolith app' }],
            message: expect.stringContaining('ACME-2 has no home project.'),
            suggestion: { key: 'analytics', reason: 'the ticket has the label Analytics' },
          },
          'ACME-3': expect.objectContaining({ status: 'missing', suggestion: null }),
          'OTH-1': { status: 'home', home: 'other' },
          'PAN-9': { status: 'unclaimed' },
        },
      },
    });
  });

  it('has no tickets without a question, and refuses an isolated agent and a list that is too long', async () => {
    workspace('analytics', 'ACME-3');
    expect((await call(operator, 'GET', '/api/issue-homes')).body).toMatchObject({ homes: { 'ACME-3': 'analytics' }, tickets: {} });
    expect((await call(token('agent-acme-1', 'agent', 'work'), 'GET', '/api/issue-homes')).status).toBe(403);
    const many = Array.from({ length: 201 }, (_, index) => `ACME-${index + 1}`).join(',');
    expect((await call(operator, 'GET', `/api/issue-homes?issues=${many}`)).status).toBe(400);
  });
});

describe('POST /api/issue-homes', () => {
  it('order-book-homes.ac3: saves two homes and gives the reason for the ticket whose workspace is elsewhere', async () => {
    workspace('analytics', 'ACME-3');

    const { status, body } = await post(operator, { 'ACME-1': 'analytics', 'acme-2': 'monolith', 'ACME-3': 'monolith' });

    expect(status).toBe(200);
    expect(body['results']).toEqual({
      'ACME-1': { saved: true, home: 'analytics' },
      'ACME-2': { saved: true, home: 'monolith' },
      'ACME-3': { saved: false, error: expect.stringMatching(/^ACME-3 cannot have the home project monolith: analytics has the workspace /) },
    });
    expect(TICKETS.map(storedHome)).toEqual(['analytics', 'monolith', 'none']);
    expect(refresh.mock.calls).toEqual([[['ACME-1', 'ACME-2']]]);
  });

  it('answers 409 when no home was saved, and refreshes nothing', async () => {
    const { status, body } = await post(operator, { 'ACME-1': 'other' });
    expect(status).toBe(409);
    expect(body['results']['ACME-1']).toEqual({ saved: false, error: expect.stringContaining('other does not use the prefix ACME') });
    expect(refresh).not.toHaveBeenCalled();
  });

  it('order-book-homes.ac3: refuses an isolated agent; takes the Flywheel and a conversation of a sharer', async () => {
    expect((await post(token('agent-acme-1', 'agent', 'work'), { 'ACME-1': 'monolith' })).status).toBe(403);
    expect((await post(token('other-chat', 'conversation', 'conversation'), { 'ACME-1': 'monolith' })).status).toBe(403);
    expect((await post(null, { 'ACME-1': 'monolith' })).status).toBe(401);
    expect(existsSync(issueMembersPath('ACME-1'))).toBe(false);

    expect((await post(token('monolith-chat', 'conversation', 'conversation'), { 'ACME-1': 'analytics' })).status).toBe(200);
    expect((await post(token('flywheel', 'conversation', 'flywheel'), { 'ACME-2': 'monolith' })).status).toBe(200);
  });

  it.each([
    ['no homes', {}],
    ['a list', ['ACME-1']],
    ['a home that is no text', { 'ACME-1': 4 }],
    ['an empty home', { 'ACME-1': '' }],
    ['a word that is no ticket', { nonsense: 'monolith' }],
    ['one ticket twice', { 'ACME-1': 'monolith', 'acme-1': 'analytics' }],
  ])('refuses %s with 400 and saves nothing', async (_what, homes) => {
    expect((await post(operator, homes)).status).toBe(400);
    expect(storedHome('ACME-1')).toBe('none');
  });
});

describe('refreshRows', () => {
  it('puts only the saved tickets under their home and derives their state again', async () => {
    issues.getCachedTrackerIssues.mockReturnValue(['ACME-1', 'ACME-2'].map((identifier) => ({ source: 'jira', identifier, project: { id: 'jira-ACME', name: 'ACME', color: '#fff' } })));
    await post(operator, { 'ACME-1': 'monolith' });

    refreshRows(['ACME-1']);

    expect(issues.patchIssue.mock.calls).toEqual([['ACME-1', { project: { id: 'jira-monolith', name: 'monolith app', color: '#fff' } }]]);
    expect(issues.scheduleDerivedStateRefreshForIssues).toHaveBeenCalledWith([{ identifier: 'ACME-1' }]);
  });
});
