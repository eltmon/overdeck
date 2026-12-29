/**
 * PAN-7863: the plan that loses the second event. The three fixture plans go
 * through the real critic dispatch and the real critique step of finalize, with
 * a fake worker that sends the hand-written reports of the fixture.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { loadFixtureDir } from '../../../../evals/lib/fixtures.js';
import { parseMissingBehaviorCase, scoreMissingBehavior } from '../../../../evals/lib/missing-behavior-scorer.js';
import { runCritiqueStep } from '../../../cli/commands/plan-finalize.js';
import type { AgentState } from '../../agents/agent-state-read.js';
import { workerDir } from '../../agents/worker/ids.js';
import { behaviorRows } from '../../xbrief/expected-behaviors.js';
import type { XBriefDocument } from '../../xbrief/types.js';
import { dispatchPlanCritic } from '../plan-critic-dispatch.js';

const cases = Object.fromEntries(loadFixtureDir('evals/fixtures/missing-behavior').map(({ data }) => {
  const parsed = parseMissingBehaviorCase(data);
  return [parsed.id, parsed];
}));
const DISTINCT = 'A distinct event on the same issue starts a run';

let root: string;
let workspace: string;
let planPath: string;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'missing-behavior-'));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  workspace = join(root, 'feature-pan-9');
  planPath = join(workspace, '.overdeck', 'spec.vbrief.json');
  mkdirSync(join(workspace, '.pan', 'drafts'), { recursive: true });
  mkdirSync(join(workspace, '.overdeck'), { recursive: true });
  writeFileSync(join(workspace, '.pan', 'drafts', 'PAN-9.md'), '# PRD\n');
  stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const readPlan = (): XBriefDocument => JSON.parse(readFileSync(planPath, 'utf-8'));
const writePlan = (doc: XBriefDocument) => writeFileSync(planPath, JSON.stringify(doc));
const openRows = () => behaviorRows(readPlan()).filter((row) => row.state === 'open');

/** Finalize's critique step, with a critic that reports `comparison` in step 2. Resolves to the exit code, 0 when it goes on. */
async function finalize(name: string, comparison = cases[name]!.handWrittenReports.comparison): Promise<number> {
  const { request, handWrittenReports } = cases[name]!;
  const reports = [
    `\`\`\`json\n${JSON.stringify(handWrittenReports.list)}\n\`\`\``,
    `## footnote: no blocking findings\n\nRead the plan.\n\n\`\`\`json coverage\n${JSON.stringify(comparison)}\n\`\`\``,
  ];
  let code = 0;
  await runCritiqueStep({ issueId: 'PAN-9', workspacePath: workspace, planPath, doc: readPlan(), forced: true, json: false }, {
    resolvePlanCritic: async () => ({ ok: true, model: 'gpt-6-sol', harness: 'codex', family: 'gpt', plannerFamily: 'claude' }),
    getAgentState: () => null,
    loadConfig: () => ({ roles: { plan: { model: 'claude-opus-5-6' } }, workhorses: {} }) as never,
    env: {},
    exit: (async (exitCode: number) => { code = exitCode; }) as never,
    dispatchPlanCritic: (input) => dispatchPlanCritic(input, {
      startWorker: async () => {
        mkdirSync(workerDir('agent-pan-9-worker-1'), { recursive: true });
        return { id: 'agent-pan-9-worker-1', cwd: workspace, branch: null, paneReady: true };
      },
      waitForWorkerReport: async (_id, { afterSeq }) => {
        const seq = (afterSeq ?? 0) + 1;
        return { kind: 'report', report: { seq, at: '2026-12-28T00:00:00.000Z', status: 'done', body: reports[seq - 1]! } };
      },
      listWorkers: async () => [],
      isAlive: async () => ({ alive: true, paneAlive: true }),
      getAgentState: () => ({ harness: 'codex', model: 'gpt-6-sol', status: 'running' }) as AgentState,
      stopWorker: async () => {},
      readRoleText: async () => 'ROLE',
      readIssueRequest: async () => ({ source: 'github', text: request }),
      loadScenarios: async () => ({ scenarios: [], problem: null }),
      messageAgent: async () => ({ delivered: true, queuedToMail: false }),
      warn: (message) => { throw new Error(message); },
    }),
  });
  return code;
}

it('stops for the event that the plan loses, and goes on after a link to a new criterion', async () => {
  writePlan(cases.gap!.plan);
  expect(await finalize('gap')).toBe(5);
  expect(stderr.mock.calls.flat().join('\n')).toContain(DISTINCT);
  expect(openRows().map((row) => row.expected)).toEqual([DISTINCT]);
  expect(scoreMissingBehavior(openRows(), cases.gap!.expectedGaps)).toMatchObject({ missed: 0, falsePositives: 0 });

  const doc = readPlan();
  doc.plan.items[0]!.items!.push({
    id: 'event-intake.ac3', title: 'Given a different event on the same issue, when it arrives, then it starts its own run.', status: 'pending', metadata: { kind: 'acceptance_criterion' },
  });
  doc.plan.metadata!.expectedBehaviors!.find(({ id }) => id === 'distinct-event')!.decision = { type: 'covered', item: 'event-intake', criterion: 'event-intake.ac3', added: true };
  writePlan(doc);

  // A new criterion changes the draft, so the critic looks once more. It may still disagree; the decision is made.
  expect(await finalize('gap')).toBe(0);
  expect(openRows()).toEqual([]);
});

it.each(['covered', 'excluded'])('goes on at once for the plan where the second event is %s', async (name) => {
  writePlan(cases[name]!.plan);
  expect(await finalize(name)).toBe(0);
  expect(openRows()).toEqual([]);
  expect(behaviorRows(readPlan()).find(({ id }) => id === 'distinct-event')).toMatchObject({ state: name });
  expect(scoreMissingBehavior(openRows(), cases[name]!.expectedGaps)).toMatchObject({ missed: 0, falsePositives: 0 });
});
