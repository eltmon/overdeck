import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { EffortLevel, Role } from '@overdeck/contracts';
import type { RuntimeName } from '../../../../lib/runtimes/types.js';
import { Effect } from 'effect';

import { buildChildEnvWithoutTmux } from '../../../../lib/child-env.js';
import {
  saveAgentState,
} from '../../../../lib/agents.js';
import { assertTicketStartable, requireIssueProjectRoot } from '../../../../lib/issue-home.js';
import { issueProjectConfig } from '../../../../lib/issue-project-path.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import { plainFolderBuildRefusal } from '../../../../lib/projects/plain-folder.js';
import type { RemoteWorkspaceMetadata } from '../../../../lib/remote/interface.js';
import { requireComposeProjectNameForWorkspace } from '../../../../lib/workspace/stack-health.js';
import { dockerCommand, dockerIsRunning } from '../../docker-command.js';
import { jsonResponse } from '../../http-helpers.js';
import { saveAgentStateAndEmitEventProgram } from '../../services/agent-projection.js';
import { appendIssueStart } from '../../services/issue-start.js';
import {
  appendAgentLifecycleLog,
  buildPanStartArgs,
  emitStartAgentPhase,
  execAsync,
  execFileAsync,
  getIssueDataService,
  invalidateAgentsCache,
  updateRegistryForAgentStart,
  type SpawnGuardrailDecision,
} from './shared.js';

/** The project that a work agent starts in, or why the ticket has none (PAN-7807). Some callers have no `httpHandler`, so nothing is thrown. */
export function projectForStart(issueId: string): { projectPath: string; projectConfig: ProjectConfig | null } | { error: string } {
  try {
    assertTicketStartable(issueId); // PAN-8020
    const plainFolder = plainFolderBuildRefusal(issueId); // PAN-8091
    if (plainFolder) return { error: plainFolder };
    return { projectPath: requireIssueProjectRoot(issueId), projectConfig: issueProjectConfig(issueId) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

type LifecycleTransition = {
  transitionTo: (
    issueId: string,
    status: 'in_progress',
  ) => Effect.Effect<unknown, unknown, never>;
};

type EventStoreAppend = {
  append: (event: Record<string, unknown>) => Effect.Effect<unknown, unknown, never>;
};

type SpawnPanCommand = (args: string[], cwd?: string) => Promise<string>;

/**
 * PAN-3849 (W34): the single in-flight work-spawn claim is an in-process set.
 * The retired placeholder row (state.json + agents row with a
 * 'pending-' model literal) existed only to serialize concurrent spawn requests
 * through SQLite; the dashboard is one process, so a Set is the honest gate
 * (FR-24: agent state is written only after the tmux session exists — there
 * are no placeholders). The route claims before `spawnPanCommand` and
 * releases in `finally`; a dashboard restart clears the set, which is
 * correct — a restart also kills the detached child. This set only covers
 * starts made through this dashboard process. The cross-process gate is the
 * agent-dir start claim `spawnAgent` takes (`src/lib/agents/start-claim.ts`,
 * PAN-5243): a CLI `pan start` and the route's `pan start --local` child both
 * take it, so a second start reports "already running" and exits 0 instead
 * of launching a duplicate pane.
 */
const startsInFlight = new Set<string>();

export function claimAgentStart(agentSessionName: string): boolean {
  if (startsInFlight.has(agentSessionName)) return false;
  startsInFlight.add(agentSessionName);
  return true;
}

export function releaseAgentStart(agentSessionName: string): void {
  startsInFlight.delete(agentSessionName);
  const waiting = waitingForStart.get(agentSessionName) ?? [];
  waitingForStart.delete(agentSessionName);
  for (const then of waiting) then();
}

const waitingForStart = new Map<string, Array<() => void>>();

/** PAN-7978: calls `then` when the start in flight gives its claim back; at once when there is none. */
export function afterAgentStart(agentSessionName: string, then: () => void): void {
  if (!startsInFlight.has(agentSessionName)) return then();
  waitingForStart.set(agentSessionName, [...(waitingForStart.get(agentSessionName) ?? []), then]);
}

/**
 * PAN-5983: release the claim when `work` (the spawned `pan start` child's
 * completion) settles, whatever happens to the request that started it.
 */
export function releaseAgentStartWhenSettled<T>(agentSessionName: string, work: Promise<T>): Promise<T> {
  const release = (): void => releaseAgentStart(agentSessionName);
  work.then(release, release);
  return work;
}

/**
 * PAN-5983: one route's in-flight claim. Exactly one owner releases it: the
 * request when it ends (`end`, run from `Effect.onExit`, so a client that gives
 * up and interrupts the request fiber still releases it), the spawned child when
 * it exits (`releaseWhenSettled`), or the container-wait job (`retainInBackground`).
 * Before this, a release written after a `yield*` never ran once the client's
 * fetch timed out, and the stale claim 409'd every later start until a restart.
 */
export interface AgentStartLease {
  releaseWhenSettled<T>(work: Promise<T>): Promise<T>;
  retainInBackground(): void;
  end(): void;
}

/** Take the in-flight claim as a lease, or null when a start already holds it. */
export function claimAgentStartLease(agentSessionName: string): AgentStartLease | null {
  if (!claimAgentStart(agentSessionName)) return null;
  let requestOwnsClaim = true;
  return {
    releaseWhenSettled(work) {
      requestOwnsClaim = false;
      return releaseAgentStartWhenSettled(agentSessionName, work);
    },
    retainInBackground() {
      requestOwnsClaim = false;
    },
    end() {
      if (requestOwnsClaim) releaseAgentStart(agentSessionName);
      requestOwnsClaim = false;
    },
  };
}

/** Test hook: clear all in-flight claims (a dashboard restart does this). */
export function resetAgentStartsInFlight(): void {
  startsInFlight.clear();
  waitingForStart.clear();
}

export async function requestWorkStartAfterContainers(input: {
  args: string[];
  workspacePath: string;
  spawnPanCommand: SpawnPanCommand;
  markWorkStartAccepted: () => Promise<void>;
  updateIssueStatus: () => Promise<void>;
}): Promise<string> {
  const activityId = await input.spawnPanCommand(input.args, input.workspacePath);
  await input.markWorkStartAccepted();
  await input.updateIssueStatus();
  return activityId;
}

export function handleRemoteAgentSpawn(input: {
  issueId: string;
  workspacePath: string;
  workspaceMetadata: RemoteWorkspaceMetadata;
  spawnModel: string;
  startedBy: string;
  autoSpawnConsentRequired: boolean;
  projectPath: string;
  spawnGuardrails: SpawnGuardrailDecision;
  lifecycle: LifecycleTransition;
  /** Explicit operator-chosen effort only — never a resolved default (PAN-4256). */
  effort?: EffortLevel;
}) {
  return Effect.gen(function* () {
    const {
      issueId,
      workspacePath,
      workspaceMetadata,
      spawnModel,
      startedBy,
      autoSpawnConsentRequired,
      projectPath,
      spawnGuardrails,
      lifecycle,
      effort,
    } = input;

    const { spawnRemoteAgent, checkRemoteSpendCap } = yield* Effect.promise(() => import('../../../../lib/remote/remote-agents.js'));
    const { createFlyProviderFromConfig } = yield* Effect.promise(() => import('../../../../lib/remote/index.js'));
    const { loadConfigSync: loadPanConfig } = yield* Effect.promise(() => import('../../../../lib/config.js'));
    const panConfig = loadPanConfig();
    const spendCap = checkRemoteSpendCap(panConfig);
    if (!spendCap.allowed) {
      return jsonResponse({ error: spendCap.message }, { status: 429 });
    }
    const fly = createFlyProviderFromConfig(panConfig.remote);
    yield* Effect.promise(() => fly.syncAllCredentials(workspaceMetadata.vmName));

    const { buildWorkAgentPrompt, getTrackerContext } = yield* Effect.promise(() => import('../../../../lib/cloister/work-agent-prompt.js'));
    const trackerContext = yield* Effect.promise(() => getTrackerContext(issueId, workspacePath));
    const agentPrompt = yield* Effect.promise(() => buildWorkAgentPrompt({
      issueId,
      env: 'REMOTE',
      workspacePath: '/workspace',
      skipDynamicContext: true,
      trackerContext,
    }));

    emitStartAgentPhase(issueId, 'spawn', 'start', 'starting remote work agent', {
      workspacePath,
      vmName: workspaceMetadata.vmName,
    });
    const state = yield* Effect.promise(() => spawnRemoteAgent({
      issueId,
      workspace: workspaceMetadata,
      prompt: agentPrompt,
      model: spawnModel,
      startedBy,
      autoSpawnConsentRequired,
      tier: fly.getResiliencyTier(),
      effort,
    }));

    // Write canonical state.json so activeRoleRunExists() sees this remote
    // work agent as active before we emit the lifecycle transition below.
    // spawnRemoteAgent only writes remote-state.json; without state.json the
    // Cloister duplicate-spawn guard misses the in-flight remote agent and
    // would spawn a second local work run when in_progress is emitted.
    yield* saveAgentState({
      id: state.id,
      issueId: state.issueId,
      workspace: workspacePath,
      role: 'work',
      model: spawnModel,
      status: 'starting',
      startedAt: state.startedAt,
      harness: 'claude-code',
      startedBy,
    });
    updateRegistryForAgentStart(state.issueId, workspacePath, state.id);

    // PAN-1048: lifecycle.transitionTo() is the single source of issue.transitioned.
    // The redundant issue.statusChanged emit was racing with reactive Cloister:
    // Cloister mapped 'in_progress' → 'work' role and tried to spawn a second
    // run while activeRoleRunExists() still saw no state.json for the
    // in-flight spawn above. state.json is now written before this emit.
    yield* Effect.promise(() => Effect.runPromise(
      lifecycle.transitionTo(issueId, 'in_progress').pipe(Effect.catch(() => Effect.void))
    ));

    // PAN-1048 review feedback 003: emit a contract-compliant agent.started
    // event. The reducer writes event.payload.agent into agentsById keyed by
    // event.payload.agentId — the previous shape ({ agentId: issueId, issueId })
    // omitted .agent and used the issue ID as the key, inserting `undefined`
    // into the read model and breaking dashboard consumers.
    //
    // PAN-1908: write-through projection — agents-row upsert + lifecycle event
    // append in one SQLite transaction.
    yield* saveAgentStateAndEmitEventProgram({
      id: state.id,
      issueId: state.issueId,
      workspace: workspacePath,
      role: 'work',
      model: spawnModel,
      status: state.status,
      startedAt: state.startedAt,
      harness: 'claude-code',
      startedBy,
    }, {
      type: 'agent.started',
      timestamp: new Date().toISOString(),
      payload: {
        agentId: state.id,
        issueId: state.issueId,
        agent: {
          id: state.id,
          issueId: state.issueId,
          role: 'work' as const,
          model: spawnModel,
          status: state.status,
          startedAt: state.startedAt,
          lastActivity: state.lastActivity,
          startedBy,
        },
      },
    });
    emitStartAgentPhase(issueId, 'spawn', 'success', 'remote work agent spawn requested', {
      agentId: state.id,
      vmName: workspaceMetadata.vmName,
    });
    try { getIssueDataService().patchIssue(issueId, { status: 'In Progress', canonicalStatus: 'in_progress' }); } catch { /* non-fatal */ }
    invalidateAgentsCache();
    return jsonResponse({
      success: true,
      message: `Starting remote agent for ${issueId}`,
      remote: true,
      vmName: workspaceMetadata.vmName,
      agentId: state.id,
      projectPath,
      guardrails: spawnGuardrails,
    });
  });
}

export function handleContainerOrchestration(input: {
  issueId: string;
  workspacePath: string;
  devScript: string;
  agentSessionName: string;
  role: Role;
  effectiveHarness: RuntimeName | null;
  startedBy: string;
  allowHost: boolean;
  /** Explicit operator-chosen model only — forwarded to `pan start` as
   * `--model`; null lets `pan start` resolve staffing itself (PAN-3857). */
  explicitModel: string | null;
  /** Explicit operator-chosen effort only — never a resolved default (PAN-4256). */
  effort?: EffortLevel;
  spawnGuardrails: SpawnGuardrailDecision;
  projectPath: string;
  eventStore: EventStoreAppend;
  spawnPanCommand: SpawnPanCommand;
  markWorkStartAccepted: () => Promise<void>;
  updateIssueStatus: () => Promise<void>;
  /** PAN-5983: called as the container-wait job takes over the route's claim. */
  onClaimRetained?: () => void;
}) {
  return Effect.gen(function* () {
    const {
      issueId,
      workspacePath,
      devScript,
      agentSessionName,
      role,
      effectiveHarness,
      allowHost,
      explicitModel,
      effort,
      spawnGuardrails,
      projectPath,
      eventStore,
      spawnPanCommand,
      markWorkStartAccepted,
      updateIssueStatus,
    } = input;

    if (existsSync(workspacePath) && existsSync(devScript)) {
      const dockerRunning = yield* dockerIsRunning(execAsync);

      if (dockerRunning) {
        // PAN-5600: a workspace's compose project is whatever it declares
        // (PAN-3049 contract); never re-derive or hardcode an `overdeck-` prefix.
        let featureName: string;
        try {
          featureName = requireComposeProjectNameForWorkspace(workspacePath, issueId);
        } catch (error) {
          return jsonResponse({
            success: false,
            blocked: true,
            skipped: true,
            error: error instanceof Error ? error.message : String(error),
          }, { status: 422 });
        }
        yield* Effect.promise(() => appendAgentLifecycleLog(agentSessionName, 'agent.start_container_check', {
          issueId,
          featureName,
          workspacePath,
        }));
        // A failed `docker ps` counts as "not ready".
        const containersReady = yield* dockerCommand(() => execFileAsync(
          'docker',
          ['ps', '--filter', `name=${featureName}`, '--format', '{{.Names}}|{{.Status}}'],
          { encoding: 'utf-8' }
        )).pipe(
          Effect.map(({ stdout }) => {
            const runningContainers = stdout.trim().split('\n').filter(Boolean);
            return runningContainers.length > 0 && runningContainers.every(line => {
              const status = line.split('|')[1] || '';
              return status.includes('Up') && (!status.includes('(') || status.includes('(healthy)'));
            });
          }),
          Effect.catch(() => Effect.succeed(false)),
        );

        yield* Effect.promise(() => appendAgentLifecycleLog(agentSessionName, 'agent.start_container_check_result', {
          issueId,
          featureName,
          containersReady,
        }));

        if (!containersReady && !allowHost) {
          const earlyAgentId = agentSessionName;
          // PAN-3849 (W34): no placeholder row — the request-scoped claim
          // (acquired in spawn.ts before orchestration) is retained by the
          // background job below, so a concurrent spawn 409s instead of
          // starting a second container wait. Container progress lives in
          // the lifecycle log + phase events, never in AgentState.
          yield* Effect.promise(() => appendAgentLifecycleLog(earlyAgentId, 'agent.start_waiting_for_containers', {
            issueId,
            featureName,
            workspacePath,
            role,
          }));

              const containerActivityId = `containers-${Date.now()}`;

              // Start containers in background and spawn agent when ready
              input.onClaimRetained?.();
              // PAN-7978: after the claim is given back, so the end of a second start never covers a failure.
              const recordEnd = (reason?: string) => Effect.runPromise(appendIssueStart(eventStore, {
                issueId, step: 'work', ...(reason === undefined ? { phase: 'ended' as const } : { phase: 'failed' as const, reason }),
              }));
              (async () => {
                try {
                  const containerUid = process.getuid?.() ?? 1000;
                  const containerGid = process.getgid?.() ?? 1000;
                  await appendAgentLifecycleLog(earlyAgentId, 'agent.container_start_spawned', {
                    issueId,
                    featureName,
                    workspacePath,
                  });
                  const containerChild = spawn('./dev', ['all'], {
                    cwd: workspacePath,
                    stdio: 'ignore',
                    env: buildChildEnvWithoutTmux(process.env, { UID: String(containerUid), GID: String(containerGid), DOCKER_USER: `${containerUid}:${containerGid}` }),
                    detached: true,
                  });
                  containerChild.unref();

                  const maxWaitMs = 3 * 60 * 1000;
                  const pollIntervalMs = 3000;
                  const startTime = Date.now();
                  let healthy = false;

                  while (Date.now() - startTime < maxWaitMs) {
                    try {
                      const { stdout } = await execFileAsync(
                        'docker',
                        ['ps', '--filter', `name=${featureName}`, '--format', '{{.Names}}|{{.Status}}'],
                        { encoding: 'utf-8' }
                      );
                      const containers = stdout.trim().split('\n').filter(Boolean);
                      const allH = containers.length > 0 && containers.every(line => {
                        const status = line.split('|')[1] || '';
                        return status.includes('Up') && (!status.includes('(') || status.includes('(healthy)'));
                      });
                      if (allH) { healthy = true; break; }
                    } catch {}
                    await new Promise(r => setTimeout(r, pollIntervalMs));
                  }

                  await appendAgentLifecycleLog(earlyAgentId, healthy ? 'agent.container_wait_succeeded' : 'agent.container_wait_timed_out', {
                    issueId,
                    featureName,
                    waitedMs: Date.now() - startTime,
                  });

                  if (!healthy) {
                    // No agent state: the wait simply ends (visibility is the
                    // timed-out log entry above plus the phase failure below).
                    // Release the retained claim so a later spawn may retry.
                    const reason = `containers for ${issueId} did not become healthy in time`;
                    emitStartAgentPhase(issueId, 'spawn', 'failure', reason, { workspacePath });
                    releaseAgentStart(earlyAgentId);
                    await recordEnd(reason);
                    return;
                  }

                  // Docker named volumes may create root-owned empty node_modules.
                  // Remove them — workspace creation runs bun install which creates
                  // correct workspace-aware node_modules with proper local package resolution.
                  for (const nmDir of [join(workspacePath, 'node_modules'), join(workspacePath, 'src', 'dashboard', 'frontend', 'node_modules')]) {
                    try {
                      if (existsSync(nmDir)) {
                        const stat = await lstat(nmDir);
                        if (!stat.isSymbolicLink()) {
                          await rm(nmDir, { recursive: true, force: true });
                          console.log(`[start-agent] Removed Docker-created ${nmDir}`);
                        }
                      }
                    } catch (nmErr: any) {
                      console.warn(`[start-agent] Could not remove ${nmDir}: ${nmErr.message}`);
                    }
                  }

                  await appendAgentLifecycleLog(earlyAgentId, 'agent.work_spawn_requested_after_containers', {
                    issueId,
                    role,
                    workspacePath,
                    harness: effectiveHarness,
                  });
                  emitStartAgentPhase(issueId, 'spawn', 'start', 'starting local work agent after containers became healthy', { workspacePath });
                  const activityId = await requestWorkStartAfterContainers({
                    args: buildPanStartArgs({
                      issueId,
                      model: explicitModel,
                      harness: effectiveHarness,
                      effort,
                      allowHost,
                    }),
                    workspacePath,
                    spawnPanCommand,
                    markWorkStartAccepted,
                    updateIssueStatus,
                  });
                  releaseAgentStart(earlyAgentId);
                  await recordEnd();
                  emitStartAgentPhase(issueId, 'spawn', 'success', 'local work agent spawn requested after container startup', {
                    workspacePath,
                    activityId,
                  });
                } catch (err: any) {
                  const errorMessage = err instanceof Error ? err.message : String(err);
                  emitStartAgentPhase(issueId, 'spawn', 'failure', errorMessage, { workspacePath });
                  await appendAgentLifecycleLog(earlyAgentId, 'agent.container_start_failed', {
                    issueId,
                    error: errorMessage,
                  }).catch(() => undefined);
                  releaseAgentStart(earlyAgentId);
                  await recordEnd(errorMessage);
                  console.error(`[start-agent] Background container startup failed for ${issueId}:`, err);
                }
              })();

          yield* Effect.promise(() => Effect.runPromise(eventStore.append({
            type: 'issue.statusChanged',
            timestamp: new Date().toISOString(),
            payload: { issueId, status: 'In Progress', canonicalStatus: 'in_progress' },
          })));
          try { getIssueDataService().patchIssue(issueId, { status: 'In Progress', canonicalStatus: 'in_progress' }); } catch { /* non-fatal */ }
          invalidateAgentsCache();
          return jsonResponse({
            success: true,
            message: `Starting containers and agent for ${issueId} (this may take a few minutes)`,
            startingContainers: true,
            containerActivityId,
            agentId: earlyAgentId,
            projectPath,
            guardrails: spawnGuardrails,
          });
        }
      }
    }

    return null;
  });
}
