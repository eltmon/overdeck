import { existsSync } from 'fs';
import { Effect } from 'effect';
import { emitActivityEntry, emitFinalFailure, emitFinalRecovery } from '../activity-logger.js';
import { getWorkspaceStackHealth, listDockerContainersSince, type DockerContainerLifecycle } from '../workspace/stack-health.js';
import { ensureUiContainersRunning, restoreReclaimedStackForSpawn } from '../workspace/stack-restore.js';
import { workMayRunWithoutContainersForIssue } from '../workspace/stack-idle-config.js';
import { resolveIssueStackDiskHold } from '../workspace/disk-cost.js';
import {
  EVICTION_SPENT_PHRASE,
  isBridgePoolExhaustedError,
  isEvictionSpentError,
} from '../docker-bridge-pool.js';
import { lastPipelineEntry } from '../cloister/pipeline-journal.js';
import { getPrFacts } from '../cloister/pr-facts.js';
import { withGitHubEvent } from '../github-quota/event.js';
import { wipeVolumesHint } from '../cloister/deferred-verification.js';
import { assertTicketStartable, requireIssueHome } from '../issue-home.js';
import { parseIssueId } from '../issue-id.js';
import type { Role } from './role.js';

/**
 * PAN-6449: the test role runs browser UAT against the workspace app and
 * API, which live in the `ui` profile. Create them if missing (never start
 * other stopped containers — `ensureUiContainersRunning`, not the full wake
 * door, so a manually stopped unrelated container, e.g. MYN's `api`, is left
 * alone). On `failed` the spawn still proceeds with `restored` unchanged; a
 * warn activity entry names the fix. Never throws.
 */
async function startUiForTestSpawn(
  issueId: string,
  workspacePath: string | undefined,
  restored: DockerContainerLifecycle[] | undefined,
): Promise<DockerContainerLifecycle[] | undefined> {
  try {
    const result = await ensureUiContainersRunning({ issueId, workspacePath });
    if (result.kind === 'failed') {
      emitActivityEntry({
        source: 'test',
        level: 'warn',
        audience: 'timeline',
        issueId,
        message: `workspace-ui-start-failed: ${issueId}`,
        details: `${result.error}. Run 'pan workspace up ${issueId} --ui' to start it manually.`,
      });
      return restored;
    }
    if (result.kind !== 'started') return restored;
    try {
      return (await listDockerContainersSince(Date.now())).containers;
    } catch {
      return undefined;
    }
  } catch {
    return restored;
  }
}

/**
 * Spawn-time stack-rebuild self-heal state. PAN-1618: the work-spawn gate
 * (`assertWorkspaceStackHealthyForSpawn`) used to fail hard when the workspace
 * docker stack was down, with only manual recoveries (`pan workspace rebuild`
 * or interactive `--host`). Under autonomous operation a fully-planned
 * `proposed` item whose stack happened to be down could never auto-start its
 * work agent — it sat at the gate forever. This mirrors the PAN-1247
 * orphan-test self-heal one role earlier: rebuild the stack before failing,
 * bounded by a cooldown + attempt cap so a stack that genuinely cannot be
 * rebuilt escalates to a human instead of looping `docker compose` forever.
 */
const spawnStackRebuildState: Map<string, {
  lastAttempt: number;
  attempts: number;
  escalated: boolean;
  hostFallbackNoticed?: boolean;
  /** PAN-6748: the last automatic rebuild's failure, repeated on cooldown and exhausted refusals. */
  lastRebuildError?: string;
  /** PAN-6732: when this process last put the final failure in the feed; unset once cleared. */
  finalFailureAt?: number;
}> = new Map();

const SPAWN_STACK_REBUILD_COOLDOWN_MS = 15 * 60 * 1000;
const SPAWN_STACK_REBUILD_MAX_ATTEMPTS = 3;

/** From a CLI process a feed row travels over HTTP; a slow dashboard must not hold up the spawn. */
const FEED_ROW_DELIVERY_TIMEOUT_MS = 3_000;

async function deliverFeedRow(delivery: Promise<boolean>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), FEED_ROW_DELIVERY_TIMEOUT_MS);
  });
  try {
    return await Promise.race([delivery, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * PAN-6732: take this process's final failure out of the feed, now that a spawn gets past the gate.
 * The feed also clears it on `agent.created`, but only for an issue whose work had not begun: a
 * resume of a working agent needs this row. Emits nothing when there is no failure to clear.
 */
async function clearFinalFailure(issueId: string, how: string): Promise<void> {
  const record = spawnStackRebuildState.get(issueId);
  if (record?.finalFailureAt === undefined) return;
  record.finalFailureAt = undefined;
  await deliverFeedRow(emitFinalRecovery({ operation: 'agent-start', issueId, message: `${issueId} ${how}` }));
}

/**
 * PAN-6748: a refused work spawn carries why the stack could not be brought
 * up (the failed rebuild's error) as the Error's `cause`, so the
 * spawn route can put it in its 422 instead of only the health reasons. A
 * full Docker bridge pool otherwise read as "No Docker containers found".
 */
export function stackSpawnRefusalDetail(err: unknown): string | undefined {
  return err instanceof Error && typeof err.cause === 'string' ? err.cause : undefined;
}

/** The line of a failed `docker compose` run that says why, e.g. the daemon's refusal. */
function summarizeRebuildError(error: string): string {
  const lines = error.split('\n').map((line) => line.trim()).filter(Boolean);
  // A failed eviction adds its own line after Docker's; the full pool is the reason (PAN-8174).
  return lines.findLast((line) => isBridgePoolExhaustedError(line))
    ?? lines.findLast((line) => /error|failed/i.test(line) && !line.startsWith('Command failed:'))
    ?? lines[0]
    ?? error;
}

/**
 * PAN-6748: Docker refused the stack's network because its bridge pool is
 * full. Only the daemon knows: subnets that overlap host routes are skipped,
 * so a host refused at 30 networks while the PAN-3053 count said one was free.
 * PAN-6752: the rebuild itself first brings down one stopped workspace stack
 * (`isBridgePoolExhaustedError` is shared with it), so a refusal that reaches
 * this gate means it found none to bring down, or Docker still refused.
 */
const BRIDGE_POOL_FIX = 'Docker has no free network, and no stopped workspace could give one back. '
  + 'Stop a workspace that you do not need.';

/**
 * Spawn a role-based Overdeck run. Work delegates to the existing work-agent
 * path; review/test/ship use the role definition files under roles/.
 */
export async function prepareWorkspaceForAgentSpawn(
  issueId: string,
  role: Role,
  allowHost = false,
  workspacePath?: string,
): Promise<void> {
  // PAN-3917: the stale-closedOut-record clear this used to run
  // (reopen-guard.ts's clearStaleClosedOutBeforeSpawn) read/wrote
  // record.pipeline.closedOut, which no longer exists — status is derived
  // live from git/tracker/PR state, not a stored record, so there is
  // nothing stale to clear before a respawn.
  // PAN-7807: the backstop behind every start door. The backlog sequencer passes its agent id, not an issue.
  if (parseIssueId(issueId ?? '')) requireIssueHome(issueId);
  await assertWorkspaceStackHealthyForSpawn(issueId, role, allowHost, workspacePath);
}

export async function assertWorkspaceStackHealthyForSpawn(
  issueId: string,
  role: Role,
  allowHost = false,
  workspacePath?: string,
): Promise<void> {
  assertTicketStartable(issueId); // PAN-8020: every role; spawn, resume, recovery and messaging all come here
  if (role === 'plan' || role === 'knowledge' || role === 'worker') return;

  // PAN-1872: guard against an undefined issueId so workspace health checks do
  // not crash with `Cannot read properties of undefined (reading 'toUpperCase')`
  // while pan start is recovering from a sync-main conflict.
  const normalizedIssue = (issueId ?? '').toUpperCase();

  // PAN-1746: absence of a workspace must be a HARDER failure than an unhealthy
  // one. The host-fallback path below lets advancing roles (review/test/ship)
  // proceed when the docker stack is merely unhealthy — but a workspace
  // directory that does not exist at all means the launcher would fall back to
  // its cwd ($HOME) and wedge Claude at the folder-trust prompt while it holds
  // an advancing slot against the PAN-1665 governor. Refuse the spawn outright
  // instead of degrading to host. (`work`'s resume path already guards this in
  // restartAgent; this closes the same gap on the role-run spawn path.)
  if (workspacePath && !existsSync(workspacePath)) {
    throw new Error(
      `Workspace for ${normalizedIssue} does not exist at ${workspacePath} — refusing to spawn ${role}. `
      + `A missing workspace would land the agent in $HOME at the folder-trust prompt. `
      + `Recreate the workspace ('pan workspace rebuild ${normalizedIssue}') before retrying.`,
    );
  }

  // PAN-4690: review only reads the committed diff, so it never needs the
  // workspace docker stack. Gating it on stack health made review dispatch
  // tear down and rebuild the stack (`up -d --build`) before spawning; a
  // dashboard restart in that window killed the rebuild and the spawn
  // together, and the review was never dispatched. Run on the host at once.
  if (role === 'review') return;

  // PAN-5623: start a stack a memory reclaim stopped, then read health from a fresh listing.
  const restored = await restoreReclaimedStackForSpawn(issueId, workspacePath);
  // PAN-6449: the test role also needs its ui-profile containers (frontend, server).
  const containers = role === 'test' ? await startUiForTestSpawn(normalizedIssue, workspacePath, restored) : restored;
  let health = await Effect.runPromise(getWorkspaceStackHealth(issueId, { workspacePath, ...(containers ? { containers } : {}) }));
  if (!health.healthy && !containers) {
    // PAN-7059: a rebuild tears the stack down, so an older cached list never decides one.
    health = await Effect.runPromise(getWorkspaceStackHealth(issueId, { workspacePath, listedSince: Date.now() }));
  }
  if (health.healthy) {
    await clearFinalFailure(normalizedIssue, 'workspace docker stack is healthy again; the agent start goes ahead');
    spawnStackRebuildState.delete(normalizedIssue);
    return;
  }

  const details = health.reasons.join('; ');
  const message = `Workspace docker stack for ${normalizedIssue} is not healthy: ${details}. Run 'pan workspace rebuild ${normalizedIssue}' or retry with --host --yes to override.`;

  if (allowHost) {
    // PAN-1556: host-override is a per-spawn detail, not user-facing activity —
    // it fired once per convoy member and buried real feed items (conversations).
    // Keep the console.warn for debugging; do not emit to the session feed.
    console.warn(`[agents] ${message}`);
    await clearFinalFailure(normalizedIssue, 'agent start goes ahead on the host, without the workspace docker stack');
    return;
  }

  // PAN-1645 + PAN-1618: an unhealthy stack must NEVER *block* the advancing
  // roles. review/test/ship all operate on the HOST workspace — ship
  // rebases/pushes against the host .git, review reads the committed diff, and
  // test runs the project's quality gates (host-run unless a gate explicitly
  // opts into a container) — so they do not need the workspace's docker
  // containers at all. The long-standing manual `--host` workaround (PAN-1645)
  // burned enormous effort just rediscovering that ship-on-broken-docker is a
  // false gate. For these roles we still attempt one bounded autonomous rebuild
  // (so a project whose test gates DO run in containers gets a healthy stack
  // when recoverable), but if it can't be made healthy we AUTO-FALL-BACK TO
  // HOST and proceed instead of throwing.
  //
  // `work` is different: a work agent may rely on the dev container's services,
  // so silently running it on the host could build/test against a missing
  // environment. work keeps the hard gate (rebuild → escalate to a human),
  // unless its project says that it needs no containers (PAN-8174).
  const hostFallbackEligible = role !== 'work' || workMayRunWithoutContainersForIssue(normalizedIssue);

  const record = spawnStackRebuildState.get(normalizedIssue)
    ?? { lastAttempt: 0, attempts: 0, escalated: false };
  const now = Date.now();

  const fallbackToHost = (reason: string): void => {
    console.warn(`[agents] ${message} — auto-falling back to host for ${role} (${reason})`);
    // Emit the host-fallback notice once per issue. Use a SEPARATE latch from
    // the work-escalation latch (`escalated`): if review/test/ship trip the
    // host fallback first, a later `work` spawn for the same broken-stack issue
    // must still be able to emit its own (error-level) dead-end marker — the
    // operator's only signal that a work agent is blocked on docker.
    if (!record.hostFallbackNoticed) {
      record.hostFallbackNoticed = true;
      spawnStackRebuildState.set(normalizedIssue, record);
      emitActivityEntry({
        source: role,
        level: 'warn',
        audience: 'timeline',
        issueId: normalizedIssue,
        message: `agent-spawn-host-fallback: ${normalizedIssue}`,
        details: `Workspace docker stack unhealthy (${details}); ${role} spawn proceeds on the host without containers. ${reason}`,
      });
    }
  };

  // A review that requested changes means the work agent is explicitly being
  // restarted to repair known-broken code. Rebuilding its container stack would
  // compile the same broken branch and can only delay that repair, so work from
  // the host instead. PAN-3917: the verdict is the PR's, not a stored row.
  const verdict = () => withGitHubEvent('review-remarks', normalizedIssue, () => getPrFacts(normalizedIssue));
  if (role === 'work' && (await verdict()).changesRequested) {
    fallbackToHost('the pull request has changes requested; rework must repair the branch before its stack can build');
    await clearFinalFailure(normalizedIssue, 'work agent start goes ahead on the host to repair the branch');
    return;
  }

  const blockWork = (markerMessage: string, errDetails: string, thrown = message, cause?: string): never => {
    if (!record.escalated) {
      record.escalated = true;
      spawnStackRebuildState.set(normalizedIssue, record);
      emitActivityEntry({
        source: role,
        level: 'error',
        audience: 'diagnostic', // retryable; the exhausted branch reports the final failure
        issueId: normalizedIssue,
        message: markerMessage,
        details: errDetails,
      });
    }
    throw new Error(thrown, cause ? { cause } : undefined);
  };

  // The hold protects the disk, not the containers, so no project setting passes it (PAN-8174).
  if (role === 'work' && hostFallbackEligible) {
    const hold = await resolveIssueStackDiskHold(issueId);
    if (hold) throw new Error(hold);
  }

  if (record.attempts >= SPAWN_STACK_REBUILD_MAX_ATTEMPTS) {
    if (hostFallbackEligible) {
      fallbackToHost(`rebuild exhausted after ${record.attempts} attempts`);
      return;
    }
    // PAN-5950: automatic rebuilds keep volumes, so a damaged volume needs the
    // operator's explicit wipe. The hint goes on the thrown error too: the
    // feed row is sent at most once per cooldown. It is one row (same id), and
    // sent again later because a start in another process may have cleared it.
    // PAN-8174: a hand-off that waits has its row under the same id already, in plain words.
    const announced = workspacePath !== undefined && lastPipelineEntry(workspacePath, 'handoff.')?.data?.['announced'] === true;
    if (!announced && (record.finalFailureAt === undefined || now - record.finalFailureAt >= SPAWN_STACK_REBUILD_COOLDOWN_MS)) {
      record.finalFailureAt = now;
      const delivered = await deliverFeedRow(emitFinalFailure({
        operation: 'agent-start',
        issueId: normalizedIssue,
        message: `${normalizedIssue} work agent could not start: its workspace docker stack is still unhealthy after ${record.attempts} automatic rebuilds. `
          + `Run pan workspace rebuild ${normalizedIssue}, or pan start ${normalizedIssue} --host.`,
        details: `agent-spawn-stack-rebuild-exhausted: Workspace docker stack still unhealthy after ${record.attempts} rebuild attempts: ${details}. Manual 'pan workspace rebuild ${normalizedIssue}' or retry with --host --yes needed. ${wipeVolumesHint(normalizedIssue)}`,
      }));
      if (!delivered) record.finalFailureAt = undefined;
    }
    throw new Error(
      `${message} Automatic rebuilds failed ${record.attempts} times. ${wipeVolumesHint(normalizedIssue)}`,
      record.lastRebuildError
        ? { cause: `Automatic rebuilds failed ${record.attempts} times; the last failed with: ${record.lastRebuildError}` }
        : undefined,
    );
  }

  if (now - record.lastAttempt < SPAWN_STACK_REBUILD_COOLDOWN_MS) {
    // A rebuild was attempted recently and the stack is still unhealthy —
    // don't hammer `docker compose` every spawn.
    if (hostFallbackEligible) {
      fallbackToHost('rebuild on cooldown');
      return;
    }
    blockWork(
      `agent-spawn-blocked-stack-unhealthy: ${normalizedIssue}`,
      details,
      message,
      record.lastRebuildError ? `The last automatic rebuild failed with: ${record.lastRebuildError}` : undefined,
    );
  }

  // PAN-4961: a rebuild that would breach the disk floor is held; it counts no attempt.
  const diskHold = await resolveIssueStackDiskHold(issueId);
  if (diskHold) {
    if (role !== 'work') { fallbackToHost(diskHold); return; }
    throw new Error(diskHold);
  }
  record.lastAttempt = now;
  record.attempts += 1;
  spawnStackRebuildState.set(normalizedIssue, record);
  console.log(
    `[agents] Workspace stack for ${normalizedIssue} unhealthy (${details}) — rebuilding ` +
      `before spawn (attempt ${record.attempts}/${SPAWN_STACK_REBUILD_MAX_ATTEMPTS})`,
  );

  const { rebuildWorkspaceStack } = await import('../workspace/rebuild-stack.js');
  const result = await Effect.runPromise(
    rebuildWorkspaceStack(issueId, {
      onProgress: (m) => console.log(`[agents]   ${normalizedIssue} stack rebuild: ${m}`),
    }),
  ).catch((err: unknown) => ({ success: false as const, error: err instanceof Error ? err.message : String(err) }));

  if (result.success) {
    spawnStackRebuildState.delete(normalizedIssue);
    console.log(`[agents] Workspace stack for ${normalizedIssue} rebuilt — proceeding with spawn`);
    // PAN-6449 (WI-8): a rebuild brings the stack back without the ui profile.
    if (role === 'test') await startUiForTestSpawn(normalizedIssue, workspacePath, undefined);
    return;
  }

  console.warn(`[agents] Workspace stack rebuild failed for ${normalizedIssue}: ${result.error}`);
  record.lastRebuildError = summarizeRebuildError(result.error ?? 'unknown error');
  if (isEvictionSpentError(result.error)) {
    // PAN-6752: this rebuild already brought another issue's stack down. Keep
    // the attempt and its cooldown, so retries cannot bring down stack after stack.
    const spent = (result.error ?? '').split('\n').find((line) => line.includes(EVICTION_SPENT_PHRASE))?.trim();
    if (spent) record.lastRebuildError = `${record.lastRebuildError}. ${spent}`;
  } else if (isBridgePoolExhaustedError(result.error)) {
    // PAN-6748: the stack is not broken; the host is out of networks. Give the
    // attempt back and skip the cooldown, so the first retry after a network
    // frees rebuilds instead of finding the three attempts spent.
    record.attempts -= 1;
    record.lastAttempt = 0;
    record.lastRebuildError = `${record.lastRebuildError}. ${BRIDGE_POOL_FIX}`;
  }
  spawnStackRebuildState.set(normalizedIssue, record);
  if (hostFallbackEligible) {
    fallbackToHost(`rebuild failed: ${result.error ?? 'unknown'}`);
    return;
  }
  blockWork(
    `agent-spawn-stack-rebuild-failed: ${normalizedIssue}`,
    result.error ?? details,
    `${message} Automatic rebuild failed: ${record.lastRebuildError}`,
    `Automatic rebuild failed: ${record.lastRebuildError}`,
  );
}
