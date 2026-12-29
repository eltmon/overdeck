import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { AcceptanceReceipt } from '../../../lib/cloister/factory-receipts.js';

const mocks = vi.hoisted(() => ({
  runAcceptanceEvaluations: vi.fn(),
  resolveAcceptanceConfig: vi.fn(() => ({ enabled: true, timeoutMs: 300_000 })),
  listReceipts: vi.fn(),
  replayEvaluation: vi.fn(),
  workspacePathForIssue: vi.fn(),
  resolveProjectFromIssueSync: vi.fn(() => ({ projectKey: 'proj', projectName: 'proj', projectPath: '/p' })),
  getProjectSync: vi.fn(() => null),
  previewFollowUp: vi.fn(),
  sendFollowUp: vi.fn(),
  answerFollowUp: vi.fn(),
  getAgentState: vi.fn((): { issueId: string; role: string } | null => null),
}));

vi.mock('../../../lib/cloister/factory-verification.js', () => ({
  runAcceptanceEvaluations: mocks.runAcceptanceEvaluations,
  resolveAcceptanceConfig: mocks.resolveAcceptanceConfig,
}));
vi.mock('../../../lib/cloister/factory-receipts.js', () => ({ listReceipts: mocks.listReceipts }));
vi.mock('../../../lib/cloister/factory-runner.js', () => ({ replayEvaluation: mocks.replayEvaluation }));
vi.mock('../../../lib/cloister/acceptance-follow-up.js', () => ({
  previewFollowUp: mocks.previewFollowUp,
  sendFollowUp: mocks.sendFollowUp,
  answerFollowUp: mocks.answerFollowUp,
}));
vi.mock('../../../lib/agents/agent-state-read.js', () => ({ getAgentState: mocks.getAgentState }));
vi.mock('../../../lib/workspace/stack-idle-config.js', () => ({ workspacePathForIssue: mocks.workspacePathForIssue }));
vi.mock('../../../lib/projects.js', () => ({
  resolveProjectFromIssueSync: mocks.resolveProjectFromIssueSync,
  getProjectSync: mocks.getProjectSync,
}));

import { acceptanceAnswerCommand, acceptanceFollowUpCommand, acceptanceListCommand, acceptanceReplayCommand, acceptanceRunCommand } from '../acceptance-actions.js';
import { registerAcceptanceCommands } from '../acceptance.js';

const EVAL_OLD = '11111111-1111-4111-8111-111111111111';
const EVAL_NEW = '22222222-2222-4222-8222-222222222222';

function receipt(overrides: Partial<AcceptanceReceipt>): AcceptanceReceipt {
  return {
    version: 1,
    evaluationId: EVAL_OLD,
    projectKey: 'proj',
    issueId: 'PAN-1',
    criterion: { itemId: 'intake', subItemId: 'intake.ac1' },
    scenarioId: 'dedupe',
    scenarioDigest: 'sha256:x',
    environment: 'local',
    scenario: null,
    commit: 'abcdef0123456789abcdef0123456789abcdef01',
    repoKey: 'proj',
    baseCommit: null,
    outcome: 'pass',
    observations: [],
    fixtures: null,
    evaluator: { kind: 'process', interpreter: 'node', runnerPath: null, runnerBlob: null, timeoutMs: 1, exitCode: 0, durationMs: 1 },
    startedAt: '2026-12-01T00:00:00.000Z',
    finishedAt: '2026-12-01T00:00:01.000Z',
    evidence: { uri: `overdeck-evidence://proj/PAN-1/${EVAL_OLD}`, files: [], dropped: [] },
    ...overrides,
  };
}

let workspace: string;
type ConsoleSpy = MockInstance<(...args: unknown[]) => void>;
let log: ConsoleSpy;
let error: ConsoleSpy;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'acceptance-cli-'));
  mocks.workspacePathForIssue.mockReturnValue(workspace);
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  process.exitCode = undefined;
});

afterEach(async () => {
  log.mockRestore();
  error.mockRestore();
  process.exitCode = undefined;
  vi.clearAllMocks();
  await rm(workspace, { recursive: true, force: true });
});

const printed = (spy: ConsoleSpy) => spy.mock.calls.map((call) => String(call[0]));

describe('registerAcceptanceCommands', () => {
  it('registers its subcommands under acceptance', () => {
    const program = new Command();
    registerAcceptanceCommands(program);
    const acceptance = program.commands.find((c) => c.name() === 'acceptance');
    expect(acceptance?.commands.map((c) => c.name())).toEqual(['run', 'list', 'replay', 'follow-up', 'answer']);
  });
});

describe('pan acceptance run', () => {
  it('prints the opt-in hint and exits 1 when the project has acceptance off', async () => {
    mocks.runAcceptanceEvaluations.mockResolvedValue({ status: 'disabled' });
    await acceptanceRunCommand('pan-1');

    expect(mocks.runAcceptanceEvaluations).toHaveBeenCalledWith(
      { issueId: 'PAN-1', workspacePath: workspace, isRemote: false, logPrefix: 'acceptance-cli' },
      { log: expect.any(Function) },
    );
    expect(printed(error)).toEqual([
      'Acceptance checks are off for this project. Set verification.acceptance.enabled: true in projects.yaml.',
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('prints the opt-in hint before looking for a workspace when acceptance is off', async () => {
    mocks.resolveAcceptanceConfig.mockReturnValueOnce({ enabled: false, timeoutMs: 300_000 });
    mocks.workspacePathForIssue.mockReturnValue(null);
    await acceptanceRunCommand('PAN-1');

    expect(printed(error)).toEqual([
      'Acceptance checks are off for this project. Set verification.acceptance.enabled: true in projects.yaml.',
    ]);
    expect(process.exitCode).toBe(1);
    expect(mocks.workspacePathForIssue).not.toHaveBeenCalled();
    expect(mocks.runAcceptanceEvaluations).not.toHaveBeenCalled();
  });

  it('prints one line per result and exits 0', async () => {
    mocks.runAcceptanceEvaluations.mockResolvedValue({
      status: 'evaluated',
      commit: 'f'.repeat(40),
      results: [
        { criterion: { itemId: 'intake', subItemId: 'intake.ac1' }, outcome: 'pass', evaluationId: EVAL_OLD },
        { criterion: { itemId: 'intake', subItemId: 'intake.ac2' }, outcome: 'fail', reason: 'assertion-failed', evaluationId: EVAL_NEW },
        { criterion: { itemId: 'ui', subItemId: 'ui.ac1' }, outcome: 'refused', reason: 'in-flight' },
      ],
    });
    await acceptanceRunCommand('PAN-1');

    const [, deps] = mocks.runAcceptanceEvaluations.mock.calls[0] as [unknown, { log: (line: string) => void }];
    deps.log('[acceptance-cli] acceptance intake/intake.ac1 pass (-) x');
    expect(printed(log)).toEqual([
      `intake/intake.ac1  pass  -  ${EVAL_OLD}`,
      `intake/intake.ac2  fail  assertion-failed  ${EVAL_NEW}`,
      'ui/ui.ac1  refused  in-flight  -',
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it('explains a plan without scenario references and exits 0', async () => {
    mocks.runAcceptanceEvaluations.mockResolvedValue({ status: 'no-scenarios' });
    await acceptanceRunCommand('PAN-1');
    expect(printed(log)[0]).toContain('references a protected scenario');
    expect(process.exitCode).toBeUndefined();
  });

  it('exits 1 without a workspace', async () => {
    mocks.workspacePathForIssue.mockReturnValue(null);
    await acceptanceRunCommand('PAN-9');
    expect(printed(error)).toEqual(['No workspace for PAN-9']);
    expect(process.exitCode).toBe(1);
    expect(mocks.runAcceptanceEvaluations).not.toHaveBeenCalled();
  });
});

describe('pan acceptance list', () => {
  it('prints receipts newest first with the commit cut to 8 characters', async () => {
    mocks.listReceipts.mockResolvedValue([
      receipt({
        evaluationId: EVAL_NEW,
        outcome: 'fail',
        reason: 'assertion-failed',
        finishedAt: '2026-12-02T00:00:00.000Z',
        replayOf: EVAL_OLD,
      }),
      receipt({}),
    ]);
    await acceptanceListCommand('PAN-1');

    expect(mocks.listReceipts).toHaveBeenCalledWith('proj', 'PAN-1');
    expect(printed(log)).toEqual([
      `${EVAL_NEW}  intake/intake.ac1  fail  assertion-failed  abcdef01  2026-12-02T00:00:00.000Z  replay of ${EVAL_OLD}`,
      `${EVAL_OLD}  intake/intake.ac1  pass  -  abcdef01  2026-12-01T00:00:01.000Z  -`,
    ]);
  });

  it('prints parseable JSON with --json', async () => {
    const receipts = [receipt({ evaluationId: EVAL_NEW }), receipt({})];
    mocks.listReceipts.mockResolvedValue(receipts);
    await acceptanceListCommand('PAN-1', { json: true });

    expect(JSON.parse(printed(log).join('\n'))).toEqual(receipts);
  });

  it('says so when there are no receipts', async () => {
    mocks.listReceipts.mockResolvedValue([]);
    await acceptanceListCommand('PAN-1');
    expect(printed(log)).toEqual(['No acceptance receipts for PAN-1']);
    expect(process.exitCode).toBeUndefined();
  });
});

describe('pan acceptance replay', () => {
  it('prints the refusal and exits 1', async () => {
    mocks.replayEvaluation.mockResolvedValue({ status: 'refused', reason: 'not-replayable', detail: 'stored fixtures changed' });
    await acceptanceReplayCommand('PAN-1', EVAL_OLD);

    expect(mocks.replayEvaluation).toHaveBeenCalledWith({
      projectKey: 'proj',
      issueId: 'PAN-1',
      evaluationId: EVAL_OLD,
      timeoutMs: 300_000,
    });
    expect(printed(error)).toEqual(['Replay refused: not-replayable — stored fixtures changed']);
    expect(process.exitCode).toBe(1);
  });

  it('prints the new evaluation ID, outcome and evidence URI', async () => {
    const replayed = receipt({
      evaluationId: EVAL_NEW,
      replayOf: EVAL_OLD,
      evidence: { uri: `overdeck-evidence://proj/PAN-1/${EVAL_NEW}`, files: [], dropped: [] },
    });
    mocks.replayEvaluation.mockResolvedValue({ status: 'recorded', receipt: replayed });
    await acceptanceReplayCommand('PAN-1', EVAL_OLD);

    expect(printed(log)).toEqual([
      `Evaluation ${EVAL_NEW} (replay of ${EVAL_OLD})`,
      'Outcome: pass',
      `Evidence: overdeck-evidence://proj/PAN-1/${EVAL_NEW}`,
    ]);
    expect(process.exitCode).toBeUndefined();
  });
});

describe('pan acceptance follow-up', () => {
  const owner = { id: 'agent-pan-1', kind: 'work', state: 'ready', detail: 'agent-pan-1 is running.', running: true };
  const preview = { owner, ownerState: 'ready', candidates: [owner], alternatives: [], target: owner, message: 'ACCEPTANCE FOLLOW-UP 1', series: [], refusal: null };

  beforeEach(() => {
    for (const name of ['OVERDECK_AGENT_ID', 'OVERDECK_ISSUE_ID', 'CLAUDECODE', 'OVERDECK_LAUNCH_ID', 'OVERDECK_SESSION_TYPE']) vi.stubEnv(name, undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('prints the owner, its state, the message and the command that sends it', async () => {
    mocks.previewFollowUp.mockResolvedValue(preview);
    await acceptanceFollowUpCommand('pan-1', EVAL_OLD);

    expect(mocks.previewFollowUp).toHaveBeenCalledWith({
      projectKey: 'proj', issueId: 'PAN-1', evaluationId: EVAL_OLD, sender: { id: `conv-operator-${process.pid}` }, operator: true,
    });
    expect(printed(log)).toEqual([
      'To: agent-pan-1 (ready). agent-pan-1 is running.',
      '',
      'ACCEPTANCE FOLLOW-UP 1',
      '',
      `Nothing was sent. To send it: pan acceptance follow-up PAN-1 ${EVAL_OLD} --to agent-pan-1 --send --after 0`,
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it('names the reason and the other agents when the owner cannot be reached, and exits 1', async () => {
    const held = { ...owner, state: 'on-hold', detail: 'agent-pan-1 is on hold: agent is paused.', running: false };
    const review = { ...owner, id: 'agent-pan-1-review', kind: 'other', detail: 'agent-pan-1-review is running.' };
    mocks.previewFollowUp.mockResolvedValue({
      ...preview, owner: held, ownerState: 'on-hold', candidates: [held], alternatives: [review], target: held,
      refusal: { reason: 'on-hold', detail: held.detail },
    });
    await acceptanceFollowUpCommand('PAN-1', EVAL_OLD);

    expect(printed(log)).toEqual([
      'To: agent-pan-1 (on-hold). agent-pan-1 is on hold: agent is paused.',
      '',
      'ACCEPTANCE FOLLOW-UP 1',
      '',
      'Other agents of PAN-1 (choose one with --to):',
      '  agent-pan-1-review (ready). agent-pan-1-review is running.',
    ]);
    expect(printed(error)).toEqual(['Not sent (on-hold): agent-pan-1 is on hold: agent is paused.']);
    expect(process.exitCode).toBe(1);
  });

  it('lists every candidate when the owner is ambiguous', async () => {
    const worker = { ...owner, id: 'agent-pan-1-worker-1', kind: 'worker', detail: 'agent-pan-1-worker-1 is running.' };
    mocks.previewFollowUp.mockResolvedValue({
      ...preview, owner: null, ownerState: 'ambiguous', candidates: [owner, worker], target: null,
      refusal: { reason: 'ambiguous', detail: 'More than one agent may own intake.' },
    });
    await acceptanceFollowUpCommand('PAN-1', EVAL_OLD);

    expect(printed(log).slice(0, 3)).toEqual([
      'Possible owners (choose one with --to):',
      '  agent-pan-1 (ready). agent-pan-1 is running.',
      '  agent-pan-1-worker-1 (ready). agent-pan-1-worker-1 is running.',
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('speaks as the agent that runs it, and passes the named target', async () => {
    vi.stubEnv('OVERDECK_AGENT_ID', 'agent-pan-1');
    mocks.getAgentState.mockReturnValue({ issueId: 'PAN-1', role: 'work' });
    mocks.previewFollowUp.mockResolvedValue(preview);
    await acceptanceFollowUpCommand('PAN-1', EVAL_OLD, { to: 'agent-pan-1-worker-1' });

    expect(mocks.previewFollowUp).toHaveBeenCalledWith(expect.objectContaining({
      sender: { id: 'agent-pan-1', issue: 'PAN-1', role: 'work' }, operator: false, target: 'agent-pan-1-worker-1',
    }));
  });

  it('is not the operator inside a harness that cleared its agent id', async () => {
    vi.stubEnv('CLAUDECODE', '1');
    mocks.previewFollowUp.mockResolvedValue(preview);
    await acceptanceFollowUpCommand('PAN-1', EVAL_OLD);
    expect(mocks.previewFollowUp).toHaveBeenCalledWith(expect.objectContaining({ operator: false }));
  });

  const sent = (state: string | null, reason: string | null = null) => ({
    record: { number: 3, target: 'agent-pan-1' }, outcome: state && { state, reason, at: 'x' },
  });

  it('counts on from the earlier follow-ups in the command it prints', async () => {
    mocks.previewFollowUp.mockResolvedValue({ ...preview, series: [sent('not-sent', 'no pane')] });
    await acceptanceFollowUpCommand('PAN-1', EVAL_OLD);
    expect(printed(log)).toContain('Earlier: follow-up 3 to agent-pan-1 (not sent: no pane)');
    expect(printed(log).at(-1)).toMatch(/--to agent-pan-1 --send --after 3$/);
    expect(mocks.sendFollowUp).not.toHaveBeenCalled();
  });

  it.each([
    ['delivered', null, 'delivered', undefined],
    ['queued', 'agent is paused', 'queued: agent is paused', undefined],
    [null, null, 'delivery not known', undefined],
    ['not-sent', 'no pane', 'not sent: no pane', 1],
  ])('sends with --send and names the outcome %s', async (state, reason, words, exitCode) => {
    mocks.sendFollowUp.mockResolvedValue({ status: 'sent', followUp: sent(state, reason) });
    await acceptanceFollowUpCommand('PAN-1', EVAL_OLD, { to: 'agent-pan-1', send: true, after: '2' });
    expect(mocks.sendFollowUp).toHaveBeenCalledWith(expect.objectContaining({ target: 'agent-pan-1', after: 2, operator: true }));
    expect(printed(log)).toEqual([`Follow-up 3 to agent-pan-1: ${words}`]);
    expect(process.exitCode).toBe(exitCode);
  });

  it('says that an existing follow-up was not sent again', async () => {
    mocks.sendFollowUp.mockResolvedValue({ status: 'existing', followUp: sent('delivered') });
    await acceptanceFollowUpCommand('PAN-1', EVAL_OLD, { to: 'agent-pan-1', send: true });
    expect(mocks.sendFollowUp).toHaveBeenCalledWith(expect.objectContaining({ after: 0 }));
    expect(printed(log)).toEqual(['Follow-up 3 already exists (delivered). Nothing new was sent.']);
    expect(process.exitCode).toBeUndefined();
  });

  it('prints a refused send and exits 1', async () => {
    mocks.sendFollowUp.mockResolvedValue({ status: 'refused', reason: 'repeat-stopped', detail: 'Only the operator can.' });
    await acceptanceFollowUpCommand('PAN-1', EVAL_OLD, { to: 'agent-pan-1', send: true });
    expect(printed(error)).toEqual(['Not sent (repeat-stopped): Only the operator can.']);
    expect(process.exitCode).toBe(1);
  });

  it.each([
    [{ send: true }, 'Not sent: name the target with --to'],
    [{ send: true, to: 'agent-pan-1', after: '1x' }, 'Not sent: --after must be a follow-up number, or 0 for none'],
  ])('refuses %o without sending', async (options, text) => {
    await acceptanceFollowUpCommand('PAN-1', EVAL_OLD, options);
    expect(printed(error)).toEqual([text]);
    expect(process.exitCode).toBe(1);
    expect(mocks.sendFollowUp).not.toHaveBeenCalled();
    expect(mocks.previewFollowUp).not.toHaveBeenCalled();
  });
});

describe('pan acceptance answer', () => {
  let file: string;
  beforeEach(async () => {
    vi.stubEnv('OVERDECK_AGENT_ID', 'agent-pan-1');
    file = join(workspace, 'answer.md');
    await writeFile(file, 'Fixed the queue.');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('records the file as the answer of the agent that runs it', async () => {
    mocks.answerFollowUp.mockResolvedValue({ status: 'recorded', seq: 2 });
    await acceptanceAnswerCommand('pan-1', '3', { file });
    expect(mocks.answerFollowUp).toHaveBeenCalledWith({
      projectKey: 'proj', issueId: 'PAN-1', number: 3, from: 'agent-pan-1', status: 'done', body: 'Fixed the queue.',
    });
    expect(printed(log)).toEqual(['answer 2 to follow-up 3 recorded']);
    expect(process.exitCode).toBeUndefined();
  });

  it('answers for the operator from a shell, with the given status', async () => {
    vi.stubEnv('OVERDECK_AGENT_ID', undefined);
    mocks.answerFollowUp.mockResolvedValue({ status: 'recorded', seq: 1 });
    await acceptanceAnswerCommand('PAN-1', '1', { file, status: 'blocked' });
    expect(mocks.answerFollowUp).toHaveBeenCalledWith(expect.objectContaining({ from: null, status: 'blocked' }));
  });

  it('prints a refusal and exits 1', async () => {
    mocks.answerFollowUp.mockResolvedValue({ status: 'refused', reason: 'not-target', detail: 'Follow-up 1 went to agent-pan-2.' });
    await acceptanceAnswerCommand('PAN-1', '1', { file });
    expect(printed(error)).toEqual(['Not recorded (not-target): Follow-up 1 went to agent-pan-2.']);
    expect(process.exitCode).toBe(1);
  });

  it.each<[string, { file?: string; stdin?: boolean; status?: string }, RegExp]>([
    ['x', { file: 'f' }, /number/],
    ['1', {}, /exactly one of --file <path> or --stdin/],
    ['1', { file: 'f', stdin: true }, /exactly one of --file <path> or --stdin/],
    ['1', { file: 'f', status: 'passed' }, /done, blocked or failed/],
    ['1', { file: '/nowhere/answer.md' }, /Cannot read the answer/],
  ])('refuses number %s with %o', async (number, options, text) => {
    await acceptanceAnswerCommand('PAN-1', number, options);
    expect(printed(error)[0]).toMatch(text);
    expect(process.exitCode).toBe(1);
    expect(mocks.answerFollowUp).not.toHaveBeenCalled();
  });
});
