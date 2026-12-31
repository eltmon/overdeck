/** PAN-8090: the verdict on a private ticket is on the pull request, and what the ticket says is not. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';

const mocks = vi.hoisted(() => ({
  runGh: vi.fn(), comment: vi.fn(), getPrFacts: vi.fn(), getAgentState: vi.fn(), workspace: { path: '' },
}));
vi.mock('../../../lib/github-quota/run-gh.js', async (original) => ({ ...(await original<object>()), runGh: mocks.runGh }));
vi.mock('../../../lib/github-app.js', async (original) => ({ ...(await original<object>()), isGitHubAppConfigured: () => false }));
vi.mock('../../../lib/cloister/review-artifact-targets.js', () => ({
  resolveReviewArtifactTargets: async (issueId: string, cwd: string) => ({ polyrepo: false, targets: [{ repoKey: 'app', forge: 'github', cwd, sourceBranch: `feature/${issueId.toLowerCase()}` }] }),
}));
vi.mock('../../../lib/forge.js', async (original) => ({
  ...(await original<object>()),
  discoverArtifact: () => Effect.succeed({ forge: 'github', url: 'https://github.com/o/code/pull/7', id: '7', created: false }),
  commentOnArtifact: mocks.comment,
}));
vi.mock('../../../lib/cloister/pr-facts.js', async (original) => ({ ...(await original<object>()), getPrFacts: mocks.getPrFacts, forgeApprovalAtHead: async () => true }));
vi.mock('../../../lib/cloister/verdict-caller.js', async (original) => ({ ...(await original<object>()), readAncestorAgentIds: () => [] }));
vi.mock('../../../lib/agents/agent-state-read.js', async (original) => ({ ...(await original<object>()), getAgentState: mocks.getAgentState }));
vi.mock('../../../lib/overdeck/issue-projects.js', async (original) => ({ ...(await original<object>()), getReviewWorkspacePath: () => mocks.workspace.path }));
vi.mock('../../../lib/activity-logger.js', async (original) => ({ ...(await original<object>()), emitActivityEntry: vi.fn() }));
vi.mock('../../../lib/cloister/coderabbit-verdict-hold.js', () => ({ holdApprovalForCodeRabbit: async () => ({ hold: false }) }));
vi.mock('../../../lib/cloister/early-review-admission.js', () => ({ admitVerdict: () => 'record', claimHeldVerdict: () => false }));

import { privateTicketRepo, TICKET, ticketJson, type PrivateTicketRepo } from '../../../../tests/helpers/private-ticket-repo.js';
import { parseUatVerdict, parseVerdictMarkerWithSha } from '../../../lib/cloister/pr-facts.js';
import { doneCommand } from '../specialists/done.js';

const HEAD = 'abcdef1234567890abcdef1234567890abcdef12';
let number = 700;
let repo: PrivateTicketRepo;
let errors: string[];

beforeEach(() => {
  vi.clearAllMocks();
  repo = privateTicketRepo(`ABC-${++number}`);
  mocks.workspace.path = repo.workspace;
  errors = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation((line) => { errors.push(String(line)); });
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  vi.stubEnv('OVERDECK_AGENT_ID', `agent-abc-${number}-review`);
  vi.stubEnv('OVERDECK_ISSUE_ID', '');
  vi.stubEnv('OVERDECK_SESSION_TYPE', '');
  mocks.getAgentState.mockReturnValue(null);
  mocks.comment.mockReturnValue(Effect.succeed(undefined));
  mocks.getPrFacts.mockResolvedValue({
    issueId: repo.id, forge: 'github', url: 'https://github.com/o/code/pull/7', number: 7, exists: true, open: true, approved: false, changesRequested: false, headSha: HEAD,
  });
  // One account: GitHub refuses its review, so the verdict becomes a comment with a marker.
  mocks.runGh.mockImplementation(async (args: string[]) => {
    if (args[0] === 'issue') return { stdout: ticketJson() };
    if (args[1] === 'review') throw new Error('Can not approve your own pull request');
    return { stdout: '' };
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  repo.remove();
});

const posted = (): string[] => mocks.runGh.mock.calls.map(([args]) => args as string[]).filter(([command]) => command === 'pr').map((args) => args[args.indexOf('--body') + 1]!);
const record = (role: string, options: Partial<Parameters<typeof doneCommand>[2]>) =>
  doneCommand(role, repo.id, { status: 'passed', runId: `agent-abc-${number}-review-abcdef12`, ...options });

it('posts the verdict, the marker and no ticket text', async () => {
  await record('review', { notes: `${TICKET.title} works now` });
  expect(posted()).toHaveLength(2);
  for (const body of posted()) {
    expect(body).toContain('**review verdict: passed**\n\nThe notes are in the workspace.');
    expect(body).not.toMatch(/quokka|hidden/i);
  }
  expect(parseVerdictMarkerWithSha(posted()[1])).toMatchObject({ verdict: 'APPROVED', sha: expect.stringContaining('abcdef12') });
});

it('keeps notes that say nothing of the ticket', async () => {
  await record('review', { notes: 'the store keeps each line' });
  expect(posted()[0]).toBe('**review verdict: passed**\n\nthe store keeps each line');
});

it('keeps the browser UAT marker', async () => {
  await record('test', { notes: 'suite green', uatStatus: 'failed', uatNotes: TICKET.body, testedSha: HEAD });
  const body = mocks.comment.mock.calls[0]![1].body as string;
  expect(body).toContain('suite green');
  expect(body).toContain('**browser UAT: failed**\n\nThe notes are in the workspace.');
  expect(body).not.toContain('marmalade');
  expect(parseUatVerdict(body)).toEqual({ status: 'failed', sha: HEAD });
});

describe('a refused verdict', () => {
  beforeEach(() => mocks.getPrFacts.mockResolvedValue({
    issueId: repo.id, forge: 'github', url: 'https://github.com/o/code/pull/7', number: 7, exists: true, open: true, approved: true, approvedAtHead: true, changesRequested: false, headSha: HEAD,
  }));

  it('leaves the report in the workspace', async () => {
    await record('review', { status: 'blocked', notes: 'no' });
    expect(errors.join('\n')).toContain('Leave your report in the workspace');
    expect(errors.join('\n')).not.toContain('gh pr comment');
  });

  it('is told in a comment in a project with one repository', async () => {
    repo.register({ issues_repo: undefined });
    await record('review', { status: 'blocked', notes: 'no' });
    expect(errors.join('\n')).toContain('gh pr comment https://github.com/o/code/pull/7');
  });
});

it('posts the same text as before in a project with one repository', async () => {
  repo.register({ issues_repo: undefined });
  await record('review', { notes: `${TICKET.title} works now` });
  expect(posted()[0]).toBe(`**review verdict: passed**\n\n${TICKET.title} works now`);
});
