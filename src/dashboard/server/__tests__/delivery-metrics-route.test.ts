/** PAN-6519: the delivery metrics routes (D-12 and the PRD's error answers). */
import { Effect, Option } from 'effect';
import { HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeliveryMetricsResponse } from '@overdeck/contracts';

// PAN-7338, PAN-7371: a call of any of these during the GET or its refresh is recorded, because the
// builder turns some thrown errors into an unknown field.
const { calls, forbidden, forbidAll } = vi.hoisted(() => {
  const calls: string[] = [];
  const forbidden = (name: string) => () => {
    calls.push(name);
    throw new Error(`the GET route called ${name}`);
  };
  const forbidAll = (module: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(module).map(([name, value]) => [name, typeof value === 'function' ? forbidden(name) : value]));
  return { calls, forbidden, forbidAll };
});
vi.mock('../../../lib/cloister/transcript-activity.js', () => ({
  hasTranscriptReader: forbidden('hasTranscriptReader'), readTranscriptActivity: forbidden('readTranscriptActivity'),
}));
vi.mock('../services/delivery-timeline-github.js', () => ({
  findMergedPullRequest: forbidden('findMergedPullRequest'), readCiIntervals: forbidden('readCiIntervals'),
}));
vi.mock('../../../lib/cloister/gate-admission-log.js', () => ({
  appendGateLog: forbidden('appendGateLog'), gateLogEntry: forbidden('gateLogEntry'),
  pruneGateLog: forbidden('pruneGateLog'), readGateLog: forbidden('readGateLog'),
}));
vi.mock('../../../lib/cloister/pipeline-journal.js', async (original) => forbidAll(await original()));
vi.mock('../event-store.js', async (original) => ({ ...await original<object>(), getEventStore: forbidden('getEventStore') }));
vi.mock('node:child_process', async (original) => {
  const actual = await original<Record<string, unknown>>();
  const { promisify } = await vi.importActual<typeof import('node:util')>('node:util');
  const starters = ['execFile', 'exec', 'spawn', 'fork', 'execFileSync', 'execSync', 'spawnSync'];
  type Starter = (command: string, ...rest: unknown[]) => unknown;
  const recording = (start: Starter): Starter => (command, ...rest) => {
    const args = Array.isArray(rest[0]) ? rest[0] : [];
    calls.push(`process: ${[command, ...args].join(' ')}`);
    return start(command, ...rest);
  };
  const recorded = Object.fromEntries(starters.map((name) => {
    const start = actual[name] as Starter & { [promisify.custom]?: Starter };
    const custom = start[promisify.custom];
    // Without it, `promisify(execFile)` resolves to the output alone instead of `{ stdout, stderr }`.
    return [name, custom ? Object.assign(recording(start), { [promisify.custom]: recording(custom) }) : recording(start)];
  }));
  return { ...actual, ...recorded, default: { ...actual, ...recorded } };
});

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { recordDeliveryFact } from '../../../lib/cloister/delivery-facts.js';
import { recordDeliveryTimeline } from '../../../lib/cloister/delivery-timelines.js';
import { openDatabase, type SqliteDatabase } from '../../../lib/database/driver.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { ensureDeliveryFactsTableSync } from '../../../lib/overdeck/infra.js';
import { requiredScopeFor } from '../route-scopes.js';
import {
  _resetDashboardSessionTokenForTests,
  rejectUnauthorizedDashboardRequest,
  rejectUnsafeDashboardMutationRequest,
} from '../routes/dashboard-auth.js';
import {
  handleDeliveryMetricsRead,
  handleReviewActivity,
  type DeliveryMetricsRouteDeps,
  type ReviewActivityRouteDeps,
} from '../routes/delivery-metrics.js';
import { insertCostEvent } from '../../../lib/overdeck/cost-sync.js';
import type { ProjectConfig } from '../../../lib/projects.js';
import { buildDeliveryAttempts } from '../services/delivery-attempts.js';
import { createDeliveryMetricsStore } from '../services/delivery-metrics-store.js';
import { setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import {
  _resetDeliveryTimelineRecorderForTests,
  pendingDeliveryTimelineIssues,
  startDeliveryTimelineRecorder,
} from '../services/delivery-timeline-recorder.js';

const READY: DeliveryMetricsResponse = {
  status: 'ready', projectKey: 'proj', days: 30, startMs: 0, endMs: 1, nowMs: 1,
  captureStartedAt: null, releaseVerification: false, truncated: false, unavailableSources: [], attempts: [],
};

async function read(response: HttpServerResponse.HttpServerResponse): Promise<{ status: number; json: unknown }> {
  return { status: response.status, json: JSON.parse(await HttpServerResponse.toWeb(response).text()) };
}

function readDeps(overrides: Partial<DeliveryMetricsRouteDeps> = {}) {
  return {
    authorize: vi.fn(() => null),
    read: vi.fn(async (projectKey: string) => (projectKey === 'proj' ? READY : null)),
    ...overrides,
  };
}

/** Run `body` with an internal token configured, so the real dashboard guard refuses a request without a credential. */
async function withInternalToken<T>(body: () => Promise<T>): Promise<T> {
  const saved = process.env.OVERDECK_INTERNAL_TOKEN;
  process.env.OVERDECK_INTERNAL_TOKEN = 'delivery-metrics-internal-token';
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  try {
    return await body();
  } finally {
    if (saved === undefined) delete process.env.OVERDECK_INTERNAL_TOKEN;
    else process.env.OVERDECK_INTERNAL_TOKEN = saved;
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
  }
}

function request(method: string, url: string, headers: Record<string, string> = {}) {
  return { method, url, headers, remoteAddress: Option.none() } as unknown as Parameters<typeof rejectUnauthorizedDashboardRequest>[0];
}

afterEach(() => vi.restoreAllMocks());

describe('GET /api/projects/:projectKey/delivery-metrics (PAN-6519)', () => {
  it('requires read:costs', () => {
    expect(requiredScopeFor('GET', '/api/projects/proj/delivery-metrics')).toBe('read:costs');
  });

  it('answers the kept response for a known project', async () => {
    const deps = readDeps();
    expect(await read(await handleDeliveryMetricsRead('proj', '30', deps))).toEqual({ status: 200, json: READY });
    expect(deps.read).toHaveBeenCalledWith('proj', 30);
  });

  it('reads no journal, transcript, gate log or GitHub, and spawns only git, in the GET and in its refresh (PAN-7371)', async () => {
    const now = Date.parse('2026-12-14T00:00:00.000Z');
    const mergedAt = now - 86_400_000;
    const odb = setupOverdeckTestDb();
    try {
      const repo = join(odb.home, 'repo');
      const specs = join(repo, '.pan', 'specs');
      mkdirSync(specs, { recursive: true });
      const git = (...args: string[]) => execFileSync('git', args, {
        cwd: repo,
        env: {
          ...process.env, HOME: odb.home, GIT_CONFIG_NOSYSTEM: '1',
          GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_AUTHOR_DATE: `@${mergedAt / 1000} +0000`,
          GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com', GIT_COMMITTER_DATE: `@${mergedAt / 1000} +0000`,
        },
      });
      git('init', '-q', '-b', 'main');
      git('commit', '--allow-empty', '--no-verify', '-q', '-m', 'PAN-1: one (#10)');
      writeFileSync(join(specs, '2026-12-01-PAN-1-one.xbrief.json'), JSON.stringify({
        xBRIEFInfo: { version: '0.8' }, plan: { id: 'pan-1', title: 'One', status: 'completed', items: [] },
      }));
      insertCostEvent({
        ts: new Date(mergedAt).toISOString(), issueId: 'PAN-1', accountKey: 'api', cost: 1.5, requestId: 'r-1',
        input: 1, output: 1, cacheRead: 0, cacheWrite: 0,
      } as Parameters<typeof insertCostEvent>[0]);
      const timeline = {
        prNumber: 10, way: 'pipeline' as const, startedAt: mergedAt - 9_000, workStartedAt: null, openedAt: mergedAt - 5_000, mergedAt, gateMs: 0,
        steps: { reviewer: 1, model: 2, tool: 3, gateRunning: 0, gateWaiting: 0, ciRunning: 4, runnerWait: 5, reviewWait: 6, still: 7 },
      };
      recordDeliveryTimeline({ ...timeline, issueId: 'PAN-1', projectKey: 'proj', repository: 'o/r', journaledAt: now }, odb.raw());
      // Two merges of this project and one of another still wait for their timeline.
      startDeliveryTimelineRecorder({
        build: () => new Promise(() => {}),
        pastMerges: () => ['PAN-2', 'PAN-3', 'MIN-4'].map((issueId, index) => ({ issueId, at: now - index, branch: null })),
      });

      const project = { name: 'P', path: repo, issue_prefix: 'PAN' } as ProjectConfig;
      const projectOfIssue = (issueId: string) => (issueId.startsWith('PAN-') ? 'proj' : 'other');
      const store = createDeliveryMetricsStore({
        directory: join(odb.home, 'delivery-metrics'),
        now: () => now,
        getProject: (key) => (key === 'proj' ? project : null),
        timelinesPending: (key) => pendingDeliveryTimelineIssues().filter((issueId) => projectOfIssue(issueId) === key).length,
        // Every other source is the real one: git, specs, the cost job and the tables.
        build: (projectKey, days) => Effect.runPromise(buildDeliveryAttempts(projectKey, days, {
          now: () => now, getProject: () => project, projectOfIssue, trackerRows: async () => [],
        })),
      });
      const deps = { authorize: () => null, read: store.read };

      calls.length = 0;
      expect(await read(await handleDeliveryMetricsRead('proj', '30', deps))).toEqual({ status: 200, json: { status: 'building', projectKey: 'proj' } });
      await store.settled();
      expect(await read(await handleDeliveryMetricsRead('proj', '30', deps))).toMatchObject({
        status: 200,
        json: {
          status: 'ready', refreshing: false, refreshFailed: false, timelinesPending: 2, unavailableSources: [],
          attempts: [{ issueId: 'PAN-1', workflow: 'unpinned', mergedAt, cost: { cashUsd: 1.5 }, timelines: [timeline] }],
        },
      });
      const processes = calls.filter((call) => call.startsWith('process: '));
      expect(calls).toEqual(processes);
      expect(processes.length).toBeGreaterThan(0);
      expect(processes.filter((call) => !call.startsWith('process: git ') || /\bfetch\b/.test(call))).toEqual([]);
    } finally {
      _resetDeliveryTimelineRecorderForTests();
      teardownOverdeckTestDb(odb);
    }
  }, 30_000); // builds the template database, 5 s on a busy disk

  it('refuses an invalid window and an unknown project', async () => {
    const deps = readDeps();
    expect(await read(await handleDeliveryMetricsRead('proj', '14', deps))).toEqual({ status: 400, json: { error: 'invalid-days' } });
    expect(await read(await handleDeliveryMetricsRead('proj', '30.0', deps))).toEqual({ status: 400, json: { error: 'invalid-days' } });
    expect(deps.read).not.toHaveBeenCalled();
    expect(await read(await handleDeliveryMetricsRead('nope', '7', deps))).toEqual({ status: 404, json: { error: 'unknown-project' } });
    expect(deps.read).toHaveBeenCalledWith('nope', 7);
  });

  it('accepts any key the registry holds, such as _internal', async () => {
    const deps = readDeps({ read: vi.fn(async (projectKey: string) => (projectKey === '_internal' ? { ...READY, projectKey } : null)) });
    expect((await handleDeliveryMetricsRead('_internal', '30', deps)).status).toBe(200);
  });

  it('answers 500 without logging the cause', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const deps = readDeps({ read: vi.fn(async () => { throw new Error('SECRET cause body'); }) });
    expect(await read(await handleDeliveryMetricsRead('proj', '90', deps))).toEqual({ status: 500, json: { error: 'delivery-metrics-unavailable' } });
    expect(error.mock.calls).toEqual([['[delivery-metrics] read failed for proj']]);
  });

  it('refuses an unauthorized request before the store is read', async () => {
    await withInternalToken(async () => {
      const deps = readDeps({ authorize: () => rejectUnauthorizedDashboardRequest(request('GET', '/api/projects/proj/delivery-metrics')) });
      const response = await handleDeliveryMetricsRead('proj', '30', deps);
      expect([401, 403]).toContain(response.status);
      expect(deps.read).not.toHaveBeenCalled();
    });
  });
});

describe('POST /api/projects/:projectKey/delivery-metrics/review-activity (PAN-6519)', () => {
  let db: SqliteDatabase;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-12-14T10:00:05.000Z'));
    db = openDatabase(':memory:');
    ensureDeliveryFactsTableSync(db);
  });

  afterEach(() => {
    vi.useRealTimers();
    db.close();
  });

  const minuteRows = () => db.prepare("SELECT COUNT(*) AS n FROM delivery_facts WHERE kind = 'review-minute'").get<{ n: number }>()?.n ?? 0;

  function activityDeps(overrides: Partial<ReviewActivityRouteDeps> = {}) {
    return {
      authorize: vi.fn(() => null),
      projectExists: (key: string) => key === 'proj',
      projectOfIssue: (issueId: string) => (issueId.startsWith('PAN-') ? 'proj' : 'other'),
      record: vi.fn((issueId: string, at: number) => recordDeliveryFact({ issueId, kind: 'review-minute', actor: 'operator', at }, db)),
      now: () => Date.now(),
      ...overrides,
    };
  }

  it('requires approve', () => {
    expect(requiredScopeFor('POST', '/api/projects/proj/delivery-metrics/review-activity')).toBe('approve');
  });

  it('records the first post in a minute and not a second one', async () => {
    const deps = activityDeps();
    expect(await read(await handleReviewActivity('proj', { issueId: 'pan-1' }, deps))).toEqual({ status: 200, json: { recorded: true } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await read(await handleReviewActivity('proj', { issueId: 'PAN-1' }, deps))).toEqual({ status: 200, json: { recorded: false } });
    expect(minuteRows()).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await read(await handleReviewActivity('proj', { issueId: 'PAN-1' }, deps))).toEqual({ status: 200, json: { recorded: true } });
    expect(minuteRows()).toBe(2);
  });

  it('refuses another project\'s issue, a bad body and an unknown project without writing', async () => {
    const deps = activityDeps();
    expect(await read(await handleReviewActivity('proj', { issueId: 'MIN-1' }, deps))).toEqual({ status: 404, json: { error: 'not-in-project' } });
    expect(await read(await handleReviewActivity('proj', { issueId: 'not an id' }, deps))).toEqual({ status: 400, json: { error: 'invalid-issue' } });
    expect(await read(await handleReviewActivity('proj', null, deps))).toEqual({ status: 400, json: { error: 'invalid-issue' } });
    expect(await read(await handleReviewActivity('nope', { issueId: 'PAN-1' }, deps))).toEqual({ status: 404, json: { error: 'unknown-project' } });
    expect(deps.record).not.toHaveBeenCalled();
    expect(minuteRows()).toBe(0);
  });

  it('refuses a request the mutation guard rejects before any write', async () => {
    await withInternalToken(async () => {
      const unsafe = request('POST', '/api/projects/proj/delivery-metrics/review-activity', { 'content-type': 'application/json' });
      const deps = activityDeps({ authorize: () => rejectUnsafeDashboardMutationRequest(unsafe) });
      const response = await handleReviewActivity('proj', { issueId: 'PAN-1' }, deps);
      expect([401, 403]).toContain(response.status);
      expect(deps.record).not.toHaveBeenCalled();
      expect(minuteRows()).toBe(0);
    });
  });
});
