/**
 * Tests for ci-failure-feedback.ts (PAN-1801)
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  recordCiTestGatePass,
  relayCiFailureFeedback,
  resetCiFailureFeedbackStateForTests,
} from '../../../../src/lib/cloister/ci-failure-feedback.js';
import { readPipelineJournal } from '../../../../src/lib/cloister/pipeline-journal.js';
import { currentGitHubEvent } from '../../../../src/lib/github-quota/event.js';
import {
  verificationArtifactPath,
  writeVerificationArtifact,
  type VerificationArtifact,
} from '../../../../src/lib/cloister/verification-artifact.js';
import type { PrFacts } from '../../../../src/lib/cloister/pr-facts.js';

vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}));

// PAN-6698: every gh call goes through the metered door. The door stub answers
// from the same `execFile` stub (file `gh`, the argument vector, the door's
// options), so each test's gh answers and call counts read as before.
vi.mock('../../../../src/lib/github-quota/run-gh.js', () => ({
  runGh: (args: string[], options: { pick?: (json: unknown) => string }) => new Promise<{ stdout: string }>((resolve, reject) => {
    (execFile as unknown as (...call: unknown[]) => void)('gh', args, options, (error: Error | null, stdout?: string) => {
      if (error) reject(error);
      else resolve({ stdout: options.pick?.(JSON.parse(stdout!)) ?? stdout ?? '' });
    });
  }),
}));

const mockGetAgentStateSync = vi.fn();
const mockMessageAgent = vi.fn();

vi.mock('../../../../src/lib/agents.js', () => ({
  getAgentState: (...args: Parameters<typeof mockGetAgentStateSync>) => mockGetAgentStateSync(...args),
  messageAgent: (...args: Parameters<typeof mockMessageAgent>) => mockMessageAgent(...args),
}));

const mockResolveProjectFromIssueSync = vi.fn();
const mockFindProjectByPathSync = vi.fn();

vi.mock('../../../../src/lib/projects.js', () => ({
  resolveProjectFromIssueSync: (...args: Parameters<typeof mockResolveProjectFromIssueSync>) => mockResolveProjectFromIssueSync(...args),
  findProjectByPath: (...args: Parameters<typeof mockFindProjectByPathSync>) => mockFindProjectByPathSync(...args),
}));

const mockWriteFeedbackFile = vi.fn();
const mockEscalate = vi.fn(async (): Promise<string | null> => 'needs-you: verification stuck after 3/3 attempts (test)');
const mockAnnounce = vi.fn();
/** Resolves the door's delivery outcome: true = the agent accepted the message. */
const mockDeliverVerificationFeedback = vi.fn(async (): Promise<boolean> => true);
const mockLiftStuckPause = vi.fn(async (): Promise<boolean> => false);

// PAN-3965: the attempt rule (verification-cycles) is the real one; only the
// side effects — pause, delivery, activity announcement — are observed.
vi.mock('../../../../src/lib/cloister/verification-escalation.js', () => ({
  announceVerificationFailure: (...args: unknown[]) => mockAnnounce(...(args as [])),
  escalateVerificationStuck: (...args: unknown[]) => mockEscalate(...(args as [])),
  deliverVerificationFeedback: (...args: unknown[]) => mockDeliverVerificationFeedback(...(args as [])),
  liftVerificationStuckPause: (...args: unknown[]) => mockLiftStuckPause(...(args as [])),
}));

vi.mock('../../../../src/lib/cloister/feedback-target.js', () => ({ surfaceIssueFeedbackNeedsYou: vi.fn() }));
vi.mock('../../../../src/lib/cloister/feedback-writer.js', () => ({
  writeFeedbackFile: (...args: Parameters<typeof mockWriteFeedbackFile>) => mockWriteFeedbackFile(...args),
}));

function makeExecFileMock(
  responses: Array<{
    cmd: string;
    args: string[];
    stdout: string;
    stderr?: string;
    error?: Error;
  }>,
) {
  return vi.fn((file: string, args: string[], _opts: unknown, callback: (err: Error | null, stdout?: string, stderr?: string) => void) => {
    const joined = args.join(' ');
    const match = responses.find((r) => file === r.cmd && joined.includes(r.args.join(' ')));
    if (match) {
      if (match.error) {
        callback(match.error, '', match.stderr ?? '');
      } else {
        callback(null, match.stdout, match.stderr ?? '');
      }
    } else {
      callback(new Error(`Unexpected execFile call: ${file} ${joined}`), '', '');
    }
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetCiFailureFeedbackStateForTests();
  mockGetAgentStateSync.mockReturnValue({
    id: 'agent-pan-1801',
    issueId: 'PAN-1801',
    role: 'work',
    status: 'running',
    workspace: '/tmp/overdeck/workspaces/feature-pan-1801',
    model: 'claude-sonnet-4-6',
    startedAt: new Date().toISOString(),
  });
  mockResolveProjectFromIssueSync.mockReturnValue({
    projectPath: '/tmp/overdeck',
  });
  mockWriteFeedbackFile.mockResolvedValue({
    success: true,
    filePath: '/tmp/overdeck/workspaces/feature-pan-1801/.pan/feedback/001-ci-monitor-failed.md',
    relativePath: '.pan/feedback/001-ci-monitor-failed.md',
  });
  mockMessageAgent.mockResolvedValue({ delivered: true, queuedToMail: false });
  // No project config → the local test gate; the CI test-gate path stays off.
  mockFindProjectByPathSync.mockReturnValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** `gh run list` reports a failing test run on `headSha` for the feature branch. */
function makeGhMocksForHead(headSha: string) {
  (execFile as unknown as ReturnType<typeof vi.fn>).mockImplementation(makeExecFileMock([
    {
      cmd: 'gh',
      args: ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', 'main', '--status', 'failure'],
      stdout: '[]',
    },
    {
      cmd: 'gh',
      args: ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', 'feature/pan-1801', '--status', 'failure'],
      stdout: JSON.stringify([{ databaseId: 30, name: 'test', workflowName: 'CI', headSha, conclusion: 'failure' }]),
    },
    { cmd: 'gh', args: ['run', 'view', '30'], stdout: 'FAIL src/x.test.ts' },
  ]));
}

function makeGhMocks(logExcerpt = 'FAIL: assertion failed') {
  const execFileMock = makeExecFileMock([
    {
      cmd: 'gh',
      args: ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', 'main', '--status', 'failure'],
      stdout: JSON.stringify([
        { databaseId: 10, name: 'main-lint', workflowName: 'CI', headSha: 'main-sha', conclusion: 'failure' },
      ]),
    },
    {
      cmd: 'gh',
      args: ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', 'feature/pan-1801', '--status', 'failure'],
      stdout: JSON.stringify([
        { databaseId: 20, name: 'pr-test', workflowName: 'CI', headSha: 'abc123def456', conclusion: 'failure' },
        { databaseId: 21, name: 'main-lint', workflowName: 'CI', headSha: 'abc123def456', conclusion: 'failure' },
      ]),
    },
    {
      cmd: 'gh',
      args: ['run', 'view', '20'],
      stdout: logExcerpt,
    },
    {
      cmd: 'gh',
      args: ['run', 'view', '21'],
      stdout: 'lint error on main',
    },
  ]);
  (execFile as unknown as ReturnType<typeof vi.fn>).mockImplementation(execFileMock);
}

describe('relayCiFailureFeedback', () => {
  it('writes feedback and messages the work agent', async () => {
    makeGhMocks();
    const reportUndelivered = vi.fn(async () => undefined);

    const result = await relayCiFailureFeedback({
      issueId: 'PAN-1801',
      repo: 'test-owner/test-repo',
      prNumber: 42,
      headSha: 'abc123def456',
      headRef: 'feature/pan-1801',
      prUrl: 'https://github.com/test-owner/test-repo/pull/42',
      source: 'check_run:test',
    }, { reportUndelivered });

    expect(result.agentMessageSent).toBe(true);
    expect(result.feedbackPath).toBe('/tmp/overdeck/workspaces/feature-pan-1801/.pan/feedback/001-ci-monitor-failed.md');
    expect(mockMessageAgent).toHaveBeenCalledWith(
      'agent-pan-1801',
      expect.stringContaining('SPECIALIST FEEDBACK: ci-monitor reported CI FAILED for PAN-1801'),
      'internal',
      {},
    );
    expect(mockWriteFeedbackFile).toHaveBeenCalledWith(expect.objectContaining({
      issueId: 'PAN-1801',
      specialist: 'ci-monitor',
      outcome: 'failed',
    }));
    expect(reportUndelivered).not.toHaveBeenCalled();
    // PAN-6698: the workflow-run reads go through the door as ci-feedback, with
    // the timeout and buffer each had before.
    expect(execFile).toHaveBeenCalledWith(
      'gh',
      ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', 'feature/pan-1801', '--status', 'failure', '--json', 'databaseId,name,workflowName,headSha,conclusion', '--limit', '100'],
      { caller: 'ci-feedback', timeout: 30000 },
      expect.any(Function),
    );
    expect(execFile).toHaveBeenCalledWith(
      'gh',
      ['run', 'view', '20', '--repo', 'test-owner/test-repo', '--log-failed'],
      { caller: 'ci-feedback', timeout: 30000, maxBuffer: 2 * 1024 * 1024 },
      expect.any(Function),
    );
  });

  it('surfaces needs-you when the CI FAILED message is not delivered (PAN-4432)', async () => {
    makeGhMocks();
    mockMessageAgent.mockResolvedValue({ delivered: false, queuedToMail: false, reason: 'pane gone' });
    const reportUndelivered = vi.fn(async () => undefined);

    const result = await relayCiFailureFeedback({
      issueId: 'PAN-1801',
      repo: 'test-owner/test-repo',
      prNumber: 42,
      headSha: 'abc123def456',
      headRef: 'feature/pan-1801',
      prUrl: 'https://github.com/test-owner/test-repo/pull/42',
      source: 'check_run:test',
    }, { reportUndelivered });

    expect(result.agentMessageSent).toBe(false);
    expect(reportUndelivered).toHaveBeenCalledTimes(1);
    expect(reportUndelivered).toHaveBeenCalledWith(
      'PAN-1801',
      expect.stringContaining('pane gone'),
      expect.objectContaining({ specialist: 'ci-monitor' }),
    );
  });

  it('surfaces needs-you when messaging the agent throws (PAN-4432)', async () => {
    makeGhMocks();
    mockMessageAgent.mockRejectedValue(new Error('x'));
    const reportUndelivered = vi.fn(async () => undefined);

    await relayCiFailureFeedback({
      issueId: 'PAN-1801',
      repo: 'test-owner/test-repo',
      prNumber: 42,
      headSha: 'abc123def456',
      headRef: 'feature/pan-1801',
      prUrl: 'https://github.com/test-owner/test-repo/pull/42',
      source: 'check_run:test',
    }, { reportUndelivered });

    expect(reportUndelivered).toHaveBeenCalledTimes(1);
    expect(reportUndelivered).toHaveBeenCalledWith(
      'PAN-1801',
      expect.stringContaining('x'),
      expect.objectContaining({ specialist: 'ci-monitor' }),
    );
  });

  it('labels failures inherited from main', async () => {
    makeGhMocks();

    await relayCiFailureFeedback({
      issueId: 'PAN-1801',
      repo: 'test-owner/test-repo',
      prNumber: 42,
      headSha: 'abc123def456',
      headRef: 'feature/pan-1801',
      prUrl: 'https://github.com/test-owner/test-repo/pull/42',
      source: 'check_run:test',
    });

    const markdownBody = mockWriteFeedbackFile.mock.calls[0][0].markdownBody as string;
    expect(markdownBody).toContain('### pr-test');
    expect(markdownBody).toContain('### main-lint [INHERITED FROM MAIN — also failing on main]');
  });

  it('debounces duplicate feedback for the same head SHA', async () => {
    makeGhMocks();

    const opts = {
      issueId: 'PAN-1801',
      repo: 'test-owner/test-repo',
      prNumber: 42,
      headSha: 'abc123def456',
      headRef: 'feature/pan-1801',
      prUrl: 'https://github.com/test-owner/test-repo/pull/42',
      source: 'check_run:test',
    };

    await relayCiFailureFeedback(opts);
    await relayCiFailureFeedback(opts);

    // PAN-4625: the second relay re-reads the checks (2 list + 2 view + 2
    // check-runs reads each) to look for a newly failed one, finds none, and
    // stays debounced.
    expect(execFile).toHaveBeenCalledTimes(12);
    expect(mockWriteFeedbackFile).toHaveBeenCalledTimes(1);
    expect(mockMessageAgent).toHaveBeenCalledTimes(1);
  });

  it('skips feedback when no work agent exists', async () => {
    const log = vi.spyOn(console, 'log');
    mockGetAgentStateSync.mockReturnValue(null);

    const result = await relayCiFailureFeedback({
      issueId: 'PAN-1801',
      repo: 'test-owner/test-repo',
      prNumber: 42,
      headSha: 'abc123def456',
      headRef: 'feature/pan-1801',
      source: 'check_run:test',
    });

    expect(result.agentMessageSent).toBe(false);
    expect(execFile).not.toHaveBeenCalled();
    expect(mockWriteFeedbackFile).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('no work agent'));
  });

  it('skips feedback for non-work agent roles', async () => {
    const log = vi.spyOn(console, 'log');
    mockGetAgentStateSync.mockReturnValue({
      id: 'agent-pan-1801',
      issueId: 'PAN-1801',
      role: 'review',
      status: 'running',
      workspace: '/tmp',
      model: 'claude-sonnet-4-6',
      startedAt: new Date().toISOString(),
    });

    const result = await relayCiFailureFeedback({
      issueId: 'PAN-1801',
      repo: 'test-owner/test-repo',
      prNumber: 42,
      headSha: 'abc123def456',
      headRef: 'feature/pan-1801',
      source: 'check_run:test',
    });

    expect(result.agentMessageSent).toBe(false);
    expect(execFile).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('agent role is review'));
  });

  it('still messages the agent when gh log fetch fails', async () => {
    const execFileMock = makeExecFileMock([
      {
        cmd: 'gh',
        args: ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', 'main', '--status', 'failure'],
        stdout: JSON.stringify([]),
      },
      {
        cmd: 'gh',
        args: ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', 'feature/pan-1801', '--status', 'failure'],
        stdout: JSON.stringify([
          { databaseId: 20, name: 'pr-test', workflowName: 'CI', headSha: 'abc123def456', conclusion: 'failure' },
        ]),
      },
      {
        cmd: 'gh',
        args: ['run', 'view', '20'],
        stdout: '',
        error: new Error('network error'),
      },
    ]);
    (execFile as unknown as ReturnType<typeof vi.fn>).mockImplementation(execFileMock);

    const result = await relayCiFailureFeedback({
      issueId: 'PAN-1801',
      repo: 'test-owner/test-repo',
      prNumber: 42,
      headSha: 'abc123def456',
      headRef: 'feature/pan-1801',
      source: 'check_run:test',
    });

    expect(result.agentMessageSent).toBe(true);
    const markdownBody = mockWriteFeedbackFile.mock.calls[0][0].markdownBody as string;
    expect(markdownBody).toContain('*(No log excerpt available.)*');
  });

  it('includes a status source even when no failing run is found', async () => {
    const execFileMock = makeExecFileMock([
      {
        cmd: 'gh',
        args: ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', 'main', '--status', 'failure'],
        stdout: JSON.stringify([]),
      },
      {
        cmd: 'gh',
        args: ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', 'feature/pan-1801', '--status', 'failure'],
        stdout: JSON.stringify([]),
      },
    ]);
    (execFile as unknown as ReturnType<typeof vi.fn>).mockImplementation(execFileMock);

    const result = await relayCiFailureFeedback({
      issueId: 'PAN-1801',
      repo: 'test-owner/test-repo',
      prNumber: 42,
      headSha: 'abc123def456',
      headRef: 'feature/pan-1801',
      source: 'status:ci',
    });

    expect(result.agentMessageSent).toBe(true);
    const markdownBody = mockWriteFeedbackFile.mock.calls[0][0].markdownBody as string;
    expect(markdownBody).toContain('no failing workflow runs were found');
  });

  it('includes a polling source even when no failing run is found', async () => {
    const execFileMock = makeExecFileMock([
      {
        cmd: 'gh',
        args: ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', 'main', '--status', 'failure'],
        stdout: JSON.stringify([]),
      },
      {
        cmd: 'gh',
        args: ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', 'feature/pan-1801', '--status', 'failure'],
        stdout: JSON.stringify([]),
      },
    ]);
    (execFile as unknown as ReturnType<typeof vi.fn>).mockImplementation(execFileMock);

    const result = await relayCiFailureFeedback({
      issueId: 'PAN-1801',
      repo: 'test-owner/test-repo',
      prNumber: 42,
      headSha: 'abc123def456',
      headRef: 'feature/pan-1801',
      source: 'polling_reconciliation',
    });

    expect(result.agentMessageSent).toBe(true);
    const markdownBody = mockWriteFeedbackFile.mock.calls[0][0].markdownBody as string;
    expect(markdownBody).toContain('no failing workflow runs were found');
  });

  it('skips non-status sources when no failing run is found', async () => {
    const execFileMock = makeExecFileMock([
      {
        cmd: 'gh',
        args: ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', 'main', '--status', 'failure'],
        stdout: JSON.stringify([]),
      },
      {
        cmd: 'gh',
        args: ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', 'feature/pan-1801', '--status', 'failure'],
        stdout: JSON.stringify([]),
      },
    ]);
    (execFile as unknown as ReturnType<typeof vi.fn>).mockImplementation(execFileMock);

    const result = await relayCiFailureFeedback({
      issueId: 'PAN-1801',
      repo: 'test-owner/test-repo',
      prNumber: 42,
      headSha: 'abc123def456',
      headRef: 'feature/pan-1801',
      source: 'check_run:test',
    });

    expect(result.agentMessageSent).toBe(false);
    expect(mockWriteFeedbackFile).not.toHaveBeenCalled();
  });
});

describe('PAN-3965: the CI test job is the verification test gate', () => {
  let projectPath: string;
  let workspacePath: string;
  let clock = Date.parse('2026-09-23T00:00:00.000Z');

  const relayOpts = {
    issueId: 'PAN-1801',
    repo: 'test-owner/test-repo',
    prNumber: 42,
    headSha: 'abc123def456',
    headRef: 'feature/pan-1801',
    prUrl: 'https://github.com/test-owner/test-repo/pull/42',
    source: 'check_run:test',
  };

  function facts(overrides: Partial<PrFacts>): PrFacts {
    return {
      issueId: 'PAN-1801', forge: 'github', url: relayOpts.prUrl, number: 42,
      exists: true, open: true, merged: false, closed: false, draft: false,
      headSha: 'abc123def456', headBranch: 'feature/pan-1801',
      reviewDecision: null, approved: false, changesRequested: false,
      mergeable: true, mergeableState: 'mergeable', checks: 'green', testChecks: 'green',
      ...overrides,
    };
  }

  /** PAN-7501: the event around each read of the pull request. */
  const events: string[] = [];
  const noteEvent = () => { const event = currentGitHubEvent(); events.push(`${event?.kind} ${event?.subject}`); };

  /** A red test job on `headSha`: the PR reader and `gh run list` both report it. */
  async function redHead(headSha: string) {
    tick();
    makeGhMocksForHead(headSha);
    const readPrFacts = vi.fn(async () => { noteEvent(); return facts({ headSha, checks: 'red', testChecks: 'red' }); });
    return relayCiFailureFeedback({ ...relayOpts, headSha }, { readPrFacts });
  }

  async function greenHead(headSha: string, deps: Parameters<typeof recordCiTestGatePass>[1] = {}, prOverrides: Partial<PrFacts> = {}) {
    tick();
    const readPrFacts = vi.fn(async () => { noteEvent(); return facts({ headSha, checks: 'green', testChecks: 'green', ...prOverrides }); });
    return recordCiTestGatePass({ issueId: 'PAN-1801', headSha, headRef: 'feature/pan-1801', source: 'check_run:test' }, { readPrFacts, ...deps });
  }

  /** Per-run artifacts are named and ordered by timestamp; advance it between events. */
  function tick() {
    clock += 60_000;
    vi.setSystemTime(clock);
  }

  function failedEntries() {
    return readPipelineJournal(workspacePath).filter((entry) => entry.type === 'verification.failed');
  }

  /** The immutable per-run verification artifacts, oldest first. */
  function runArtifacts(): VerificationArtifact[] {
    const dir = join(workspacePath, '.overdeck', 'verification');
    if (!existsSync(dir)) return [];
    return readdirSync(dir).sort().map((name) => JSON.parse(readFileSync(join(dir, name), 'utf-8')) as VerificationArtifact);
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    projectPath = mkdtempSync(join(tmpdir(), 'pan-3965-ci-'));
    workspacePath = join(projectPath, 'workspaces', 'feature-pan-1801');
    mkdirSync(workspacePath, { recursive: true });
    mockResolveProjectFromIssueSync.mockReturnValue({ projectKey: 'overdeck', projectName: 'Overdeck', projectPath });
    mockFindProjectByPathSync.mockReturnValue({ name: 'Overdeck', path: projectPath, verification: { tests: 'ci' } });
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(projectPath, { recursive: true, force: true });
  });

  it('belongs to its event: a red check, or a test result (PAN-7501)', async () => {
    events.length = 0;
    await redHead('abc123def456');
    await greenHead('abc123def456');
    expect(events).toEqual(['red-check PAN-1801', 'test-result PAN-1801']);
  });

  it('records the failure, journals verification.failed { failedCheck: test, cycleCount }, and delivers it as verification feedback', async () => {
    const result = await redHead('abc123def456');

    expect(result).toMatchObject({ testGateFailed: true, agentMessageSent: true, cycleCount: 1, escalated: false });
    expect(failedEntries()).toHaveLength(1);
    expect(failedEntries()[0]).toMatchObject({
      issueId: 'PAN-1801',
      source: 'ci:check_run:test',
      data: { failedCheck: 'test', cycleCount: 1, head: 'abc123de', via: 'ci', prNumber: 42 },
    });
    expect(mockEscalate).not.toHaveBeenCalled();
    expect(mockDeliverVerificationFeedback).toHaveBeenCalledWith(
      'PAN-1801',
      expect.stringContaining('Failed check: test'),
      expect.objectContaining({ failedCheck: 'test', via: 'ci' }),
      'ci-failure-feedback',
      expect.any(Function),
    );
    // PAN-7274: a failure that reaches nobody is journaled with the head it is about.
    const report = mockDeliverVerificationFeedback.mock.calls[0]!.at(4) as unknown as (issueId: string, reason: string) => Promise<void>;
    await report('PAN-1801', 'pane is gone');
    expect(readPipelineJournal(workspacePath).at(-1)).toMatchObject({
      type: 'feedback.undelivered', data: { kind: 'ci', reason: 'pane is gone', head: 'abc123de', prNumber: 42 },
    });
    expect(mockMessageAgent).not.toHaveBeenCalled();
    expect(mockWriteFeedbackFile).toHaveBeenCalledWith(expect.objectContaining({
      markdownBody: expect.stringContaining('the CI test job is the verification test gate'),
    }));
    // The failure is a per-run verification artifact, counted like a local gate run.
    expect(runArtifacts()).toEqual([
      expect.objectContaining({ outcome: 'failed', failedCheck: 'test', via: 'ci', head8: 'abc123de' }),
    ]);
    // Review of #3993 (L1): verification-latest.json stays the local gate run's record,
    // as it does for a CI pass.
    expect(existsSync(verificationArtifactPath(workspacePath))).toBe(false);
  });

  it('keeps the CI test gate and adds no Semgrep guidance to a red test job (PAN-4592)', async () => {
    const result = await redHead('abc123def456');

    expect(result).toMatchObject({ testGateFailed: true });
    const markdownBody = mockWriteFeedbackFile.mock.calls[0][0].markdownBody as string;
    expect(markdownBody).toContain('Failed check: test');
    expect(markdownBody).not.toContain('nosemgrep');
  });

  it('names a failing commit-status test check with its link and a Dagger rerun command (PAN-4589)', async () => {
    (execFile as unknown as ReturnType<typeof vi.fn>).mockImplementation(makeExecFileMock([
      { cmd: 'gh', args: ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', 'main', '--status', 'failure'], stdout: '[]' },
      { cmd: 'gh', args: ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', 'feature/pan-1801', '--status', 'failure'], stdout: '[]' },
    ]));
    const readPrFacts = vi.fn(async () => facts({
      checks: 'red',
      testChecks: 'red',
      testCheckFailures: [{
        name: 'go-client/test',
        conclusion: 'FAILURE',
        targetUrl: 'https://dagger.cloud/o/checks/github.com/o/r@abc123def456?check=go-client/test',
      }],
    }));
    const readDefaultBranchFailingTestChecks = vi.fn(async () => new Set<string>());

    await relayCiFailureFeedback(relayOpts, { readPrFacts, readDefaultBranchFailingTestChecks });

    const markdownBody = mockWriteFeedbackFile.mock.calls[0][0].markdownBody as string;
    expect(markdownBody).toContain('### go-client/test');
    expect(markdownBody).toContain('https://dagger.cloud/o/checks/github.com/o/r@abc123def456?check=go-client/test');
    expect(markdownBody).toContain('`dagger check dag://go-client/test`');
    expect(markdownBody).not.toContain('no failing workflow runs were found');
  });

  it('names a failing commit-status test check with its link but no Dagger rerun command when the link is not Dagger Cloud (PAN-4589)', async () => {
    (execFile as unknown as ReturnType<typeof vi.fn>).mockImplementation(makeExecFileMock([
      { cmd: 'gh', args: ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', 'main', '--status', 'failure'], stdout: '[]' },
      { cmd: 'gh', args: ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', 'feature/pan-1801', '--status', 'failure'], stdout: '[]' },
    ]));
    const readPrFacts = vi.fn(async () => facts({
      checks: 'red',
      testChecks: 'red',
      testCheckFailures: [{ name: 'go-client/test', conclusion: 'FAILURE', targetUrl: 'https://buildkite.com/o/p/builds/1' }],
    }));
    const readDefaultBranchFailingTestChecks = vi.fn(async () => new Set<string>());

    await relayCiFailureFeedback(relayOpts, { readPrFacts, readDefaultBranchFailingTestChecks });

    const markdownBody = mockWriteFeedbackFile.mock.calls[0][0].markdownBody as string;
    expect(markdownBody).toContain('Details: https://buildkite.com/o/p/builds/1');
    expect(markdownBody).not.toContain('dagger check');
  });

  it('keeps verification-latest.json as the local gate wrote it through a red then green CI head (review of #3993)', async () => {
    tick();
    writeVerificationArtifact(workspacePath, 'PAN-1801', [
      { name: 'typecheck', passed: true, required: true, output: '', durationMs: 1 },
      { name: 'lint', passed: true, required: true, output: '', durationMs: 1 },
    ], { ranAt: new Date().toISOString(), head8: 'abc123de' });

    await redHead('abc123def456');
    await greenHead('bbbbbbbb2222');

    const latest = JSON.parse(readFileSync(verificationArtifactPath(workspacePath), 'utf-8')) as VerificationArtifact;
    expect(latest).toMatchObject({ outcome: 'passed', gates: [{ name: 'typecheck' }, { name: 'lint' }] });
    expect(latest.via).toBeUndefined();
  });

  it('three consecutive red heads pause the agent exactly as the local gate does at the budget', async () => {
    const first = await redHead('aaaaaaaa1111');
    const second = await redHead('bbbbbbbb2222');
    expect(first).toMatchObject({ cycleCount: 1, escalated: false });
    expect(second).toMatchObject({ cycleCount: 2, escalated: false });
    expect(mockEscalate).not.toHaveBeenCalled();

    const third = await redHead('cccccccc3333');

    expect(third).toMatchObject({ cycleCount: 3, escalated: true });
    expect(mockEscalate).toHaveBeenCalledTimes(1);
    expect(mockEscalate).toHaveBeenCalledWith('PAN-1801', 'test', 3, 'ci-failure-feedback');
    // PAN-5766: a stuck notice that is not delivered folds into the one announcement.
    expect(mockDeliverVerificationFeedback).toHaveBeenLastCalledWith(
      'PAN-1801',
      expect.stringContaining('VERIFICATION STUCK for PAN-1801'),
      expect.objectContaining({ failedCheck: 'test' }),
      'ci-failure-feedback',
      expect.any(Function),
    );
    expect(failedEntries().map((entry) => entry.data?.cycleCount)).toEqual([1, 2, 3]);
    // PAN-5766: one announcement per red head; the stuck one carries the pause reason.
    expect(mockAnnounce).toHaveBeenCalledTimes(3);
    expect(mockAnnounce).toHaveBeenLastCalledWith(
      'PAN-1801',
      'test',
      expect.stringMatching(/^needs-you: verification stuck after 3\/3 attempts \(test\)\n\nCI test job failed on PR head cccccccc/),
    );
    expect(failedEntries().every((entry) => entry.data?.via === 'ci')).toBe(true);
  });

  describe('a red head that fails on other checks than the one before it (PAN-6338)', () => {
    /** A red test job on `headSha` whose failing checks the PR reports, the aggregate `test` with them. */
    async function redHeadFailing(headSha: string, shards: string[]) {
      tick();
      makeGhMocksForHead(headSha);
      const testCheckFailures = [
        ...shards.map((name) => ({ name, conclusion: 'FAILURE' })),
        { name: 'test', conclusion: 'FAILURE' },
      ];
      const readPrFacts = vi.fn(async () => facts({ headSha, checks: 'red', testChecks: 'red', testCheckFailures }));
      const readDefaultBranchFailingTestChecks = vi.fn(async () => new Set<string>());
      return relayCiFailureFeedback({ ...relayOpts, headSha }, { readPrFacts, readDefaultBranchFailingTestChecks });
    }

    it('does not pause an agent whose three red heads each fail on different checks', async () => {
      // PR #6265 (PAN-6045): the failing checks of heads a35fe560, 9a0e8906 and e37baae7.
      const first = await redHeadFailing('aaaaaaaa1111', ['test-shard (3/4)', 'test-shard (4/4)']);
      const second = await redHeadFailing('bbbbbbbb2222', ['test-shard (2/4)']);
      const third = await redHeadFailing('cccccccc3333', ['test-e2e', 'test-shard (3/4)']);

      expect([first, second, third]).toEqual([
        expect.objectContaining({ testGateFailed: true, cycleCount: 1, escalated: false }),
        expect.objectContaining({ testGateFailed: true, cycleCount: 1, escalated: false }),
        expect.objectContaining({ testGateFailed: true, cycleCount: 1, escalated: false }),
      ]);
      expect(mockEscalate).not.toHaveBeenCalled();
      expect(runArtifacts().map((artifact) => artifact.ciFailedChecks)).toEqual([
        ['test-shard (3/4)', 'test-shard (4/4)'],
        ['test-shard (2/4)'],
        ['test-e2e', 'test-shard (3/4)'],
      ]);
    });

    it('still pauses an agent whose three red heads fail on the same check', async () => {
      await redHeadFailing('aaaaaaaa1111', ['test-shard (2/4)']);
      await redHeadFailing('bbbbbbbb2222', ['test-shard (2/4)']);
      const third = await redHeadFailing('cccccccc3333', ['test-shard (2/4)']);

      expect(third).toMatchObject({ cycleCount: 3, escalated: true });
      expect(mockEscalate).toHaveBeenCalledTimes(1);
      expect(mockEscalate).toHaveBeenCalledWith('PAN-1801', 'test', 3, 'ci-failure-feedback');
    });

    it('records the aggregate test check only when it failed alone', async () => {
      await redHeadFailing('aaaaaaaa1111', []);

      expect(runArtifacts().map((artifact) => artifact.ciFailedChecks)).toEqual([['test']]);
    });
  });

  describe('a stuck failure whose notice is not delivered (PAN-5766, CodeRabbit 4747876236)', () => {
    /** Two counted red heads, then the third (the stuck one) with `armDelivery` set for it. */
    async function stuckRedHead(reportUndelivered: () => Promise<void>, armDelivery: () => void) {
      await redHead('aaaaaaaa1111');
      await redHead('bbbbbbbb2222');
      mockAnnounce.mockClear();
      armDelivery();
      tick();
      makeGhMocksForHead('cccccccc3333');
      const readPrFacts = vi.fn(async () => facts({ headSha: 'cccccccc3333', checks: 'red', testChecks: 'red' }));
      return relayCiFailureFeedback({ ...relayOpts, headSha: 'cccccccc3333' }, { readPrFacts, reportUndelivered });
    }

    it('folds a refused delivery into the one announcement', async () => {
      const reportUndelivered = vi.fn(async () => undefined);
      const third = await stuckRedHead(reportUndelivered, () => {
        mockDeliverVerificationFeedback.mockImplementationOnce((async (...args: unknown[]) => {
          const surface = args[4] as (issueId: string, reason: string, details: Record<string, unknown>) => Promise<void>;
          await surface('PAN-1801', 'Verification stuck: agent-pan-1801 is paused; the stuck notice is queued to its mail', {});
          return false;
        }) as never);
      });

      expect(third).toMatchObject({ escalated: true, agentMessageSent: false });
      expect(reportUndelivered).not.toHaveBeenCalled();
      expect(mockAnnounce).toHaveBeenCalledTimes(1);
      expect(mockAnnounce).toHaveBeenCalledWith('PAN-1801', 'test', expect.stringMatching(
        /^needs-you: verification stuck[^\n]*\n\nVerification stuck: agent-pan-1801 is paused; the stuck notice is queued to its mail\n\nCI test job failed/,
      ));
    });

    it('folds a delivery that throws into the one announcement', async () => {
      const reportUndelivered = vi.fn(async () => undefined);
      await stuckRedHead(reportUndelivered, () => {
        mockDeliverVerificationFeedback.mockRejectedValueOnce(new Error('forge unreachable'));
      });

      expect(reportUndelivered).not.toHaveBeenCalled();
      expect(mockAnnounce).toHaveBeenCalledTimes(1);
      expect(mockAnnounce).toHaveBeenCalledWith('PAN-1801', 'test', expect.stringContaining('was not delivered: forge unreachable'));
    });
  });

  it('a green CI test job on a head resets the count', async () => {
    await redHead('aaaaaaaa1111');
    await redHead('bbbbbbbb2222');
    expect(await greenHead('cccccccc3333')).toBe(true);

    const next = await redHead('dddddddd4444');

    expect(next).toMatchObject({ cycleCount: 1, escalated: false });
    expect(mockEscalate).not.toHaveBeenCalled();
  });

  it('a green CI test job lifts the stuck pause, as a local gate pass does (#4019 review)', async () => {
    await redHead('aaaaaaaa1111');
    await redHead('bbbbbbbb2222');
    await redHead('cccccccc3333');
    expect(mockEscalate).toHaveBeenCalledTimes(1);
    expect(mockLiftStuckPause).not.toHaveBeenCalled();

    expect(await greenHead('dddddddd4444')).toBe(true);

    expect(mockLiftStuckPause).toHaveBeenCalledTimes(1);
    expect(mockLiftStuckPause).toHaveBeenCalledWith('PAN-1801', 'ci-failure-feedback');
  });

  describe('a failed CI test job re-run green on the same head (PAN-6178)', () => {
    /** The runner's verdict for `head`: local gates passed, `test` failed on the CI test job. */
    function ciRedVerdict(head8: string, notRun?: string[]) {
      tick();
      writeVerificationArtifact(workspacePath, 'PAN-1801', [
        { name: 'typecheck', passed: true, required: true, output: '', durationMs: 1 },
        { name: 'test', passed: false, required: true, output: `The CI test job already failed on this head (${head8}).`, durationMs: 0 },
      ], { ranAt: new Date().toISOString(), head8: 'deadbeef', ciTestHead: head8, ...(notRun ? { notRun } : {}) });
    }

    it('records the newest result as passed and re-verifies the head the red run failed', async () => {
      await redHead('abc123def456');
      ciRedVerdict('abc123de');
      const requestReview = vi.fn(async () => ({ kind: 'started' }));

      expect(await greenHead('abc123def456', { requestReview })).toBe(true);

      expect(runArtifacts().filter((run) => run.via === 'ci').at(-1)).toMatchObject({ outcome: 'passed', head8: 'abc123de' });
      expect(requestReview).toHaveBeenCalledTimes(1);
      expect(requestReview).toHaveBeenCalledWith('PAN-1801', {
        message: expect.stringContaining('re-ran green on abc123de'),
        source: 'webhook',
        overdeckInitiated: true,
      });
      // The red run's stuck pause is lifted before the re-verify starts.
      expect(mockLiftStuckPause.mock.invocationCallOrder[0]).toBeLessThan(requestReview.mock.invocationCallOrder[0]!);
    });

    it('asks again on the next green webhook when the door refused the first re-verify', async () => {
      await redHead('abc123def456');
      ciRedVerdict('abc123de');
      const requestReview = vi.fn(async () => ({ kind: 'already-running' }));

      expect(await greenHead('abc123def456', { requestReview })).toBe(true);
      expect(await greenHead('abc123def456', { requestReview })).toBe(false);

      expect(requestReview).toHaveBeenCalledTimes(2);
      // The pass is recorded once; the second webhook only re-asks.
      expect(runArtifacts().filter((run) => run.via === 'ci' && run.outcome === 'passed')).toHaveLength(1);
    });

    it('does not re-verify a verdict for another head, a merged or approved PR, or a pass', async () => {
      const requestReview = vi.fn(async () => ({ kind: 'started' }));
      ciRedVerdict('11111111');
      await greenHead('abc123def456', { requestReview });

      ciRedVerdict('22222222');
      await greenHead('22222222ffff', { requestReview }, { open: false, merged: true });

      ciRedVerdict('44444444');
      await greenHead('44444444ffff', { requestReview }, { approved: true, reviewDecision: 'APPROVED' });

      tick();
      writeVerificationArtifact(workspacePath, 'PAN-1801', [
        { name: 'typecheck', passed: true, required: true, output: '', durationMs: 1 },
      ], { ranAt: new Date().toISOString(), head8: 'deadbeef' });
      await greenHead('33333333ffff', { requestReview });

      expect(requestReview).not.toHaveBeenCalled();
    });

    it('records a red run after the green one on the same head as a new failure', async () => {
      await redHead('abc123def456');
      await greenHead('abc123def456');

      const again = await redHead('abc123def456');

      expect(again).toMatchObject({ testGateFailed: true, cycleCount: 2 });
      expect(failedEntries()).toHaveLength(2);
      expect(runArtifacts().filter((run) => run.via === 'ci').map((run) => run.outcome)).toEqual(['failed', 'passed', 'failed']);
    });
  });

  it('a green report that the PR checks do not confirm records nothing', async () => {
    tick();
    const readPrFacts = vi.fn(async () => facts({ headSha: 'cccccccc3333', testChecks: 'pending' }));
    const recorded = await recordCiTestGatePass(
      { issueId: 'PAN-1801', headSha: 'cccccccc3333', headRef: 'feature/pan-1801', source: 'check_run:test (22)' },
      { readPrFacts },
    );
    expect(recorded).toBe(false);
    expect(mockLiftStuckPause).not.toHaveBeenCalled();
  });

  it('local gate failures at the same head count toward the same budget', async () => {
    const head8 = 'abc123de';
    tick();
    writeVerificationArtifact(workspacePath, 'PAN-1801', [{ name: 'lint', passed: false, required: true, output: 'x', durationMs: 1 }], { ranAt: new Date().toISOString(), head8 });
    tick();
    writeVerificationArtifact(workspacePath, 'PAN-1801', [{ name: 'lint', passed: false, required: true, output: 'x', durationMs: 1 }], { ranAt: new Date().toISOString(), head8 });

    const result = await redHead('abc123def456');

    expect(result).toMatchObject({ cycleCount: 3, escalated: true });
    expect(mockEscalate).toHaveBeenCalledWith('PAN-1801', 'test', 3, 'ci-failure-feedback');
  });

  it('counts and delivers a head once however many webhooks report its red test job', async () => {
    await redHead('abc123def456');
    const again = await relayCiFailureFeedback(
      { ...relayOpts, source: 'check_suite' },
      { readPrFacts: vi.fn(async () => facts({ checks: 'red', testChecks: 'red' })) },
    );
    // A restart loses the in-memory memo; the per-run artifact still says this head was counted.
    resetCiFailureFeedbackStateForTests();
    const afterRestart = await redHead('abc123def456');

    expect(again).toMatchObject({ testGateFailed: true, agentMessageSent: false });
    expect(again.cycleCount).toBeUndefined();
    expect(afterRestart).toMatchObject({ testGateFailed: true, agentMessageSent: false });
    expect(afterRestart.cycleCount).toBeUndefined();
    expect(failedEntries()).toHaveLength(1);
    // Review of #3993 (L3): the record is the idempotency key; a replay delivers nothing.
    expect(mockDeliverVerificationFeedback).toHaveBeenCalledTimes(1);
  });

  it('a replay after a restart of the head that exhausted the budget neither re-delivers nor re-escalates (review of #3993)', async () => {
    await redHead('aaaaaaaa1111');
    await redHead('bbbbbbbb2222');
    const third = await redHead('cccccccc3333');
    expect(third).toMatchObject({ cycleCount: 3, escalated: true });
    expect(mockEscalate).toHaveBeenCalledTimes(1);
    expect(mockDeliverVerificationFeedback).toHaveBeenCalledTimes(3);

    resetCiFailureFeedbackStateForTests();
    const replay = await redHead('cccccccc3333');

    expect(replay).toMatchObject({ testGateFailed: true, agentMessageSent: false });
    expect(mockEscalate).toHaveBeenCalledTimes(1);
    // No fourth delivery: an owes-rework message would lift the stuck pause.
    expect(mockDeliverVerificationFeedback).toHaveBeenCalledTimes(3);
    expect(failedEntries()).toHaveLength(3);
  });

  it('concurrent webhooks for one red head count it once and do not escalate (review of #3993, H1)', async () => {
    tick();
    makeGhMocksForHead('abc123def456');
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const readPrFacts = vi.fn(async () => {
      await gate;
      return facts({ checks: 'red', testChecks: 'red' });
    });

    const a = relayCiFailureFeedback({ ...relayOpts, source: 'check_run:test-shard (1/4)' }, { readPrFacts });
    const b = relayCiFailureFeedback({ ...relayOpts, source: 'check_run:test-shard (2/4)' }, { readPrFacts });
    const c = relayCiFailureFeedback({ ...relayOpts, source: 'check_suite' }, { readPrFacts });
    release();
    const [ra, rb, rc] = await Promise.all([a, b, c]);

    expect(ra).toMatchObject({ testGateFailed: true, cycleCount: 1, escalated: false, agentMessageSent: true });
    expect(rb.cycleCount).toBeUndefined();
    expect(rc.cycleCount).toBeUndefined();
    // The later relays waited for the first and saw its record: no second PR read.
    expect(readPrFacts).toHaveBeenCalledTimes(1);
    expect(failedEntries()).toHaveLength(1);
    expect(failedEntries()[0]?.data).toMatchObject({ cycleCount: 1 });
    expect(runArtifacts()).toHaveLength(1);
    expect(mockEscalate).not.toHaveBeenCalled();
    expect(mockDeliverVerificationFeedback).toHaveBeenCalledTimes(1);
  });

  it('reports agentMessageSent false when the feedback door did not deliver (review of #3993, L2)', async () => {
    mockDeliverVerificationFeedback.mockResolvedValueOnce(false);

    const result = await redHead('abc123def456');

    expect(result).toMatchObject({ testGateFailed: true, cycleCount: 1, agentMessageSent: false });
  });

  it.each(['strike/pan-1801', 'bypass/pan-1801'])(
    'does not count or route a red test job on %s to the work agent (review of #3993, M1)',
    async (headRef) => {
      (execFile as unknown as ReturnType<typeof vi.fn>).mockImplementation(makeExecFileMock([
        { cmd: 'gh', args: ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', 'main', '--status', 'failure'], stdout: '[]' },
        {
          cmd: 'gh',
          args: ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', headRef, '--status', 'failure'],
          stdout: JSON.stringify([{ databaseId: 40, name: 'test', workflowName: 'CI', headSha: 'abc123def456', conclusion: 'failure' }]),
        },
        { cmd: 'gh', args: ['run', 'view', '40'], stdout: 'FAIL src/x.test.ts' },
      ]));
      const readPrFacts = vi.fn(async () => facts({ headBranch: headRef, checks: 'red', testChecks: 'red' }));

      const result = await relayCiFailureFeedback({ ...relayOpts, headRef }, { readPrFacts });
      const passRecorded = await recordCiTestGatePass(
        { issueId: 'PAN-1801', headSha: 'abc123def456', headRef, source: 'check_run:test' },
        { readPrFacts: vi.fn(async () => facts({ headBranch: headRef, testChecks: 'green' })) },
      );

      expect(result.testGateFailed).toBeUndefined();
      expect(result.cycleCount).toBeUndefined();
      expect(readPrFacts).not.toHaveBeenCalled();
      expect(readPipelineJournal(workspacePath)).toEqual([]);
      expect(runArtifacts()).toEqual([]);
      expect(mockDeliverVerificationFeedback).not.toHaveBeenCalled();
      expect(mockEscalate).not.toHaveBeenCalled();
      expect(passRecorded).toBe(false);
      // Pre-#3993 behaviour: the plain CI FAILED message, only to a live work agent.
      expect(mockMessageAgent).toHaveBeenCalledWith('agent-pan-1801', expect.stringContaining('SPECIALIST FEEDBACK'), 'internal', {});
    },
  );

  it.each(['CANCELLED', 'TIMED_OUT', 'STARTUP_FAILURE'])(
    'does not count a test job whose failing checks all ended %s (review of #3993, M3)',
    async (conclusion) => {
      makeGhMocks();
      const readPrFacts = vi.fn(async () => facts({
        checks: 'red',
        testChecks: 'red',
        testCheckFailures: [{ name: 'test-shard (1/4)', conclusion }, { name: 'test-shard (2/4)', conclusion }],
      }));
      const readDefaultBranchFailingTestChecks = vi.fn(async () => new Set<string>());

      const result = await relayCiFailureFeedback(relayOpts, { readPrFacts, readDefaultBranchFailingTestChecks });

      expect(result.testGateFailed).toBeUndefined();
      expect(failedEntries()).toEqual([]);
      expect(runArtifacts()).toEqual([]);
      expect(mockEscalate).not.toHaveBeenCalled();
      expect(mockDeliverVerificationFeedback).not.toHaveBeenCalled();
      expect(readDefaultBranchFailingTestChecks).not.toHaveBeenCalled();
    },
  );

  it('does not count an aggregate test check that failed only because the jobs it needs were cancelled (PAN-6178)', async () => {
    makeGhMocks();
    const readPrFacts = vi.fn(async () => facts({
      checks: 'red',
      testChecks: 'red',
      testCheckFailures: [
        { name: 'test-shard (1/4)', conclusion: 'CANCELLED' },
        { name: 'test-e2e', conclusion: 'CANCELLED' },
        { name: 'test', conclusion: 'FAILURE' },
      ],
    }));
    const readDefaultBranchFailingTestChecks = vi.fn(async () => new Set<string>());

    const result = await relayCiFailureFeedback(relayOpts, { readPrFacts, readDefaultBranchFailingTestChecks });

    expect(result.testGateFailed).toBeUndefined();
    expect(failedEntries()).toEqual([]);
    expect(runArtifacts()).toEqual([]);
    expect(mockDeliverVerificationFeedback).not.toHaveBeenCalled();
  });

  it('still counts the aggregate when a job it needs failed, or when it failed alone', async () => {
    const readDefaultBranchFailingTestChecks = vi.fn(async () => new Set<string>());
    for (const testCheckFailures of [
      [{ name: 'test-shard (1/4)', conclusion: 'FAILURE' }, { name: 'test-shard (2/4)', conclusion: 'CANCELLED' }, { name: 'test', conclusion: 'FAILURE' }],
      [{ name: 'test', conclusion: 'FAILURE' }],
    ]) {
      resetCiFailureFeedbackStateForTests();
      rmSync(join(workspacePath, '.overdeck'), { recursive: true, force: true });
      makeGhMocks();
      const readPrFacts = vi.fn(async () => facts({ checks: 'red', testChecks: 'red', testCheckFailures }));

      const result = await relayCiFailureFeedback(relayOpts, { readPrFacts, readDefaultBranchFailingTestChecks });

      expect(result.testGateFailed).toBe(true);
    }
  });

  it('does not count a test failure that is also failing on the default branch (review of #3993, M3)', async () => {
    makeGhMocks();
    const readPrFacts = vi.fn(async () => facts({
      checks: 'red',
      testChecks: 'red',
      testCheckFailures: [{ name: 'test-shard (1/4)', conclusion: 'FAILURE' }, { name: 'test-shard (3/4)', conclusion: 'CANCELLED' }],
    }));
    const readDefaultBranchFailingTestChecks = vi.fn(async () => new Set(['test-shard (1/4)']));

    const result = await relayCiFailureFeedback(relayOpts, { readPrFacts, readDefaultBranchFailingTestChecks });

    expect(readDefaultBranchFailingTestChecks).toHaveBeenCalledWith('test-owner/test-repo');
    expect(result.testGateFailed).toBeUndefined();
    expect(failedEntries()).toEqual([]);
    expect(mockEscalate).not.toHaveBeenCalled();
    expect(mockDeliverVerificationFeedback).not.toHaveBeenCalled();
    // The agent still hears about the red CI run, as before #3993.
    expect(mockMessageAgent).toHaveBeenCalledWith('agent-pan-1801', expect.stringContaining('SPECIALIST FEEDBACK'), 'internal', {});
  });

  it('does not count while the default branch\'s test verdict is unknown (review of #4017)', async () => {
    makeGhMocks();
    const readPrFacts = vi.fn(async () => facts({
      checks: 'red',
      testChecks: 'red',
      testCheckFailures: [{ name: 'test-shard (1/4)', conclusion: 'FAILURE' }],
    }));
    const readDefaultBranchFailingTestChecks = vi.fn(async () => null);

    const result = await relayCiFailureFeedback(relayOpts, { readPrFacts, readDefaultBranchFailingTestChecks });

    expect(result.testGateFailed).toBeUndefined();
    expect(failedEntries()).toEqual([]);
    expect(runArtifacts()).toEqual([]);
    expect(mockEscalate).not.toHaveBeenCalled();
    // The failure is still reported, as a plain CI FAILED message.
    expect(mockMessageAgent).toHaveBeenCalledWith('agent-pan-1801', expect.stringContaining('SPECIALIST FEEDBACK'), 'internal', {});
  });

  it('reads main\'s newest finished test run, not a HEAD still in progress (review of #4017)', async () => {
    // HEAD's shards are still running; the commit before it finished with shard 1 red.
    (execFile as unknown as ReturnType<typeof vi.fn>).mockImplementation(makeExecFileMock([
      { cmd: 'gh', args: ['api', 'repos/test-owner/test-repo/commits?per_page=10'], stdout: JSON.stringify(['main-head', 'main-prev']) },
      {
        cmd: 'gh',
        args: ['api', 'repos/test-owner/test-repo/commits/main-head/check-runs'],
        stdout: JSON.stringify([
          { name: 'test-shard (1/4)', status: 'in_progress', conclusion: null },
          { name: 'lint', status: 'completed', conclusion: 'success' },
        ]),
      },
      {
        cmd: 'gh',
        args: ['api', 'repos/test-owner/test-repo/commits/main-prev/check-runs'],
        stdout: JSON.stringify([
          { name: 'test-shard (1/4)', status: 'completed', conclusion: 'failure' },
          { name: 'test-shard (2/4)', status: 'completed', conclusion: 'success' },
        ]),
      },
      { cmd: 'gh', args: ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', 'main'], stdout: '[]' },
      { cmd: 'gh', args: ['run', 'list', '--repo', 'test-owner/test-repo', '--branch', 'feature/pan-1801'], stdout: '[]' },
    ]));
    const readPrFacts = vi.fn(async () => facts({
      checks: 'red',
      testChecks: 'red',
      testCheckFailures: [{ name: 'test-shard (1/4)', conclusion: 'FAILURE' }],
    }));

    const result = await relayCiFailureFeedback(relayOpts, { readPrFacts });

    expect(result.testGateFailed).toBeUndefined();
    expect(failedEntries()).toEqual([]);
    expect(mockEscalate).not.toHaveBeenCalled();
  });

  it('a feedback-file write failure records nothing, surfaces needs-you, and the next report retries (review of #4017)', async () => {
    const reportUndelivered = vi.fn(async () => undefined);
    mockWriteFeedbackFile.mockResolvedValueOnce({ success: false, error: 'EACCES' });
    tick();
    makeGhMocksForHead('abc123def456');
    const readPrFacts = vi.fn(async () => facts({ checks: 'red', testChecks: 'red' }));

    const failed = await relayCiFailureFeedback(relayOpts, { readPrFacts, reportUndelivered });

    expect(failed).toEqual({ agentMessageSent: false });
    expect(reportUndelivered).toHaveBeenCalledWith('PAN-1801', expect.stringContaining('could not write the feedback file (EACCES)'), expect.objectContaining({ failedCheck: 'test' }));
    expect(failedEntries()).toEqual([]);
    expect(runArtifacts()).toEqual([]);
    expect(mockDeliverVerificationFeedback).not.toHaveBeenCalled();

    // A restart in between changes nothing: there is no record to replay.
    resetCiFailureFeedbackStateForTests();
    const retried = await relayCiFailureFeedback({ ...relayOpts, source: 'check_suite' }, { readPrFacts, reportUndelivered });

    expect(retried).toMatchObject({ testGateFailed: true, cycleCount: 1, agentMessageSent: true });
    expect(failedEntries()).toHaveLength(1);
    expect(runArtifacts()).toHaveLength(1);
    expect(mockDeliverVerificationFeedback).toHaveBeenCalledTimes(1);
  });

  it('surfaces needs-you when the feedback door throws after the head was recorded (review of #4017)', async () => {
    const reportUndelivered = vi.fn(async () => undefined);
    mockDeliverVerificationFeedback.mockRejectedValueOnce(new Error('forge unreachable'));
    tick();
    makeGhMocksForHead('abc123def456');
    const readPrFacts = vi.fn(async () => facts({ checks: 'red', testChecks: 'red' }));

    const result = await relayCiFailureFeedback(relayOpts, { readPrFacts, reportUndelivered });

    expect(result).toMatchObject({ testGateFailed: true, agentMessageSent: false });
    expect(reportUndelivered).toHaveBeenCalledWith('PAN-1801', expect.stringContaining('was not delivered: forge unreachable'), expect.anything());
    // Not stuck: the needs-you is its own entry, and the failure is still announced once.
    expect(mockAnnounce).toHaveBeenCalledTimes(1);
  });

  it('counts a test failure the default branch does not share (review of #3993, M3)', async () => {
    tick();
    makeGhMocksForHead('abc123def456');
    const readPrFacts = vi.fn(async () => facts({
      checks: 'red',
      testChecks: 'red',
      testCheckFailures: [{ name: 'test-shard (1/4)', conclusion: 'FAILURE' }, { name: 'test-shard (2/4)', conclusion: 'FAILURE' }],
    }));
    const readDefaultBranchFailingTestChecks = vi.fn(async () => new Set(['test-shard (1/4)']));

    const result = await relayCiFailureFeedback(relayOpts, { readPrFacts, readDefaultBranchFailingTestChecks });

    expect(result).toMatchObject({ testGateFailed: true, cycleCount: 1 });
    expect(failedEntries()).toHaveLength(1);
  });

  it('a red test job still reaches the agent after an earlier non-test failure on the same head', async () => {
    makeGhMocks();
    const readPrFacts = vi.fn()
      .mockResolvedValueOnce(facts({ checks: 'red', testChecks: 'pending' }))
      .mockResolvedValue(facts({ checks: 'red', testChecks: 'red' }));

    const first = await relayCiFailureFeedback({ ...relayOpts, source: 'check_run:lint' }, { readPrFacts });
    tick();
    const second = await relayCiFailureFeedback(relayOpts, { readPrFacts });

    expect(first.testGateFailed).toBeUndefined();
    expect(mockMessageAgent).toHaveBeenCalledWith('agent-pan-1801', expect.stringContaining('SPECIALIST FEEDBACK'), 'internal', {});
    expect(second).toMatchObject({ testGateFailed: true, agentMessageSent: true });
    expect(mockDeliverVerificationFeedback).toHaveBeenCalledTimes(1);
  });

  it('delivers a test-gate failure even when no work-agent row exists (the feedback door resurrects)', async () => {
    mockGetAgentStateSync.mockReturnValue(null);

    const result = await redHead('abc123def456');

    expect(result).toMatchObject({ testGateFailed: true, cycleCount: 1 });
    expect(failedEntries()).toHaveLength(1);
    expect(mockDeliverVerificationFeedback).toHaveBeenCalledTimes(1);
  });

  it('does not count a test failure when only a non-test check is red', async () => {
    makeGhMocks();
    const readPrFacts = vi.fn(async () => facts({ checks: 'red', testChecks: 'green' }));

    const result = await relayCiFailureFeedback(relayOpts, { readPrFacts });

    expect(result.testGateFailed).toBeUndefined();
    expect(readPipelineJournal(workspacePath)).toEqual([]);
    expect(mockMessageAgent).toHaveBeenCalledWith('agent-pan-1801', expect.stringContaining('SPECIALIST FEEDBACK'), 'internal', {});
  });

  it('ignores a red test job reported for a head the PR has moved past', async () => {
    const log = vi.spyOn(console, 'log');
    makeGhMocks();
    const readPrFacts = vi.fn(async () => facts({ headSha: 'newer0000000', checks: 'red', testChecks: 'red' }));

    const result = await relayCiFailureFeedback(relayOpts, { readPrFacts });

    expect(result.testGateFailed).toBeUndefined();
    expect(readPipelineJournal(workspacePath)).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('the PR head is now'));
  });

  it('leaves a verification.tests: local project to the local gate', async () => {
    const log = vi.spyOn(console, 'log');
    makeGhMocks();
    mockFindProjectByPathSync.mockReturnValue({ name: 'Overdeck', path: projectPath, verification: { tests: 'local' } });
    const readPrFacts = vi.fn(async () => facts({ checks: 'red', testChecks: 'red' }));

    const result = await relayCiFailureFeedback(relayOpts, { readPrFacts });
    const passRecorded = await recordCiTestGatePass(
      { issueId: 'PAN-1801', headSha: 'abc123def456', headRef: 'feature/pan-1801', source: 'check_run:test' },
      { readPrFacts },
    );

    expect(readPrFacts).not.toHaveBeenCalled();
    expect(result.testGateFailed).toBeUndefined();
    expect(passRecorded).toBe(false);
    expect(readPipelineJournal(workspacePath)).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('tests are not in CI mode'));
  });

  describe('PAN-7556: only setups failed at the network', () => {
    const LINE = '##[error]setup failed: network, unless the error above names another cause. No test ran.';
    type FakeJob = { id: number; name: string; steps: Array<[name: string, conclusion: string, output: string]> };
    const setupJob = (output = 'curl: (28) Failed to connect to github.com port 443'): FakeJob => (
      { id: 11, name: 'test-shard (1/4)', steps: [['Install ripgrep', 'failure', output], ['setup failed: network', 'success', LINE]] });
    const collectorJob: FakeJob = { id: 12, name: 'build (22)', steps: [['The jobs it needs passed', 'failure', 'dist: failure']] };
    const redTest: FakeJob = { id: 13, name: 'test-shard (2/4)', steps: [['Test', 'failure', ' FAIL  tests/a.test.ts > a'], ['setup failed: network', 'skipped', '']] };
    const time = (index: number, second: number) => `2026-12-27T08:0${index}:0${second}`;

    /** A run of GitHub Actions: suite 5, run 900. */
    let run: { attempt: number; status: string; jobs: FakeJob[]; posts: number; post: () => void };

    beforeEach(() => {
      run = { attempt: 1, status: 'in_progress', jobs: [setupJob(), collectorJob], posts: 0, post: () => { run.attempt = 2; run.status = 'queued'; run.jobs = []; } };
      const answer = (args: string[]): string => {
        const path = args.at(-1)!;
        if (args[0] === 'run') return '[]';
        if (args.includes('POST')) { run.posts += 1; run.post(); return '{}'; }
        if (path.includes('/commits/main/')) return '[{"check_runs":[]}]';
        if (path.includes('/check-runs')) {
          return JSON.stringify([{ check_runs: run.jobs.map(({ id, name }) => ({ id, name, conclusion: 'failure', check_suite: { id: 5 }, app: { slug: 'github-actions' } })) }]);
        }
        if (path.endsWith('/actions/runs/900')) return JSON.stringify({ run_attempt: run.attempt, status: run.status });
        const [, id, logs] = /actions\/jobs\/(\d+)(\/logs)?$/.exec(path)!;
        const { steps } = run.jobs.find((job) => job.id === Number(id))!;
        return logs
          ? steps.map(([, , output], index) => `${time(index, 1)}.0000000Z ${output}`).join('\n')
          : JSON.stringify({ run_id: 900, run_attempt: run.attempt, steps: steps.map(([name, conclusion], index) => ({ name, conclusion, started_at: `${time(index, 0)}Z`, completed_at: `${time(index, 2)}Z` })) });
      };
      (execFile as unknown as ReturnType<typeof vi.fn>).mockImplementation((_file: string, args: string[], _opts: unknown, callback: (err: Error | null, stdout?: string) => void) => {
        try { callback(null, answer(args)); } catch (err) { callback(err as Error); }
      });
    });

    const readPrFacts = async () => facts({ checks: 'red', testChecks: run.jobs.length > 0 ? 'red' : 'pending' });
    const checkRun = (job: FakeJob = setupJob()) => relayCiFailureFeedback({ ...relayOpts, trigger: { name: job.name, conclusion: 'failure', jobId: job.id } }, { readPrFacts });
    const suiteEnd = () => {
      if (run.attempt === 1) run.status = 'completed';
      return relayCiFailureFeedback({ ...relayOpts, source: 'check_suite', finishedSuiteId: 5 }, { readPrFacts });
    };
    const expectSilence = () => {
      expect(mockMessageAgent).not.toHaveBeenCalled();
      expect(mockDeliverVerificationFeedback).not.toHaveBeenCalled();
      expect(mockWriteFeedbackFile).not.toHaveBeenCalled();
      expect(failedEntries()).toEqual([]);
      expect(runArtifacts()).toEqual([]);
    };

    it('says nothing at the check run, runs the jobs again when the suite ends, and counts no attempt', async () => {
      expect(await checkRun()).toEqual({ agentMessageSent: false, setup: 'held' });
      expect(run.posts).toBe(0);
      expect(await suiteEnd()).toEqual({ agentMessageSent: false, setup: 'rerun' });
      expect(run.posts).toBe(1);
      expectSilence();
    });

    it('asks once when the suite event comes twice, and stays silent for a late event of a job it ran again', async () => {
      await suiteEnd();
      await suiteEnd();
      await checkRun();
      expect(run.posts).toBe(1);
      expectSilence();
    });

    it('asks once when the answer of the request is lost', async () => {
      vi.useFakeTimers();
      run.post = () => { run.attempt = 2; run.status = 'queued'; throw new Error('socket hang up'); };
      const done = suiteEnd();
      await vi.runAllTimersAsync();
      expect(await done).toEqual({ agentMessageSent: false, setup: 'rerun' });
      expect(run.posts).toBe(1);
      expectSilence();
    });

    it('reports the second attempt once, not as a failure of the test gate', async () => {
      run.attempt = 2;
      const result = await checkRun();
      expect(result).toEqual({ agentMessageSent: true, feedbackPath: expect.any(String) });
      await suiteEnd();

      expect(run.posts).toBe(0);
      expect(mockMessageAgent).toHaveBeenCalledTimes(1);
      expect(mockMessageAgent.mock.calls[0]![1]).toBe(
        'SPECIALIST FEEDBACK: ci-monitor: the setup of test-shard (1/4) failed at the network for PAN-1801. No test ran.\n\n'
        + `MUST READ: ${result.feedbackPath}`);
      const body = mockWriteFeedbackFile.mock.calls[0]![0].markdownBody as string;
      expect(body).toContain('```\nsetup failed: network\n');
      expect(body).toContain('Your code is not at fault');
      expect(body).toContain('This was not the first attempt. Run them again with `gh run rerun 900 --failed --repo test-owner/test-repo`.');
      expect(body).not.toContain('Fix the failing checks');
      expect(body).not.toContain('is the verification test gate');
      expect(mockDeliverVerificationFeedback).not.toHaveBeenCalled();
      expect(failedEntries()).toEqual([]);
      expect(runArtifacts()).toEqual([]);
    });

    it('sends one message when more jobs of the run turn red after it', async () => {
      const [shard, collector] = run.jobs;
      const secondShard: FakeJob = { ...setupJob(), id: 14, name: 'test-shard (3/4)' };
      run.attempt = 2;
      run.jobs = [shard!];
      await checkRun();
      for (const job of [collector!, secondShard]) {
        run.jobs = [...run.jobs, job];
        expect(await checkRun(job)).toEqual({ agentMessageSent: false });
      }
      await suiteEnd();
      expect(mockMessageAgent).toHaveBeenCalledTimes(1);
      expect(mockWriteFeedbackFile).toHaveBeenCalledTimes(1);

      run.jobs = [...run.jobs, redTest];
      expect(await checkRun(redTest)).toMatchObject({ testGateFailed: true });
      expect(mockDeliverVerificationFeedback).toHaveBeenCalledTimes(1);
    });

    describe('after the rerun, with the aggregate job `test` beside its shard', () => {
      const aggregate: FakeJob = { id: 15, name: 'test', steps: [['The jobs it needs passed', 'failure', 'test-shard: failure']] };
      beforeEach(() => { run.jobs = [setupJob(), aggregate]; });

      it('stays silent for a late event of `test`', async () => {
        expect(await suiteEnd()).toEqual({ agentMessageSent: false, setup: 'rerun' });
        expect(await checkRun(aggregate)).toEqual({ agentMessageSent: false });
        expectSilence();
      });

      it('stays silent while GitHub still lists the red jobs of the first attempt', async () => {
        const listed = run.jobs;
        await suiteEnd();
        run.jobs = [listed[1]!];
        expect(await checkRun(aggregate)).toEqual({ agentMessageSent: false });
        expect(await relayCiFailureFeedback({ ...relayOpts, source: 'polling_reconciliation' }, { readPrFacts })).toEqual({ agentMessageSent: false });
        expectSilence();
      });

      it('still reports a real failure of the second attempt', async () => {
        await suiteEnd();
        run.jobs = [redTest];
        expect(await checkRun(redTest)).toMatchObject({ testGateFailed: true, cycleCount: 1 });
        expect(mockDeliverVerificationFeedback).toHaveBeenCalledTimes(1);
      });
    });

    it('reports a rerun that GitHub refused three times, with the reason', async () => {
      vi.useFakeTimers();
      run.post = () => { throw new Error('HTTP 403: Resource not accessible'); };
      const done = suiteEnd();
      await vi.runAllTimersAsync();
      expect(await done).toMatchObject({ agentMessageSent: true });
      expect(run.posts).toBe(3);
      expect(mockWriteFeedbackFile.mock.calls[0]![0].markdownBody).toContain('Overdeck could not run them again: HTTP 403: Resource not accessible.');
      expect(failedEntries()).toEqual([]);
    });

    it('reports nothing about a second attempt to an issue without a work agent', async () => {
      run.attempt = 2;
      mockGetAgentStateSync.mockReturnValue(null);
      expect(await checkRun()).toEqual({ agentMessageSent: false });
      expect(mockWriteFeedbackFile).not.toHaveBeenCalled();
    });

    it('reports a red test beside a setup failure as today, and runs nothing again', async () => {
      run.jobs = [setupJob(), redTest];
      expect(await suiteEnd()).toMatchObject({ testGateFailed: true, cycleCount: 1 });
      expect(run.posts).toBe(0);
      expect(mockDeliverVerificationFeedback).toHaveBeenCalledTimes(1);
      expect(failedEntries()).toHaveLength(1);
      const body = mockWriteFeedbackFile.mock.calls[0]![0].markdownBody as string;
      expect(body).toContain('### test-shard (1/4)\n\nJob log: `gh api repos/test-owner/test-repo/actions/jobs/11/logs`  \n```\nsetup failed: network\n');
      expect(body).toContain('FAIL  tests/a.test.ts > a');
      expect(body).toContain('Fix the failing checks');
    });

    it('reports a checkout of a missing ref as today, although the step ran', async () => {
      run.jobs = [setupJob("fatal: couldn't find remote ref refs/heads/x")];
      expect(await suiteEnd()).toMatchObject({ testGateFailed: true, cycleCount: 1 });
      expect(run.posts).toBe(0);
      expect(mockWriteFeedbackFile.mock.calls[0]![0].markdownBody).toContain('Fix the failing checks');
    });
  });
});

describe('PAN-4534: failures come from the head\'s check runs, with the failing test named', () => {
  const HEAD = 'abc123def456';
  const SHARD_URL = 'https://github.com/test-owner/test-repo/actions/runs/900/job/456';
  const VITEST_LOG = [
    '2026-10-04T04:14:40.1000000Z ##[group]Run npm test',
    '2026-10-04T04:14:41.2000000Z  RUN  v4.1.11 /home/runner/work',
    '2026-10-04T04:14:46.3000000Z  FAIL  tests/unit/lib/access-tokens.test.ts > refreshAccessTokens > keeps the newest token',
    '2026-10-04T04:14:46.3100000Z AssertionError: expected 2 to be 1',
    '2026-10-04T04:14:46.3200000Z  ❯ tests/unit/lib/access-tokens.test.ts:55:21',
    '2026-10-04T04:14:46.4000000Z  Test Files  1 failed | 311 passed (312)',
    '2026-10-04T04:14:46.5000000Z ##[error]Process completed with exit code 1.',
  ].join('\n');

  type Call = (args: string[]) => { stdout?: string; error?: Error } | undefined;

  /** gh responses: the workflow run is still in progress, so `gh run list` finds nothing. */
  function mockGh(checkRuns: unknown[], jobLog: Call, mainFailing: string[] = []) {
    (execFile as unknown as ReturnType<typeof vi.fn>).mockImplementation((file: string, args: string[], _opts: unknown, callback: (err: Error | null, stdout?: string, stderr?: string) => void) => {
      const joined = args.join(' ');
      if (file === 'gh' && joined.startsWith('run list')) return callback(null, '[]', '');
      if (file === 'gh' && joined.startsWith('api --paginate --slurp repos/test-owner/test-repo/commits/main/check-runs')) {
        return callback(null, JSON.stringify([{ check_runs: mainFailing.map((name) => ({ name, conclusion: 'failure' })) }]), '');
      }
      if (file === 'gh' && joined === `api --paginate --slurp repos/test-owner/test-repo/commits/${HEAD}/check-runs?per_page=100`) {
        return callback(null, JSON.stringify([{ check_runs: checkRuns }]), '');
      }
      if (file === 'gh' && /^api repos\/test-owner\/test-repo\/actions\/jobs\/\d+\/logs$/.test(joined)) {
        const answer = jobLog(args);
        if (answer?.error) return callback(answer.error, '', '');
        return callback(null, answer?.stdout ?? '', '');
      }
      return callback(new Error(`Unexpected execFile call: ${file} ${joined}`), '', '');
    });
  }

  const shard = (name: string, id: number) => ({ id, name, conclusion: 'failure', details_url: `https://github.com/test-owner/test-repo/actions/runs/900/job/${id}`, app: { slug: 'github-actions' } });

  async function relay(trigger?: { name: string; conclusion: string; url?: string; jobId?: number }) {
    await relayCiFailureFeedback({
      issueId: 'PAN-1801',
      repo: 'test-owner/test-repo',
      prNumber: 42,
      headSha: HEAD,
      headRef: 'feature/pan-1801',
      source: 'check_run:test-shard (4/4)',
      ...(trigger ? { trigger } : {}),
    });
    return mockWriteFeedbackFile.mock.calls[0]?.[0]?.markdownBody as string | undefined;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('names the failing test file and title from the shard\'s job log while the workflow run is in progress', async () => {
    mockGh([shard('test-shard (4/4)', 456), { id: 457, name: 'lint', conclusion: 'success', app: { slug: 'github-actions' } }], () => ({ stdout: VITEST_LOG }));

    const body = await relay();

    expect(body).toContain('### test-shard (4/4)');
    expect(body).toContain('FAIL  tests/unit/lib/access-tokens.test.ts > refreshAccessTokens > keeps the newest token');
    expect(body).toContain('❯ tests/unit/lib/access-tokens.test.ts:55:21');
    expect(body).toContain('Test Files  1 failed | 311 passed (312)');
    expect(body).toContain(`Check: ${SHARD_URL}`);
    expect(body).not.toContain('##[group]Run npm test');
    expect(body).not.toContain('no failing workflow runs were found');
  });

  it('reports the shard\'s failure, not the aggregate test job\'s echo', async () => {
    mockGh([shard('test', 450), shard('test-shard (4/4)', 456)], ([, path]) => (path!.includes('/450/')
      ? { stdout: 'test-shard: failure\n##[error]Process completed with exit code 1.' }
      : { stdout: VITEST_LOG }));

    const body = await relay();

    expect(body).toContain('## Failing checks (1)');
    expect(body).toContain('### test-shard (4/4)');
    expect(body).not.toContain('test-shard: failure');
  });

  it('retries a job log that is not published yet, and includes it once it is', async () => {
    vi.useFakeTimers();
    let reads = 0;
    mockGh([shard('test-shard (4/4)', 456)], () => (++reads === 1 ? { error: new Error('HTTP 404: Not Found') } : { stdout: VITEST_LOG }));

    const pending = relay();
    await vi.advanceTimersByTimeAsync(5_000);
    const body = await pending;

    expect(reads).toBe(2);
    expect(body).toContain('FAIL  tests/unit/lib/access-tokens.test.ts');
  });

  it('marks a shard that also fails on main as inherited', async () => {
    mockGh([shard('test-shard (4/4)', 456)], () => ({ stdout: VITEST_LOG }), ['test-shard (4/4)']);

    const body = await relay();

    expect(body).toContain('### test-shard (4/4) [INHERITED FROM MAIN');
  });

  it('reads a failing check run past the first page of check runs', async () => {
    const page1 = Array.from({ length: 100 }, (_, index) => ({ id: 1000 + index, name: `lint-${index}`, conclusion: 'success', app: { slug: 'github-actions' } }));
    mockGh([...page1, shard('test-shard (4/4)', 456)], () => ({ stdout: VITEST_LOG }));

    const body = await relay();

    expect(body).toContain('### test-shard (4/4)');
    expect(body).toContain('FAIL  tests/unit/lib/access-tokens.test.ts');
  });

  it('names and links the triggering check when the check runs cannot be read and no workflow run has failed yet', async () => {
    (execFile as unknown as ReturnType<typeof vi.fn>).mockImplementation((file: string, args: string[], _opts: unknown, callback: (err: Error | null, stdout?: string, stderr?: string) => void) => {
      if (file === 'gh' && args.join(' ').startsWith('run list')) return callback(null, '[]', '');
      return callback(new Error('HTTP 502: Bad Gateway'), '', '');
    });

    const body = await relay({ name: 'test-shard (4/4)', conclusion: 'failure', url: SHARD_URL, jobId: 456 });

    expect(body).toContain('### test-shard (4/4)');
    expect(body).toContain(`Check: ${SHARD_URL}`);
    expect(body).toContain('Job log: `gh api repos/test-owner/test-repo/actions/jobs/456/logs`');
    expect(body).not.toContain('no failing workflow runs were found');
  });

  it('writes nothing for a cancelled triggering check when no check run or workflow run has failed', async () => {
    // A push cancels the previous commit's in-progress jobs, and GitHub reports
    // those cancelled check runs with the PR's new head.
    mockGh([{ id: 456, name: 'test-shard (4/4)', conclusion: 'cancelled', details_url: SHARD_URL, app: { slug: 'github-actions' } }], () => undefined);

    const body = await relay({ name: 'test-shard (4/4)', conclusion: 'cancelled', url: SHARD_URL, jobId: 456 });

    expect(body).toBeUndefined();
    expect(mockWriteFeedbackFile).not.toHaveBeenCalled();
    expect(mockMessageAgent).not.toHaveBeenCalled();
  });

  it('reports a timed-out shard with its job-log excerpt', async () => {
    mockGh([{ ...shard('test-shard (3/4)', 455), conclusion: 'timed_out' }], () => ({ stdout: VITEST_LOG }));

    const body = await relay();

    expect(body).toContain('### test-shard (3/4)');
    expect(body).toContain('FAIL  tests/unit/lib/access-tokens.test.ts');
  });

  it('delivers a check that fails later on the same head, naming only it (PAN-4625)', async () => {
    const lint = { id: 457, name: 'lint', conclusion: 'failure', details_url: 'https://github.com/test-owner/test-repo/actions/runs/900/job/457', app: { slug: 'github-actions' } };
    mockGh([lint], () => ({ stdout: 'eslint: 1 error' }));
    await relay({ name: 'lint', conclusion: 'failure', jobId: 457 });

    mockGh([lint, shard('test-shard (4/4)', 456)], ([, path]) => ({ stdout: path!.includes('/456/') ? VITEST_LOG : 'eslint: 1 error' }));
    await relay({ name: 'test-shard (4/4)', conclusion: 'failure', url: SHARD_URL, jobId: 456 });

    expect(mockWriteFeedbackFile).toHaveBeenCalledTimes(2);
    expect(mockMessageAgent).toHaveBeenCalledTimes(2);
    const body = mockWriteFeedbackFile.mock.calls[1]![0].markdownBody as string;
    expect(body).toContain('## Failing checks (1)');
    expect(body).toContain('### test-shard (4/4)');
    expect(body).toContain('FAIL  tests/unit/lib/access-tokens.test.ts > refreshAccessTokens > keeps the newest token');
    expect(body).not.toContain('### lint');
    expect(body).toContain('Still failing from that earlier feedback: lint.');
  });

  it('sends no duplicate feedback for a repeated event on an already-delivered check (PAN-4625)', async () => {
    mockGh([shard('test-shard (4/4)', 456)], () => ({ stdout: VITEST_LOG }));
    await relay({ name: 'test-shard (4/4)', conclusion: 'failure', url: SHARD_URL, jobId: 456 });
    // The aggregate `test` check echoes the shard; the collector drops it, so
    // it is never in the delivered set, and the trigger fallback must not
    // turn it into a new failure.
    await relay({ name: 'test', conclusion: 'failure' });
    const callsBeforeRepeat = (execFile as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    await relay({ name: 'test-shard (4/4)', conclusion: 'failure', url: SHARD_URL, jobId: 456 });

    expect(mockWriteFeedbackFile).toHaveBeenCalledTimes(1);
    expect(mockMessageAgent).toHaveBeenCalledTimes(1);
    // The repeat of a delivered trigger reads nothing from GitHub.
    expect((execFile as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBeforeRepeat);
  });

  it('lists the failing check names and URLs when no job log ever appears', async () => {
    vi.useFakeTimers();
    let reads = 0;
    mockGh([shard('test-shard (2/4)', 452), shard('test-shard (4/4)', 456)], () => {
      reads++;
      return { error: new Error('HTTP 404: Not Found') };
    });

    const pending = relay();
    await vi.advanceTimersByTimeAsync(2 * 125_000);
    const body = await pending;

    expect(reads).toBe(12);
    expect(body).toContain('### test-shard (2/4)');
    expect(body).toContain('Check: https://github.com/test-owner/test-repo/actions/runs/900/job/452');
    expect(body).toContain(`Check: ${SHARD_URL}`);
    expect(body).toContain('*(No log excerpt available.)*');
  });
  describe('PAN-4592: a failing Semgrep check gets fix and suppression instructions', () => {
    const SEMGREP_LOG = [
      '2026-11-16T10:00:00.0000000Z │ 1 Code Finding │',
      '2026-11-16T10:00:00.0000000Z     new.py',
      '2026-11-16T10:00:00.0000000Z    ❯❯❱ no-eval',
      '2026-11-16T10:00:00.0000000Z             1┆ eval("2")',
      '2026-11-16T10:00:00.0000000Z Ran 1 rule on 1 file: 1 finding.',
    ].join('\n');
    const section = (body: string, name: string) => {
      const start = body.indexOf(`### ${name}\n`);
      const next = body.slice(start + 1).search(/\n##+ /);
      return next < 0 ? body.slice(start) : body.slice(start, start + 1 + next);
    };

    it('adds the guidance to the semgrep section only', async () => {
      mockGh([shard('semgrep', 470), shard('lint', 471)], ([, path]) => ({ stdout: path!.includes('/470/') ? SEMGREP_LOG : 'eslint: 1 error' }));

      const body = (await relay())!;

      const semgrep = section(body, 'semgrep');
      expect(semgrep).toContain('│ 1 Code Finding │');
      expect(semgrep).toContain('Ran 1 rule on 1 file: 1 finding.');
      expect(semgrep).toContain('`nosemgrep: <rule-id> -- <reason>`');
      expect(section(body, 'lint')).toContain('eslint: 1 error');
      expect(section(body, 'lint')).not.toContain('nosemgrep');
    });

    it('adds the guidance to a Semgrep OSS check', async () => {
      mockGh([shard('Semgrep OSS', 472)], () => ({ stdout: SEMGREP_LOG }));

      const body = (await relay())!;

      expect(section(body, 'Semgrep OSS')).toContain('This is the Semgrep check from `.github/workflows/semgrep.yml`.');
      expect(section(body, 'Semgrep OSS')).toContain('nosemgrep: <rule-id> -- <reason>');
      expect(section(body, 'Semgrep OSS')).toContain('the scan itself failed rather than finding anything');
    });
  });
});
