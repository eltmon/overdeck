import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentState } from '../../agents/agent-state-read.js';
import { workerDir } from '../../agents/worker/ids.js';
import { listWorkers, type WorkerListing } from '../../agents/worker/list.js';
import { startWorker, type SpawnRunForWorker } from '../../agents/worker/start.js';
import { writeWorkerReport, type WorkerReport } from '../../agents/worker/report.js';
import type { WaitOutcome } from '../../agents/worker/wait.js';
import { planDigest } from '../../xbrief/plan-digest.js';
import type { TrustedScenario } from '../../xbrief/factory-cases.js';
import type { XBriefDocument } from '../../xbrief/types.js';
import { readBehaviorBlock } from '../critic-behaviors.js';
import { dispatchPlanCritic, type DispatchDeps, type DispatchPlanCriticInput } from '../plan-critic-dispatch.js';

const ROLE_TEXT = '# Plan critic\n\nDo not read `.overdeck/` (including `.overdeck/continue.json`).\n';
const DOC: XBriefDocument = {
  xBRIEFInfo: { version: '0.8', created: '2026-12-28T00:00:00Z' },
  plan: {
    id: 'PAN-9',
    title: 'Critic fixture plan',
    status: 'draft',
    items: [{
      id: 'intake-item',
      title: 'Deduplicate deliveries',
      status: 'pending',
      items: [{ id: 'intake-item.ac1', title: 'Given a repeat then no run starts', status: 'pending', metadata: { kind: 'acceptance_criterion' } }],
    }],
    edges: [],
  },
};
const REQUEST = 'Title: Start runs\n\nDescription:\n\nStart a run for each new event. A repeat must not start a second run.';
const LIST_BODY = `\`\`\`json\n${JSON.stringify([
  { id: 'repeat', expected: 'A repeat starts no run', basis: 'explicit', source: { type: 'request', quote: 'A repeat must not start a second run' } },
  { id: 'distinct', expected: 'A different event starts a run', basis: 'explicit', source: { type: 'request', quote: 'words nobody wrote' } },
])}\n\`\`\``;
const FINDING = '## blocks-the-design: Missing rollback\n\nEvidence.';
const CRITIQUE_BODY = `${FINDING}\n\n\`\`\`json coverage\n${JSON.stringify([
  { id: 'repeat', result: 'covered', item: 'intake-item', criterion: 'intake-item.ac1' },
  { id: 'distinct', result: 'gap' },
])}\n\`\`\`\n`;

let home: string;
let workspace: string;
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'plan-critic-dispatch-'));
  process.env.OVERDECK_HOME = home;
  workspace = join(home, 'project', 'workspaces', 'feature-pan-9');
  mkdirSync(join(workspace, '.pan', 'drafts'), { recursive: true });
  writeFileSync(join(workspace, '.pan', 'drafts', 'PAN-9.md'), '# PRD\n');
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

function input(overrides: Partial<DispatchPlanCriticInput> = {}): DispatchPlanCriticInput {
  return {
    issueId: 'PAN-9',
    workspacePath: workspace,
    prdPath: join(workspace, '.pan', 'drafts', 'PAN-9.md'),
    doc: DOC,
    round: 1,
    parentId: 'planning-pan-9',
    critic: { ok: true, model: 'gpt-5.6-sol', harness: 'codex', family: 'gpt', plannerFamily: 'claude' },
    ...overrides,
  };
}

const spawnSpy = () =>
  vi.fn<SpawnRunForWorker>(async (_issue, _role, options) => {
    writeFileSync(join(workerDir(options.agentId), 'state.json'), '{}');
    return {} as AgentState;
  });

function workerReport(seq: number, body: string, status: WorkerReport['status'] = 'done'): WorkerReport {
  return { seq, at: '2026-09-29T00:00:00.000Z', status, body };
}

/** The list for the first wait, the critique for the second. */
const answerInOrder = async (_id: string, options: { afterSeq?: number }): Promise<WaitOutcome> =>
  ({ kind: 'report', report: options.afterSeq ? workerReport(2, CRITIQUE_BODY) : workerReport(1, LIST_BODY) });

const ALIVE = async () => ({ alive: true as const, paneAlive: true as const });

function listing(id: string): WorkerListing {
  return { id, facts: facts(id), latestReport: null };
}

function facts(id: string): WorkerListing['facts'] {
  return { id, issueId: 'PAN-9', parentId: 'planning-pan-9', readOnly: true, cwd: workspace, branch: null, name: 'plan-critic-r1', startedAt: '2026-09-29T00:00:00.000Z' };
}

function deps(overrides: Partial<DispatchDeps> = {}): DispatchDeps & { spawnRun: ReturnType<typeof spawnSpy> } {
  const spawnRun = spawnSpy();
  return {
    spawnRun,
    startWorker: vi.fn(startWorker),
    startWorkerDeps: { spawnRun, effortConfig: { roles: {}, tieredExecution: { tiers: {} } } },
    listWorkers: vi.fn(async () => []),
    listWorkerReports: vi.fn(async () => []),
    isAlive: vi.fn(ALIVE),
    getAgentState: vi.fn(() => ({ harness: 'codex', model: 'gpt-5.6-sol' }) as AgentState),
    waitForWorkerReport: vi.fn(answerInOrder),
    readIssueRequest: vi.fn(async () => ({ source: 'github', text: REQUEST })),
    loadScenarios: vi.fn(async () => ({ scenarios: [], problem: null })),
    messageAgent: vi.fn(async () => ({ delivered: true, queuedToMail: false })),
    warn: vi.fn(),
    stopWorker: vi.fn(async () => {}),
    readRoleText: async () => ROLE_TEXT,
    ...overrides,
  };
}

describe('dispatchPlanCritic', () => {
  it('launches a claude-code planner\'s critic on codex behind the read-only guard', async () => {
    const d = deps();
    const result = await dispatchPlanCritic(input(), d);

    expect(result.kind).toBe('written');
    const [, role, options] = d.spawnRun.mock.calls[0]!;
    expect(role).toBe('worker');
    expect(options).toMatchObject({
      harness: 'codex',
      model: 'gpt-5.6-sol',
      gitGuardMode: 'read-only',
      workspace,
      parentId: 'planning-pan-9',
    });
    expect(options.harness).not.toBe('claude-code');
  });

  it('writes the critique with the plan digest on line 1 and stops the worker', async () => {
    const d = deps();
    const result = await dispatchPlanCritic(input(), d);

    expect(result).toMatchObject({ kind: 'written', path: join(workspace, '.pan', 'drafts', 'PAN-9-critique.md') });
    const text = readFileSync(join(workspace, '.pan', 'drafts', 'PAN-9-critique.md'), 'utf-8');
    expect(text.split('\n')[0]).toBe(`plan-digest: ${planDigest(DOC)}`);
    expect(text).toContain(CRITIQUE_BODY.trim());
    expect(readBehaviorBlock(text)).toMatchObject([
      { id: 'repeat', basis: 'explicit', foundBy: 'critic', decision: { type: 'covered', item: 'intake-item', criterion: 'intake-item.ac1' } },
      { id: 'distinct', basis: 'inferred', foundBy: 'critic' },
    ]);
    expect(readBehaviorBlock(text)[1]).not.toHaveProperty('decision');
    expect(d.warn).not.toHaveBeenCalled();
    expect(d.stopWorker).toHaveBeenCalledWith('agent-pan-9-worker-1');
  });

  it('refuses and stops a critic that launched on the planner\'s harness', async () => {
    const d = deps({ getAgentState: vi.fn(() => ({ harness: 'claude-code', model: 'claude-opus-4-8' }) as AgentState) });
    const result = await dispatchPlanCritic(input(), d);

    expect(result).toMatchObject({ kind: 'failed', workerId: 'agent-pan-9-worker-1' });
    if (result.kind === 'failed') expect(result.message).toContain('expected codex/gpt-5.6-sol');
    expect(d.stopWorker).toHaveBeenCalledWith('agent-pan-9-worker-1');
    expect(d.waitForWorkerReport).not.toHaveBeenCalled();
  });

  it('waits on a live critic of the same round instead of starting another', async () => {
    mkdirSync(workerDir('agent-pan-9-worker-3'), { recursive: true });
    const d = deps({ listWorkers: vi.fn(async () => [listing('agent-pan-9-worker-3')]) });
    const result = await dispatchPlanCritic(input(), d);

    expect(d.startWorker).not.toHaveBeenCalled();
    expect(d.waitForWorkerReport).toHaveBeenCalledWith('agent-pan-9-worker-3', expect.objectContaining({ afterSeq: 0 }));
    expect(result).toMatchObject({ kind: 'written', workerId: 'agent-pan-9-worker-3' });
  });

  it('reuses a finished critic\'s two done reports without waiting', async () => {
    const d = deps({
      listWorkers: vi.fn(async () => [listing('agent-pan-9-worker-2')]),
      listWorkerReports: vi.fn(async () => [workerReport(1, LIST_BODY), workerReport(2, CRITIQUE_BODY)]),
    });
    const result = await dispatchPlanCritic(input(), d);

    expect(d.startWorker).not.toHaveBeenCalled();
    expect(d.waitForWorkerReport).not.toHaveBeenCalled();
    expect(result).toMatchObject({ kind: 'written', workerId: 'agent-pan-9-worker-2' });
  });

  it('returns running and leaves the critic up on a wait timeout', async () => {
    const d = deps({
      waitForWorkerReport: vi.fn(async () => ({ kind: 'timeout' as const })),
      getAgentState: vi.fn(() => ({ harness: 'codex', model: 'gpt-5.6-sol', status: 'running' }) as AgentState),
    });
    const result = await dispatchPlanCritic(input(), d);

    expect(result).toMatchObject({ kind: 'running', workerId: 'agent-pan-9-worker-1' });
    expect(d.stopWorker).not.toHaveBeenCalled();
  });

  /** The real worker registry in the temp home; a worker is alive from its launch until it is stopped. */
  function liveRegistry() {
    const alive = new Set<string>();
    const launch = (agentId: string): void => {
      writeFileSync(join(workerDir(agentId), 'state.json'), '{}');
      alive.add(agentId);
    };
    return {
      launch,
      listWorkers,
      listWorkerReports: undefined,
      isAlive: vi.fn(async (id: string) => alive.has(id)
        ? { alive: true as const, paneAlive: true as const }
        : { alive: false as const, reason: 'no-session' as const }),
      stopWorker: vi.fn(async (id: string) => { alive.delete(id); }),
    };
  }

  it('PAN-7018: a re-run after a failed start launches a fresh critic instead of waiting on the old one', async () => {
    const { launch, ...registry } = liveRegistry();
    const failing = vi.fn<SpawnRunForWorker>(async (_issue, _role, options) => {
      launch(options.agentId);
      throw new Error(`Codex app-server session ${options.agentId} exited before readiness.`);
    });
    const first = deps(registry);
    first.startWorkerDeps = { ...first.startWorkerDeps, spawnRun: failing };

    expect(await dispatchPlanCritic(input(), first)).toMatchObject({
      kind: 'failed',
      workerId: 'agent-pan-9-worker-1',
      message: expect.stringContaining('exited before readiness'),
    });
    expect(registry.stopWorker).toHaveBeenCalledWith('agent-pan-9-worker-1');

    const second = deps(registry);
    second.startWorkerDeps = { ...second.startWorkerDeps, spawnRun: async (_issue, _role, options) => { launch(options.agentId); return {} as AgentState; } };
    expect(await dispatchPlanCritic(input(), second)).toMatchObject({ kind: 'written', workerId: 'agent-pan-9-worker-2' });
    for (const [id] of vi.mocked(second.waitForWorkerReport!).mock.calls) expect(id).toBe('agent-pan-9-worker-2');
  });

  it('PAN-7018: a start refused before anything launched stops nothing', async () => {
    const d = deps({ getAgentState: vi.fn(() => null) });
    d.startWorkerDeps = { ...d.startWorkerDeps, spawnRun: async () => { throw new Error('CLIProxyAPI sidecar is not running.'); } };

    expect(await dispatchPlanCritic(input(), d)).toMatchObject({ kind: 'failed', message: expect.stringContaining('sidecar is not running') });
    expect(d.stopWorker).not.toHaveBeenCalled();
  });

  it('PAN-7018: a timeout on a critic that never started stops it, and the next run launches a new one', async () => {
    const { launch, ...registry } = liveRegistry();
    // Another finalize launched this critic and died before it delivered the brief.
    await startWorker(
      { issueId: 'PAN-9', prompt: 'brief', parentId: 'planning-pan-9', model: 'gpt-5.6-sol', harness: 'codex', readOnly: true, name: 'plan-critic-r1' },
      {
        ...deps().startWorkerDeps,
        resolveWorkspace: () => workspace,
        spawnRun: async (_issue, _role, options) => { launch(options.agentId); return {} as AgentState; },
      },
    );
    const stuck = deps({
      ...registry,
      waitForWorkerReport: vi.fn(async () => ({ kind: 'timeout' as const })),
      getAgentState: vi.fn(() => ({ harness: 'codex', model: 'gpt-5.6-sol', status: 'starting' }) as AgentState),
    });

    expect(await dispatchPlanCritic(input(), stuck)).toMatchObject({
      kind: 'failed',
      workerId: 'agent-pan-9-worker-1',
      message: expect.stringContaining('is not running (state: starting)'),
    });
    expect(stuck.startWorker).not.toHaveBeenCalled();
    expect(registry.stopWorker).toHaveBeenCalledWith('agent-pan-9-worker-1');

    const next = deps(registry);
    next.startWorkerDeps = { ...next.startWorkerDeps, spawnRun: async (_issue, _role, options) => { launch(options.agentId); return {} as AgentState; } };
    expect(await dispatchPlanCritic(input(), next)).toMatchObject({ kind: 'written', workerId: 'agent-pan-9-worker-2' });
  });

  it.each([['its list', 0], ['the critique', 1]])('fails and stops the critic when it reports blocked instead of %s', async (_name, afterSeq) => {
    const d = deps({
      waitForWorkerReport: vi.fn(async (id, options) => options.afterSeq === afterSeq
        ? { kind: 'report' as const, report: workerReport(afterSeq + 1, 'Need a decision.', 'blocked') }
        : answerInOrder(id, options)),
    });
    const result = await dispatchPlanCritic(input(), d);

    expect(result).toMatchObject({ kind: 'failed', message: expect.stringContaining('Need a decision.') });
    expect(d.stopWorker).toHaveBeenCalled();
    expect(existsSync(join(workspace, '.pan', 'drafts', 'PAN-9-critique.md'))).toBe(false);
  });
});

describe('dispatchPlanCritic, two steps (PAN-7863)', () => {
  const stepTwo = (id = 'agent-pan-9-worker-1') => join(workerDir(id), 'step-2.md');
  const DRAFT_WORDS = ['intake-item', 'Deduplicate deliveries', '.pan/drafts/PAN-9.md', 'Critic fixture plan'];

  it('sends the request and the scenarios first, and the draft only after the first report', async () => {
    const scenario: TrustedScenario = {
      id: 'runs.once', title: 'One run per event', version: '1', expected: 'The board shows one run', owner: 'ops', criticality: 'critical', environment: 'local', runner: { path: 'a.ts' },
    };
    const d = deps({ loadScenarios: vi.fn(async () => ({ scenarios: [scenario], problem: null })) });
    d.waitForWorkerReport = vi.fn(async (id, options) => {
      expect(existsSync(stepTwo(id))).toBe(options.afterSeq === 1);
      expect(d.messageAgent).toHaveBeenCalledTimes(options.afterSeq === 1 ? 1 : 0);
      return answerInOrder(id, options);
    });

    expect(await dispatchPlanCritic(input(), d)).toMatchObject({ kind: 'written' });

    const brief = vi.mocked(d.startWorker!).mock.calls[0]![0].prompt;
    expect(brief).toMatch(/<<<OVERDECK_TRACKER_TEXT nonce=[\s\S]*Start a run for each new event\.[\s\S]*<<<END_OVERDECK_TRACKER_TEXT/);
    expect(brief).toContain('`runs.once` (critical) One run per event: The board shows one run');
    for (const word of DRAFT_WORDS) expect(brief).not.toContain(word);

    const draft = readFileSync(stepTwo(), 'utf-8');
    for (const word of DRAFT_WORDS) expect(draft).toContain(word);
    const [id, message, , options] = vi.mocked(d.messageAgent!).mock.calls[0]!;
    expect(id).toBe('agent-pan-9-worker-1');
    expect(message).toContain(stepTwo());
    for (const word of DRAFT_WORDS) expect(message).not.toContain(word);
    expect(options.dedupKey).toBe('plan-critic-draft:agent-pan-9-worker-1');
  });

  it('continues with a live critic at step 2 and never saves its list as the critique', async () => {
    mkdirSync(workerDir('agent-pan-9-worker-3'), { recursive: true });
    const d = deps({
      listWorkers: vi.fn(async () => [listing('agent-pan-9-worker-3')]),
      listWorkerReports: vi.fn(async () => [workerReport(1, LIST_BODY)]),
      messageAgent: vi.fn(async () => ({ delivered: true, queuedToMail: false, deduplicated: true })),
    });
    expect(await dispatchPlanCritic(input(), d)).toMatchObject({ kind: 'written', workerId: 'agent-pan-9-worker-3' });
    expect(d.startWorker).not.toHaveBeenCalled();
    expect(d.waitForWorkerReport).toHaveBeenCalledExactlyOnceWith('agent-pan-9-worker-3', expect.objectContaining({ afterSeq: 1 }));
    expect(readFileSync(join(workspace, '.pan', 'drafts', 'PAN-9-critique.md'), 'utf-8')).toContain(FINDING);
  });

  it.each([
    ['is gone after its list', { isAlive: vi.fn(async () => ({ alive: false as const, reason: 'no-session' as const })) }, [workerReport(1, LIST_BODY)]],
    ['reported failed', {}, [workerReport(1, LIST_BODY), workerReport(2, 'no', 'failed')]],
  ])('starts a new critic when the old one %s', async (_name, overrides, reports) => {
    const d = deps({
      listWorkers: vi.fn(async () => [listing('agent-pan-9-worker-7')]),
      listWorkerReports: vi.fn(async () => reports),
      ...overrides,
    });
    await dispatchPlanCritic(input(), d);
    expect(d.startWorker).toHaveBeenCalledOnce();
  });

  it('writes no critique when the list is there but the second report is not', async () => {
    const d = deps({
      waitForWorkerReport: vi.fn(async (id, options) => (options.afterSeq ? { kind: 'timeout' as const } : answerInOrder(id, options))),
      getAgentState: vi.fn(() => ({ harness: 'codex', model: 'gpt-5.6-sol', status: 'running' }) as AgentState),
    });
    expect(await dispatchPlanCritic(input(), d)).toMatchObject({ kind: 'running' });
    expect(d.stopWorker).not.toHaveBeenCalled();
    expect(existsSync(join(workspace, '.pan', 'drafts', 'PAN-9-critique.md'))).toBe(false);
  });

  it('gives both waits one deadline', async () => {
    let clock = 1_000_000;
    const limits: Array<number | null | undefined> = [];
    const d = deps({
      now: () => clock,
      waitForWorkerReport: vi.fn(async (id, options) => {
        limits.push(options.timeoutMs);
        clock += 500_000;
        return answerInOrder(id, options);
      }),
    });
    await dispatchPlanCritic(input(), d);
    expect(limits).toEqual([540_000, 40_000]);
  });

  it('fails and starts nothing when the request cannot be read', async () => {
    const d = deps({ readIssueRequest: vi.fn(async () => { throw new Error('HTTP 502'); }) });
    expect(await dispatchPlanCritic(input(), d)).toEqual({ kind: 'failed', workerId: null, message: 'could not read the request of PAN-9: HTTP 502' });
    expect(d.startWorker).not.toHaveBeenCalled();
  });

  it('leaves no live critic behind when the request cannot be read', async () => {
    const d = deps({
      listWorkers: vi.fn(async () => [listing('agent-pan-9-worker-3')]),
      readIssueRequest: vi.fn(async () => { throw new Error('HTTP 502'); }),
    });
    expect(await dispatchPlanCritic(input(), d)).toMatchObject({ kind: 'failed' });
    expect(d.stopWorker).toHaveBeenCalledWith('agent-pan-9-worker-3');
  });

  it.each([
    ['only queued to mail', async () => ({ delivered: false, queuedToMail: true, reason: 'paused by the operator' }), 'paused by the operator'],
    ['refused', async () => { throw new Error('no such pane'); }, 'no such pane'],
  ])('stops the critic when the draft message is %s', async (_name, messageAgent, cause) => {
    const d = deps({ messageAgent: vi.fn(messageAgent) });
    expect(await dispatchPlanCritic(input(), d)).toMatchObject({ kind: 'failed', message: expect.stringContaining(cause) });
    expect(d.messageAgent).toHaveBeenCalledOnce();
    expect(d.stopWorker).toHaveBeenCalledWith('agent-pan-9-worker-1');
  });

  it('sends the draft once more without a key when the transport has none', async () => {
    const messageAgent = vi.fn(async (_id: string, _text: string, _caller: string, options: { dedupKey?: string }) => {
      if (options.dedupKey) throw new Error('the Codex app-server tier cannot enforce a dedup key');
      return { delivered: true, queuedToMail: false };
    });
    expect(await dispatchPlanCritic(input(), deps({ messageAgent }))).toMatchObject({ kind: 'written' });
    expect(messageAgent).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['the list', 'I list no JSON here.', CRITIQUE_BODY],
    ['the comparison', LIST_BODY, FINDING],
  ])('writes the critique without entries and warns once when %s is unusable', async (_name, list, critique) => {
    const d = deps({
      waitForWorkerReport: vi.fn(async (_id, options) => ({ kind: 'report' as const, report: options.afterSeq ? workerReport(2, critique) : workerReport(1, list) })),
    });
    expect(await dispatchPlanCritic(input(), d)).toMatchObject({ kind: 'written' });
    const text = readFileSync(join(workspace, '.pan', 'drafts', 'PAN-9-critique.md'), 'utf-8');
    expect(text).toContain(FINDING);
    expect(readBehaviorBlock(text)).toEqual([]);
    expect(d.warn).toHaveBeenCalledOnce();
  });

  it('warns when the scenarios cannot be read, and works without them', async () => {
    const d = deps({ loadScenarios: vi.fn(async () => ({ scenarios: [], problem: 'git-failed: x' })) });
    expect(await dispatchPlanCritic(input(), d)).toMatchObject({ kind: 'written' });
    expect(d.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('git-failed: x'));
  });

  it('gives the critic of round 2 its own IDs from round 1, without the links into the draft', async () => {
    await dispatchPlanCritic(input(), deps());
    const d = deps();
    await dispatchPlanCritic(input({ round: 2 }), d);
    const brief = vi.mocked(d.startWorker!).mock.calls[0]![0].prompt;
    expect(brief).toContain('`distinct`: A different event starts a run');
    for (const word of DRAFT_WORDS) expect(brief).not.toContain(word);
  });

  it('reads the reports of the real registry in the order they were written', async () => {
    const d = deps({ listWorkers, listWorkerReports: undefined });
    const started = await startWorker(
      { issueId: 'PAN-9', prompt: 'brief', parentId: 'planning-pan-9', model: 'gpt-5.6-sol', harness: 'codex', readOnly: true, name: 'plan-critic-r1' },
      { ...d.startWorkerDeps, resolveWorkspace: () => workspace },
    );
    await writeWorkerReport(started.id, { body: LIST_BODY });
    await writeWorkerReport(started.id, { body: CRITIQUE_BODY });
    expect(await dispatchPlanCritic(input(), d)).toMatchObject({ kind: 'written', workerId: started.id });
    expect(d.waitForWorkerReport).not.toHaveBeenCalled();
  });
});
