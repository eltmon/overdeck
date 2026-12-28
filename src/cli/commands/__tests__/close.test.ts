import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';

const mocks = vi.hoisted(() => {
  // Hoisted requires inline import — synchronously resolved at top.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Effect: EffectHoisted } = require('effect') as typeof import('effect');
  return {
    // PAN-1249: closeOut returns Effect<WorkflowResult>, not Promise.
    closeOut: vi.fn(() => EffectHoisted.succeed({ success: true, steps: [] })),
    execFile: vi.fn(),
    resolveProjectFromIssue: vi.fn(() => ({ projectKey: 'overdeck', projectPath: '/repo' })),
    resolveProjectFromIssueSync: vi.fn(() => ({ projectKey: 'overdeck', projectPath: '/repo' })),
    createInterface: vi.fn(),
    existsSync: vi.fn(() => true),
    readFileSync: vi.fn(() => 'GITHUB_REPOS=eltmon/overdeck:PAN\n'),
    appendOnce: vi.fn().mockResolvedValue('appended'),
    getDashboardApiUrl: vi.fn(() => 'http://dashboard.test'),
    closeOutWarnings: vi.fn(async (): Promise<string[]> => []),
    holdsInOneQuestion: vi.fn(async (): Promise<{ facts?: object; deps: object }> => ({ deps: {} })),
  };
});

vi.mock('child_process', async (importActual) => ({
  ...(await importActual<typeof import('child_process')>()),
  execFile: mocks.execFile,
}));

vi.mock('fs', async (importActual) => ({
  ...(await importActual<typeof import('fs')>()),
  existsSync: mocks.existsSync,
  readFileSync: mocks.readFileSync,
}));

vi.mock('readline', () => ({
  createInterface: mocks.createInterface,
}));

vi.mock('../../../lib/lifecycle/index.js', () => ({
  closeOut: mocks.closeOut,
}));

vi.mock('../../../lib/lifecycle/close-out-warnings.js', () => ({
  holdsInOneQuestion: mocks.holdsInOneQuestion,
  closeOutWarnings: mocks.closeOutWarnings,
}));

vi.mock('../../../lib/projects.js', async (importActual) => ({
  ...(await importActual<typeof import('../../../lib/projects.js')>()),
  resolveProjectFromIssue: mocks.resolveProjectFromIssue,
  resolveProjectFromIssueSync: mocks.resolveProjectFromIssue,
}));

vi.mock('../../../lib/issue-home.js', () => ({ requireIssueHome: () => null, requireIssueProjectPath: () => '/repo' }));

vi.mock('../../../lib/cloister/deacon-event-client.js', () => ({
  createDeaconEventClient: vi.fn(() => ({ appendOnce: mocks.appendOnce })),
}));

vi.mock('../../../lib/config.js', async (importActual) => ({
  ...(await importActual<typeof import('../../../lib/config.js')>()),
  getDashboardApiUrl: mocks.getDashboardApiUrl,
}));

import { currentGitHubEvent } from '../../../lib/github-quota/event.js';
import { closeOutCommand } from '../close.js';

function installIssueState(labels: string[], state = 'OPEN') {
  mocks.execFile.mockImplementation((_file: string, _args: string[], _opts: unknown, cb?: (err: Error | null, result?: { stdout: string; stderr: string }) => void) => {
    cb!(null, { stdout: JSON.stringify({ state, labels: labels.map(name => ({ name })) }), stderr: '' });
  });
}

function answerConfirmation(answer: string) {
  mocks.createInterface.mockReturnValue({
    question: vi.fn((_prompt: string, cb: (answer: string) => void) => cb(answer)),
    close: vi.fn(),
  });
}

describe('closeOutCommand', () => {
  const originalIsTTY = process.stdin.isTTY;

  beforeEach(() => {
    vi.clearAllMocks();
    process.stdin.isTTY = true;
    vi.stubEnv('OVERDECK_AGENT_ID', '');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // closeOutCommand reaches the async exit door on success (PAN-1621). Stub
    // the final native exit so the promise rejection remains observable in Vitest.
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit unexpectedly called with "${code}"`);
    }) as never);
    installIssueState([]);
    answerConfirmation('yes');
  });

  afterEach(() => {
    process.stdin.isTTY = originalIsTTY;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('warns and asks for confirmation when the issue is not verifying-on-main', async () => {
    await expect(closeOutCommand('PAN-1190', {})).rejects.toThrow('process.exit unexpectedly called with "0"');

    const output = vi.mocked(console.log).mock.calls.map(call => String(call[0])).join('\n');
    expect(output).toContain("Issue should normally be in 'verifying-on-main' before close-out.");
    expect(output).toContain("Warning: current canonical state is 'todo', not 'verifying_on_main'.");
    expect(mocks.createInterface).toHaveBeenCalledOnce();
    expect(mocks.closeOut).toHaveBeenCalledWith({
      issueId: 'PAN-1190',
      projectPath: '/repo',
      github: { owner: 'eltmon', repo: 'overdeck', number: 1190 },
    }, { dodAcceptedRows: [], dodAcceptedBy: expect.any(String) });
  });

  it('reads the holds of the warnings and the close-out from one question (PAN-7522)', async () => {
    const facts = { readAt: 1 };
    const deps = { readHolds: async () => [] };
    mocks.holdsInOneQuestion.mockResolvedValueOnce({ facts, deps });
    await expect(closeOutCommand('PAN-1190', { force: true })).rejects.toThrow('process.exit unexpectedly called with "0"');
    expect(mocks.closeOutWarnings).toHaveBeenCalledWith(expect.objectContaining({ issueId: 'PAN-1190' }), false, deps);
    expect(mocks.closeOut).toHaveBeenCalledWith(expect.objectContaining({ issueId: 'PAN-1190' }), expect.objectContaining({ facts }));
  });

  it('asks nothing in advance for a residue close-out (PAN-7522)', async () => {
    mocks.holdsInOneQuestion.mockClear();
    await closeOutCommand('PAN-1190', { force: true, residue: 'old' } as never).catch(() => {});
    expect(mocks.holdsInOneQuestion).not.toHaveBeenCalled();
  });

  it('opens the event of the close-out (PAN-7501)', async () => {
    const subjects: string[] = [];
    const note = () => { const event = currentGitHubEvent(); subjects.push(`${event?.kind} ${event?.subject}`); };
    const closed = mocks.closeOut();
    mocks.closeOut.mockImplementation(() => { note(); return closed; });
    mocks.holdsInOneQuestion.mockImplementationOnce(async () => { note(); return { deps: {} }; });
    await expect(closeOutCommand('pan-1190', { force: true })).rejects.toThrow('process.exit unexpectedly called with "0"');
    expect(subjects).toEqual(['close-out PAN-1190', 'close-out PAN-1190']);
  });

  it('resolves a custom-prefix GitHub project for the tracker close (PAN-2628)', async () => {
    mocks.readFileSync.mockReturnValue('GITHUB_REPOS=eltmon/overdeck:PAN,drewmama/puzzdom:PUZ\n');

    await expect(closeOutCommand('PUZ-1', { force: true })).rejects.toThrow('process.exit unexpectedly called with "0"');

    expect(mocks.closeOut).toHaveBeenCalledWith({
      issueId: 'PUZ-1',
      projectPath: '/repo',
      github: { owner: 'drewmama', repo: 'puzzdom', number: 1 },
    }, { dodAcceptedRows: [], dodAcceptedBy: expect.any(String) });
  });

  it('refuses clearly instead of prompting when stdin is not a TTY (PAN-2628)', async () => {
    process.stdin.isTTY = false;

    await expect(closeOutCommand('PAN-1190', {})).rejects.toThrow('process.exit unexpectedly called with "1"');

    expect(mocks.createInterface).not.toHaveBeenCalled();
    expect(mocks.closeOut).not.toHaveBeenCalled();
    const errors = vi.mocked(console.error).mock.calls.map((c) => String(c[0])).join('\n');
    expect(errors).toContain('pass --force');
  });

  it('skips the confirmation prompt when --force is used', async () => {
    await expect(closeOutCommand('PAN-1190', { force: true })).rejects.toThrow('process.exit unexpectedly called with "0"');

    expect(mocks.createInterface).not.toHaveBeenCalled();
    expect(mocks.closeOut).toHaveBeenCalledOnce();
  });

  it('warns about unfinished work before it asks, and with --force too (PAN-7259)', async () => {
    mocks.closeOutWarnings.mockResolvedValue(['no merged pull request closes PAN-1190: #7227 merged without closing it']);
    answerConfirmation('no');
    await closeOutCommand('PAN-1190', {});
    expect(mocks.closeOut).not.toHaveBeenCalled();
    await expect(closeOutCommand('PAN-1190', { force: true })).rejects.toThrow('process.exit unexpectedly called with "0"');

    const errors = vi.mocked(console.error).mock.calls.map((call) => String(call[0]));
    expect(errors.filter((line) => line.includes('Warning: no merged pull request closes PAN-1190'))).toHaveLength(2);
    expect(mocks.closeOut).toHaveBeenCalledOnce();
    mocks.closeOutWarnings.mockResolvedValue([]);
  });

  it('publishes a settled cross-process status event after successful close-out', async () => {
    await expect(closeOutCommand('PAN-1190', { force: true })).rejects.toThrow('process.exit unexpectedly called with "0"');

    expect(mocks.getDashboardApiUrl).toHaveBeenCalledOnce();
    expect(mocks.appendOnce).toHaveBeenCalledWith({
      type: 'issue.statusChanged',
      timestamp: expect.any(String),
      payload: {
        issueId: 'PAN-1190',
        status: 'Done',
        state: 'done',
        canonicalStatus: 'done',
        labels: ['closed-out'],
      },
    }, expect.stringMatching(/^close-out-membership-refresh:PAN-1190:/));
  });

  it('maps per-row accept options into closeOut and renders accepted attribution', async () => {
    mocks.closeOut.mockReturnValueOnce(Effect.succeed({
      workflow: 'close-out', issueId: 'PAN-1190', success: true, duration: 1, steps: [],
      dodGate: {
        passed: true, misses: ['deploy'], accepted: ['deploy'],
        rows: [{
          id: 'deploy', num: 7, title: 'Deployed', expected: 'live build includes merge',
          observed: 'server is stale', status: 'miss',
          acceptedBy: { flag: '--accept-deploy', by: 'conv-operator', at: '2026-07-15T13:00:00Z' },
        }],
      },
    }));
    vi.stubEnv('OVERDECK_AGENT_ID', 'conv-operator');

    await expect(closeOutCommand('PAN-1190', { force: true, acceptDeploy: true })).rejects.toThrow('process.exit unexpectedly called with "0"');

    expect(mocks.closeOut).toHaveBeenCalledWith(expect.anything(), {
      dodAcceptedRows: ['deploy'],
      dodAcceptedBy: 'conv-operator',
    });
    const output = vi.mocked(console.log).mock.calls.map(call => String(call[0])).join('\n');
    expect(output).toContain('Definition-of-Done gate');
    expect(output).toContain('MISS-ACCEPTED (conv-operator)');
  });

  it('prints blocking gate rows and --force does not bypass them', async () => {
    mocks.closeOut.mockReturnValueOnce(Effect.succeed({
      workflow: 'close-out', issueId: 'PAN-1190', success: false, duration: 1,
      steps: [{ step: 'close-out:dod-gate', success: false, skipped: false, error: 'blocked' }],
      dodGate: {
        passed: false, misses: ['deploy'], accepted: [],
        rows: [{ id: 'deploy', num: 7, title: 'Deployed', expected: 'live build includes merge', observed: 'server is stale', status: 'miss' }],
      },
    }));

    await expect(closeOutCommand('PAN-1190', { force: true })).rejects.toThrow('process.exit unexpectedly called with "1"');

    const output = vi.mocked(console.log).mock.calls.map(call => String(call[0])).join('\n');
    expect(output).toContain('server is stale');
    expect(output).toContain('--accept-deploy');
    expect(mocks.appendOnce).not.toHaveBeenCalled();
  });

  it('includes the gate in JSON output', async () => {
    mocks.closeOut.mockReturnValueOnce(Effect.succeed({
      workflow: 'close-out', issueId: 'PAN-1190', success: false, duration: 1, steps: [],
      dodGate: { passed: false, misses: ['deploy'], accepted: [], rows: [] },
    }));

    await closeOutCommand('PAN-1190', { force: true, json: true });

    const output = vi.mocked(console.log).mock.calls.map(call => String(call[0])).join('\n');
    expect(output).toContain('"dodGate"');
    expect(output).toContain('"deploy"');
  });

  it('allows the flywheel orchestrator to close out', async () => {
    vi.stubEnv('OVERDECK_AGENT_ID', 'flywheel-orchestrator');
    await expect(closeOutCommand('PAN-1190', { force: true })).rejects.toThrow('process.exit unexpectedly called with "0"');

    // Not barred by the caller guard, and the close-out actually runs.
    expect(process.exit).not.toHaveBeenCalledWith(1);
    expect(mocks.closeOut).toHaveBeenCalledOnce();
  });

  it('bars the flywheel orchestrator from self-issuing Definition-of-Done overrides', async () => {
    vi.stubEnv('OVERDECK_AGENT_ID', 'flywheel-orchestrator');
    await expect(closeOutCommand('PAN-1190', {
      force: true,
      acceptReview: true,
      acceptTests: true,
      acceptVerification: true,
    })).rejects.toThrow('process.exit unexpectedly called with "1"');

    expect(mocks.closeOut).not.toHaveBeenCalled();
    const errors = vi.mocked(console.error).mock.calls.map((c) => String(c[0])).join('\n');
    expect(errors).toContain('flywheel orchestrator cannot accept');
  });

  it('allows an operator conversation (conv-*) to close out', async () => {
    vi.stubEnv('OVERDECK_AGENT_ID', 'conv-20260608-1234');
    await expect(closeOutCommand('PAN-1190', { force: true })).rejects.toThrow('process.exit unexpectedly called with "0"');

    expect(process.exit).not.toHaveBeenCalledWith(1);
    expect(mocks.closeOut).toHaveBeenCalledOnce();
  });

  it('bars other autonomous agents (agent-*/planning-*/strike-*) from closing out', async () => {
    vi.stubEnv('OVERDECK_AGENT_ID', 'agent-pan-123');
    await expect(closeOutCommand('PAN-1190', { force: true })).rejects.toThrow('process.exit unexpectedly called with "1"');

    expect(process.exit).toHaveBeenCalledWith(1);
    const errors = vi.mocked(console.error).mock.calls.map((c) => String(c[0])).join('\n');
    expect(errors).toContain('not permitted');
  });
});
