import { mkdtemp, rm } from 'node:fs/promises';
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
}));

vi.mock('../../../lib/cloister/factory-verification.js', () => ({
  runAcceptanceEvaluations: mocks.runAcceptanceEvaluations,
  resolveAcceptanceConfig: mocks.resolveAcceptanceConfig,
}));
vi.mock('../../../lib/cloister/factory-receipts.js', () => ({ listReceipts: mocks.listReceipts }));
vi.mock('../../../lib/cloister/factory-runner.js', () => ({ replayEvaluation: mocks.replayEvaluation }));
vi.mock('../../../lib/workspace/stack-idle-config.js', () => ({ workspacePathForIssue: mocks.workspacePathForIssue }));
vi.mock('../../../lib/projects.js', () => ({
  resolveProjectFromIssueSync: mocks.resolveProjectFromIssueSync,
  getProjectSync: mocks.getProjectSync,
}));

import { acceptanceListCommand, acceptanceReplayCommand, acceptanceRunCommand } from '../acceptance-actions.js';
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
  it('registers run, list and replay under acceptance', () => {
    const program = new Command();
    registerAcceptanceCommands(program);
    const acceptance = program.commands.find((c) => c.name() === 'acceptance');
    expect(acceptance?.commands.map((c) => c.name())).toEqual(['run', 'list', 'replay']);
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
