/**
 * PAN-4341: the plan critique step in `pan plan finalize`.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runCritiqueStep, type CritiqueStepDeps } from '../../../src/cli/commands/plan-finalize.js';
import type { AgentState } from '../../../src/lib/agents/agent-state-read.js';
import { parseCritique, type CritiqueGateInput } from '../../../src/lib/planning/plan-critique.js';
import type { ExpectedBehavior, XBriefDocument } from '../../../src/lib/xbrief/types.js';

const DIGEST = 'c'.repeat(64);
const DOC: XBriefDocument = {
  xBRIEFInfo: { version: '0.8', created: '2026-12-28T00:00:00Z' },
  plan: {
    id: 'PAN-9',
    title: 'Fixture',
    status: 'draft',
    items: [{
      id: 'intake',
      title: 'Intake',
      status: 'pending',
      items: [{ id: 'intake.ac1', title: 'Given a new event then a run starts', status: 'pending', metadata: { kind: 'acceptance_criterion' } }],
    }],
    edges: [],
  },
};
const INPUT = { issueId: 'PAN-9', workspacePath: '/ws/feature-pan-9', planPath: '/ws/feature-pan-9/.overdeck/spec.vbrief.json', doc: DOC, forced: false, json: false };
const PRD = '/ws/feature-pan-9/.pan/drafts/PAN-9.md';

function gateInput(overrides: Partial<CritiqueGateInput> = {}): CritiqueGateInput {
  return { required: true, currentDigest: DIGEST, roundsUsed: 0, latest: null, prdText: '# PRD\n', ...overrides };
}

function critiqueRound1(body: string): CritiqueGateInput['latest'] {
  return { round: 1, critique: parseCritique(`plan-digest: ${DIGEST}\n\n${body}`) };
}

class ExitCalled extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

function deps(overrides: Partial<CritiqueStepDeps> = {}) {
  return {
    isPlanFlagged: vi.fn(async () => true),
    loadCritiqueGateInput: vi.fn(async () => ({ gateInput: gateInput(), prdPath: PRD, behaviors: [] })),
    resolvePlanCritic: vi.fn(async () => ({ ok: true as const, model: 'gpt-5.6-sol', harness: 'codex' as const, family: 'gpt', plannerFamily: 'claude' })),
    dispatchPlanCritic: vi.fn(async () => ({ kind: 'written' as const, path: `${PRD}-critique.md`, workerId: 'agent-pan-9-worker-1' })),
    getAgentState: vi.fn(() => ({ model: 'claude-opus-4-8' }) as AgentState),
    loadConfig: vi.fn(() => ({ roles: {}, workhorses: {} }) as never),
    env: {},
    exit: vi.fn(async (code: number): Promise<never> => {
      throw new ExitCalled(code);
    }),
    ...overrides,
  } satisfies CritiqueStepDeps;
}

let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
  stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function printed(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call) => call.join(' ')).join('\n');
}

describe('runCritiqueStep', () => {
  it('proceeds without a critic for an unflagged plan', async () => {
    const d = deps({ isPlanFlagged: vi.fn(async () => false) });
    expect(await runCritiqueStep(INPUT, d)).toEqual({ proceed: true, required: false });
    expect(d.loadCritiqueGateInput).not.toHaveBeenCalled();
    expect(d.dispatchPlanCritic).not.toHaveBeenCalled();
  });

  it('dispatches round 1 for a flagged plan without a critique, then proceeds on a non-blocking critique', async () => {
    const loadCritiqueGateInput = vi
      .fn()
      .mockResolvedValueOnce({ gateInput: gateInput(), prdPath: PRD, behaviors: [] })
      .mockResolvedValueOnce({ gateInput: gateInput({ roundsUsed: 1, latest: critiqueRound1('## footnote: fine\n') }), prdPath: PRD, behaviors: [] });
    const d = deps({ loadCritiqueGateInput });

    expect(await runCritiqueStep(INPUT, d)).toEqual({ proceed: true, required: true });
    expect(d.dispatchPlanCritic).toHaveBeenCalledWith(
      expect.objectContaining({ round: 1, prdPath: PRD, doc: DOC, parentId: 'planning-pan-9' }),
    );
    expect(d.resolvePlanCritic).toHaveBeenCalledWith(expect.objectContaining({ plannerModel: 'claude-opus-4-8' }));
    expect(d.exit).not.toHaveBeenCalled();
  });

  it('exits 5 naming an unanswered blocks-the-design finding', async () => {
    const d = deps({
      loadCritiqueGateInput: vi.fn(async () => ({
        gateInput: gateInput({ roundsUsed: 1, latest: critiqueRound1('## blocks-the-design: Missing rollback\n') }),
        prdPath: PRD,
        behaviors: [],
      })),
    });

    await expect(runCritiqueStep(INPUT, d)).rejects.toThrow('exit 5');
    expect(d.dispatchPlanCritic).not.toHaveBeenCalled();
    expect(printed(stderr)).toContain('Missing rollback');
  });

  it('exits 5 naming roles.plan.sub.critic.model when the critic is not configured', async () => {
    const d = deps({
      resolvePlanCritic: vi.fn(async () => ({
        ok: false as const,
        reason: 'critic-not-configured' as const,
        message: 'Plan critic not configured: set roles.plan.sub.critic.model in ~/.overdeck/config.yaml',
      })),
    });

    await expect(runCritiqueStep(INPUT, d)).rejects.toThrow('exit 5');
    expect(d.dispatchPlanCritic).not.toHaveBeenCalled();
    expect(printed(stderr)).toContain('roles.plan.sub.critic.model');
  });

  it('prints the JSON refusal on stdout with --json', async () => {
    const d = deps({
      dispatchPlanCritic: vi.fn(async () => ({ kind: 'running' as const, workerId: 'agent-pan-9-worker-1', message: 'critic still running' })),
    });

    await expect(runCritiqueStep({ ...INPUT, json: true }, d)).rejects.toThrow('exit 5');
    const payload = JSON.parse(printed(stdout));
    expect(payload).toMatchObject({ success: false, error: 'Plan critique gate failed', message: 'critic still running' });
    expect(payload.critiqueGate).toMatchObject({ kind: 'missing', nextRound: 1 });
  });

  it('refuses a flagged plan without a workspace PRD', async () => {
    const d = deps({ loadCritiqueGateInput: vi.fn(async () => ({ gateInput: gateInput({ prdText: null }), prdPath: null, behaviors: [] })) });
    await expect(runCritiqueStep(INPUT, d)).rejects.toThrow('exit 5');
    expect(printed(stderr)).toContain('.pan/drafts/pan-9.md');
  });
});

describe('runCritiqueStep, the critic\'s expected behaviors (PAN-7863)', () => {
  let dir: string;
  let planPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'finalize-critic-'));
    planPath = join(dir, 'spec.vbrief.json');
    writeFileSync(planPath, JSON.stringify(DOC));
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const gap = (id: string, overrides: Partial<ExpectedBehavior> = {}): ExpectedBehavior =>
    ({ id, expected: `Result ${id}`, basis: 'inferred', source: { type: 'request', quote: 'each new event' }, foundBy: 'critic', ...overrides });
  const recorded = (): ExpectedBehavior[] => JSON.parse(readFileSync(planPath, 'utf-8')).plan.metadata?.expectedBehaviors ?? [];
  const decide = (decision: ExpectedBehavior['decision']) => {
    const doc = JSON.parse(readFileSync(planPath, 'utf-8'));
    doc.plan.metadata.expectedBehaviors = recorded().map((entry) => ({ ...entry, decision }));
    writeFileSync(planPath, JSON.stringify(doc));
  };
  const run = (d: ReturnType<typeof deps>, overrides: Partial<typeof INPUT> = {}) =>
    runCritiqueStep({ ...INPUT, planPath, doc: JSON.parse(readFileSync(planPath, 'utf-8')), ...overrides }, d);
  /** A critique for the draft as it is, with these entries. */
  const critiqued = (behaviors: ExpectedBehavior[], body = '## footnote: fine\n', overrides: Partial<CritiqueGateInput> = {}) =>
    deps({ loadCritiqueGateInput: vi.fn(async () => ({ gateInput: gateInput({ roundsUsed: 1, latest: critiqueRound1(body), ...overrides }), prdPath: PRD, behaviors })) });

  it('records a new gap, stops once and proceeds on the next run with the entry still open', async () => {
    const loadCritiqueGateInput = vi.fn()
      .mockResolvedValueOnce({ gateInput: gateInput(), prdPath: PRD, behaviors: [] })
      .mockResolvedValue({ gateInput: gateInput({ roundsUsed: 1, latest: critiqueRound1('## footnote: fine\n') }), prdPath: PRD, behaviors: [gap('distinct')] });
    const d = deps({ loadCritiqueGateInput });

    await expect(run(d)).rejects.toThrow('exit 5');
    expect(recorded()).toEqual([gap('distinct')]);
    const text = printed(stderr);
    expect(text).toContain('distinct: Result distinct');
    expect(text).toContain('owner: none');
    expect(text).toContain('"decision" in plan.metadata.expectedBehaviors of .overdeck/spec.vbrief.json');
    expect(text).toContain('Do not add scope that the request does not need.');

    expect(await run(d)).toEqual({ proceed: true, required: true });
    expect(d.dispatchPlanCritic).toHaveBeenCalledOnce();
  });

  it('shows a gap and an unanswered finding in one refusal', async () => {
    await expect(run(critiqued([gap('distinct')], '## blocks-the-design: Missing rollback\n'))).rejects.toThrow('exit 5');
    expect(printed(stderr)).toContain('Missing rollback');
    expect(printed(stderr)).toContain('distinct: Result distinct');
  });

  it('returns the new rows with --json', async () => {
    await expect(run(critiqued([gap('distinct')]), { json: true })).rejects.toThrow('exit 5');
    expect(JSON.parse(printed(stdout))).toMatchObject({
      success: false,
      error: 'Plan critique gate failed',
      message: expect.stringContaining('Answer each one'),
      critiqueGate: { kind: 'answered' },
      expectedBehaviors: [{ id: 'distinct', state: 'open', foundBy: 'critic' }],
    });
  });

  it('does not stop for a behavior that the critic found covered', async () => {
    const covered = gap('repeat', { decision: { type: 'covered', item: 'intake', criterion: 'intake.ac1' } });
    expect(await run(critiqued([covered]))).toEqual({ proceed: true, required: true });
    expect(recorded()).toEqual([covered]);
  });

  it('does not raise a decided entry again in round 2, and gives the critic the recorded list', async () => {
    await expect(run(critiqued([gap('distinct')]))).rejects.toThrow('exit 5');
    decide({ type: 'excluded', reason: 'one run per issue' });

    const loadCritiqueGateInput = vi.fn()
      .mockResolvedValueOnce({ gateInput: gateInput({ roundsUsed: 1, currentDigest: 'd'.repeat(64), latest: critiqueRound1('') }), prdPath: PRD, behaviors: [gap('distinct')] })
      .mockResolvedValue({
        gateInput: gateInput({ roundsUsed: 2, latest: critiqueRound1('') }),
        prdPath: PRD,
        behaviors: [gap('distinct'), gap('distinct'), gap('renamed', { expected: 'result  DISTINCT' })],
      });
    const d = deps({ loadCritiqueGateInput });
    expect(await run(d)).toEqual({ proceed: true, required: true });
    expect(d.dispatchPlanCritic).toHaveBeenCalledWith(expect.objectContaining({ round: 2 }));
    expect(vi.mocked(d.dispatchPlanCritic).mock.calls[0]![0 as never]).toMatchObject({ doc: { plan: { metadata: { expectedBehaviors: [{ id: 'distinct' }] } } } });
    expect(recorded()).toEqual([gap('distinct', { decision: { type: 'excluded', reason: 'one run per issue' } })]);
  });

  it('imports what an earlier run left in a stale critique before it starts another round', async () => {
    const d = critiqued([gap('distinct')], '', { currentDigest: 'd'.repeat(64) });
    await expect(run(d)).rejects.toThrow('exit 5');
    expect(d.dispatchPlanCritic).not.toHaveBeenCalled();
    expect(recorded()).toHaveLength(1);
  });

  it('leaves the draft alone when the critique brings nothing new', async () => {
    const before = readFileSync(planPath, 'utf-8');
    expect(await run(critiqued([]))).toEqual({ proceed: true, required: true });
    expect(readFileSync(planPath, 'utf-8')).toBe(before);
  });
});
