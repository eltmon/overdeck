/** PAN-7381: a status change reads the labels once and writes only those that change. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect, Layer } from 'effect';

const mocks = vi.hoisted(() => ({ runGh: vi.fn(), reopenAfterMerge: vi.fn(async () => undefined) }));
vi.mock('../../../../lib/cloister/merged-ticket-write.js', () => ({ reopenAfterMerge: mocks.reopenAfterMerge, writeMergedTicket: vi.fn(), writesLabelsAtOnce: () => false }));
vi.mock('../../../../lib/github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));
vi.mock('../../../../lib/tracker-utils.js', async (original) => ({
  ...(await original<typeof import('../../../../lib/tracker-utils.js')>()),
  resolveTrackerType: () => 'github', resolveGitHubIssue: () => ({ isGitHub: true, owner: 'O', repo: 'R', number: 7 }),
}));
vi.mock('../../../../lib/tracker/github-issue-write.js', () => ({ githubIssueWriteRefusal: async () => null }));
vi.mock('../../../../lib/tracker/status-owner.js', () => ({ trackerOwnsStatus: () => false, ticketStatusKeptReason: () => '' }));
vi.mock('../issue-service-singleton.js', () => ({ getSharedIssueService: () => ({ patchIssue: vi.fn() }) }));

import { transitionIssueToVerifyingOnMain } from '../../../../lib/cloister/merge-agent.js';
import { GitHubClient } from '../github-client.js';
import { IssueLifecycle, IssueLifecycleLive, type IssueState } from '../issue-lifecycle.js';
import { LinearClient } from '../linear-client.js';
import { RallyClient } from '../rally-client.js';
import { IssueNotFound } from '../typed-errors.js';

describe('transitionTo', () => {
  let labels: string[] | null;
  let closed: boolean;
  let calls: string[];
  const note = (call: string) => Effect.sync(() => { calls.push(call); });
  const run = (program: (lifecycle: typeof IssueLifecycle.Service) => Effect.Effect<unknown, unknown>) => {
    const github = Layer.succeed(GitHubClient, {
      getIssue: () => (labels === null ? Effect.fail(new IssueNotFound({ id: '7' })) : Effect.as(note('read'), { number: 7, title: '', body: '', state: closed ? 'closed' : 'open', labels: labels.map((name) => ({ id: 0, name })), htmlUrl: '' })),
      addLabel: (_o: string, _r: string, _n: number, label: string) => note(`+${label}`), removeLabel: (_o: string, _r: string, _n: number, label: string) => note(`-${label}`),
      ensureLabel: (_o: string, _r: string, label: string) => Effect.as(note(`create ${label}`), { id: 0, name: label, color: '' }), reopenIssue: () => note('reopen'), closeIssue: () => note('close'),
    } as never);
    const layer = IssueLifecycleLive.pipe(Layer.provide(github), Layer.provide(Layer.succeed(LinearClient, {} as never)), Layer.provide(Layer.succeed(RallyClient, {} as never)));
    return Effect.runPromise(Effect.gen(function* () { yield* program(yield* IssueLifecycle); }).pipe(Effect.provide(layer)) as Effect.Effect<void>);
  };
  const to = (state: IssueState) => run((lifecycle) => lifecycle.transitionTo('PAN-7', state));
  beforeEach(() => { [calls, closed] = [[], false]; });

  it('takes off exactly the labels that are there', async () => {
    labels = ['bug', 'in-progress', 'planned'];
    await to('in_review');
    expect(calls).toEqual(['read', 'create in-review', '+in-review', '-in-progress', '-planned']);
  });

  it('writes no label when nothing changes', async () => {
    labels = ['in-review'];
    await to('in_review');
    expect(calls).toEqual(['read']);
  });

  it('reopens a closed one, after its labels (PAN-7541)', async () => {
    [labels, closed] = [[], true];
    await to('verifying_on_main');
    expect(calls).toEqual(['read', 'create verifying-on-main', '+verifying-on-main', 'reopen']);
  });

  it('closes with the labels that are there', async () => {
    labels = ['verifying-on-main'];
    await run((lifecycle) => lifecycle.close('PAN-7'));
    expect(calls).toEqual(['read', '-verifying-on-main', 'close']);
  });

  it('writes all of them when the labels cannot be read', async () => {
    labels = null;
    await to('verifying_on_main');
    expect(calls.filter((call) => call.startsWith('-'))).toHaveLength(11);
    expect(calls).toContain('+verifying-on-main');
    expect(calls.at(-1)).toBe('reopen');
  });
});

describe('the step after a merge', () => {
  const sent = () => mocks.runGh.mock.calls.map(([args]) => (args as string[]).slice(0, 2).join(' '));
  beforeEach(() => { mocks.runGh.mockReset(); mocks.reopenAfterMerge.mockClear(); });

  it('sends one read, one label create and one edit, and leaves the reopen to reopenAfterMerge (PAN-7618)', async () => {
    mocks.runGh.mockImplementation(async (args: string[]) => ({ stdout: args[1] === 'view' ? JSON.stringify({ title: 'x', state: 'CLOSED', labels: [{ name: 'merged' }, { name: 'bug' }] }) : '' }));
    await transitionIssueToVerifyingOnMain('PAN-7', '/repo');
    expect(sent()).toEqual(['issue view', 'label create', 'issue edit']);
    expect(mocks.reopenAfterMerge).toHaveBeenCalledExactlyOnceWith({ issueId: 'PAN-7', owner: 'O', repo: 'R', number: 7 });
    expect(mocks.runGh.mock.calls[2]![0]).toEqual(['issue', 'edit', '7', '--repo', 'O/R', '--add-label', 'verifying-on-main']);
  });

  it('writes the label, and takes all others off, when the issue cannot be read', async () => {
    mocks.runGh.mockImplementation(async (args: string[]) => { if (args[1] === 'view') throw new Error('offline'); return { stdout: '' }; });
    await transitionIssueToVerifyingOnMain('PAN-7', '/repo');
    expect(mocks.runGh.mock.calls.filter(([args]) => (args as string[]).includes('--remove-label'))).toHaveLength(11);
  });
});
