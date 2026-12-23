/**
 * PAN-7108 (WI-10, honest-tracker-rows.ac4): moveIssueStatus answers
 * syncToTracker: false and a "left to the tracker" message for a kept ticket
 * that asked to sync.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';

const mocks = vi.hoisted(() => ({
  trackerOwnsStatus: vi.fn(() => false),
  issueDataService: {
    getIssueSource: vi.fn(() => 'jira'),
    refreshShadowStatesCache: vi.fn(async () => undefined),
    invalidateTracker: vi.fn(async () => undefined),
    patchIssue: vi.fn(),
  },
  resolveGitHubIssue: vi.fn(() => ({ isGitHub: false })),
}));

vi.mock('../../tracker/status-owner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tracker/status-owner.js')>()),
  trackerOwnsStatus: mocks.trackerOwnsStatus,
}));

vi.mock('../../../dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => mocks.issueDataService,
}));

vi.mock('../../tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tracker-utils.js')>()),
  resolveGitHubIssue: mocks.resolveGitHubIssue,
}));

import { moveIssueStatus } from '../issue-transitions.js';

function fakeEventStore() {
  const appended: Record<string, unknown>[] = [];
  return { appended, append: (event: Record<string, unknown>) => Effect.sync(() => { appended.push(event); return appended.length; }) };
}

function run(body: Record<string, unknown>, lifecycleTransitionTo = vi.fn(() => Effect.void)) {
  const eventStore = fakeEventStore();
  const lifecycle = { transitionTo: lifecycleTransitionTo };
  const program = moveIssueStatus({ id: 'PROJ-7', body, eventStore, lifecycle });
  return Effect.runPromise(program).then((response) => ({ response, eventStore, lifecycle }));
}

function bodyOf(response: unknown): any {
  const responseBody = (response as { body?: { body?: Uint8Array } }).body;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return JSON.parse(text);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.trackerOwnsStatus.mockReturnValue(false);
  mocks.issueDataService.getIssueSource.mockReturnValue('jira');
  mocks.resolveGitHubIssue.mockReturnValue({ isGitHub: false });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('moveIssueStatus for a kept ticket', () => {
  it('returns syncToTracker: false and the left-to-the-tracker message when syncToTracker was requested', async () => {
    mocks.trackerOwnsStatus.mockReturnValue(true);
    const lifecycleTransitionTo = vi.fn(() => Effect.void);

    const { response } = await run({ targetStatus: 'in_progress', syncToTracker: true }, lifecycleTransitionTo);

    const payload = bodyOf(response) as any;
    expect(payload.syncToTracker).toBe(false);
    expect(payload.message).toBe('Issue PROJ-7 moved to in_progress in Overdeck; its ticket status was left to the tracker');
  });

  it('leaves the response alone for a kept ticket that did not ask to sync', async () => {
    mocks.trackerOwnsStatus.mockReturnValue(true);

    const { response } = await run({ targetStatus: 'in_progress', syncToTracker: false });

    const payload = bodyOf(response) as any;
    expect(payload.syncToTracker).toBe(false);
    expect(payload.message).toBe('Issue PROJ-7 moved to in_progress');
  });

  it('still syncs and uses the plain message when the setting is unset', async () => {
    const lifecycleTransitionTo = vi.fn(() => Effect.void);

    const { response } = await run({ targetStatus: 'in_progress', syncToTracker: true }, lifecycleTransitionTo);

    const payload = bodyOf(response) as any;
    expect(payload.syncToTracker).toBe(true);
    expect(payload.message).toBe('Issue PROJ-7 moved to in_progress');
    expect(lifecycleTransitionTo).toHaveBeenCalledWith('PROJ-7', 'in_progress');
  });
});
