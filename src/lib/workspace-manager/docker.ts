import { existsSync } from 'fs';
import { join, dirname } from 'path';
import { exec, execFile } from 'child_process';
import { promisify } from 'util';
import type { DockerCleanupResult, KeptVolume, WorkspaceDockerTeardownResult } from './types.js';
import { DEVCONTAINER_DIRNAME } from '../workspace/devcontainer-renderer.js';
import { composeProjectNameForWorkspace } from '../workspace/stack-health.js';
import { checkDiskFloor } from '../disk-floor.js';
import { keptVolumeRemoved, listKeptVolumes, readVolumeUse, settleStackVolumes, type DockerVolumeUse } from './kept-volumes.js';
import { COMPOSE_PROJECT_RE } from '../workspace/stack-reclaim-docker.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

/** Compose filenames workspaces may use, in lookup order (shared with `stopWorkspaceDocker`). */
const WORKSPACE_COMPOSE_FILENAMES = [
  'docker-compose.devcontainer.yml',
  'docker-compose.yml',
  'compose.yml',
  'compose.infra.yml',
  'compose.override.yml',
];

/** Enumerate Docker containers whose compose files live under a workspace. */
export async function getContainersReferencingWorkspacePath(
  workspacePath: string,
): Promise<string[]> {
  const { stdout } = await execAsync(
    `docker ps -a --format '{{.ID}}|{{.Label "com.docker.compose.project.config_files"}}'`,
    { encoding: 'utf-8', timeout: 30000 },
  );
  const containers: string[] = [];
  const devcontainerPath = join(workspacePath, DEVCONTAINER_DIRNAME);
  for (const line of stdout.trim().split('\n').filter(Boolean)) {
    const sep = line.indexOf('|');
    if (sep === -1) continue;
    const configFiles = line.slice(sep + 1);
    if (configFiles.includes(devcontainerPath)) {
      containers.push(line.slice(0, sep));
    }
  }
  return containers;
}

/** Compose stamps this label on every network it creates for a project. */
const COMPOSE_PROJECT_LABEL = 'com.docker.compose.project';

export interface ComposeProjectNetworkRemoval {
  /** Networks removed (or already absent) this call. */
  removed: string[];
  /** Networks that still exist after the attempt. */
  remaining: string[];
  steps: string[];
}

/**
 * Remove every bridge network belonging to one compose project (PAN-3900).
 *
 * `docker compose down` does not reliably remove a stack's networks: shared
 * infra (overdeck-traefik) attaches to every workspace network for routing, so
 * compose's own `network rm` fails with "has active endpoints", and when the
 * compose files are gone there is nothing for compose to act on at all. Each
 * leaked network holds one slot of Docker's ~31-slot bridge pool until the pool
 * is exhausted and no workspace stack can be created.
 *
 * Networks are selected by the compose project label, so only this project's
 * networks (`_devnet`, `_default`, or any custom name) are touched. Attached
 * containers of this project are force-removed; any other container is only
 * disconnected, never removed. Every value travels as an argv entry: the
 * project name can come from workspace-declared content (PAN-3049).
 */
export async function removeComposeProjectNetworks(
  composeProjectName: string,
): Promise<ComposeProjectNetworkRemoval> {
  const result: ComposeProjectNetworkRemoval = { removed: [], remaining: [], steps: [] };

  let networks: string[];
  try {
    const { stdout } = await execFileAsync(
      'docker',
      ['network', 'ls', '--filter', `label=${COMPOSE_PROJECT_LABEL}=${composeProjectName}`, '--format', '{{.Name}}'],
      { encoding: 'utf-8', timeout: 30000 },
    );
    networks = String(stdout ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
  } catch (error: any) {
    result.steps.push(
      `Network discovery attempted (${error.message?.split('\n')[0] || 'could not list networks'})`,
    );
    return result;
  }

  for (const network of networks) {
    try {
      const { stdout } = await execFileAsync(
        'docker',
        ['ps', '-a', '--filter', `network=${network}`, '--format', `{{.ID}}\t{{.Label "${COMPOSE_PROJECT_LABEL}"}}`],
        { encoding: 'utf-8', timeout: 30000 },
      );
      const attached = String(stdout ?? '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [id, project = ''] = line.split('\t');
          return { id, project };
        });
      const own = attached.filter((c) => c.project === composeProjectName);
      const foreign = attached.filter((c) => c.project !== composeProjectName);
      if (own.length > 0) {
        await execFileAsync('docker', ['rm', '-f', ...own.map((c) => c.id)], { timeout: 30000 }).then(
          () => result.steps.push(`Removed ${own.length} container(s) attached to ${network}`),
          (rmError: any) => result.steps.push(
            `Container removal attempted (${rmError.message?.split('\n')[0] || 'containers may be in use'})`,
          ),
        );
      }
      for (const container of foreign) {
        await execFileAsync('docker', ['network', 'disconnect', '-f', network, container.id], { timeout: 30000 }).then(
          () => result.steps.push(`Disconnected foreign container ${container.id} from ${network}`),
          (disconnectError: any) => result.steps.push(
            `Container disconnect attempted (${disconnectError.message?.split('\n')[0] || 'may already be detached'})`,
          ),
        );
      }
    } catch (error: any) {
      result.steps.push(
        `Container discovery attempted (${error.message?.split('\n')[0] || 'could not list containers'})`,
      );
    }

    try {
      await execFileAsync('docker', ['network', 'rm', network], { timeout: 30000 });
      result.removed.push(network);
      result.steps.push(`Removed Docker network ${network}`);
    } catch (error: any) {
      const message = String(error?.message ?? '').toLowerCase();
      if (message.includes('not found') || message.includes('no such network')) {
        result.removed.push(network);
        result.steps.push(`Docker network ${network} already absent`);
      } else {
        result.remaining.push(network);
        result.steps.push(
          `Docker network rm attempted for ${network} (${error.message?.split('\n')[0] || 'network may be in use'})`,
        );
      }
    }
  }

  return result;
}

/**
 * What happens to the named volumes of a stack (PAN-5956, PAN-7308):
 *
 * - `false`: they stay, and nobody removes them later. The workspace goes on.
 * - `'caches'`: the workspace goes. Caches go with it; a volume that may hold
 *   data, such as a database, stays for 7 days (`kept-volumes.ts`).
 * - `'all'`: a person asked to delete the workspace with its data.
 */
export type WipeVolumes = false | 'caches' | 'all';

export interface StopWorkspaceDockerOptions {
  /** Also decides whether the root-owned files Docker wrote into the workspace folder go. Default false. */
  wipeVolumes?: WipeVolumes;
  /** A close-out: the 7 days of the kept volumes start now. */
  closeOut?: boolean;
}

/** What Docker lists while the containers still say what is in each volume, or null. */
const volumesBeforeDown = (wipe: WipeVolumes): Promise<DockerVolumeUse | null> =>
  wipe === 'caches' ? readVolumeUse().catch(() => null) : Promise.resolve(null);

/**
 * Stop every Docker resource associated with the supplied workspace.
 *
 * By default the stack's containers and networks go and its named volumes and
 * files stay, so `pan kill` and the dashboard Stop button keep a workspace's
 * data (PAN-5956). See {@link WipeVolumes} for the rest.
 */
export async function stopWorkspaceDocker(
  workspacePath: string,
  featureName: string,
  options: StopWorkspaceDockerOptions = {},
): Promise<DockerCleanupResult> {
  const result: DockerCleanupResult = {
    containersFound: false,
    steps: [],
  };
  const wipeVolumes = options.wipeVolumes ?? false;
  // `down` without `-v` keeps named volumes. `down` rather than `stop`: the
  // network removal below force-removes the project's containers anyway.
  const downArgs = wipeVolumes === 'all' ? ['down', '-v', '--remove-orphans'] : ['down', '--remove-orphans'];

  // Find all compose files in devcontainer directory (some projects use multiple)
  const devcontainerDir = join(workspacePath, DEVCONTAINER_DIRNAME);
  const composeFiles: string[] = [];

  if (existsSync(devcontainerDir)) {
    for (const file of WORKSPACE_COMPOSE_FILENAMES) {
      const fullPath = join(devcontainerDir, file);
      if (existsSync(fullPath)) {
        composeFiles.push(fullPath);
      }
    }
  }

  // Fallback: check for compose file in workspace root
  if (composeFiles.length === 0) {
    const rootCompose = join(workspacePath, 'docker-compose.yml');
    if (existsSync(rootCompose)) {
      composeFiles.push(rootCompose);
    }
  }

  // Canonical resolver (PAN-3049): a mismatched declared name still throws
  // ('Refusing workspace rebuild: ...'), protecting against tearing down the
  // wrong stack — same behavior as before, now via the single shared resolver.
  const composeProjectName = composeProjectNameForWorkspace(workspacePath, featureName);
  const before = await volumesBeforeDown(wipeVolumes);

  if (composeFiles.length > 0) {
    result.containersFound = true;
    try {
      const cwd = existsSync(devcontainerDir) ? devcontainerDir : workspacePath;
      // PAN-3049: composeProjectName comes from workspace-controlled content
      // (a compose `name:` field or dev-script declaration) — pass it and the
      // compose file paths as argv entries via execFile, never interpolate
      // into a shell string, so no declared value can reach a shell.
      // The `ui` profile is included so compose down also tears down any
      // on-demand frontend/server containers (PAN-6449).
      await execFileAsync(
        'docker',
        [...workspaceComposeArgs(composeFiles, composeProjectName, { ui: true }), ...downArgs],
        { cwd, timeout: 60000 },
      );
      result.steps.push(`Stopped Docker containers (${composeFiles.length} compose files)`);
    } catch (error: any) {
      // Log but don't fail — containers might not be running
      result.steps.push(`Docker cleanup attempted (${error.message?.split('\n')[0] || 'containers may not be running'})`);
    }
  } else {
    // No compose files on disk — check if containers still reference the missing path.
    // This can happen when .devcontainer/ was deleted after containers were created.
    const orphanedContainers = await getContainersReferencingWorkspacePath(workspacePath);
    if (orphanedContainers.length > 0) {
      result.containersFound = true;
      try {
        // Try project-name-based down first (Docker Compose can discover containers by label)
        await execFileAsync('docker', ['compose', '-p', composeProjectName, ...downArgs], {
          cwd: workspacePath,
          timeout: 60000,
        });
        result.steps.push(`Stopped orphaned Docker containers by project name (${orphanedContainers.length} containers)`);
      } catch {
        // Fall back to raw docker stop / rm for each container
        for (const containerId of orphanedContainers) {
          try {
            await execAsync(`docker stop "${containerId}"`, { timeout: 30000 });
            await execAsync(`docker rm "${containerId}"`, { timeout: 30000 });
          } catch {
            // Best-effort — container may already be gone
          }
        }
        result.steps.push(`Stopped ${orphanedContainers.length} orphaned Docker containers individually`);
      }
    }
  }

  // PAN-3900: compose down leaves the project's networks behind whenever a
  // foreign container (traefik) is attached or the compose files are gone.
  // Remove them explicitly, including when no compose files or containers
  // were found — a network with no containers is exactly the leaked shape.
  const networkRemoval = await removeComposeProjectNetworks(composeProjectName);
  result.steps.push(...networkRemoval.steps);
  await settleVolumes(result, composeProjectName, wipeVolumes, before, options.closeOut);

  // Clean up Docker-created files (root-owned in containers) so the worktree
  // can be removed. A kept workspace keeps them (PAN-5956).
  if (wipeVolumes) {
    try {
      await execAsync(
        `docker run --rm -v "${workspacePath}:/workspace" alpine sh -c "find /workspace -user root -delete 2>&1 | tail -100 || true"`,
        { timeout: 30000, maxBuffer: 10 * 1024 * 1024 }
      );
      result.steps.push('Cleaned up Docker-created files');
    } catch {
      // Alpine container might not be available
    }
  }

  return result;
}

async function settleVolumes(
  result: { steps: string[]; keptVolumes?: KeptVolume[]; volumesUnread?: string },
  project: string,
  wipe: WipeVolumes,
  before: DockerVolumeUse | null,
  closeOut?: boolean,
): Promise<void> {
  if (wipe === 'caches') {
    const settled = await settleStackVolumes(project, before, { closeOut });
    result.steps.push(...settled.steps);
    if (settled.unread) result.volumesUnread = settled.unread;
    if (settled.kept.length > 0) result.keptVolumes = [...(result.keptVolumes ?? []), ...settled.kept];
  } else if (wipe === 'all') {
    const dated = (await listKeptVolumes()).filter((kept) => kept.project === project);
    if (dated.length === 0) return;
    // `down -v` can fail, or find nothing to take down: only a volume that is gone was deleted.
    const now = await readVolumeUse().catch(() => null);
    for (const kept of dated) if (now && !now.volumes.some((volume) => volume.name === kept.volume)) await keptVolumeRemoved(kept.volume, 'its workspace was deleted with all data');
  }
}

export interface TeardownWorkspaceDockerOptions {
  /** Default false (PAN-5959), like `stopWorkspaceDocker`'s option of the same name. */
  wipeVolumes?: WipeVolumes;
  /** A close-out: the 7 days of the kept volumes start now. */
  closeOut?: boolean;
}

/**
 * Tear down a workspace Docker stack by project/network name, independent of
 * whether the workspace directory still exists. This is the durable close-out
 * primitive: it removes containers AND the `_devnet` network and verifies the
 * network is gone. Named volumes stay unless `wipeVolumes` is set.
 */
export async function teardownWorkspaceDockerByName(
  issueIdLower: string,
  options: TeardownWorkspaceDockerOptions = {},
): Promise<WorkspaceDockerTeardownResult> {
  const featureFolder = `feature-${issueIdLower}`;
  const result: WorkspaceDockerTeardownResult = {
    networkRemoved: false,
    steps: [],
  };
  const wipeVolumes = options.wipeVolumes ?? false;
  const before = await volumesBeforeDown(wipeVolumes);
  const downFlags = wipeVolumes === 'all' ? 'down -v --remove-orphans' : 'down --remove-orphans';

  // Compose project names are `<projectPrefix>-feature-<issue>` where the
  // prefix varies per project ("overdeck", "myn", ...). Discover live stacks
  // from Docker itself instead of hardcoding a prefix, so teardown works for
  // every configured project. `overdeck-` stays as a fallback candidate for
  // stacks whose containers and network are already gone.
  const composeProjectNames = new Set<string>([`overdeck-${featureFolder}`]);
  try {
    const { stdout } = await execAsync(
      `docker network ls --format '{{.Name}}'`,
      { encoding: 'utf-8', timeout: 30000 },
    );
    for (const name of stdout.trim().split('\n')) {
      if (name.endsWith(`-${featureFolder}_devnet`) || name === `${featureFolder}_devnet`) {
        composeProjectNames.add(name.slice(0, -'_devnet'.length));
      }
    }
  } catch {
    // Network discovery is best-effort; the fallback candidate still runs.
  }
  try {
    const { stdout } = await execAsync(
      `docker ps -a --format '{{.Names}}'`,
      { encoding: 'utf-8', timeout: 30000 },
    );
    const containerPattern = new RegExp(`^(.+-${escapeForRegex(featureFolder)})-[a-z0-9-]+-\\d+$`);
    for (const name of stdout.trim().split('\n')) {
      const match = name.match(containerPattern);
      if (match) composeProjectNames.add(match[1]);
    }
  } catch {
    // Container discovery is best-effort.
  }
  // PAN-5959: a stack whose containers and networks went in an earlier
  // teardown that kept its volumes is found only through its volume labels.
  if (wipeVolumes) {
    try {
      const { stdout } = await execAsync(
        `docker volume ls --filter label=com.docker.compose.project --format '{{.Label "com.docker.compose.project"}}'`,
        { encoding: 'utf-8', timeout: 30000 },
      );
      for (const project of stdout.trim().split('\n')) {
        if (project.endsWith(`-${featureFolder}`) || project === featureFolder) composeProjectNames.add(project);
      }
    } catch {
      // Volume discovery is best-effort.
    }
  }

  for (const composeProjectName of composeProjectNames) {
    const networkName = `${composeProjectName}_devnet`;

    // 1. Stop and remove containers (and, with 'all', named volumes)
    //    for the named compose project.
    try {
      await execAsync(
        `docker compose -p "${composeProjectName}" ${downFlags}`,
        { timeout: 60000 },
      );
      result.steps.push(`Stopped Docker stack for project ${composeProjectName}`);
    } catch (error: any) {
      result.steps.push(
        `Docker stack down attempted (${error.message?.split('\n')[0] || 'stack may not exist'})`,
      );
    }

    // 2. If containers are still attached to the network (compose files missing,
    //    project label mismatch, etc.), free the network. Containers belonging
    //    to THIS compose project are force-removed; any other container (shared
    //    infra like overdeck-traefik attaches to every workspace devnet for
    //    routing) is only DISCONNECTED — removing it would take down services
    //    unrelated to this workspace.
    try {
      const { stdout: containerStdout } = await execAsync(
        `docker ps -a --filter network="${networkName}" --format '{{.ID}}\t{{.Label "com.docker.compose.project"}}'`,
        { encoding: 'utf-8', timeout: 30000 },
      );
      const attached = containerStdout
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [id, project = ''] = line.split('\t');
          return { id, project };
        });
      const own = attached.filter((c) => c.project === composeProjectName);
      const foreign = attached.filter((c) => c.project !== composeProjectName);
      if (own.length > 0) {
        try {
          await execAsync(`docker rm -f ${own.map((c) => `"${c.id}"`).join(' ')}`, {
            timeout: 30000,
          });
          result.steps.push(
            `Removed ${own.length} container(s) attached to ${networkName}`,
          );
        } catch (rmError: any) {
          result.steps.push(
            `Container removal attempted (${rmError.message?.split('\n')[0] || 'containers may be in use'})`,
          );
        }
      }
      for (const container of foreign) {
        try {
          await execAsync(`docker network disconnect -f "${networkName}" "${container.id}"`, {
            timeout: 30000,
          });
          result.steps.push(`Disconnected foreign container ${container.id} from ${networkName}`);
        } catch (disconnectError: any) {
          result.steps.push(
            `Container disconnect attempted (${disconnectError.message?.split('\n')[0] || 'may already be detached'})`,
          );
        }
      }
    } catch (error: any) {
      result.steps.push(
        `Container discovery attempted (${error.message?.split('\n')[0] || 'could not list containers'})`,
      );
    }

    // 3. Remove the bridge network; treat already-absent as success.
    try {
      await execAsync(`docker network rm "${networkName}"`, { timeout: 30000 });
      result.steps.push(`Removed Docker network ${networkName}`);
    } catch (error: any) {
      const message = (error.message || '').toLowerCase();
      if (message.includes('not found') || message.includes('no such network')) {
        result.steps.push(`Docker network ${networkName} already absent`);
      } else {
        result.steps.push(
          `Docker network rm attempted (${error.message?.split('\n')[0] || 'network may be in use'})`,
        );
      }
    }
  }

  // PAN-7308: once the containers are gone, the caches go and the rest gets its date.
  for (const composeProjectName of composeProjectNames) await settleVolumes(result, composeProjectName, wipeVolumes, before, options.closeOut);

  // 3b. PAN-3900: remove the project's other labeled networks (`_default`,
  //     custom names) that the `_devnet`-only step above does not name.
  const labeledLeftovers: string[] = [];
  for (const composeProjectName of composeProjectNames) {
    const removal = await removeComposeProjectNetworks(composeProjectName);
    result.steps.push(...removal.steps);
    labeledLeftovers.push(...removal.remaining);
  }

  // 4. Verify every matching network is actually gone.
  try {
    const { stdout } = await execAsync(
      `docker network ls --format '{{.Name}}'`,
      { encoding: 'utf-8', timeout: 30000 },
    );
    const networks = stdout.trim().split('\n').filter(Boolean);
    const remaining = networks.filter(
      (name) =>
        [...composeProjectNames].some((project) => name === `${project}_devnet`) ||
        name.endsWith(`-${featureFolder}_devnet`) ||
        labeledLeftovers.includes(name),
    );
    result.networkRemoved = remaining.length === 0;
    if (remaining.length > 0) result.remainingNetworks = remaining;
    result.steps.push(
      result.networkRemoved
        ? `Verified networks for ${featureFolder} are absent`
        : `Network(s) still present after teardown: ${remaining.join(', ')}`,
    );
  } catch (error: any) {
    result.steps.push(
      `Network verification attempted (${error.message?.split('\n')[0] || 'could not list networks'})`,
    );
  }

  return result;
}

function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The compose profile that starts a workspace's UI containers (frontend, server) on demand. */
export const WORKSPACE_UI_PROFILE = 'ui';

const UI_SERVICES_TIMEOUT_MS = 30000;
const UI_PROFILE_UP_TIMEOUT_MS = 600000;

/**
 * The first compose file a workspace's `.devcontainer/` declares, in the same
 * lookup order `stopWorkspaceDocker` uses; `null` when the directory or none
 * of its files exist.
 */
export function findWorkspaceComposeFile(workspacePath: string): string | null {
  const devcontainerDir = join(workspacePath, DEVCONTAINER_DIRNAME);
  if (!existsSync(devcontainerDir)) return null;
  for (const file of WORKSPACE_COMPOSE_FILENAMES) {
    const fullPath = join(devcontainerDir, file);
    if (existsSync(fullPath)) return fullPath;
  }
  return null;
}

/**
 * Build a `docker compose` argv prefix for one or more compose files, an
 * optional project name, and whether to include the UI profile.
 */
export function workspaceComposeArgs(
  composeFiles: readonly string[],
  projectName: string | null,
  options: { ui: boolean },
): string[] {
  const fileArgs = composeFiles.flatMap((file) => ['-f', file]);
  const projectArgs = projectName !== null ? ['-p', projectName] : [];
  const profileArgs = options.ui ? ['--profile', WORKSPACE_UI_PROFILE] : [];
  return ['compose', ...fileArgs, ...projectArgs, ...profileArgs];
}

/**
 * The services a compose file declares only under the `ui` profile: the set
 * `--profile ui config --services` lists minus the set plain `config
 * --services` lists. `[]` when the two lists match (no UI-only services);
 * `null` when either `docker compose config` call fails.
 */
export async function readWorkspaceUiServices(
  composeFile: string,
  projectName: string | null,
): Promise<string[] | null> {
  const cwd = dirname(composeFile);
  try {
    const withUiArgs = [...workspaceComposeArgs([composeFile], projectName, { ui: true }), 'config', '--services'];
    const withoutUiArgs = [...workspaceComposeArgs([composeFile], projectName, { ui: false }), 'config', '--services'];
    const [withUi, withoutUi] = await Promise.all([
      execFileAsync('docker', withUiArgs, { cwd, timeout: UI_SERVICES_TIMEOUT_MS, encoding: 'utf-8' }),
      execFileAsync('docker', withoutUiArgs, { cwd, timeout: UI_SERVICES_TIMEOUT_MS, encoding: 'utf-8' }),
    ]);
    const parse = (stdout: unknown) =>
      new Set(String(stdout ?? '').split('\n').map((line) => line.trim()).filter(Boolean));
    const uiServices = parse(withUi.stdout);
    const defaultServices = parse(withoutUi.stdout);
    return [...uiServices].filter((service) => !defaultServices.has(service));
  } catch {
    return null;
  }
}

/**
 * Start a workspace's UI-profile compose services (`docker compose ...
 * --profile ui up -d --build`). Refuses without calling docker when
 * `projectName` fails `COMPOSE_PROJECT_RE` or the compose file's filesystem
 * is below the disk safety floor (no reservation is taken — this is a single
 * bounded step, not a multi-step setup, PRD D11). Never throws.
 */
export async function startWorkspaceUiProfile(
  composeFile: string,
  projectName: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!COMPOSE_PROJECT_RE.test(projectName)) {
    return { ok: false, error: 'invalid compose project name' };
  }
  const cwd = dirname(composeFile);
  const diskError = await checkDiskFloor(cwd);
  if (diskError !== null) {
    return { ok: false, error: diskError };
  }
  const args = [...workspaceComposeArgs([composeFile], projectName, { ui: true }), 'up', '-d', '--build'];
  try {
    await execFileAsync('docker', args, { cwd, timeout: UI_PROFILE_UP_TIMEOUT_MS });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * argv for `POST /api/workspaces/:issueId/stack/start|stop|restart` with a
 * known compose file (PAN-6449). `start` is used to restart the project's
 * own already-existing containers before the wake coordinator creates any
 * missing ui-profile ones (review fix: the wake coordinator alone only
 * starts wakeable services, so a non-wakeable service — a database, a
 * second backend — would otherwise stay down after a Stop).
 */
export function workspaceStackActionArgs(action: 'start' | 'stop' | 'restart', composeFile: string, projectName: string): string[] {
  return [...workspaceComposeArgs([composeFile], projectName, { ui: true }), action];
}
