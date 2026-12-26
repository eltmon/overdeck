/**
 * PAN-6979: a ticket gathered from existing PRs on a tracker with its own
 * workflow keeps that workflow's status. The real Jira write seam runs
 * against a fake Jira that records every write.
 */

import { Effect, Layer } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  writes: [] as string[],
  adopted: [] as string[],
  trackerType: 'jira' as string,
  rallyUpdateState: vi.fn(),
  linearUpdateState: vi.fn(),
  patchIssue: vi.fn(),
}));

/** A fake Jira: every write is recorded, none reaches a network. */
function fakeJira() {
  return {
    transitionToCanonical: (id: string, target: string) => Effect.sync(() => {
      fake.writes.push(`transition ${id} ${target}`);
      return { kind: 'transitioned', message: `moved to ${target}` };
    }),
    addComment: (id: string, body: string) => Effect.sync(() => { fake.writes.push(`comment ${id} ${body}`); }),
    linkPR: (id: string, url: string) => Effect.sync(() => { fake.writes.push(`link ${id} ${url}`); }),
  };
}

vi.mock('../../../../src/lib/tracker/factory.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/tracker/factory.js')>()),
  createJiraTrackerForProject: () => fakeJira(),
}));

vi.mock('../../../../src/lib/projects.js', async (importOriginal) => {
  const { Effect: E } = await import('effect');
  return {
    ...(await importOriginal<typeof import('../../../../src/lib/projects.js')>()),
    resolveProjectFromIssue: () => E.succeed({ projectKey: 'acme' }),
    loadProjectsConfig: () => E.succeed({ projects: { acme: { name: 'Acme', path: '/home/user/acme', tracker: 'jira', issue_prefix: 'ACME' } } }),
    findProjectByPath: () => ({ name: 'Acme', path: '/home/user/acme', tracker: 'jira', issue_prefix: 'ACME' }),
  };
});

vi.mock('../../../../src/lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/tracker-utils.js')>()),
  resolveTrackerType: () => fake.trackerType,
  resolveGitHubIssue: () => ({ isGitHub: false }),
}));

vi.mock('../../../../src/lib/workspace-manager/issue-members.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/workspace-manager/issue-members.js')>()),
  adoptedMemberKeys: () => fake.adopted,
}));

vi.mock('../../../../src/lib/agents.js', async (importOriginal) => {
  const { Effect: E } = await import('effect');
  return {
    ...(await importOriginal<typeof import('../../../../src/lib/agents.js')>()),
    getAgentState: () => null,
    saveAgentState: () => E.succeed(undefined),
  };
});

vi.mock('../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ patchIssue: fake.patchIssue }),
}));

import { closeIssue } from '../../../../src/lib/lifecycle/close-issue.js';
import { transitionIssueToInProgress } from '../../../../src/lib/agents/spawn-prep.js';
import { trackerOwnsTicketStatus } from '../../../../src/lib/tracker/ticket-status-owner.js';

const prUrl = 'https://github.com/acme/app/pull/42';

async function lifecycle() {
  const { LinearClient } = await import('../../../../src/dashboard/server/services/linear-client.js');
  const { GitHubClient } = await import('../../../../src/dashboard/server/services/github-client.js');
  const { RallyClient } = await import('../../../../src/dashboard/server/services/rally-client.js');
  const { IssueLifecycle, IssueLifecycleLive } = await import('../../../../src/dashboard/server/services/issue-lifecycle.js');
  const layer = IssueLifecycleLive.pipe(
    Layer.provide(Layer.succeed(LinearClient, {
      getIssue: vi.fn(() => Effect.succeed({ id: 'lin', team: { id: 't' }, state: { id: 's0' } })),
      getTeamStates: vi.fn(() => Effect.succeed([{ id: 's1', name: 'Done', type: 'completed' }])),
      updateState: fake.linearUpdateState,
    } as never)),
    Layer.provide(Layer.succeed(GitHubClient, {} as never)),
    Layer.provide(Layer.succeed(RallyClient, { updateState: fake.rallyUpdateState } as never)),
  );
  return <A>(program: (service: typeof IssueLifecycle.Service) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(Effect.gen(function* () {
      const service = yield* IssueLifecycle;
      return yield* program(service);
    }).pipe(Effect.provide(layer)) as Effect.Effect<A, unknown, never>);
}

beforeEach(() => {
  fake.writes.length = 0;
  fake.adopted = [];
  fake.trackerType = 'jira';
  fake.rallyUpdateState.mockReset().mockReturnValue(Effect.void);
  fake.linearUpdateState.mockReset().mockReturnValue(Effect.void);
  fake.patchIssue.mockReset();
});

describe('trackerOwnsTicketStatus', () => {
  it('is true only for a gathered ticket on Jira, Linear or Rally', () => {
    const deps = (trackerType: string, adopted: string[]) => ({ trackerType: () => trackerType as never, adoptedKeys: () => adopted });
    expect(trackerOwnsTicketStatus('ACME-1', deps('jira', ['web']))).toBe(true);
    expect(trackerOwnsTicketStatus('ACME-1', deps('linear', ['web']))).toBe(true);
    expect(trackerOwnsTicketStatus('ACME-1', deps('rally', ['web']))).toBe(true);
    expect(trackerOwnsTicketStatus('ACME-1', deps('jira', []))).toBe(false);
    expect(trackerOwnsTicketStatus('PAN-1', deps('github', ['web']))).toBe(false);
    expect(trackerOwnsTicketStatus('ACME-1', deps('gitlab', ['web']))).toBe(false);
  });

  it('leaves the tracker alone when the membership record cannot be read', () => {
    expect(trackerOwnsTicketStatus('ACME-1', { trackerType: () => 'jira', adoptedKeys: () => { throw new Error('corrupt'); } })).toBe(true);
  });
});

describe('close-out on Jira', () => {
  it('a gathered ticket gets no transition and no "Closed by Overdeck" comment', async () => {
    fake.adopted = ['web', 'api'];
    const steps = await Effect.runPromise(closeIssue({ issueId: 'ACME-7', projectPath: '/p', prUrl }));

    expect(fake.writes).toEqual([]);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ step: 'close-issue:transition', skipped: true });
    expect(steps[0].details?.[0]).toContain('left its status unchanged');
  });

  it('an ordinary Jira ticket still moves to Done and gets the close comment', async () => {
    await Effect.runPromise(closeIssue({ issueId: 'ACME-7', projectPath: '/p', prUrl }));

    expect(fake.writes).toEqual([
      `link ACME-7 ${prUrl}`,
      'transition ACME-7 done',
      `comment ACME-7 Closed by Overdeck after merge of ${prUrl}.`,
    ]);
  });
});

describe('the merge handoff, member merges and the last merge', () => {
  it('write nothing to Jira for a gathered ticket', async () => {
    fake.adopted = ['web'];
    const run = await lifecycle();
    await run((service) => service.transitionTo('ACME-7', 'in_review'));
    await run((service) => service.transitionTo('ACME-7', 'verifying_on_main'));
    await run((service) => service.close('ACME-7'));

    expect(fake.writes).toEqual([]);
    // The pipeline still sees the transition: only the tracker write is left out.
    expect(fake.patchIssue).toHaveBeenCalledWith('ACME-7', { canonicalStatus: 'verifying_on_main' });
    expect(fake.patchIssue).toHaveBeenCalledWith('ACME-7', { canonicalStatus: 'closed' });
  });

  it('still move an ordinary Jira ticket', async () => {
    const run = await lifecycle();
    await run((service) => service.transitionTo('ACME-7', 'in_review'));
    await run((service) => service.close('ACME-7'));

    expect(fake.writes).toEqual(['transition ACME-7 in_review', 'transition ACME-7 done']);
  });

  it.each(['linear', 'rally'])('write nothing to %s for a gathered ticket', async (trackerType) => {
    fake.trackerType = trackerType;
    fake.adopted = ['web'];
    const run = await lifecycle();
    await run((service) => service.transitionTo('ACME-7', 'verifying_on_main'));
    await run((service) => service.close('ACME-7'));

    expect(fake.linearUpdateState).not.toHaveBeenCalled();
    expect(fake.rallyUpdateState).not.toHaveBeenCalled();
  });
});

describe('an agent spawn', () => {
  it('does not move a gathered Jira ticket to In Progress', async () => {
    fake.adopted = ['web'];
    await transitionIssueToInProgress('ACME-7', '/home/user/acme/workspaces/feature-acme-7');
    expect(fake.writes).toEqual([]);
  });

  it('moves an ordinary Jira ticket to In Progress', async () => {
    await transitionIssueToInProgress('ACME-7', '/home/user/acme/workspaces/feature-acme-7');
    expect(fake.writes).toEqual(['transition ACME-7 in_progress']);
  });
});
