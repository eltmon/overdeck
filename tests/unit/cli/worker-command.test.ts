/**
 * PAN-3920 W14 / AC-14: `pan worker run | wait | report | list`, with the
 * worker core mocked through the command's deps.
 */
import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';

import {
  MISSING_PARENT_MESSAGE,
  WORKER_EXIT,
  registerWorkerCommands,
  resolveWorkerParent,
  workerListCommand,
  workerReportCommand,
  workerRunCommand,
  workerWaitCommand,
  type WorkerCliDeps,
} from '../../../src/cli/commands/worker.js';
import type { WaitOutcome, WorkerReport } from '../../../src/lib/agents/worker/index.js';

const ID = 'agent-pan-9-worker-1';

function report(status: WorkerReport['status'] = 'done'): WorkerReport {
  return { seq: 1, at: '2026-09-23T12:00:00.000Z', status, body: '# Findings\nall good' };
}

function makeDeps(overrides: Partial<WorkerCliDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const deps: WorkerCliDeps = {
    startWorker: vi.fn(async () => ({ id: ID, cwd: '/ws/.swarm/worker-1', branch: 'feature/pan-9/worker-1', paneReady: true as const })),
    waitForWorkerReport: vi.fn(async (): Promise<WaitOutcome> => ({ kind: 'report', report: report() })),
    writeWorkerReport: vi.fn(async () => 3),
    listWorkers: vi.fn(async () => []),
    isAlive: vi.fn(async () => ({ alive: true as const, paneAlive: true as const })),
    stopWorker: vi.fn(async () => {}),
    workerExists: vi.fn(async () => true),
    isChromeHelper: () => false,
    stopThroughDashboard: vi.fn(async () => {}),
    registerExternal: vi.fn(async () => ({ id: 'ext-x-1', created: true })),
    startAtDashboard: vi.fn(async () => ({ id: ID, message: 'sent to agents.example.com/a, waiting' })),
    cwd: () => '/home/op',
    readFile: vi.fn(async () => 'brief from file'),
    readStdin: vi.fn(async () => 'report from stdin'),
    stdinIsTTY: () => false,
    env: { OVERDECK_AGENT_ID: 'agent-pan-9-review' },
    stdout: (text) => { out.push(text); },
    stderr: (text) => { err.push(text); },
    ...overrides,
  };
  return { deps, out, err };
}

describe('pan worker run --a2a (PAN-8205)', () => {
  it('says at once that it waits, then prints the reply and exits 0', async () => {
    const { deps, out, err } = makeDeps();
    expect(await workerRunCommand({ issue: 'pan-9', prompt: 'Look it up.', a2a: 'agents.example.com/a', freshContext: true }, deps)).toBe(WORKER_EXIT.done);
    expect(deps.startAtDashboard).toHaveBeenCalledWith({ a2a: 'agents.example.com/a', issueId: 'PAN-9', prompt: 'Look it up.', parentId: 'agent-pan-9-review', freshContext: true });
    expect(err[0]).toBe(`worker ${ID}: sent to agents.example.com/a, waiting`);
    expect(out).toEqual(['# Findings\nall good']);
    expect(deps.startWorker).not.toHaveBeenCalled();
  });

  it('prints the id with --detach, and a refusal of the dashboard with exit 1', async () => {
    const detached = makeDeps();
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x', a2a: 'a', detach: true }, detached.deps)).toBe(WORKER_EXIT.done);
    expect(detached.out).toEqual([ID]);
    const refused = makeDeps({ startAtDashboard: vi.fn(async () => { throw new Error('No key is stored'); }) });
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x', a2a: 'a' }, refused.deps)).toBe(WORKER_EXIT.usage);
    expect(refused.err).toEqual(['Not sent: No key is stored']);
  });

  it('refuses options of a local worker, and --fresh-context alone', async () => {
    const { deps, err } = makeDeps();
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x', a2a: 'a', model: 'opus', machine: 'auto' }, deps)).toBe(WORKER_EXIT.usage);
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x', freshContext: true }, deps)).toBe(WORKER_EXIT.usage);
    expect(err).toEqual([expect.stringContaining('--model, --machine'), '--fresh-context goes with --a2a.']);
    expect(deps.startAtDashboard).not.toHaveBeenCalled();
  });
});

describe('pan worker run --capability (PAN-8208)', () => {
  it('lets the dashboard choose, says who got it and why, and stops a worker here after its report', async () => {
    const { deps, err } = makeDeps({ startAtDashboard: vi.fn(async () => ({ id: ID, message: 'started on this computer', target: { name: 'worker' }, reason: 'It has mobile-qa.' })) });
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x', capability: 'mobile-qa, screenshots,', taskType: 'review', stopAfterReport: true }, deps)).toBe(WORKER_EXIT.done);
    expect(deps.startAtDashboard).toHaveBeenCalledWith(expect.objectContaining({ issueId: 'PAN-9', parentId: 'agent-pan-9-review', capabilities: ['mobile-qa', 'screenshots'], taskType: 'review' }));
    expect(err[0]).toBe(`worker ${ID}: started on this computer. worker got it: It has mobile-qa.`);
    expect(deps.startWorker).not.toHaveBeenCalled();
    expect(deps.stopWorker).toHaveBeenCalledWith(ID);
  });

  it('refuses every other way to choose the place, and starts nothing', async () => {
    const { deps, err } = makeDeps();
    for (const extra of [{ machine: 'auto' }, { needs: 'gpu' }, { cwd: '/w' }, { chrome: true }]) {
      expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x', capability: 'mobile-qa', ...extra }, deps)).toBe(WORKER_EXIT.usage);
    }
    expect(err).toHaveLength(4);
    expect(deps.startAtDashboard).not.toHaveBeenCalled();
    expect(deps.startWorker).not.toHaveBeenCalled();
  });
});

describe('one repository of several, and the work of a bot (PAN-8191)', () => {
  it('passes --repo on, and refuses it with a directory or another machine', async () => {
    const { deps, err } = makeDeps();
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x', repo: 'api' }, deps)).toBe(WORKER_EXIT.done);
    expect(deps.startWorker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ repo: 'api' }));
    // With a capability the dashboard chooses who gets it, and it needs the repository as well.
    const chosen = makeDeps({ startAtDashboard: vi.fn(async () => ({ id: ID, message: 'started on this computer' })) });
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x', repo: 'api', capability: 'mobile-qa' }, chosen.deps)).toBe(WORKER_EXIT.done);
    expect(chosen.deps.startAtDashboard).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ repo: 'api', capabilities: ['mobile-qa'] }));
    for (const other of [{ cwd: 'api' }, { machine: 'auto' }]) expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x', repo: 'api', ...other }, deps)).toBe(WORKER_EXIT.usage);
    expect(err.at(-1)).toContain('--repo cannot be combined');
    expect(deps.startWorker).toHaveBeenCalledOnce();
  });

  it('lists the workers of one work', async () => {
    const { deps } = makeDeps();
    await workerListCommand({ work: 'mbw_1' }, deps);
    expect(deps.listWorkers).toHaveBeenCalledWith({ workId: 'mbw_1' });
  });
});

describe('pan worker run', () => {
  it('exits 0 on a done report: body on stdout, status on stderr', async () => {
    const { deps, out, err } = makeDeps();
    const code = await workerRunCommand({ issue: 'pan-9', prompt: 'Review it.' }, deps);
    expect(code).toBe(WORKER_EXIT.done);
    expect(out).toEqual(['# Findings\nall good']);
    expect(err.join('\n')).toContain(`worker ${ID} started`);
    expect(err.join('\n')).toContain('report 1: done');
    expect(deps.startWorker).toHaveBeenCalledWith(expect.objectContaining({
      issueId: 'PAN-9',
      prompt: 'Review it.',
      parentId: 'agent-pan-9-review',
      readOnly: false,
    }));
    expect(deps.waitForWorkerReport).toHaveBeenCalledWith(ID, { afterSeq: 0, timeoutMs: null });
  });

  it('exits 4 on a blocked or failed report and still prints the body', async () => {
    for (const status of ['blocked', 'failed'] as const) {
      const { deps, out } = makeDeps({ waitForWorkerReport: vi.fn(async () => ({ kind: 'report' as const, report: report(status) })) });
      expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x' }, deps)).toBe(WORKER_EXIT.blocked);
      expect(out[0]).toContain('# Findings');
    }
  });

  it('exits 2 without a report and prints the last assistant message', async () => {
    const { deps, out, err } = makeDeps({
      waitForWorkerReport: vi.fn(async () => ({ kind: 'exited-without-report' as const, lastAssistantMessage: 'I stopped here.', transcriptPath: null })),
    });
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x' }, deps)).toBe(WORKER_EXIT.noReport);
    expect(out).toEqual(['[no report — last assistant message]\nI stopped here.']);
    expect(err.join('\n')).toContain('exited without a report');
  });

  it('exits 2 for an idle worker and names the transcript when the dashboard is down', async () => {
    const { deps, out } = makeDeps({
      waitForWorkerReport: vi.fn(async () => ({ kind: 'idle-without-report' as const, lastAssistantMessage: null, transcriptPath: '/t.jsonl' })),
    });
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x' }, deps)).toBe(WORKER_EXIT.noReport);
    expect(out[0]).toContain('/t.jsonl');
  });

  it('exits 3 on timeout and says how to keep waiting', async () => {
    const { deps, err } = makeDeps({ waitForWorkerReport: vi.fn(async () => ({ kind: 'timeout' as const })) });
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x', timeout: '30' }, deps)).toBe(WORKER_EXIT.timeout);
    expect(deps.waitForWorkerReport).toHaveBeenCalledWith(ID, { afterSeq: 0, timeoutMs: 30_000 });
    expect(err.at(-1)).toBe(`worker ${ID} is still running; run: pan worker wait ${ID}`);
  });

  it('names the reservation on timeout, and changes nothing (PAN-7866)', async () => {
    const reservation = { reservedUsd: 5, recordedUsd: 1.2, checkpointRequestedAt: null as string | null };
    const { deps, err } = makeDeps({
      waitForWorkerReport: vi.fn(async () => ({ kind: 'timeout' as const })),
      reservationOf: (id) => (id === ID ? reservation : null),
    });
    expect(await workerWaitCommand(ID, { timeout: '1' }, deps)).toBe(WORKER_EXIT.timeout);
    expect(err.at(-1)).toBe(`worker ${ID} is still running; $5.00 reserved, $1.20 recorded; run: pan worker wait ${ID}`);
    reservation.checkpointRequestedAt = '2026-12-14T13:00:00.000Z';
    await workerWaitCommand(ID, { timeout: '1', after: '2' }, deps);
    expect(err.at(-1)).toBe(`worker ${ID} is still running; $5.00 reserved, $1.20 recorded; checkpoint requested 2026-12-14T13:00:00.000Z; run: pan worker wait ${ID} --after 2`);
    expect(deps.stopWorker).not.toHaveBeenCalled();
    expect(deps.stopThroughDashboard).not.toHaveBeenCalled();
  });

  it('exits 1 on a usage or spawn error', async () => {
    expect(await workerRunCommand({ prompt: 'x' }, makeDeps().deps)).toBe(WORKER_EXIT.usage);
    expect(await workerRunCommand({ issue: 'PAN-9' }, makeDeps().deps)).toBe(WORKER_EXIT.usage);
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x', brief: 'b.md' }, makeDeps().deps)).toBe(WORKER_EXIT.usage);
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x', harness: 'nope' }, makeDeps().deps)).toBe(WORKER_EXIT.usage);
    const badEffort = makeDeps();
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x', effort: 'ultra' }, badEffort.deps)).toBe(WORKER_EXIT.usage);
    expect(badEffort.err.join('\n')).toContain('Unknown --effort ultra');
    expect(badEffort.deps.startWorker).not.toHaveBeenCalled();
    const failing = makeDeps({
      startWorker: vi.fn(async () => { throw Object.assign(new Error('kickoff failed'), { workerId: ID }); }),
    });
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x' }, failing.deps)).toBe(WORKER_EXIT.usage);
    expect(failing.err.join('\n')).toContain(`pan kill ${ID}`);
  });

  it('reads the brief from --brief', async () => {
    const { deps } = makeDeps();
    await workerRunCommand({ issue: 'PAN-9', brief: 'brief.md', readOnly: true }, deps);
    expect(deps.readFile).toHaveBeenCalledWith('brief.md');
    expect(deps.startWorker).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'brief from file', readOnly: true }));
  });

  it('passes --effort through to startWorker (PAN-4256)', async () => {
    const { deps } = makeDeps();
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x', effort: 'xhigh' }, deps)).toBe(WORKER_EXIT.done);
    expect(deps.startWorker).toHaveBeenCalledWith(expect.objectContaining({ effort: 'xhigh' }));
  });

  it('--chrome starts a helper, and refuses another machine or directory (PAN-7838)', async () => {
    const { deps } = makeDeps();
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x', chrome: true }, deps)).toBe(WORKER_EXIT.done);
    expect(deps.startWorker).toHaveBeenCalledWith(expect.objectContaining({ chrome: true }));
    for (const extra of [{ machine: 'desk' }, { needs: 'docker' }, { cwd: '.' }]) {
      const refused = makeDeps();
      expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x', chrome: true, ...extra }, refused.deps)).toBe(WORKER_EXIT.usage);
      expect(refused.err[0]).toContain('--chrome cannot be combined');
      expect(refused.deps.startWorker).not.toHaveBeenCalled();
    }
  });

  it('--detach prints only the worker id', async () => {
    const { deps, out, err } = makeDeps();
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x', detach: true }, deps)).toBe(0);
    expect(out).toEqual([ID]);
    expect(err).toEqual([]);
    expect(deps.waitForWorkerReport).not.toHaveBeenCalled();
  });

  it('--stop-after-report stops the worker after a report', async () => {
    const { deps } = makeDeps();
    await workerRunCommand({ issue: 'PAN-9', prompt: 'x', stopAfterReport: true }, deps);
    expect(deps.stopWorker).toHaveBeenCalledWith(ID);
  });

  it('refuses a parentless run from an agent (non-TTY) with the exact message', async () => {
    const { deps, err } = makeDeps({ env: {} });
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x' }, deps)).toBe(WORKER_EXIT.usage);
    expect(err).toEqual([MISSING_PARENT_MESSAGE]);
    expect(deps.startWorker).not.toHaveBeenCalled();
  });

  it('lets an interactive operator shell run without a parent', async () => {
    const { deps } = makeDeps({ env: {}, stdinIsTTY: () => true });
    expect(await workerRunCommand({ issue: 'PAN-9', prompt: 'x' }, deps)).toBe(0);
    expect(deps.startWorker).toHaveBeenCalledWith(expect.objectContaining({ parentId: null }));
  });
});

describe('parent resolution order', () => {
  it('prefers --parent, then OVERDECK_AGENT_ID, then OVERDECK_CONVERSATION', () => {
    const env = { OVERDECK_AGENT_ID: 'agent-pan-1', OVERDECK_CONVERSATION: 'conv-7' };
    expect(resolveWorkerParent('conv-x', env)).toBe('conv-x');
    expect(resolveWorkerParent(undefined, env)).toBe('agent-pan-1');
    expect(resolveWorkerParent(undefined, { OVERDECK_CONVERSATION: 'conv-7' })).toBe('conv-7');
    expect(resolveWorkerParent(undefined, {})).toBeNull();
  });
});

describe('pan worker wait', () => {
  it('passes --after and --timeout and maps the outcome', async () => {
    const { deps, err } = makeDeps({ waitForWorkerReport: vi.fn(async () => ({ kind: 'timeout' as const })) });
    expect(await workerWaitCommand(ID, { after: '2', timeout: '540' }, deps)).toBe(WORKER_EXIT.timeout);
    expect(deps.waitForWorkerReport).toHaveBeenCalledWith(ID, { afterSeq: 2, timeoutMs: 540_000 });
    expect(err.at(-1)).toBe(`worker ${ID} is still running; run: pan worker wait ${ID} --after 2`);
  });

  it('without --after waits for any report and names its seq and the next wait', async () => {
    const { deps, err } = makeDeps({
      waitForWorkerReport: vi.fn(async () => ({ kind: 'report' as const, report: { ...report(), seq: 3 } })),
    });
    expect(await workerWaitCommand(ID, {}, deps)).toBe(0);
    expect(deps.waitForWorkerReport).toHaveBeenCalledWith(ID, { afterSeq: undefined, timeoutMs: null });
    expect(err.at(-1)).toBe(`worker ${ID} report 3: done; next: pan worker wait ${ID} --after 3`);
  });

  it('rejects a non-worker id and a missing worker', async () => {
    expect(await workerWaitCommand('agent-pan-9', {}, makeDeps().deps)).toBe(WORKER_EXIT.usage);
    const { deps } = makeDeps({ workerExists: vi.fn(async () => false) });
    expect(await workerWaitCommand(ID, {}, deps)).toBe(WORKER_EXIT.usage);
  });
});

describe('pan worker report', () => {
  it('records a report from a file with a status', async () => {
    const { deps, err } = makeDeps({ env: { OVERDECK_AGENT_ID: ID } });
    expect(await workerReportCommand(ID, { file: 'r.md', status: 'blocked' }, deps)).toBe(0);
    expect(deps.writeWorkerReport).toHaveBeenCalledWith(ID, { body: 'brief from file', status: 'blocked' });
    expect(err).toEqual(['report 3 recorded']);
  });

  it('records a report from stdin, from an operator shell with no agent id', async () => {
    const { deps } = makeDeps({ env: {} });
    expect(await workerReportCommand(ID, { stdin: true }, deps)).toBe(0);
    expect(deps.writeWorkerReport).toHaveBeenCalledWith(ID, { body: 'report from stdin', status: 'done' });
  });

  it('has the dashboard stop a Chrome helper after a report of any status, and no other worker (PAN-7838)', async () => {
    for (const status of ['done', 'blocked', 'failed']) {
      const { deps } = makeDeps({ env: { OVERDECK_AGENT_ID: ID }, isChromeHelper: () => true });
      expect(await workerReportCommand(ID, { file: 'r.md', status }, deps)).toBe(0);
      expect(deps.stopThroughDashboard).toHaveBeenCalledWith(ID);
    }
    const other = makeDeps({ env: { OVERDECK_AGENT_ID: ID } });
    await workerReportCommand(ID, { file: 'r.md' }, other.deps);
    expect(other.deps.stopThroughDashboard).not.toHaveBeenCalled();
  });

  it('keeps exit 0 and warns when the dashboard cannot stop the helper', async () => {
    const { deps, err } = makeDeps({
      env: { OVERDECK_AGENT_ID: ID }, isChromeHelper: () => true, stopThroughDashboard: async () => { throw new Error('fetch failed'); },
    });
    expect(await workerReportCommand(ID, { file: 'r.md' }, deps)).toBe(0);
    expect(err).toEqual(['report 3 recorded', `The report is recorded, but ${ID} still runs: fetch failed. Stop it with pan kill ${ID}`]);
  });

  it('refuses a report from another agent', async () => {
    const { deps, err } = makeDeps({ env: { OVERDECK_AGENT_ID: 'agent-pan-9-review' } });
    expect(await workerReportCommand(ID, { file: 'r.md' }, deps)).toBe(WORKER_EXIT.usage);
    expect(deps.writeWorkerReport).not.toHaveBeenCalled();
    expect(err[0]).toContain('reports only for itself');
  });

  it('rejects a bad status, both sources, and an empty body', async () => {
    expect(await workerReportCommand(ID, { file: 'r.md', status: 'meh' }, makeDeps().deps)).toBe(1);
    expect(await workerReportCommand(ID, { file: 'r.md', stdin: true }, makeDeps().deps)).toBe(1);
    expect(await workerReportCommand(ID, { stdin: true }, makeDeps({ readStdin: vi.fn(async () => '  ') }).deps)).toBe(1);
  });
});

describe('pan worker list', () => {
  it('prints JSON rows with live state and the newest report', async () => {
    const { deps, out } = makeDeps({
      approvalWaits: async () => new Map([[ID, 'waiting for approval, 22 h']]),
      listWorkers: vi.fn(async () => [{
        id: ID,
        facts: { id: ID, issueId: 'PAN-9', parentId: 'conv-7', readOnly: true, cwd: '/ws', branch: null, name: 'r', startedAt: 'x' },
        latestReport: report(),
      }]),
    });
    expect(await workerListCommand({ issue: 'pan-9', json: true }, deps)).toBe(0);
    expect(deps.listWorkers).toHaveBeenCalledWith({ issueId: 'PAN-9' });
    expect(JSON.parse(out[0]!)).toEqual([{
      id: ID,
      issue: 'PAN-9',
      parent: 'conv-7',
      name: 'r',
      readOnly: true,
      state: 'running',
      approvalWait: 'waiting for approval, 22 h',
      latestReport: { seq: 1, status: 'done', at: '2026-09-23T12:00:00.000Z' },
    }]);
  });
});

describe('pan worker list under a hard budget (PAN-7866)', () => {
  const listed = (id: string) => ({
    id, facts: { id, issueId: 'PAN-9', parentId: 'conv-7', readOnly: true, cwd: '/ws', branch: null, name: 'r', startedAt: 'x' }, latestReport: null,
  });
  const other = 'agent-pan-9-worker-2';

  it('shows reserved and recorded amounts, and a dash for a worker without a reservation', async () => {
    const reservation = { reservedUsd: 5, recordedUsd: 1.2, checkpointRequestedAt: null };
    const overrides: Partial<WorkerCliDeps> = { listWorkers: async () => [listed(ID), listed(other)], reservationOf: (id) => (id === ID ? reservation : null) };
    const table = makeDeps(overrides);
    await workerListCommand({}, table.deps);
    expect(table.out.map((line) => line.split(/ {2,}/))).toEqual([
      ['ID', 'ISSUE', 'PARENT', 'STATE', 'BUDGET', 'REPORT'],
      [ID, 'PAN-9', 'conv-7', 'running', '$5.00 reserved, $1.20 recorded', '-'],
      [other, 'PAN-9', 'conv-7', 'running', '-', '-'],
    ]);
    const json = makeDeps(overrides);
    await workerListCommand({ json: true }, json.deps);
    const rows = JSON.parse(json.out[0]!) as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({ reservation });
    expect(rows[1]).not.toHaveProperty('reservation');
  });

  it('has no budget column when no worker has a reservation', async () => {
    const { deps, out } = makeDeps({ listWorkers: async () => [listed(ID)], reservationOf: () => null });
    await workerListCommand({}, deps);
    expect(out[0]!.split(/ {2,}/)).toEqual(['ID', 'ISSUE', 'PARENT', 'STATE', 'REPORT']);
  });
});

describe('registration', () => {
  it('pan worker --help lists run, wait, report, list, register and a2a', () => {
    const program = new Command();
    registerWorkerCommands(program, () => makeDeps().deps);
    const worker = program.commands.find((command) => command.name() === 'worker')!;
    expect(worker.commands.map((command) => command.name())).toEqual(['run', 'wait', 'report', 'list', 'register', 'a2a']);
    expect(worker.helpInformation()).toContain('run');
  });

  it('explains model compatibility, commit permissions and failed turns in run --help', () => {
    const program = new Command();
    registerWorkerCommands(program, () => makeDeps().deps);
    const worker = program.commands.find((command) => command.name() === 'worker')!;
    const run = worker.commands.find((command) => command.name() === 'run')!;
    let output = '';
    run.configureOutput({ writeOut: text => { output += text; } });
    run.outputHelp();
    const help = output.replace(/\s+/g, ' ');
    expect(help).toContain('required when --harness cannot run that model');
    expect(help).toContain("it must be able to run the worker's model");
    expect(help).toContain('Workspace and Auto-review permission modes');
    expect(help).toContain('a writable worker can commit when its directory is a linked git worktree');
    expect(help).toContain('In a standalone repository those modes keep .git read-only');
    expect(help).toContain('Full access has no such limits');
    expect(help).toContain('records a failed report (exit 4) and stops');
  });

  it('pan worker run --help prints --effort <level> with its default chain (PAN-4256)', () => {
    const program = new Command();
    registerWorkerCommands(program, () => makeDeps().deps);
    const worker = program.commands.find((command) => command.name() === 'worker')!;
    const run = worker.commands.find((command) => command.name() === 'run')!;
    expect(run.helpInformation()).toContain('--effort <level>');
    expect(run.helpInformation()).toContain('defaults to roles.worker.effort');
  });
});
