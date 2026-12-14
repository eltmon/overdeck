/** PAN-6515: the acceptance results routes the Work UI reads (D-1, D-7, D-9 and the response table). */
import { Option } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpServerResponse } from 'effect/unstable/http';

import type { AcceptanceReceipt } from '../../../lib/cloister/factory-receipts.js';
import type { AcceptanceViewDeps } from '../../../lib/cloister/factory-results.js';
import type { ReplayResult } from '../../../lib/cloister/factory-runner.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import type { ProjectConfig } from '../../../lib/projects.js';
import type { XBriefDocument } from '../../../lib/xbrief/types.js';
import { requiredScopeFor } from '../route-scopes.js';
import { _resetDashboardSessionTokenForTests, rejectUnsafeDashboardMutationRequest } from '../routes/dashboard-auth.js';
import {
  REPLAY_RESULT_TTL_MS,
  handleAcceptanceRead,
  handleAcceptanceReplay,
  replayJobsForIssue,
  type FactoryResultsRouteDeps,
  type ReplayJobRegistry,
} from '../routes/factory-results.js';

const PROJECT_PATH = '/projects/proj';

function plan(): XBriefDocument {
  return {
    plan: {
      items: [
        {
          id: 'intake',
          title: 'intake',
          status: 'pending',
          items: [{ id: 'intake.ac1', title: 'ac1', status: 'pending', metadata: { kind: 'acceptance_criterion', scenario: 'alpha' } }],
        },
      ],
    },
  } as unknown as XBriefDocument;
}

function deps(enabled = true, overrides: Partial<AcceptanceViewDeps> = {}): AcceptanceViewDeps {
  const config = { name: 'proj', path: PROJECT_PATH, verification: { acceptance: { enabled } } } as ProjectConfig;
  return {
    project: vi.fn((key: string) => (key === 'proj' ? { path: PROJECT_PATH, config } : null)),
    projectOfIssue: vi.fn(() => 'proj'),
    readPlan: vi.fn(async () => plan()),
    git: vi.fn(async () => null),
    exists: vi.fn(async () => false),
    listReceipts: vi.fn(async () => []),
    ...overrides,
  };
}

async function read(response: HttpServerResponse.HttpServerResponse): Promise<{ status: number; json: Record<string, unknown> }> {
  return { status: response.status, json: JSON.parse(await HttpServerResponse.toWeb(response).text()) as Record<string, unknown> };
}

describe('GET /api/projects/:projectKey/acceptance (PAN-6515)', () => {
  it('answers 404 unknown-project for an unregistered project (ac1)', async () => {
    expect(await read(await handleAcceptanceRead('nope', 'PAN-1', deps()))).toEqual({ status: 404, json: { error: 'unknown-project' } });
  });

  it('answers 400 invalid-issues for too many IDs or a bad ID, and builds nothing (ac2)', async () => {
    const tooMany = deps();
    const ids = Array.from({ length: 26 }, (_, i) => `PAN-${i + 1}`).join(',');
    expect(await read(await handleAcceptanceRead('proj', ids, tooMany))).toEqual({ status: 400, json: { error: 'invalid-issues' } });
    const badId = deps();
    expect(await read(await handleAcceptanceRead('proj', 'pan-1/..', badId))).toEqual({ status: 400, json: { error: 'invalid-issues' } });
    for (const d of [tooMany, badId]) {
      expect(d.project).not.toHaveBeenCalled();
      expect(d.readPlan).not.toHaveBeenCalled();
      expect(d.listReceipts).not.toHaveBeenCalled();
    }
  });

  it('answers a disabled project with enabled false and no issues (ac3)', async () => {
    const d = deps(false);
    expect(await read(await handleAcceptanceRead('proj', 'PAN-1', d))).toEqual({
      status: 200,
      json: { projectKey: 'proj', enabled: false, issues: {} },
    });
    expect(d.readPlan).not.toHaveBeenCalled();
  });

  it('collapses duplicate IDs and gives ready views a replays list (ac3)', async () => {
    const { status, json } = await read(await handleAcceptanceRead('proj', 'PAN-1, pan-1', deps()));
    expect(status).toBe(200);
    expect(json.enabled).toBe(true);
    const issues = json.issues as Record<string, Record<string, unknown>>;
    expect(Object.keys(issues)).toEqual(['PAN-1']);
    expect(issues['PAN-1']).toMatchObject({ issueId: 'PAN-1', status: 'ready', head: null, replays: [] });
  });

  it('answers an empty issues map when no issues are named', async () => {
    expect(await read(await handleAcceptanceRead('proj', null, deps()))).toEqual({
      status: 200,
      json: { projectKey: 'proj', enabled: true, issues: {} },
    });
  });

  it('keeps unavailable views without a replays list', async () => {
    const { json } = await read(await handleAcceptanceRead('proj', 'PAN-1', deps(true, { readPlan: vi.fn(async () => null) })));
    expect((json.issues as Record<string, unknown>)['PAN-1']).toEqual({ issueId: 'PAN-1', status: 'unavailable', reason: 'no-plan' });
  });

  it('requires read:state (ac4)', () => {
    expect(requiredScopeFor('GET', '/api/projects/p/acceptance')).toBe('read:state');
  });
});

const EVAL_ID = '11111111-1111-4111-8111-111111111111';
const NEW_EVAL_ID = '22222222-2222-4222-8222-222222222222';

function storedReceipt(overrides: Partial<AcceptanceReceipt> = {}): AcceptanceReceipt {
  return {
    version: 1,
    evaluationId: EVAL_ID,
    projectKey: 'proj',
    issueId: 'PAN-1',
    criterion: { itemId: 'intake', subItemId: 'intake.ac1' },
    scenarioId: 'alpha',
    scenarioDigest: '',
    environment: 'local',
    scenario: { id: 'alpha' } as AcceptanceReceipt['scenario'],
    commit: 'a'.repeat(40),
    repoKey: 'proj',
    baseCommit: 'b'.repeat(40),
    outcome: 'fail',
    observations: [],
    fixtures: { digest: 'sha256:fx', kinds: [] },
    evaluator: { kind: 'process', interpreter: 'node', runnerPath: null, runnerBlob: null, timeoutMs: 1, exitCode: 1, durationMs: 1 },
    startedAt: '2026-12-01T10:00:00.000Z',
    finishedAt: '2026-12-01T10:00:01.000Z',
    evidence: { uri: `overdeck-evidence://proj/PAN-1/${EVAL_ID}`, files: [], dropped: [] },
    ...overrides,
  };
}

function replayDeps(overrides: Partial<FactoryResultsRouteDeps> = {}): FactoryResultsRouteDeps & { registry: ReplayJobRegistry } {
  return {
    ...deps(),
    readReceipt: vi.fn(async () => storedReceipt()),
    replay: vi.fn(() => new Promise<ReplayResult>(() => undefined)),
    now: () => Date.now(),
    registry: { entries: [] },
    authorize: () => null,
    ...overrides,
  } as FactoryResultsRouteDeps & { registry: ReplayJobRegistry };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('POST /api/projects/:projectKey/acceptance/:issueId/:evaluationId/replay (PAN-6515)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-14T10:00:00.000Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts one replay per receipt key and refuses a second while it runs (ac1)', async () => {
    const d = replayDeps();
    const first = await read(await handleAcceptanceReplay('proj', 'pan-1', EVAL_ID, d));
    expect(first.status).toBe(202);
    expect(first.json).toMatchObject({ status: 'started', job: { replayOf: EVAL_ID, issueId: 'PAN-1', status: 'running' } });
    const second = await read(await handleAcceptanceReplay('proj', 'PAN-1', EVAL_ID, d));
    expect(second.status).toBe(409);
    expect(second.json).toMatchObject({ status: 'refused', reason: 'in-flight', job: { status: 'running' } });
    await flush();
    expect(d.replay).toHaveBeenCalledTimes(1);
    expect(d.replay).toHaveBeenCalledWith({ projectKey: 'proj', issueId: 'PAN-1', evaluationId: EVAL_ID, timeoutMs: 300_000 });
  });

  it('shows a recorded job in the read, then prunes it 15 minutes after it finished (ac2)', async () => {
    const recorded = storedReceipt({ evaluationId: NEW_EVAL_ID, replayOf: EVAL_ID, outcome: 'pass' });
    const d = replayDeps({ replay: vi.fn(async () => ({ status: 'recorded', receipt: recorded }) as ReplayResult) });
    expect((await handleAcceptanceReplay('proj', 'PAN-1', EVAL_ID, d)).status).toBe(202);
    await flush();

    const { json } = await read(await handleAcceptanceRead('proj', 'PAN-1', d));
    const issue = (json.issues as Record<string, { replays: unknown[] }>)['PAN-1'];
    expect(issue.replays).toEqual([
      expect.objectContaining({ status: 'recorded', evaluationId: NEW_EVAL_ID, outcome: 'pass', finishedAt: '2026-12-14T10:00:00.000Z' }),
    ]);

    await vi.advanceTimersByTimeAsync(REPLAY_RESULT_TTL_MS);
    expect(replayJobsForIssue('proj', 'PAN-1', Date.now(), d.registry)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(replayJobsForIssue('proj', 'PAN-1', Date.now(), d.registry)).toEqual([]);
  });

  it('records a refused replay with its reason', async () => {
    const d = replayDeps({
      replay: vi.fn(async () => ({ status: 'refused', reason: 'not-replayable', detail: 'fixtures changed' }) as ReplayResult),
    });
    await handleAcceptanceReplay('proj', 'PAN-1', EVAL_ID, d);
    await flush();
    expect(replayJobsForIssue('proj', 'PAN-1', Date.now(), d.registry)).toEqual([
      expect.objectContaining({ status: 'refused', reason: 'not-replayable', detail: 'fixtures changed' }),
    ]);
  });

  it('turns a rejected replay into an error job with a redacted detail (ac3)', async () => {
    const d = replayDeps({ replay: vi.fn(async () => Promise.reject(new Error('boom ghp_abcdefghijklmnopqrstuvwxyz0123456789'))) });
    await handleAcceptanceReplay('proj', 'PAN-1', EVAL_ID, d);
    await flush();
    const [job] = replayJobsForIssue('proj', 'PAN-1', Date.now(), d.registry);
    expect(job.status).toBe('error');
    expect(job.detail).toContain('boom');
    expect(job.detail).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
  });

  it('refuses a receipt that cannot be replayed, a disabled project and other bad requests (ac3)', async () => {
    const notReplayable = replayDeps({ readReceipt: vi.fn(async () => storedReceipt({ fixtures: null })) });
    expect(await read(await handleAcceptanceReplay('proj', 'PAN-1', EVAL_ID, notReplayable))).toEqual({
      status: 409,
      json: { status: 'refused', reason: 'not-replayable' },
    });
    expect(notReplayable.replay).not.toHaveBeenCalled();

    const disabledConfig = { name: 'proj', path: PROJECT_PATH, verification: { acceptance: { enabled: false } } } as ProjectConfig;
    const disabled = replayDeps({ project: vi.fn(() => ({ path: PROJECT_PATH, config: disabledConfig })) });
    expect(await read(await handleAcceptanceReplay('proj', 'PAN-1', EVAL_ID, disabled))).toEqual({
      status: 409,
      json: { status: 'refused', reason: 'disabled' },
    });
    expect(disabled.readReceipt).not.toHaveBeenCalled();

    expect(await read(await handleAcceptanceReplay('nope', 'PAN-1', EVAL_ID, replayDeps()))).toEqual({
      status: 404,
      json: { error: 'unknown-project' },
    });
    const otherProject = replayDeps({ projectOfIssue: vi.fn(() => 'other') });
    expect((await handleAcceptanceReplay('proj', 'PAN-1', EVAL_ID, otherProject)).status).toBe(404);
    expect(await read(await handleAcceptanceReplay('proj', 'PAN-1', 'not-a-uuid', replayDeps()))).toEqual({
      status: 400,
      json: { error: 'invalid-evaluation-id' },
    });
    expect(await read(await handleAcceptanceReplay('proj', 'PAN-1', EVAL_ID, replayDeps({ readReceipt: vi.fn(async () => null) })))).toEqual({
      status: 404,
      json: { status: 'refused', reason: 'not-found' },
    });
  });

  it('requires approve, and the mutation guard runs before any receipt read (ac4)', async () => {
    expect(requiredScopeFor('POST', `/api/projects/p/acceptance/PAN-1/${EVAL_ID}/replay`)).toBe('approve');

    const savedToken = process.env.OVERDECK_INTERNAL_TOKEN;
    process.env.OVERDECK_INTERNAL_TOKEN = 'factory-results-internal-token';
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    try {
      const request = {
        method: 'POST',
        url: `/api/projects/proj/acceptance/PAN-1/${EVAL_ID}/replay`,
        headers: { 'content-type': 'application/json' },
        remoteAddress: Option.none(),
      } as unknown as Parameters<typeof rejectUnsafeDashboardMutationRequest>[0];
      const d = replayDeps({ authorize: () => rejectUnsafeDashboardMutationRequest(request) });
      const response = await handleAcceptanceReplay('proj', 'PAN-1', EVAL_ID, d);
      expect(response.status).toBe(401);
      await flush();
      expect(d.readReceipt).not.toHaveBeenCalled();
      expect(d.replay).not.toHaveBeenCalled();
    } finally {
      if (savedToken === undefined) delete process.env.OVERDECK_INTERNAL_TOKEN;
      else process.env.OVERDECK_INTERNAL_TOKEN = savedToken;
      _resetInternalTokenCacheForTests();
      _resetDashboardSessionTokenForTests();
    }
  });
});
