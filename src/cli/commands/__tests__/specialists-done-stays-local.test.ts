/**
 * PAN-8021 WI-3: a review verdict of a stays-local issue. Real git and the real record; the request to the dashboard
 * is answered by the function behind its route, and `gh` and `glab` are programs that leave a trace.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { commitFile, git, makeMarkerBin, makeRepo, type MarkerBin } from '../../../../tests/helpers/stays-local-repo.js';

// The registry's path is fixed when its module loads.
const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/pan-8021-verdict-${process.pid}`;
  process.env.OVERDECK_HOME = dir;
  return dir;
});
const mocks = vi.hoisted(() => ({ exitCodes: [] as number[], messageAgent: vi.fn(), ancestors: [] as string[] }));
vi.mock('../../exit.js', () => ({ exitCli: async (code: number) => { mocks.exitCodes.push(code); } }));
vi.mock('../../../lib/agents/messaging.js', () => ({ messageAgent: mocks.messageAgent }));
vi.mock('../../../lib/cloister/feedback-target.js', () => ({
  resolveIssueFeedbackTarget: async () => ({ agentId: 'agent-acme-1' }),
  surfaceIssueFeedbackNeedsYou: async () => undefined,
}));
vi.mock('../../../lib/cloister/verdict-caller.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../lib/cloister/verdict-caller.js')>(),
  readAncestorAgentIds: () => mocks.ancestors,
}));

import { listReviewRunRecords } from '../../../lib/cloister/review-run-records.js';
import { recordReviewDispatch, recordReviewVerdict } from '../../../lib/cloister/reviewed-heads-record.js';
import { readPipelineJournal } from '../../../lib/cloister/pipeline-journal.js';
import { closeOverdeckDatabase } from '../../../lib/overdeck/infra.js';
import { invalidateProjectsConfigCache } from '../../../lib/projects.js';
import { doneCommand } from '../specialists/done.js';

const ISSUE = 'ACME-1';
let root: string;
let workspace: string;
let head: string;
let runId: string;
let bin: MarkerBin;
let logs: string[];

async function verdict(role: string, status: 'passed' | 'failed' | 'blocked', notes = 'One finding.'): Promise<number> {
  mocks.exitCodes.length = 0;
  await doneCommand(role, ISSUE, { status, runId, notes });
  return mocks.exitCodes.at(-1) ?? 0;
}
const verdicts = () => listReviewRunRecords(ISSUE).filter(({ kind }) => kind === 'verdict');

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'verdict-stays-local-')));
  const repo = join(root, 'acme');
  workspace = join(repo, 'workspaces', 'feature-acme-1');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'projects.yaml'), JSON.stringify({ projects: { acme: { name: 'acme', path: repo, issue_prefix: 'ACME', github_repo: 'own/acme', push_policy: 'never' } } }));
  invalidateProjectsConfigCache();
  closeOverdeckDatabase();
  bin = makeMarkerBin(join(root, 'bin'), { gh: 'exit 1', glab: 'exit 1' });
  vi.stubEnv('PATH', `${bin.dir}:${process.env.PATH}`);
  // The caller is the issue's review session.
  vi.stubEnv('OVERDECK_AGENT_ID', 'agent-acme-1-review');
  mocks.ancestors.splice(0, mocks.ancestors.length, 'agent-acme-1-review');
  makeRepo(repo, 'marker::x');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature/acme-1', workspace, 'main');
  head = commitFile(workspace, 'a.txt', 'a\n');
  runId = `agent-acme-1-review-${head.slice(0, 8)}`;
  await recordReviewDispatch({ issueId: ISSUE, workspace, runId, mode: 'quick' });
  // The route `POST /api/review/:issueId/verdict-record` does exactly this.
  vi.stubGlobal('fetch', vi.fn(async (url: URL, init: { body: string }) => {
    if (!String(url).endsWith('/api/review/ACME-1/verdict-record')) return Response.json({}, { status: 404 });
    const result = await recordReviewVerdict({ issueId: ISSUE, ...JSON.parse(init.body) as { runId: string; verdict: 'APPROVED' } });
    return Response.json(result, { status: result.recorded ? 200 : 409 });
  }));
  mocks.messageAgent.mockReset().mockResolvedValue({ delivered: true });
  logs = [];
  for (const method of ['log', 'error', 'warn'] as const) vi.spyOn(console, method).mockImplementation((line: unknown) => { logs.push(String(line)); });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  invalidateProjectsConfigCache();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe('pan admin specialists done of a stays-local issue (PAN-8021)', () => {
  it('records an approval with the full reviewed commit, and asks no forge (ac2)', async () => {
    expect(await verdict('review', 'passed'), logs.join('\n')).toBe(0);
    expect(verdicts()).toEqual([expect.objectContaining({ verdict: 'APPROVED', anchor: head, unproven: null })]);
    expect(readPipelineJournal(workspace).filter(({ type }) => type === 'review.verdict')).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ verdict: 'APPROVED', headSha: head, runId }) }),
    ]);
    for (const program of ['gh', 'glab', 'git-remote-marker']) expect(bin.calls(program)).toEqual([]);
  });

  it('exits 1 when the approval names another commit than the workspace has (ac2)', async () => {
    commitFile(workspace, 'later.txt', 'later\n');
    expect(await verdict('review', 'passed')).toBe(1);
    expect(logs.join('\n')).toContain('does not count');
    expect(readPipelineJournal(workspace).some(({ type }) => type === 'review.verdict')).toBe(false);
  });

  it('exits 1 when the dashboard does not answer (ac2)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('refused'); }));
    expect(await verdict('review', 'blocked')).toBe(1);
    expect(logs.join('\n')).toContain('the dashboard could not be reached');
    expect(verdicts()).toEqual([]);
    expect(mocks.messageAgent).not.toHaveBeenCalled();
  });

  it('sends the findings of a rejection to the work agent, and names no pull request (ac3)', async () => {
    expect(await verdict('review', 'blocked', 'The loop never ends.'), logs.join('\n')).toBe(0);
    expect(verdicts()).toEqual([expect.objectContaining({ verdict: 'CHANGES_REQUESTED' })]);
    expect(mocks.messageAgent).toHaveBeenCalledOnce();
    const [agent, message] = mocks.messageAgent.mock.calls[0] as [string, string];
    expect(agent).toBe('agent-acme-1');
    const file = readFileSync(/MUST READ: (\S+)/.exec(message)![1]!, 'utf8');
    expect(file).toContain('The loop never ends.');
    expect(file).toContain('pan done ACME-1');
    expect(file).not.toMatch(/pull request|gh pr/);
    for (const program of ['gh', 'glab', 'git-remote-marker']) expect(bin.calls(program)).toEqual([]);
  });

  it('refuses an agent that is not the review session, without naming a forge command', async () => {
    mocks.ancestors.splice(0, 1, 'agent-acme-1');
    expect(await verdict('review', 'passed')).toBe(1);
    expect(verdicts()).toEqual([]);
    expect(logs.join('\n')).toContain('Refusing the review verdict');
    expect(logs.join('\n')).not.toContain('gh pr');
  });

  it.each(['test', 'uat'])('has no place for a %s verdict', async (role) => {
    expect(await verdict(role, 'passed')).toBe(1);
    expect(logs.join('\n')).toContain('no test or UAT agent runs for it');
    expect(bin.calls('gh')).toEqual([]);
  });
});
