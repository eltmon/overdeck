/**
 * PAN-6519: the delivery attempts builder over injected sources. Every source
 * is a fake, so these tests read no database, git repository or tracker.
 */
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import type { DeliveryAttempt, DeliveryMetricsResponse, DeliveryTimeline } from '@overdeck/contracts';

import type { DeliveryFact } from '../../../../lib/cloister/delivery-facts.js';
import type { DeliveryTimelineRow } from '../../../../lib/cloister/delivery-timelines.js';
import type { MergeCommit } from '../../../../lib/cloister/factory-release-git.js';
import type { ReleaseRecord } from '../../../../lib/cloister/factory-release-store.js';
import type { ReviewRunRecord } from '../../../../lib/cloister/review-run-records.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import type { XBriefDocument } from '../../../../lib/xbrief/types.js';
import {
  DAY_MS,
  buildDeliveryAttempts,
  createDeliveryCostReader,
  type DeliveryAttemptsDeps,
  type DeliveryTrackerRow,
} from '../delivery-attempts.js';
import type { DeliveryCostRow } from '../delivery-cost-rows-job.js';

const NOW = Date.parse('2026-12-14T00:00:00.000Z');
const PROJECT: ProjectConfig = { name: 'Overdeck', path: '/repo', issue_prefix: 'PAN' } as ProjectConfig;

function costRow(issueId: string, accountKey: string | null, cost: number, ts = NOW - DAY_MS, unpriced = 0): DeliveryCostRow {
  return { issueId, accountKey, cost, unpriced, firstTs: ts, lastTs: ts };
}

function spec(workflow?: unknown): XBriefDocument {
  return { plan: { metadata: workflow === undefined ? {} : { workflow } } } as unknown as XBriefDocument;
}

interface Fixture {
  costRows?: DeliveryCostRow[];
  reviewActivity?: Array<{ issueId: string; firstAt: number; lastAt: number }>;
  reviewRecords?: ReviewRunRecord[];
  facts?: DeliveryFact[];
  merges?: { origin?: MergeCommit[] | Error; local?: MergeCommit[] | Error };
  captureStartedAt?: number | null;
  releaseEnabled?: boolean;
  releaseRecords?: ReleaseRecord[] | Error;
  timelines?: DeliveryTimelineRow[] | Error;
  tracker?: DeliveryTrackerRow[] | Error;
  specFiles?: string[];
  specs?: Record<string, XBriefDocument>;
  project?: ProjectConfig | null;
}

function deps(fixture: Fixture = {}): DeliveryAttemptsDeps & { listSpecFiles: ReturnType<typeof vi.fn> } {
  const mergeRead = (value: MergeCommit[] | Error | undefined) =>
    value instanceof Error ? Promise.reject(value) : Promise.resolve(value ?? []);
  return {
    now: () => NOW,
    getProject: (key) => (key === 'overdeck' ? (fixture.project === undefined ? PROJECT : fixture.project) : null),
    projectOfIssue: (issueId) => (issueId.startsWith('PAN-') ? 'overdeck' : issueId.startsWith('MIN-') ? 'myn' : null),
    listMergeCommits: (_root, ref) => mergeRead(ref.startsWith('refs/heads/') ? fixture.merges?.local : fixture.merges?.origin),
    listCostRows: async () => fixture.costRows ?? [],
    listReviewActivity: async () => fixture.reviewActivity ?? [],
    listReviewRecords: async (ids) => (fixture.reviewRecords ?? []).filter((record) => ids.includes(record.issueId)),
    listFacts: async ({ issueIds, sinceMs }) =>
      (fixture.facts ?? []).filter((fact) => fact.at >= sinceMs && (!issueIds || issueIds.includes(fact.issueId))),
    captureStartedAt: async () => (fixture.captureStartedAt === undefined ? NOW - 365 * DAY_MS : fixture.captureStartedAt),
    listTimelines: async () => {
      if (fixture.timelines instanceof Error) throw fixture.timelines;
      return fixture.timelines ?? [];
    },
    listReleaseRecords: async () => {
      if (fixture.releaseRecords instanceof Error) throw fixture.releaseRecords;
      return fixture.releaseRecords ?? [];
    },
    releaseEnabled: () => fixture.releaseEnabled ?? false,
    trackerRows: async () => {
      if (fixture.tracker instanceof Error) throw fixture.tracker;
      return fixture.tracker ?? [];
    },
    listSpecFiles: vi.fn(async () => fixture.specFiles ?? []),
    readSpecDocument: async (path) => {
      const name = path.slice(path.lastIndexOf('/') + 1);
      const doc = fixture.specs?.[name];
      if (!doc) throw new Error('missing spec');
      return doc;
    },
  };
}

async function build(fixture: Fixture = {}, days: 7 | 30 | 90 = 30): Promise<Extract<DeliveryMetricsResponse, { status: 'ready' }>> {
  const result = await Effect.runPromise(buildDeliveryAttempts('overdeck', days, deps(fixture)));
  if (!result || result.status !== 'ready') throw new Error(`expected a ready response, got ${JSON.stringify(result)}`);
  return result;
}

function attempt(response: { attempts: DeliveryAttempt[] }, issueId: string): DeliveryAttempt {
  const found = response.attempts.find((entry) => entry.issueId === issueId);
  if (!found) throw new Error(`no attempt for ${issueId}`);
  return found;
}

describe('buildDeliveryAttempts: membership and cost', () => {
  it('splits stored cost into cash, plan and unknown that add up to the stored total', async () => {
    const response = await build({
      costRows: [
        costRow('PAN-1', 'api', 1.25),
        costRow('PAN-1', 'claude:native', 2.5, NOW - 2 * DAY_MS, 3),
        costRow('PAN-1', null, 0.75),
        costRow('PAN-1', 'unknown', 0.5),
      ],
    });
    const { cost } = attempt(response, 'PAN-1');
    expect(cost).toEqual({ cashUsd: 1.25, planUsd: 2.5, unknownUsd: 1.25, unpricedEvents: 3 });
    expect(cost.cashUsd + cost.planUsd + cost.unknownUsd).toBe(1.25 + 2.5 + 0.75 + 0.5);
    expect(attempt(response, 'PAN-1').firstActivityAt).toBe(NOW - 2 * DAY_MS);
  });

  it('leaves out an issue that resolves to another project', async () => {
    const response = await build({ costRows: [costRow('PAN-1', 'api', 1), costRow('MIN-9', 'api', 5)] });
    expect(response.attempts.map((entry) => entry.issueId)).toEqual(['PAN-1']);
  });

  it('counts review rows, merges and facts inside the window as activity', async () => {
    const response = await build({
      reviewActivity: [{ issueId: 'PAN-2', firstAt: NOW - 3 * DAY_MS, lastAt: NOW - 2 * DAY_MS }],
      merges: { origin: [{ sha: 'a'.repeat(40), issueId: 'PAN-3', committedAt: NOW - 4 * DAY_MS }] },
      facts: [
        { issueId: 'PAN-4', kind: 'reopened', actor: null, at: NOW - 5 * DAY_MS },
        { issueId: 'PAN-5', kind: 'reopened', actor: null, at: NOW - 40 * DAY_MS },
      ],
    });
    expect(response.attempts.map((entry) => entry.issueId).sort()).toEqual(['PAN-2', 'PAN-3', 'PAN-4']);
    expect(attempt(response, 'PAN-2').cost).toEqual({ cashUsd: 0, planUsd: 0, unknownUsd: 0, unpricedEvents: 0 });
  });

  it('answers unavailable for a polyrepo project and null for an unknown one', async () => {
    const polyrepo = { ...PROJECT, workspace: { type: 'polyrepo' } } as ProjectConfig;
    await expect(Effect.runPromise(buildDeliveryAttempts('overdeck', 30, deps({ project: polyrepo })))).resolves.toEqual({
      status: 'unavailable',
      projectKey: 'overdeck',
      reason: 'unsupported-layout',
    });
    await expect(Effect.runPromise(buildDeliveryAttempts('nope', 30, deps()))).resolves.toBeNull();
  });

  it('keeps the 500 newest attempts and marks the response truncated', async () => {
    const costRows = Array.from({ length: 501 }, (_, index) => costRow(`PAN-${index + 1}`, 'api', 1, NOW - DAY_MS + index));
    const response = await build({ costRows });
    expect(response.attempts).toHaveLength(500);
    expect(response.truncated).toBe(true);
    expect(response.attempts[0].issueId).toBe('PAN-501');
    expect(response.attempts.some((entry) => entry.issueId === 'PAN-1')).toBe(false);
  });

  it('reads the workflow pin from one spec directory listing', async () => {
    const fixture: Fixture = {
      costRows: [costRow('PAN-1', 'api', 1), costRow('PAN-2', 'api', 1), costRow('PAN-3', 'api', 1)],
      specFiles: [
        '2026-12-01-PAN-1-first.xbrief.json',
        '2026-12-01-PAN-2-second.xbrief.json',
        'README.md',
      ],
      specs: {
        '2026-12-01-PAN-1-first.xbrief.json': spec({ id: 'standard', version: 1 }),
        '2026-12-01-PAN-2-second.xbrief.json': spec(),
      },
    };
    const fake = deps(fixture);
    const result = await Effect.runPromise(buildDeliveryAttempts('overdeck', 30, fake));
    if (!result || result.status !== 'ready') throw new Error('not ready');
    expect(attempt(result, 'PAN-1').workflow).toBe('standard');
    expect(attempt(result, 'PAN-2').workflow).toBe('unpinned');
    expect(attempt(result, 'PAN-3').workflow).toBe('unknown');
    expect(fake.listSpecFiles).toHaveBeenCalledTimes(1);
    expect(fake.listSpecFiles).toHaveBeenCalledWith('/repo/.pan/specs');
  });

  it('takes the request time from the tracker row, or null without one', async () => {
    const response = await build({
      costRows: [costRow('PAN-1', 'api', 1), costRow('PAN-2', 'api', 1)],
      tracker: [{ issueId: 'PAN-1', createdAt: '2026-12-01T00:00:00.000Z', completedAt: null, canonicalStatus: 'in_progress' }],
    });
    expect(attempt(response, 'PAN-1').requestedAt).toBe(Date.parse('2026-12-01T00:00:00.000Z'));
    expect(attempt(response, 'PAN-2').requestedAt).toBeNull();
  });
});

function record(issueId: string, id: number, fields: Partial<ReviewRunRecord>): ReviewRunRecord {
  return {
    id, issueId, runId: `run-${id}`, kind: 'verdict', mode: null, anchor: null, verdict: null, unproven: null,
    source: 'verdict-route', recordedAt: NOW - 10 * DAY_MS, ...fields,
  };
}

const merge = (issueId: string, committedAt: number, sha = issueId.padEnd(40, 'f')): MergeCommit => ({ sha, issueId, committedAt });

describe('buildDeliveryAttempts: outcomes', () => {
  const mergedAt = NOW - 5 * DAY_MS;

  it('is verified only with an approval recorded at or before the merge, or a legacy-import approval', async () => {
    const response = await build({
      merges: { origin: [merge('PAN-1', mergedAt), merge('PAN-2', mergedAt), merge('PAN-3', mergedAt)] },
      reviewRecords: [
        record('PAN-1', 1, { kind: 'dispatched', recordedAt: mergedAt - 2 * DAY_MS }),
        record('PAN-1', 2, { verdict: 'APPROVED', recordedAt: mergedAt - DAY_MS }),
        record('PAN-2', 3, { verdict: 'APPROVED', recordedAt: mergedAt + DAY_MS }),
        record('PAN-3', 4, { verdict: 'APPROVED', source: 'legacy-import', recordedAt: mergedAt + 30 * DAY_MS }),
      ],
    });
    expect(attempt(response, 'PAN-1')).toMatchObject({ outcome: 'verified', mergedAt, reviewRuns: 1, firstVerdict: 'APPROVED' });
    expect(attempt(response, 'PAN-2').outcome).toBe('merged-unverified');
    expect(attempt(response, 'PAN-3')).toMatchObject({ outcome: 'verified', firstVerdict: null });
  });

  it('classifies cancelled, closed without a found merge, abandoned and in-flight work', async () => {
    const response = await build({
      costRows: [
        costRow('PAN-1', 'api', 1),
        costRow('PAN-2', 'api', 1),
        costRow('PAN-3', 'api', 1, NOW - 20 * DAY_MS),
        costRow('PAN-4', 'api', 1, NOW - 2 * DAY_MS),
      ],
      tracker: [
        { issueId: 'PAN-1', createdAt: null, completedAt: null, canonicalStatus: 'canceled' },
        { issueId: 'PAN-2', createdAt: null, completedAt: '2026-12-10T00:00:00.000Z', canonicalStatus: 'done' },
      ],
    });
    expect(attempt(response, 'PAN-1').outcome).toBe('cancelled');
    expect(attempt(response, 'PAN-2').outcome).toBe('closed-merge-not-found');
    expect(attempt(response, 'PAN-3').outcome).toBe('abandoned');
    expect(attempt(response, 'PAN-4').outcome).toBe('in-flight');
  });

  it('uses a merge found only on the local base branch', async () => {
    const response = await build({ merges: { origin: new Error('git log failed (exit 1)'), local: [merge('PAN-1', mergedAt)] } });
    expect(attempt(response, 'PAN-1').mergedAt).toBe(mergedAt);
  });

  it('unions merges from both refs by sha and keeps the oldest per issue', async () => {
    const response = await build({
      merges: {
        origin: [merge('PAN-1', mergedAt, 'a'.repeat(40))],
        local: [merge('PAN-1', mergedAt, 'a'.repeat(40)), merge('PAN-1', mergedAt - DAY_MS, 'b'.repeat(40))],
      },
    });
    expect(attempt(response, 'PAN-1').mergedAt).toBe(mergedAt - DAY_MS);
  });

  it('finds a merge 40 days before a 30-day window when a reopen inside the window makes it an attempt', async () => {
    const old = NOW - 70 * DAY_MS;
    const response = await build({
      merges: { origin: [merge('PAN-1', old)] },
      facts: [{ issueId: 'PAN-1', kind: 'reopened', actor: null, at: NOW - 3 * DAY_MS }],
    });
    expect(attempt(response, 'PAN-1').mergedAt).toBe(old);
  });

  it('reads the first verdict past legacy-import rows', async () => {
    const response = await build({
      costRows: [costRow('PAN-1', 'api', 1)],
      reviewRecords: [
        record('PAN-1', 1, { verdict: 'APPROVED', source: 'legacy-import' }),
        record('PAN-1', 2, { verdict: 'CHANGES_REQUESTED' }),
        record('PAN-1', 3, { verdict: 'APPROVED' }),
      ],
    });
    expect(attempt(response, 'PAN-1').firstVerdict).toBe('CHANGES_REQUESTED');
  });

  it('leaves the merge unknown when both git reads fail', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await build({
      costRows: [costRow('PAN-1', 'api', 1)],
      merges: { origin: new Error('exit 1'), local: new Error('exit 1') },
    });
    expect(attempt(response, 'PAN-1').mergedAt).toBeNull();
    expect(response.unavailableSources).toEqual(['merges']);
    expect(warn).toHaveBeenCalledWith('[delivery-metrics] merge commits unavailable');
    warn.mockRestore();
  });
});

function release(fields: { id: number; createdAt: number; state: ReleaseRecord['state']; sha: string; issues: string[]; previousSha?: string | null; environment?: string }): ReleaseRecord {
  return {
    snapshot: {
      version: 1, projectKey: 'overdeck', repo: 'eltmon/overdeck', deploymentId: fields.id,
      environment: fields.environment ?? 'production', sha: fields.sha, ref: 'main',
      createdAt: new Date(fields.createdAt).toISOString(), statuses: [],
      correlation: {
        baseBranch: 'main', onBase: true, previousSha: fields.previousSha ?? null, truncated: false,
        changes: fields.issues.map((issueId) => ({ sha: fields.sha, subject: `${issueId}: change`, issueId, pr: null })),
      },
      effects: null, observedAt: new Date(fields.createdAt).toISOString(),
    },
    checkRuns: [], state: fields.state, regressionDraft: false,
  };
}

describe('buildDeliveryAttempts: seven-day counts and facts', () => {
  const mergedAt = NOW - 10 * DAY_MS;
  const verified = {
    merges: { origin: [merge('PAN-1', mergedAt)] },
    reviewRecords: [record('PAN-1', 1, { verdict: 'APPROVED' as const, recordedAt: mergedAt - DAY_MS })],
  };

  it('counts a failed release after the merge as a regression and a redeploy of the previous revision as a rollback', async () => {
    const response = await build({
      ...verified,
      releaseEnabled: true,
      releaseRecords: [
        release({ id: 1, createdAt: mergedAt + DAY_MS, state: 'verified', sha: 'old', issues: ['PAN-1'], environment: 'staging' }),
        release({ id: 2, createdAt: mergedAt + 2 * DAY_MS, state: 'failed', sha: 'new', previousSha: 'old', issues: ['PAN-1'] }),
        release({ id: 3, createdAt: mergedAt + 3 * DAY_MS, state: 'verified', sha: 'old', issues: [] }),
        release({ id: 4, createdAt: mergedAt + 9 * DAY_MS, state: 'failed', sha: 'later', issues: ['PAN-1'] }),
      ],
    });
    expect(attempt(response, 'PAN-1')).toMatchObject({ outcome: 'verified', environment: 'staging', regressions: 1, rollbacks: 1 });
    expect(response.releaseVerification).toBe(true);
  });

  it('leaves environment, regressions and rollbacks null without release verification', async () => {
    const response = await build({
      ...verified,
      releaseEnabled: false,
      releaseRecords: [release({ id: 2, createdAt: mergedAt + 2 * DAY_MS, state: 'failed', sha: 'new', issues: ['PAN-1'] })],
    });
    expect(attempt(response, 'PAN-1')).toMatchObject({ environment: null, regressions: null, rollbacks: null });
    expect(response.releaseVerification).toBe(false);
  });

  it('counts reopens after the merge, interventions and review minutes from facts', async () => {
    const response = await build({
      ...verified,
      facts: [
        { issueId: 'PAN-1', kind: 'reopened', actor: null, at: mergedAt + DAY_MS },
        { issueId: 'PAN-1', kind: 'reopened', actor: null, at: mergedAt + 8 * DAY_MS },
        { issueId: 'PAN-1', kind: 'intervention', actor: 'pause', at: mergedAt - DAY_MS },
        { issueId: 'PAN-1', kind: 'decision-answered', actor: null, at: mergedAt - DAY_MS },
        { issueId: 'PAN-1', kind: 'review-minute', actor: 'operator', at: mergedAt - 60_000 },
        { issueId: 'PAN-1', kind: 'review-minute', actor: 'operator', at: mergedAt - 120_000 },
      ],
    });
    expect(attempt(response, 'PAN-1')).toMatchObject({ reopensAfterMerge: 1, interventions: 2, reviewMinutes: 2 });
  });

  it('reports interventions and reopens as unknown before capture start and review minutes as unknown without facts', async () => {
    const response = await build({ ...verified, captureStartedAt: NOW - DAY_MS });
    expect(attempt(response, 'PAN-1')).toMatchObject({ interventions: null, reopensAfterMerge: null, reviewMinutes: null });
    const unknownStart = await build({ ...verified, captureStartedAt: null });
    expect(attempt(unknownStart, 'PAN-1').interventions).toBeNull();
    expect(unknownStart.captureStartedAt).toBeNull();
  });

  it('leaves seven-day counts null while the merge is still observed', async () => {
    const recent = NOW - 3 * DAY_MS;
    const response = await build({
      merges: { origin: [merge('PAN-1', recent)] },
      reviewRecords: [record('PAN-1', 1, { verdict: 'APPROVED', recordedAt: recent - DAY_MS })],
      releaseEnabled: true,
      releaseRecords: [release({ id: 2, createdAt: recent + DAY_MS, state: 'failed', sha: 'new', issues: ['PAN-1'] })],
    });
    expect(attempt(response, 'PAN-1')).toMatchObject({ outcome: 'verified', regressions: null, reopensAfterMerge: null, environment: 'production' });
  });
});

describe('buildDeliveryAttempts: coverage and fact history (PAN-6519 review)', () => {
  const mergedAt = NOW - 20 * DAY_MS;
  const verified = {
    merges: { origin: [merge('PAN-1', mergedAt)] },
    reviewRecords: [record('PAN-1', 1, { verdict: 'APPROVED' as const, recordedAt: mergedAt - DAY_MS })],
  };

  it('names the sources it could not read', async () => {
    expect((await build({ costRows: [costRow('PAN-1', 'api', 1)] })).unavailableSources).toEqual([]);
    const response = await build({ costRows: [costRow('PAN-1', 'api', 1)], tracker: new Error('cache down'), releaseEnabled: true, releaseRecords: new Error('store down') });
    expect(response.unavailableSources).toEqual(['tracker', 'release']);
    expect(attempt(response, 'PAN-1')).toMatchObject({ requestedAt: null, environment: null, regressions: null });
  });

  it('counts review minutes and interventions older than the merge lookback', async () => {
    const response = await build({
      ...verified,
      costRows: [costRow('PAN-1', 'api', 1, NOW - DAY_MS)],
      captureStartedAt: NOW - 400 * DAY_MS,
      facts: [
        { issueId: 'PAN-1', kind: 'review-minute', actor: 'operator', at: NOW - 150 * DAY_MS },
        { issueId: 'PAN-1', kind: 'intervention', actor: 'pause', at: NOW - 150 * DAY_MS },
      ],
    }, 7);
    expect(attempt(response, 'PAN-1')).toMatchObject({ reviewMinutes: 1, interventions: 1 });
  });

  it('treats facts as unknown when the issue started before capture, even if the window starts after it', async () => {
    const response = await build({
      ...verified,
      captureStartedAt: NOW - 15 * DAY_MS,
      facts: [{ issueId: 'PAN-1', kind: 'review-minute', actor: 'operator', at: NOW - 3 * DAY_MS }],
    }, 7);
    const pan1 = attempt(response, 'PAN-1');
    expect(pan1.firstActivityAt).toBe(NOW - 3 * DAY_MS);
    expect(pan1).toMatchObject({ interventions: null, reopensAfterMerge: null });
  });
});

describe('buildDeliveryAttempts: single-repository verdict facts (PAN-6519 review)', () => {
  const mergedAt = NOW - 10 * DAY_MS;
  const fact = (kind: DeliveryFact['kind'], at: number): DeliveryFact => ({ issueId: 'PAN-1', kind, actor: null, at });

  it('verifies a merge from an approval fact when no review row exists', async () => {
    const response = await build({
      merges: { origin: [merge('PAN-1', mergedAt)] },
      facts: [fact('review-changes-requested', mergedAt - 3 * DAY_MS), fact('review-approved', mergedAt - DAY_MS)],
    });
    expect(attempt(response, 'PAN-1')).toMatchObject({ outcome: 'verified', firstVerdict: 'CHANGES_REQUESTED' });
  });

  it('does not verify a merge from an approval recorded after it', async () => {
    const response = await build({
      merges: { origin: [merge('PAN-1', mergedAt)] },
      facts: [fact('review-approved', mergedAt + DAY_MS)],
    });
    expect(attempt(response, 'PAN-1').outcome).toBe('merged-unverified');
  });

  it('calls a merge with no verdict on record unknown when the issue started before capture', async () => {
    const before = await build({ merges: { origin: [merge('PAN-1', mergedAt)] }, captureStartedAt: NOW - 5 * DAY_MS });
    expect(attempt(before, 'PAN-1').outcome).toBe('merged-review-unknown');
    const noCapture = await build({ merges: { origin: [merge('PAN-1', mergedAt)] }, captureStartedAt: null });
    expect(attempt(noCapture, 'PAN-1').outcome).toBe('merged-review-unknown');
    const after = await build({ merges: { origin: [merge('PAN-1', mergedAt)] }, captureStartedAt: NOW - 30 * DAY_MS });
    expect(attempt(after, 'PAN-1').outcome).toBe('merged-unverified');
  });
});

describe('buildDeliveryAttempts: timelines (PAN-7338)', () => {
  const timeline = (prNumber: number, mergedAt: number): DeliveryTimeline => ({
    prNumber, way: 'pipeline', startedAt: null, workStartedAt: null, openedAt: mergedAt - 1_000, mergedAt, gateMs: null,
    steps: {
      reviewer: 1, model: null, tool: null, gateRunning: null, gateWaiting: null, ciRunning: null, runnerWait: null, reviewWait: null, still: null,
    },
  });
  const row = (issueId: string, wire: DeliveryTimeline): DeliveryTimelineRow =>
    ({ ...wire, issueId, projectKey: 'overdeck', repository: 'eltmon/overdeck', journaledAt: wire.mergedAt + 1 });
  const costRows = [costRow('PAN-1', 'api', 1), costRow('PAN-2', 'api', 1)];

  it('gives each attempt its own timelines, oldest merge first, without the stored columns', async () => {
    const first = timeline(10, NOW - 3 * DAY_MS);
    const second = timeline(11, NOW - DAY_MS);
    const response = await build({ costRows, timelines: [row('PAN-1', first), row('PAN-9', first), row('PAN-1', second)] });
    expect(attempt(response, 'PAN-1').timelines).toEqual([first, second]);
    expect(attempt(response, 'PAN-2').timelines).toEqual([]);
    // A timeline alone is no attempt.
    expect(response.attempts.map((entry) => entry.issueId)).toEqual(['PAN-1', 'PAN-2']);
  });

  it('asks for the timelines of the project and window, and answers without them when the read fails', async () => {
    const listTimelines = vi.fn(async () => { throw new Error('no table'); });
    const response = await Effect.runPromise(buildDeliveryAttempts('overdeck', 7, { ...deps({ costRows }), listTimelines }));
    expect(listTimelines).toHaveBeenCalledExactlyOnceWith({ projectKey: 'overdeck', startMs: NOW - 7 * DAY_MS, endMs: NOW });
    expect(response).toMatchObject({ status: 'ready', attempts: [{ timelines: [] }, { timelines: [] }] });
  });
});

describe('spec reuse (PAN-7371)', () => {
  const NAMES = ['PAN-1', 'PAN-2', 'PAN-3'].map((id) => `2026-12-01-${id}-spec.xbrief.json`);

  /** Three pinned specs under a path of their own, with the stamps in `stamps`. */
  function pinned(path: string, stamps: Record<string, string | null>) {
    const specs: Record<string, XBriefDocument> = Object.fromEntries(NAMES.map((name) => [name, spec({ id: 'standard', version: 1 })]));
    const fake = deps({
      costRows: ['PAN-1', 'PAN-2', 'PAN-3'].map((id) => costRow(id, 'api', 1)),
      project: { ...PROJECT, path } as ProjectConfig,
      specFiles: NAMES,
      specs,
    });
    const readSpecDocument = vi.fn(fake.readSpecDocument);
    const run = async () => {
      readSpecDocument.mockClear();
      const specStamp = async (file: string) => stamps[file.slice(file.lastIndexOf('/') + 1)] ?? null;
      const response = await Effect.runPromise(buildDeliveryAttempts('overdeck', 30, { ...fake, readSpecDocument, specStamp }));
      if (!response || response.status !== 'ready') throw new Error('not ready');
      return {
        workflows: ['PAN-1', 'PAN-2', 'PAN-3'].map((id) => attempt(response, id).workflow),
        opened: readSpecDocument.mock.calls.map(([file]) => file.slice(file.lastIndexOf('/') + 1)),
      };
    };
    return { specs, run };
  }

  it('opens only the spec with a new stamp', async () => {
    const stamps = Object.fromEntries(NAMES.map((name) => [name, '1:10']));
    const { specs, run } = pinned('/reuse-stamp', stamps);
    expect((await run()).opened.sort()).toEqual(NAMES);
    expect(await run()).toEqual({ workflows: ['standard', 'standard', 'standard'], opened: [] });
    specs[NAMES[1]!] = spec();
    stamps[NAMES[1]!] = '2:10';
    expect(await run()).toEqual({ workflows: ['standard', 'unpinned', 'standard'], opened: [NAMES[1]] });
    expect((await run()).opened).toEqual([]);
  });

  it('opens a spec without a stamp each time', async () => {
    const { run } = pinned('/reuse-no-stamp', {});
    const first = await run();
    expect(first.opened).toHaveLength(3);
    expect(await run()).toEqual(first);
  });

  it('opens an unreadable spec again', async () => {
    const { specs, run } = pinned('/reuse-unreadable', Object.fromEntries(NAMES.map((name) => [name, '1:10'])));
    const whole = specs[NAMES[0]!]!;
    delete specs[NAMES[0]!];
    expect((await run()).workflows[0]).toBe('unknown');
    specs[NAMES[0]!] = whole;
    expect(await run()).toEqual({ workflows: ['standard', 'standard', 'standard'], opened: [NAMES[0]] });
  });
});

describe('createDeliveryCostReader (PAN-7371)', () => {
  const QUERY = { prefixes: ['PAN'], startMs: 0, endMs: NOW };

  /** A job runner whose first fills answer `fills`, and true after them. */
  function reader(fills: Array<boolean | Error>) {
    const jobs: string[] = [];
    const read = createDeliveryCostReader(async <T>(operation: string): Promise<T> => {
      jobs.push(operation);
      if (operation === 'listDeliveryCostRows') return [costRow('PAN-1', 'api', 1)] as T;
      const fill = fills.length > 0 ? fills.shift()! : true;
      if (fill instanceof Error) throw fill;
      return fill as T;
    });
    return { jobs, read };
  }

  it('fills the day rollup before the first read, and once', async () => {
    const { jobs, read } = reader([]);
    await read(QUERY);
    await read(QUERY);
    expect(jobs).toEqual(['ensureCostIssueDayRollup', 'listDeliveryCostRows', 'listDeliveryCostRows']);
  });

  it.each([['answers false', false], ['is rejected', new Error('queue is full')]])(
    'reads the cost when the fill %s, and fills again at the next call',
    async (_name, failure) => {
      const { jobs, read } = reader([failure]);
      await expect(read(QUERY)).resolves.toHaveLength(1);
      await expect(read(QUERY)).resolves.toHaveLength(1);
      await read(QUERY);
      expect(jobs).toEqual([
        'ensureCostIssueDayRollup', 'listDeliveryCostRows',
        'ensureCostIssueDayRollup', 'listDeliveryCostRows',
        'listDeliveryCostRows',
      ]);
    },
  );
});
