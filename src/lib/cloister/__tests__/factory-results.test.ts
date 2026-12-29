import { describe, expect, it, vi } from 'vitest';

import type { ProjectConfig } from '../../projects.js';
import type { TrustedScenario } from '../../xbrief/factory-cases.js';
import type { XBriefDocument } from '../../xbrief/types.js';
import type { StoredFollowUp } from '../acceptance-follow-up-store.js';
import type { AcceptanceReceipt } from '../factory-receipts.js';
import {
  ACCEPTANCE_READ_CONCURRENCY,
  assessCriterion,
  buildIssueAcceptanceView,
  buildProjectAcceptanceView,
  resolveAcceptanceHead,
  summarizeReceipt,
  type AcceptanceViewDeps,
} from '../factory-results.js';

const liveness = vi.hoisted(() => ({ isAlive: vi.fn() }));
vi.mock('../../agents/liveness.js', async (importOriginal) => ({ ...(await importOriginal<object>()), isAlive: liveness.isAlive }));

const PROJECT_PATH = '/projects/proj';
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const REF = { itemId: 'intake', subItemId: 'intake.ac1', scenarioId: 'alpha', digest: 'sha256:alpha' };

const SCENARIO: TrustedScenario = {
  id: 'alpha',
  title: 'alpha',
  version: '1',
  expected: 'expected',
  owner: 'qa',
  criticality: 'high',
  environment: 'local',
  runner: { path: 'acceptance/alpha.mjs' },
};

let counter = 0;
function receipt(overrides: Partial<AcceptanceReceipt> = {}): AcceptanceReceipt {
  counter += 1;
  return {
    version: 1,
    evaluationId: `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`,
    projectKey: 'proj',
    issueId: 'PAN-1',
    criterion: { itemId: REF.itemId, subItemId: REF.subItemId },
    scenarioId: 'alpha',
    scenarioDigest: REF.digest,
    environment: 'local',
    scenario: SCENARIO,
    commit: B,
    repoKey: 'proj',
    baseCommit: 'c'.repeat(40),
    outcome: 'pass',
    observations: [{ name: 'runs', expected: '1 run(s), 0 rejected', actual: '1 run(s), 0 rejected', passed: true }],
    fixtures: { digest: 'sha256:fx', kinds: [] },
    evaluator: {
      kind: 'process',
      interpreter: 'node',
      runnerPath: 'acceptance/alpha.mjs',
      runnerBlob: null,
      timeoutMs: 300_000,
      exitCode: 0,
      durationMs: 1200,
    },
    startedAt: '2026-12-01T10:00:00.000Z',
    finishedAt: '2026-12-01T10:00:01.000Z',
    evidence: { uri: 'overdeck-evidence://proj/PAN-1/x', files: [{ name: 'evaluator.log', bytes: 10, sha256: 'h' }], dropped: [] },
    ...overrides,
  };
}

function ac(id: string, scenarioId?: string, digest?: string) {
  return {
    id,
    title: `Title of ${id}`,
    status: 'pending',
    metadata: {
      kind: 'acceptance_criterion',
      ...(scenarioId ? { scenario: scenarioId } : {}),
      ...(digest ? { scenarioDigest: digest } : {}),
    },
  };
}

function plan(): XBriefDocument {
  return {
    plan: {
      items: [
        {
          id: 'intake',
          title: 'intake',
          status: 'pending',
          items: [ac('intake.ac1', 'alpha', 'sha256:alpha'), ac('intake.ac2'), ac('intake.ac3', 'gamma')],
        },
      ],
    },
  } as unknown as XBriefDocument;
}

function project(enabled: boolean): ProjectConfig {
  return { name: 'proj', path: PROJECT_PATH, verification: { acceptance: { enabled } } } as ProjectConfig;
}

function deps(overrides: Partial<AcceptanceViewDeps> = {}): AcceptanceViewDeps {
  return {
    project: vi.fn((key: string) => (key === 'proj' ? { path: PROJECT_PATH, config: project(true) } : null)),
    projectOfIssue: vi.fn(() => 'proj'),
    readPlan: vi.fn(async () => plan()),
    git: vi.fn(async () => `${B}\n`),
    exists: vi.fn(async () => true),
    listReceipts: vi.fn(async () => []),
    listFollowUps: vi.fn(async () => []),
    ...overrides,
  };
}

describe('assessCriterion (D-2)', () => {
  const head = { sha: B, source: 'workspace' as const };

  it('is absent with no receipts', () => {
    const view = assessCriterion({ ref: REF, title: 't', receipts: [], head });
    expect(view).toMatchObject({ status: 'absent', reason: null, receipt: null, receiptCount: 0 });
  });

  it('marks a pass at an older commit stale, never passed (ac1)', () => {
    const old = receipt({ commit: A, outcome: 'pass' });
    const view = assessCriterion({ ref: REF, title: 't', receipts: [old], head });
    expect(view.status).toBe('stale');
    expect(view.reason).toBe('older-commit');
    expect(view.receipt?.commit).toBe(A);
  });

  it('matches the head before taking the newest receipt (ac2)', () => {
    const atHead = receipt({ commit: B, outcome: 'pass', finishedAt: '2026-12-01T10:00:00.000Z' });
    const newerReplay = receipt({ commit: A, outcome: 'fail', replayOf: 'x', finishedAt: '2026-12-02T10:00:00.000Z' });
    const view = assessCriterion({ ref: REF, title: 't', receipts: [newerReplay, atHead], head });
    expect(view.status).toBe('passed');
    expect(view.receipt?.evaluationId).toBe(atHead.evaluationId);
    expect(view.receiptCount).toBe(2);
  });

  it('is failed for a fail at the head', () => {
    const view = assessCriterion({ ref: REF, title: 't', receipts: [receipt({ outcome: 'fail' })], head });
    expect(view.status).toBe('failed');
  });

  it('covers head-unknown, unknown outcome, scenario change and absence (ac3)', () => {
    const pass = receipt({ outcome: 'pass' });
    expect(assessCriterion({ ref: REF, title: 't', receipts: [pass], head: null })).toMatchObject({
      status: 'unavailable',
      reason: 'head-unknown',
      receipt: { evaluationId: pass.evaluationId },
    });

    const timedOut = receipt({ outcome: 'unknown', reason: 'timeout' });
    expect(assessCriterion({ ref: REF, title: 't', receipts: [timedOut], head })).toMatchObject({
      status: 'unavailable',
      reason: 'timeout',
    });

    const otherDigest = receipt({ scenarioDigest: 'sha256:other' });
    expect(assessCriterion({ ref: REF, title: 't', receipts: [otherDigest], head })).toMatchObject({
      status: 'stale',
      reason: 'scenario-changed',
    });

    expect(assessCriterion({ ref: REF, title: 't', receipts: [], head })).toMatchObject({ status: 'absent' });
  });

  it('ignores receipts of another criterion', () => {
    const other = receipt({ criterion: { itemId: 'intake', subItemId: 'intake.ac9' } });
    expect(assessCriterion({ ref: REF, title: 't', receipts: [other], head }).status).toBe('absent');
  });
});

describe('summarizeReceipt', () => {
  it('copies the listed fields and derives replayable', () => {
    const r = receipt({ replayOf: 'abc', reason: 'assertion-failed', detail: 'd' });
    expect(summarizeReceipt(r)).toEqual({
      evaluationId: r.evaluationId,
      scenarioDigest: r.scenarioDigest,
      replayOf: 'abc',
      commit: B,
      outcome: 'pass',
      reason: 'assertion-failed',
      detail: 'd',
      observations: r.observations,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
      durationMs: 1200,
      evidence: [{ name: 'evaluator.log', bytes: 10 }],
      dropped: [],
      replayable: true,
    });
    expect(summarizeReceipt(receipt({ fixtures: null })).replayable).toBe(false);
    expect(summarizeReceipt(receipt({ scenario: null })).replayable).toBe(false);
    expect(summarizeReceipt(receipt({ baseCommit: null })).replayable).toBe(false);
  });
});

describe('resolveAcceptanceHead (D-3, ac4)', () => {
  const ws = `${PROJECT_PATH}/workspaces/feature-pan-1`;
  const branchArgs = ['rev-parse', '--verify', '--quiet', 'refs/heads/feature/pan-1^{commit}'];
  const remoteArgs = ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/feature/pan-1^{commit}'];

  it('uses the workspace when its directory exists', async () => {
    const git = vi.fn(async () => `${A}\n`);
    const head = await resolveAcceptanceHead(PROJECT_PATH, 'PAN-1', { exists: async () => true, git });
    expect(head).toEqual({ sha: A, source: 'workspace' });
    expect(git.mock.calls).toEqual([[ws, ['rev-parse', 'HEAD']]]);
  });

  it('falls back to the branch, then the remote branch, then null', async () => {
    const answers = new Map<string, string | null>([[branchArgs.join(' '), `${B}\n`]]);
    const git = vi.fn(async (_cwd: string, args: string[]) => answers.get(args.join(' ')) ?? null);
    expect(await resolveAcceptanceHead(PROJECT_PATH, 'PAN-1', { exists: async () => false, git })).toEqual({
      sha: B,
      source: 'branch',
    });

    answers.clear();
    answers.set(remoteArgs.join(' '), A);
    git.mockClear();
    expect(await resolveAcceptanceHead(PROJECT_PATH, 'PAN-1', { exists: async () => true, git })).toEqual({
      sha: A,
      source: 'remote-branch',
    });
    expect(git.mock.calls).toEqual([
      [ws, ['rev-parse', 'HEAD']],
      [PROJECT_PATH, branchArgs],
      [PROJECT_PATH, remoteArgs],
    ]);

    answers.clear();
    expect(await resolveAcceptanceHead(PROJECT_PATH, 'PAN-1', { exists: async () => false, git })).toBeNull();
  });

  it('ignores output that is not a 40-hex SHA', async () => {
    const git = vi.fn(async () => 'fatal: not a git repository');
    expect(await resolveAcceptanceHead(PROJECT_PATH, 'PAN-1', { exists: async () => true, git })).toBeNull();
  });
});

describe('buildIssueAcceptanceView', () => {
  it('joins the plan, head and permitted receipts', async () => {
    const own = receipt({ outcome: 'fail' });
    const otherIssue = receipt({ issueId: 'PAN-2', outcome: 'pass' });
    const otherProject = receipt({ projectKey: 'other', outcome: 'pass' });
    const notInPlan = receipt({ criterion: { itemId: 'intake', subItemId: 'intake.ac2' } });
    const d = deps({ listReceipts: vi.fn(async () => [otherIssue, otherProject, notInPlan, own]) });

    const view = await buildIssueAcceptanceView('proj', PROJECT_PATH, 'pan-1', d);
    expect(view.status).toBe('ready');
    if (view.status !== 'ready') return;
    expect(view.issueId).toBe('PAN-1');
    expect(view.head).toEqual({ sha: B, source: 'workspace' });
    expect(view.criteria.map((c) => [c.subItemId, c.title, c.status, c.receiptCount])).toEqual([
      ['intake.ac1', 'Title of intake.ac1', 'failed', 1],
      ['intake.ac3', 'Title of intake.ac3', 'absent', 0],
    ]);
    expect(view.counts).toEqual({ passed: 0, failed: 1, absent: 1, stale: 0, unavailable: 0 });
    expect(d.readPlan).toHaveBeenCalledWith(PROJECT_PATH, 'PAN-1');
    expect(d.listReceipts).toHaveBeenCalledWith('proj', 'PAN-1');
  });

  it('answers not-in-project without reading anything', async () => {
    const d = deps({ projectOfIssue: vi.fn(() => 'other') });
    expect(await buildIssueAcceptanceView('proj', PROJECT_PATH, 'PAN-1', d)).toEqual({
      issueId: 'PAN-1',
      status: 'unavailable',
      reason: 'not-in-project',
    });
    expect(d.readPlan).not.toHaveBeenCalled();
    expect(d.listReceipts).not.toHaveBeenCalled();
  });

  it('answers no-plan, plan-unreadable and error', async () => {
    expect(await buildIssueAcceptanceView('proj', PROJECT_PATH, 'PAN-1', deps({ readPlan: vi.fn(async () => null) }))).toMatchObject({
      status: 'unavailable',
      reason: 'no-plan',
    });
    const unreadable = deps({ readPlan: vi.fn(async () => Promise.reject(new Error('bad yaml'))) });
    expect(await buildIssueAcceptanceView('proj', PROJECT_PATH, 'PAN-1', unreadable)).toMatchObject({ reason: 'plan-unreadable' });
    const broken = deps({ listReceipts: vi.fn(async () => Promise.reject(new Error('EIO'))) });
    expect(await buildIssueAcceptanceView('proj', PROJECT_PATH, 'PAN-1', broken)).toMatchObject({ reason: 'error' });
  });
});

describe('follow-ups in the view (PAN-7865)', () => {
  function followUp(number: number, overrides: Partial<StoredFollowUp> = {}, subItemId = REF.subItemId): StoredFollowUp {
    return {
      record: {
        version: 1, number, projectKey: 'proj', issueId: 'PAN-1', criterion: { itemId: REF.itemId, subItemId }, scenarioId: 'alpha', scenarioDigest: REF.digest,
        evaluationId: 'e1', receiptKey: 'secret key', commit: A, observations: [{ name: 'runs', expected: '1', actual: '2', passed: false }],
        target: 'agent-pan-1', sentBy: 'conv-lead', message: 'message text', createdAt: '2026-12-01T11:00:00.000Z',
      },
      outcome: { state: 'delivered', reason: null, at: 'x' },
      answers: [],
      ...overrides,
    };
  }

  it('lists the follow-ups of each criterion with delivery and answers, and no message or answer text', async () => {
    const answered = followUp(1, { answers: [{ seq: 1, status: 'done', body: 'answer text', from: 'agent-pan-1', commit: B, at: 'y' }] });
    const d = deps({ listFollowUps: vi.fn(async () => [answered, followUp(2, {}, 'intake.ac3'), followUp(3, { outcome: null })]) });
    const view = await buildIssueAcceptanceView('proj', PROJECT_PATH, 'PAN-1', d);
    if (view.status !== 'ready') throw new Error(view.reason);
    expect(view.criteria.map((c) => c.followUps.map((f) => f.number))).toEqual([[1, 3], [2]]);
    expect(view.criteria[0]?.followUps[0]).toEqual({
      number: 1, target: 'agent-pan-1', commit: A, evaluationId: 'e1', scenarioDigest: REF.digest,
      observations: [{ name: 'runs', expected: '1', actual: '2', passed: false }], sentBy: 'conv-lead', createdAt: '2026-12-01T11:00:00.000Z',
      delivery: { state: 'delivered', reason: null }, answers: [{ seq: 1, status: 'done', commit: B, at: 'y' }],
    });
    expect(view.criteria[0]?.followUps[1]?.delivery).toEqual({ state: 'unknown', reason: null });
    expect(JSON.stringify(view)).not.toMatch(/message text|answer text/);
  });

  it('keeps an old pass stale after a delivered and answered follow-up', async () => {
    const answered = followUp(1, { answers: [{ seq: 1, status: 'done', body: 'fixed', from: 'agent-pan-1', commit: B, at: 'y' }] });
    const d = deps({ listReceipts: vi.fn(async () => [receipt({ commit: A, outcome: 'pass' })]), listFollowUps: vi.fn(async () => [answered]) });
    const view = await buildIssueAcceptanceView('proj', PROJECT_PATH, 'PAN-1', d);
    expect(view).toMatchObject({ criteria: [{ status: 'stale', followUps: [{ number: 1 }] }, { status: 'absent' }] });
  });

  it('shows no follow-ups when they cannot be read, and the results all the same', async () => {
    const d = deps({ listFollowUps: vi.fn(async () => Promise.reject(new Error('EIO'))) });
    const view = await buildIssueAcceptanceView('proj', PROJECT_PATH, 'PAN-1', d);
    expect(view).toMatchObject({ status: 'ready', criteria: [{ followUps: [] }, { followUps: [] }] });
  });

  it('makes no liveness probe for a read of 25 issues (NFR-3)', async () => {
    const d = deps({ listFollowUps: vi.fn(async () => [followUp(1)]) });
    await buildProjectAcceptanceView('proj', Array.from({ length: 25 }, (_, i) => `PAN-${i + 1}`), d);
    expect(d.listFollowUps).toHaveBeenCalledTimes(25);
    expect(liveness.isAlive).not.toHaveBeenCalled();
  });
});

describe('buildProjectAcceptanceView (ac5)', () => {
  it('is null for an unknown project', async () => {
    expect(await buildProjectAcceptanceView('nope', ['PAN-1'], deps())).toBeNull();
  });

  it('answers a disabled project without reading the plan, git or the store', async () => {
    const d = deps({ project: vi.fn(() => ({ path: PROJECT_PATH, config: project(false) })) });
    expect(await buildProjectAcceptanceView('proj', ['PAN-1', 'PAN-2'], d)).toEqual({ projectKey: 'proj', enabled: false, issues: {} });
    expect(d.readPlan).not.toHaveBeenCalled();
    expect(d.git).not.toHaveBeenCalled();
    expect(d.exists).not.toHaveBeenCalled();
    expect(d.listReceipts).not.toHaveBeenCalled();
  });

  it('builds at most four issues at once and collapses duplicates', async () => {
    const pending: Array<() => void> = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const readPlan = vi.fn(
      () =>
        new Promise<XBriefDocument | null>((resolve) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          pending.push(() => {
            inFlight -= 1;
            resolve(null);
          });
        }),
    );
    const d = deps({ readPlan });
    const done = buildProjectAcceptanceView('proj', ['PAN-1', 'PAN-2', 'pan-2', 'PAN-3', 'PAN-4', 'PAN-5', 'PAN-6'], d);

    const flush = async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };
    await flush();
    expect(readPlan).toHaveBeenCalledTimes(ACCEPTANCE_READ_CONCURRENCY);
    while (pending.length > 0) {
      pending.shift()?.();
      await flush();
    }
    const view = await done;
    expect(maxInFlight).toBeLessThanOrEqual(ACCEPTANCE_READ_CONCURRENCY);
    expect(readPlan).toHaveBeenCalledTimes(6);
    expect(Object.keys(view?.issues ?? {})).toEqual(['PAN-1', 'PAN-2', 'PAN-3', 'PAN-4', 'PAN-5', 'PAN-6']);
    expect(view?.issues['PAN-1']).toMatchObject({ status: 'unavailable', reason: 'no-plan' });
  });

  it('excludes receipts of another project or issue from receiptCount', async () => {
    const d = deps({
      listReceipts: vi.fn(async () => [receipt(), receipt({ projectKey: 'other' }), receipt({ issueId: 'PAN-9' })]),
    });
    const view = await buildProjectAcceptanceView('proj', ['PAN-1'], d);
    const issue = view?.issues['PAN-1'];
    expect(issue?.status).toBe('ready');
    if (issue?.status !== 'ready') return;
    expect(issue.criteria[0]).toMatchObject({ status: 'passed', receiptCount: 1 });
  });
});
