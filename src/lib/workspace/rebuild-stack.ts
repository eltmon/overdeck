/**
 * Workspace docker-stack rebuild — the library primitive behind
 * `pan workspace rebuild` and the deacon's orphan-test self-heal.
 *
 * Tears the stack down (`docker compose --profile ui down --remove-orphans`,
 * so a started ui-profile frontend/server comes down too), re-renders
 * `<workspace>/.devcontainer/` from the project compose template, and brings
 * the stack back up (`docker compose up -d --build`) WITHOUT the `ui`
 * profile (PAN-6449 D4): the UI comes back on demand through the wake host,
 * `pan workspace up --ui`, or a test spawn, never automatically here.
 *
 * PAN-5950: the teardown keeps named volumes (a workspace's database data).
 * Only `wipeVolumes`, which `pan workspace rebuild --wipe-volumes` sets on an
 * operator's explicit request, adds `-v`. Every automatic caller (the
 * verification runner, the spawn gate) leaves it off. The teardown through
 * the traefik reconnect runs inside the per-workspace stack lock that idle
 * stop and memory reclaim take, so a rebuild never interleaves with them.
 *
 * This module is host/CLI-safe: it never calls `process.exit` and never writes
 * to a terminal. The CLI command wraps it for spinner/exit handling; the deacon
 * calls it directly during patrol recovery.
 *
 * PAN-1249: migrated to Effect. External entry point `rebuildWorkspaceStack`
 * returns `Effect.Effect<RebuildWorkspaceStackResult>` (errors are encoded in
 * the result, not the error channel, to preserve the existing API contract
 * where callers branch on `success`).
 */

import { execFile } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { Effect } from 'effect';

import type { DockerContainerLifecycle } from '../docker-stats.js';
import { reserveDiskFloor } from '../disk-floor.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../projects.js';
import { isIssueClosed } from '../cloister/issue-closed.js';
import { goesOnAfterPr } from '../planning/next-part.js';
import { estimateWorkspaceDiskCost, invalidateWorkspaceDiskCostMemo } from './disk-cost.js';
import { ensureDevcontainer } from './ensure-devcontainer.js';
import {
  collectDockerContainerLifecycleSnapshot,
  composeProjectNameForWorkspace,
  hasIssueToken,
  listDockerContainersSince,
  requireComposeProjectNameForWorkspace,
} from './stack-health.js';
import { reconcileTraefikNetworks } from './traefik-connect.js';
import { repairWorkspaceBindMounts } from './rebuild-bind-mounts.js';
import { composeUpRecoveringBridgePool } from './bridge-pool-eviction.js';
import { stackLockPath, withStackLock } from './stack-restore.js';
import { prepareStackNetworks } from './stack-subnets.js';
import { workspaceComposeArgs } from '../workspace-manager/docker.js';

// Canonical home is stack-health.ts (health checks need it too); re-export so
// existing consumers of this module keep working.
export { composeProjectNameForWorkspace } from './stack-health.js';

const execFileAsync = promisify(execFile);

/** How long a rebuild waits for the stack lock; a reclaim's stop sequence holds it for at most four 60 s stops. */
const REBUILD_STACK_LOCK_TIMEOUT_MS = 300_000;

const COMPOSE_FILES = [
  'docker-compose.devcontainer.yml',
  'docker-compose.yml',
  'docker-compose.yaml',
  'compose.yml',
  'compose.yaml',
];

function findDevcontainerComposeFile(workspacePath: string): string | null {
  const devcontainerDir = join(workspacePath, '.devcontainer');
  for (const file of COMPOSE_FILES) {
    const fullPath = join(devcontainerDir, file);
    if (existsSync(fullPath)) return fullPath;
  }
  return null;
}

const dockerCompose = (args: string[], cwd: string): Effect.Effect<void, Error> =>
  Effect.tryPromise({
    try: () =>
      execFileAsync('docker', ['compose', ...args], {
        cwd,
        encoding: 'utf-8',
        timeout: 300_000,
        maxBuffer: 10 * 1024 * 1024,
      }).then(() => undefined),
    catch: (err) => (err instanceof Error ? err : new Error(String(err))),
  });

/**
 * PAN-1618: the workspace compose declares an external bridge network (`overdeck`)
 * so workspace containers share a network with the host stack. It is created by
 * `pan install`, but a host installed under the pre-rename network name — or any
 * host whose install pre-dated the network rename — won't have
 * it, and `docker compose up` then fails with "network overdeck declared as
 * external, but could not be found", silently blocking work-agent (auto-)start.
 * Ensure it idempotently right before bringing the stack up. `docker network
 * create` errors when the network already exists (the common case) — swallow that.
 */
const EXTERNAL_WORKSPACE_NETWORK = 'overdeck';

const ensureExternalNetwork = (): Effect.Effect<void> =>
  Effect.promise(() =>
    execFileAsync('docker', ['network', 'create', EXTERNAL_WORKSPACE_NETWORK], { timeout: 30_000 })
      .then(() => undefined)
      .catch(() => undefined),
  );

export interface RebuildWorkspaceStackOptions {
  /** Progress callback for each rebuild phase. Optional. */
  onProgress?: (message: string) => void;
  /**
   * PAN-5950: also delete the stack's named volumes (`docker compose down -v`).
   * Only an operator's explicit request sets this; automatic rebuilds never do.
   */
  wipeVolumes?: boolean;
}

/**
 * Remove same-issue containers that do NOT belong to the canonical compose
 * project — corpses left behind by a previous project naming (e.g.
 * overdeck-feature-min-865-* next to a live myn-feature-min-865 stack). They
 * poison token-based health matching and can hold port bindings. Never touches
 * a running container: a live foreign stack is left for a human.
 */
const removeStaleIssueContainers = (
  issueId: string,
  composeProjectName: string,
): Effect.Effect<number> =>
  Effect.promise(async () => {
    const containers = await Effect.runPromise(
      collectDockerContainerLifecycleSnapshot().pipe(Effect.orElseSucceed(() => [] as DockerContainerLifecycle[])),
    );
    let removed = 0;
    for (const container of containers) {
      if (container.composeProject === composeProjectName) continue;
      if (!hasIssueToken(container.name, issueId)) continue;
      const running = container.state?.toLowerCase() === 'running' || /^up\b/i.test(container.status);
      if (running) continue;
      const removedOk = await execFileAsync('docker', ['rm', '-f', container.id], { timeout: 30_000 })
        .then(() => true)
        .catch(() => false);
      if (removedOk) removed += 1;
    }
    return removed;
  });

export interface RebuildWorkspaceStackResult {
  success: boolean;
  error?: string;
  workspacePath?: string;
  composeFile?: string;
  composeProjectName?: string;
  /** PAN-4961: refused because the disk cannot take a new stack. */
  diskLow?: boolean;
}

/**
 * Tear down, re-render, and restart a single workspace docker stack.
 *
 * Returns a result object instead of throwing/exiting so server-side callers
 * (the deacon) can branch on `success`. The Effect itself never fails — any
 * error is captured into `result.error`.
 */
export const rebuildWorkspaceStack = (
  issueId: string,
  options: RebuildWorkspaceStackOptions = {},
): Effect.Effect<RebuildWorkspaceStackResult> => {
  const progress = options.onProgress ?? (() => {});
  const normalizedIssueId = issueId.toLowerCase();

  const resolvedProject = resolveProjectFromIssueSync(issueId);
  const projectConfig = resolvedProject ? getProjectSync(resolvedProject.projectKey) : null;
  if (!resolvedProject || !projectConfig) {
    return Effect.succeed({ success: false, error: `No project found for issue ${issueId}` });
  }
  if (!projectConfig.workspace?.docker?.compose_template) {
    return Effect.succeed({
      success: false,
      error: `Project ${projectConfig.name} has no workspace docker compose_template configured`,
    });
  }

  const workspacePath = join(
    resolvedProject.projectPath,
    projectConfig.workspace?.workspaces_dir ?? 'workspaces',
    `feature-${normalizedIssueId}`,
  );
  if (!existsSync(workspacePath)) {
    return Effect.succeed({ success: false, error: `Workspace not found: ${workspacePath}` });
  }

  const toResult = (error: unknown) => {
    const message = error instanceof Error && error.message ? error.message : String(error);
    return Effect.succeed<RebuildWorkspaceStackResult>({ success: false, error: message, workspacePath });
  };

  // Teardown through traefik reconnect. Runs inside the stack lock and never
  // fails: an error lands in the result.
  const lockedRebuild = Effect.gen(function* () {
    // Pre-render name: the workspace's current devcontainer state, if any.
    // Resolves the fallback cleanly when nothing is declared yet (matching
    // pre-PAN-3049 behavior for a brand-new workspace), but a genuinely
    // CONFLICTING declaration throws — and that must never be converted into
    // a guessed name to run `down` against. Guessing-then-mutating on an
    // unresolvable identity is exactly the fail-open path NonGoal 1
    // forbids: we do not know what the real running stack (if any) is
    // named, so the safe action is to skip the pre-render teardown
    // entirely and let the existing stale-container sweep
    // (removeStaleIssueContainers, below) reconcile it — that sweep only
    // ever acts on containers Docker positively reports as non-running,
    // never on an absence of evidence.
    let preRenderComposeProjectName: string | null = null;
    try {
      preRenderComposeProjectName = composeProjectNameForWorkspace(workspacePath, normalizedIssueId);
    } catch {
      progress('Current devcontainer state has a conflicting declaration — skipping pre-render teardown.');
    }

    const existingComposeFile = findDevcontainerComposeFile(workspacePath);
    if (existingComposeFile && preRenderComposeProjectName) {
      progress(options.wipeVolumes
        ? 'Tearing down existing workspace stack and deleting its volumes...'
        : 'Tearing down existing workspace stack (volumes kept)...');
      yield* dockerCompose(
        [
          ...workspaceComposeArgs([existingComposeFile], preRenderComposeProjectName, { ui: true }).slice(1),
          'down',
          ...(options.wipeVolumes ? ['-v'] : []),
          '--remove-orphans',
        ],
        dirname(existingComposeFile),
      );
    }

    progress('Re-rendering .devcontainer/ from template...');
    const devcontainerDir = join(workspacePath, '.devcontainer');
    if (existsSync(devcontainerDir)) {
      rmSync(devcontainerDir, { recursive: true, force: true });
    }
    const ensured = ensureDevcontainer({ workspacePath, issueId: normalizedIssueId });
    if (!ensured.step.success) {
      return {
        success: false,
        error: ensured.step.error ?? 'Failed to render .devcontainer/',
        workspacePath,
      } satisfies RebuildWorkspaceStackResult;
    }

    const composeFile = findDevcontainerComposeFile(workspacePath);
    if (!composeFile) {
      return {
        success: false,
        error: `No devcontainer compose file found in ${devcontainerDir}`,
        workspacePath,
      } satisfies RebuildWorkspaceStackResult;
    }

    progress('Repairing workspace bind mounts...');
    yield* Effect.promise(() => repairWorkspaceBindMounts({
      workspacePath,
      issueId: normalizedIssueId,
      projectConfig,
      composeFile,
      onProgress: progress,
    }));

    // Strict: a freshly rendered workspace must declare a resolvable name.
    // Silently falling back here is exactly the loud failure PAN-3049 needs —
    // a rebuild that can't confirm the declared name must not guess one.
    const composeProjectName = yield* Effect.try({
      try: () => requireComposeProjectNameForWorkspace(workspacePath, normalizedIssueId),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    // No proactive teardown of a "differently-named" stack here. Guessing
    // that a resolvable name difference means the OLD name is safe to stop
    // is exactly the fail-open pattern review flagged: a transient Docker
    // query failure or a live-but-restarting/paused stack under that name
    // could be silently torn down. removeStaleIssueContainers below is the
    // sole cleanup path for other-project-named residue, and it only
    // removes containers Docker positively reports as non-running.
    if (preRenderComposeProjectName && preRenderComposeProjectName !== composeProjectName) {
      progress(
        `Devcontainer now declares ${composeProjectName}, previously ${preRenderComposeProjectName} — any leftover stack under the old name is left for the stale-container sweep or \`pan doctor\`.`,
      );
    }

    progress('Ensuring shared docker network...');
    yield* ensureExternalNetwork();

    // PAN-4961: admit the stack phase against every in-flight setup. The
    // teardown above stays first because it frees old containers (and, with
    // `wipeVolumes`, the old volumes).
    const cost = yield* Effect.promise(() => estimateWorkspaceDiskCost(projectConfig));
    const admission = yield* Effect.promise(() => reserveDiskFloor({
      path: workspacePath,
      bytes: cost.stackBytes,
      label: `stack:${normalizedIssueId}`,
    }));
    if (!admission.ok) {
      progress(admission.error);
      return { success: false, diskLow: true, error: admission.error, workspacePath } satisfies RebuildWorkspaceStackResult;
    }

    // PAN-8174: a subnet of its own keeps the stack out of Docker's address pool.
    yield* Effect.promise(() => prepareStackNetworks({ composeFile, projectName: composeProjectName }));

    progress('Starting workspace stack...');
    // PAN-6752: a full bridge pool brings down one stopped stack and retries once.
    yield* composeUpRecoveringBridgePool({
      up: dockerCompose(['-f', composeFile, '-p', composeProjectName, 'up', '-d', '--build'], dirname(composeFile)),
      issueId: normalizedIssueId,
      composeProject: composeProjectName,
      onProgress: progress,
    }).pipe(
      Effect.ensuring(Effect.promise(async () => {
        await admission.reservation.release();
        invalidateWorkspaceDiskCostMemo(projectConfig.path);
      })),
    );
    // Refresh the shared container snapshot; a failed listing leaves the old one (PAN-7059).
    yield* Effect.promise(() => listDockerContainersSince(Date.now()).then(() => undefined, () => undefined));

    // Sweep corpses from any previous project naming for this issue so
    // token-based health checks and future rebuilds see only the fresh stack.
    progress('Removing stale containers from previous stack projects...');
    yield* removeStaleIssueContainers(normalizedIssueId, composeProjectName);

    // PAN-2428: without this, routes to the fresh stack 504 until traefik is
    // manually connected to the stack's network.
    progress('Connecting traefik to workspace network...');
    yield* Effect.promise(() => reconcileTraefikNetworks());

    return { success: true, workspacePath, composeFile, composeProjectName } satisfies RebuildWorkspaceStackResult;
  }).pipe(Effect.catch(toResult));

  return Effect.gen(function* () {
    const closed = yield* Effect.promise(() => isIssueClosed(issueId));
    const merged = closed
      ? true
      : yield* Effect.promise(async () => {
          const { getPrFacts } = await import('../cloister/pr-facts.js');
          const facts = await getPrFacts(issueId);
          // PAN-8466: the merge took the stack of a ticket that goes on, and its next part needs one.
          return facts.merged && !goesOnAfterPr(issueId, facts.number);
        });
    if (closed || merged) {
      return {
        success: false,
        error: 'Issue is terminal (closed/merged) — skipping stack rebuild',
      } satisfies RebuildWorkspaceStackResult;
    }
    // PAN-3917: terminality is the forge's answer, not a stored row — a
    // closed issue or a merged PR is terminal, and a forge lookup failure
    // surfaces through Effect.promise above rather than failing open.

    // PAN-5950: hold the stack lock idle stop and memory reclaim use, so this
    // rebuild never runs between their fresh re-read and their `docker stop`.
    // A defect inside the rebuild (a rejected Effect.promise) is caught next
    // to it, so the outer catch reports only the lock's own failure.
    progress('Waiting for the workspace stack lock...');
    const failed = (error: unknown): RebuildWorkspaceStackResult => ({
      success: false,
      error: error instanceof Error && error.message ? error.message : String(error),
      workspacePath,
    });
    return yield* Effect.promise(() =>
      withStackLock(stackLockPath(workspacePath), () => Effect.runPromise(lockedRebuild).catch(failed), REBUILD_STACK_LOCK_TIMEOUT_MS)
        .catch((error: unknown): RebuildWorkspaceStackResult => ({
          success: false,
          error: `Could not take the workspace stack lock: ${error instanceof Error ? error.message : String(error)}`,
          workspacePath,
        })),
    );
  }).pipe(Effect.catch(toResult));
};
