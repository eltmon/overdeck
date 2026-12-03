/**
 * PAN-5809: make sure a container gate's container is running before the gate
 * `docker exec`s into it.
 *
 * A gate with `container: true` runs inside a workspace stack container. When
 * that stack was stopped (a manual `docker compose stop` to shed load, or an
 * idle stop), the gate used to fail with a vague verification failure. This
 * door starts the container's compose project with `docker compose start`,
 * never plain `docker restart` (restarting a workspace frontend outside compose
 * has emptied its shared node_modules volume). Only a container that is still
 * not running afterwards is reported, with a reason that says so; the caller
 * records it as infra-unavailable (PAN-2461), never as a check failure.
 *
 * The start runs inside the workspace's stack lock, so it never interleaves
 * with a memory reclaim's stop sequence (PAN-5623). The door never throws.
 */
import {
  COMPOSE_PROJECT_RE,
  isContainerRunning,
  listComposeContainers,
  startComposeProject,
  type ComposeContainer,
} from '../workspace/stack-reclaim-docker.js';
import { stackLockPath, withStackLock } from '../workspace/stack-restore.js';

/** A reclaim's stop sequence holds the stack lock for at most four 60 s stops. */
const GATE_STACK_LOCK_TIMEOUT_MS = 300_000;

export type GateContainerReadiness =
  | { ready: true; startedProject?: string }
  | { ready: false; reason: string };

export interface GateContainerDeps {
  isRunning: (name: string) => Promise<boolean | null>;
  listContainers: () => Promise<ComposeContainer[] | null>;
  startProject: (project: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  withLock: <T>(workspacePath: string, fn: () => Promise<T>) => Promise<T>;
}

const defaultDeps: GateContainerDeps = {
  isRunning: isContainerRunning,
  listContainers: () => listComposeContainers({ all: true }),
  startProject: startComposeProject,
  withLock: (workspacePath, fn) => withStackLock(stackLockPath(workspacePath), fn, GATE_STACK_LOCK_TIMEOUT_MS),
};

/**
 * Returns `ready` when `containerName` is running, starting its stopped
 * compose project first when needed; otherwise the reason it is not running.
 */
export async function ensureGateContainerRunning(
  containerName: string,
  workspacePath: string,
  deps: Partial<GateContainerDeps> = {},
): Promise<GateContainerReadiness> {
  const d: GateContainerDeps = { ...defaultDeps, ...deps };
  const notRunning = (detail: string): GateContainerReadiness => ({
    ready: false,
    reason: `workspace container ${containerName} is not running: ${detail}`,
  });
  try {
    const running = await d.isRunning(containerName);
    if (running === null) return { ready: false, reason: 'docker daemon unreachable' };
    if (running) return { ready: true };

    return await d.withLock(workspacePath, async (): Promise<GateContainerReadiness> => {
      const listed = await d.listContainers();
      if (listed === null) return notRunning('docker listing unavailable');
      const container = listed.find((candidate) => candidate.name === containerName);
      if (!container) return notRunning('no container with that name exists');
      if (container.state === 'running') return { ready: true };
      const project = container.composeProject;
      if (!COMPOSE_PROJECT_RE.test(project)) return notRunning(`its compose project name "${project}" is not one Overdeck will start`);

      console.log(`[quality-gate] Container ${containerName} is ${container.state}; starting workspace stack ${project} (docker compose start)`);
      const started = await d.startProject(project);
      if (!started.ok) return notRunning(`docker compose start for ${project} failed: ${started.error}`);
      const runningNow = await d.isRunning(containerName);
      if (!runningNow) return notRunning(`still not running after docker compose start for ${project}`);
      return { ready: true, startedProject: project };
    });
  } catch (error) {
    return notRunning(error instanceof Error ? error.message : String(error));
  }
}
