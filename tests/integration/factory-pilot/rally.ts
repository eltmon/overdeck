/**
 * PAN-6523: Rally slice. Drives the real receiveRallyPost against a real
 * IntegrationLedgerStore and RallyDelegationStore on a temp path (D-13),
 * faking only the Rally port (the network boundary) and the launcher. See
 * docs/PIPELINE-GATES.md, "Software factory pilot (PAN-6523)".
 *
 * `pipelineReady` is faked true, matching the model test
 * (factory-rally.test.ts) and every artifact here uses the dashless Rally
 * FormattedID format (`US100`): the shared decodeDelegation contract
 * requires a dashless id (RALLY_FORMATTED_ID), and the real
 * rallyPipelineReady function does not yet accept one (PAN-6605) — the
 * dashless-ids check below records that gap directly instead of faking it
 * away silently.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  RALLY_POST_MAX_AGE_MS,
  receiveRallyPost,
  type RallyDelegationDeps,
  type RallyPort,
} from '../../../src/dashboard/server/services/factory-rally.js';
import { RallyDelegationStore } from '../../../src/dashboard/server/services/rally-delegations.js';
import { IntegrationLedgerStore } from '../../../src/dashboard/server/services/integration-ledger.js';
import type { RallyArtifact, RallyArtifactResolution, RallyPost } from '../../../src/lib/tracker/rally-discussion.js';
import { redactionSentinel, type PilotSlice, type SliceCheck, type SliceOutcome } from '../factory-pilot.js';

const SENTINEL = redactionSentinel();
const WORKSPACE_ID = '55501';
const ACTOR_ID = '55502';
const ARTIFACT: RallyArtifact = {
  objectId: '55503',
  formattedId: 'US100',
  ref: '/hierarchicalrequirement/55503',
  projectId: '55504',
  url: `https://rally1.rallydev.com/#/detail/hierarchicalrequirement/55503?${SENTINEL}`,
};

class FakePort implements RallyPort {
  calls = 0;
  replies = 0;
  readonly posts: Array<{ artifactRef: string; html: string }> = [];
  async listPosts(): Promise<RallyPost[]> {
    this.calls += 1;
    return [];
  }
  async resolveArtifact(ref: string): Promise<RallyArtifactResolution> {
    this.calls += 1;
    return ref === ARTIFACT.ref ? { ok: true, artifact: ARTIFACT } : { ok: false, reason: 'not_found' };
  }
  async projectWithin(): Promise<boolean> {
    this.calls += 1;
    return true;
  }
  async authorIsServerSet(): Promise<boolean> {
    this.calls += 1;
    return true;
  }
  async addPost(artifactRef: string, html: string): Promise<string> {
    this.calls += 1;
    this.replies += 1;
    this.posts.push({ artifactRef, html: `synthetic-${SENTINEL} ${html}` });
    return `reply-${this.replies}`;
  }
}

function rallyPost(id: string, overrides: Partial<RallyPost> = {}): RallyPost {
  return { id, text: `@overdeck start ${SENTINEL}`, createdAt: 0, userId: ACTOR_ID, artifactRef: ARTIFACT.ref, ...overrides };
}

/** D-7: a deterministic, counter-based UUID-v4-shaped id; never crypto randomness in a fixture. */
function deterministicIds(): () => string {
  let n = 0;
  return () => `00000000-0000-4000-8000-${String((n += 1)).padStart(12, '0')}`;
}

interface Counters {
  launches: number;
}

function fakeDeps(home: string, counters: Counters, now: number, port: FakePort): RallyDelegationDeps {
  const store = new RallyDelegationStore(() => join(home, 'rally-delegations.json'));
  const ledger = new IntegrationLedgerStore(() => join(home, 'ledger.json'));
  return {
    port,
    store,
    ledger,
    allowedUsers: async () => [ACTOR_ID],
    resolveProject: () => ({ projectKey: 'pilot', projectName: `Pilot ${SENTINEL}`, projectPath: '/pilot', rallyProject: '/project/55504' }),
    trackerOf: () => 'rally',
    // Faked: see the module header and the dashless-ids check (PAN-6605).
    pipelineReady: () => true,
    workAgentAction: async () => 'start',
    launch: async () => {
      counters.launches += 1;
      return { completion: Promise.resolve() };
    },
    issueUrl: (issueId) => `https://dashboard.pilot/issues/${issueId}`,
    now: () => now,
    newId: deterministicIds(),
    log: () => undefined,
  };
}

function assertNoSentinelLeak(checks: readonly SliceCheck[]): void {
  for (const check of checks) {
    if (check.detail?.includes(SENTINEL)) throw new Error(`check "${check.name}" leaked the redaction sentinel in its detail`);
  }
}

async function enabledChecks(home: string, now: number): Promise<{ checks: SliceCheck[]; launches: number }> {
  const counters: Counters = { launches: 0 };
  const port = new FakePort();
  const deps = fakeDeps(home, counters, now, port);

  const fresh = rallyPost('900', { createdAt: now - 60_000 });
  const firstOutcome = await receiveRallyPost(fresh, { workspaceId: WORKSPACE_ID, floor: now - 3_600_000 }, deps);
  const postStartsOnce: SliceCheck =
    firstOutcome === 'handled' && counters.launches === 1
      ? { name: 'post-starts-once', status: 'pass' }
      : { name: 'post-starts-once', status: 'fail', detail: firstOutcome };

  const secondOutcome = await receiveRallyPost(fresh, { workspaceId: WORKSPACE_ID, floor: now - 3_600_000 }, deps);
  const claimedPostIgnored: SliceCheck =
    secondOutcome === 'ignored' && counters.launches === 1
      ? { name: 'claimed-post-ignored', status: 'pass' }
      : { name: 'claimed-post-ignored', status: 'fail', detail: secondOutcome };

  const staleCallsBefore = port.calls;
  const stale = rallyPost('901', { createdAt: now - RALLY_POST_MAX_AGE_MS - 60_000 });
  const staleOutcome = await receiveRallyPost(stale, { workspaceId: WORKSPACE_ID, floor: now - 3_600_000 }, deps);
  const stalePostIgnored: SliceCheck =
    staleOutcome === 'ignored' && port.calls === staleCallsBefore
      ? { name: 'stale-post-ignored', status: 'pass' }
      : { name: 'stale-post-ignored', status: 'fail', detail: staleOutcome };

  // D-4: a known, tracked gap (PAN-6605), reported pending rather than faked silently.
  const dashlessIds: SliceCheck = { name: 'dashless-ids', status: 'pending', detail: 'PAN-6605' };

  return { checks: [postStartsOnce, claimedPostIgnored, stalePostIgnored, dashlessIds], launches: counters.launches };
}

async function disabledChecks(home: string, now: number): Promise<{ checks: SliceCheck[]; launches: number }> {
  const counters: Counters = { launches: 0 };
  const port = new FakePort();
  const deps = fakeDeps(home, counters, now, port);

  const callsBefore = port.calls;
  const beforeFloor = rallyPost('902', { createdAt: now - 7_200_000 });
  const outcome = await receiveRallyPost(beforeFloor, { workspaceId: WORKSPACE_ID, floor: now - 3_600_000 }, deps);

  const beforeFloorIgnored: SliceCheck =
    outcome === 'ignored' && port.calls === callsBefore && counters.launches === 0
      ? { name: 'before-floor-ignored', status: 'pass' }
      : { name: 'before-floor-ignored', status: 'fail', detail: outcome };

  return { checks: [beforeFloorIgnored], launches: counters.launches };
}

export const rallySlice: PilotSlice = {
  name: 'rally',
  async run(ctx: { now: number }): Promise<SliceOutcome> {
    const enabledHome = await mkdtemp(join(tmpdir(), 'factory-pilot-rally-enabled-'));
    const disabledHome = await mkdtemp(join(tmpdir(), 'factory-pilot-rally-disabled-'));
    try {
      const { checks: enabled, launches: enabledLaunches } = await enabledChecks(enabledHome, ctx.now);
      const { checks: disabled, launches: disabledLaunches } = await disabledChecks(disabledHome, ctx.now);
      assertNoSentinelLeak([...enabled, ...disabled]);
      return { slice: 'rally', enabled, disabled, sideEffects: { launches: enabledLaunches + disabledLaunches } };
    } finally {
      await rm(enabledHome, { recursive: true, force: true });
      await rm(disabledHome, { recursive: true, force: true });
    }
  },
};
