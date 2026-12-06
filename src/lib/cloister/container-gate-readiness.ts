/**
 * PAN-5809: check a container gate's container before the gate `docker exec`s
 * into it, and start it when its workspace stack was stopped.
 *
 * A gate with `container: true` runs inside a workspace stack container. When
 * that stack was stopped (a manual `docker compose stop` to shed load, or an
 * idle stop), the gate used to fail with a vague verification failure. This
 * door starts only the gate's own compose service with
 * `docker compose -p <project> start <service>`: never the whole project,
 * which reruns one-shot init containers and boots unrelated services, and
 * never plain `docker restart`, which has emptied a workspace frontend's
 * shared node_modules volume.
 *
 * A container the door just started is NOT handed to the gate. A service's
 * own command can still be settling in the directory the gate works in (MYN's
 * `api` runs `./mvnw clean spring-boot:run` where the `api-build` gate
 * compiles, and has no healthcheck), so this run reports the gate as
 * infra-unavailable with a reason that says the container was started; the
 * next merge or verification runs on a settled container. Every not-running
 * result is infra-unavailable (PAN-2461), never a check failure.
 *
 * The start runs inside the workspace's stack lock, so it never interleaves
 * with a memory reclaim's stop sequence (PAN-5623), and only for a container
 * whose compose project is the workspace's own. The door never throws.
 *
 * PAN-5950: a not-ready result says whether the stack is broken. It is broken
 * only when the container does not exist, or a start definitely failed: it
 * returned an error, or it reported success and the container still is not
 * running. A container the door just started, an unreachable daemon, a docker
 * read that failed after the start, a start killed at its timeout (compose
 * can wait on a slow `depends_on` healthcheck), or a container Overdeck will
 * not start is not broken. The verification runner does not rebuild the stack
 * for those; the next deferral retries, and the deferral cap escalates a
 * start that never settles.
 */
import { basename } from 'node:path';

import {
  COMPOSE_PROJECT_RE,
  CONTAINER_NAME_RE,
  isContainerRunning,
  listComposeContainers,
  startComposeService,
  type ComposeContainer,
} from '../workspace/stack-reclaim-docker.js';
import { tryComposeProjectNameForWorkspace } from '../workspace/stack-health.js';
import { stackLockPath, withStackLock } from '../workspace/stack-restore.js';

/** A reclaim's stop sequence holds the stack lock for at most four 60 s stops. */
const GATE_STACK_LOCK_TIMEOUT_MS = 300_000;

export type GateContainerReadiness =
  | { ready: true }
  | { ready: false; reason: string; stackBroken: boolean };

export interface GateContainerDeps {
  isRunning: (name: string) => Promise<boolean | null>;
  listContainers: () => Promise<ComposeContainer[] | null>;
  startService: (project: string, service: string) => Promise<{ ok: true } | { ok: false; error: string; timedOut?: boolean }>;
  /** The workspace's own compose project; null when it cannot be resolved. */
  workspaceProject: (workspacePath: string) => string | null;
  withLock: <T>(workspacePath: string, fn: () => Promise<T>) => Promise<T>;
}

/** Resolves the compose project from the workspace folder (`feature-<issue>`); null for any other folder. */
function workspaceComposeProject(workspacePath: string): string | null {
  const folder = basename(workspacePath);
  if (!folder.startsWith('feature-')) return null;
  return tryComposeProjectNameForWorkspace(workspacePath, folder.slice('feature-'.length));
}

const defaultDeps: GateContainerDeps = {
  isRunning: isContainerRunning,
  listContainers: () => listComposeContainers({ all: true }),
  startService: startComposeService,
  workspaceProject: workspaceComposeProject,
  withLock: (workspacePath, fn) => withStackLock(stackLockPath(workspacePath), fn, GATE_STACK_LOCK_TIMEOUT_MS),
};

/**
 * Returns `ready` only when `containerName` was already running. Otherwise it
 * starts the container's stopped service when it may, and returns the reason
 * this run must not use the container.
 */
export async function ensureGateContainerRunning(
  containerName: string,
  workspacePath: string,
  deps: Partial<GateContainerDeps> = {},
): Promise<GateContainerReadiness> {
  const d: GateContainerDeps = { ...defaultDeps, ...deps };
  const notRunning = (detail: string, stackBroken = false): GateContainerReadiness => ({
    ready: false,
    reason: `workspace container ${containerName} is not running: ${detail}`,
    stackBroken,
  });
  const startedNow: GateContainerReadiness = {
    ready: false,
    reason: `workspace container ${containerName} was stopped; it has been started; re-run the merge`,
    stackBroken: false,
  };
  try {
    const running = await d.isRunning(containerName);
    if (running === null) return { ready: false, reason: 'docker daemon unreachable', stackBroken: false };
    if (running) return { ready: true };

    return await d.withLock(workspacePath, async (): Promise<GateContainerReadiness> => {
      const listed = await d.listContainers();
      if (listed === null) return notRunning('docker listing unavailable');
      const container = listed.find((candidate) => candidate.name === containerName);
      if (!container) return notRunning('no container with that name exists', true);
      if (container.state === 'running') return { ready: true };
      const project = container.composeProject;
      const service = container.composeService;
      if (!COMPOSE_PROJECT_RE.test(project) || !CONTAINER_NAME_RE.test(service)) {
        return notRunning(`its compose project "${project}" or service "${service}" is not one Overdeck will start`);
      }
      const ownProject = d.workspaceProject(workspacePath);
      if (ownProject !== project) {
        return notRunning(`it belongs to compose project ${project}, not this workspace's ${ownProject ?? '(unresolved) project'}, so Overdeck will not start it`);
      }

      console.log(`[quality-gate] Container ${containerName} is ${container.state}; starting service ${service} of workspace stack ${project} (docker compose start)`);
      const started = await d.startService(project, service);
      // A failed start can still have started the container (a timeout, or a dependency that failed after it).
      const runningNow = await d.isRunning(containerName);
      if (runningNow) return startedNow;
      if (runningNow === null) return notRunning(`docker could not read its state after docker compose start ${service} for ${project}`);
      if (!started.ok && started.timedOut) {
        return notRunning(`docker compose start ${service} for ${project} timed out; it is retried on the next verification`);
      }
      if (!started.ok) return notRunning(`docker compose start ${service} for ${project} failed: ${started.error}`, true);
      return notRunning(`still not running after docker compose start ${service} for ${project}`, true);
    });
  } catch (error) {
    return notRunning(error instanceof Error ? error.message : String(error));
  }
}
