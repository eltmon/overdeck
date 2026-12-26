/**
 * PAN-5623: the Docker reads and writes behind the memory reclaim of a parked
 * issue's workspace stack.
 *
 * A container belongs to an issue only through its exact
 * `com.docker.compose.project` label (D2), so the listing reads labels, never
 * name patterns. Every call uses promisified `execFile` with an argument array
 * (never a shell string, never `execSync`), resolves `docker` through
 * `resolveHostTool`, and refuses a container name outside
 * `CONTAINER_NAME_RE` without spawning anything: a journaled name is a
 * workspace file and must not inject arguments (NFR-6).
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { parseMemUsage } from '../docker-stats.js';
import { noteHostToolSpawnFailed, resolveHostTool } from '../host-tools.js';
import { execFileRead } from '../spawn-helper/client.js';

const execFileAsync = promisify(execFile);
const DOCKER_READS = new Set(['ps', 'stats', 'inspect']);

/** The only compose services a reclaim may stop. `dev`, databases and caches are never reclaimable. */
export const RECLAIMABLE_STACK_SERVICES: ReadonlySet<string> = new Set(['api', 'fe', 'frontend', 'server']);

/** A container name Overdeck will pass to `docker`. */
export const CONTAINER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export interface ComposeContainer {
  id: string;
  name: string;
  state: string;
  composeProject: string;
  composeService: string;
}

export const COMPOSE_PS_FORMAT =
  '{{.ID}}\t{{.Names}}\t{{.State}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.service"}}';

const LIST_TIMEOUT_MS = 10_000;
const STATS_TIMEOUT_MS = 15_000;
const STOP_START_TIMEOUT_MS = 60_000;

/** `timedOut`: the command was killed at its timeout (PAN-5950), so its failure says nothing definite. */
type DockerResult = { ok: true } | { ok: false; error: string; timedOut?: boolean };

/** Parses `docker ps --format COMPOSE_PS_FORMAT` output; drops short rows and rows without a compose project. */
export function parseComposePs(stdout: string): ComposeContainer[] {
  const containers: ComposeContainer[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const fields = line.split('\t');
    if (fields.length < 5) continue;
    const [id, name, state, composeProject, composeService] = fields.map((field) => field.trim());
    if (!id || !name || !composeProject) continue;
    containers.push({ id, name, state, composeProject, composeService });
  }
  return containers;
}

/** Parses `docker stats --no-stream --format '{{.Name}}\t{{.MemUsage}}'` output into name → bytes in use. */
export function parseStatsMemory(stdout: string): Map<string, number> {
  const memory = new Map<string, number>();
  for (const line of stdout.split('\n')) {
    const [name, usage] = line.split('\t');
    if (!name?.trim() || usage === undefined) continue;
    memory.set(name.trim(), parseMemUsage(usage).usage);
  }
  return memory;
}

async function runDocker(args: readonly string[], timeout: number): Promise<{ ok: true; stdout: string } | { ok: false; error: string; timedOut?: boolean }> {
  const docker = resolveHostTool('docker');
  if (docker === null) return { ok: false, error: 'docker not found' };
  try {
    // A listing starts in the spawn helper; a stop or a start must not run twice, so it never does (PAN-7253).
    const run = DOCKER_READS.has(args[0]!) ? execFileRead : execFileAsync;
    const { stdout } = await run(docker, [...args], { timeout, encoding: 'utf8' });
    return { ok: true, stdout };
  } catch (error) {
    noteHostToolSpawnFailed('docker', error);
    const failure = error as { killed?: boolean; signal?: string | null; code?: unknown } | null;
    const timedOut = failure?.killed === true || failure?.signal === 'SIGTERM' || failure?.code === 'ETIMEDOUT';
    return { ok: false, error: error instanceof Error ? error.message : String(error), ...(timedOut ? { timedOut } : {}) };
  }
}

/** Every compose-labelled container (`all` adds stopped ones); `null` when docker is missing or the listing failed. */
export async function listComposeContainers(options: { all: boolean }): Promise<ComposeContainer[] | null> {
  const args = ['ps', ...(options.all ? ['-a'] : []), '--format', COMPOSE_PS_FORMAT];
  const result = await runDocker(args, LIST_TIMEOUT_MS);
  return result.ok ? parseComposePs(result.stdout) : null;
}

/** Memory in use per valid container name; an empty input spawns nothing; `null` when the stats read failed. */
export async function readContainerMemoryBytes(names: readonly string[]): Promise<Map<string, number> | null> {
  const valid = names.filter((name) => CONTAINER_NAME_RE.test(name));
  if (valid.length === 0) return new Map();
  const result = await runDocker(['stats', '--no-stream', '--format', '{{.Name}}\t{{.MemUsage}}', ...valid], STATS_TIMEOUT_MS);
  return result.ok ? parseStatsMemory(result.stdout) : null;
}

/** `docker stop <idOrName>`. */
export async function stopContainer(idOrName: string): Promise<DockerResult> {
  if (!CONTAINER_NAME_RE.test(idOrName)) return { ok: false, error: 'invalid container name' };
  const result = await runDocker(['stop', idOrName], STOP_START_TIMEOUT_MS);
  return result.ok ? { ok: true } : result;
}

/** `docker start <name>`. */
export async function startContainer(name: string): Promise<DockerResult> {
  if (!CONTAINER_NAME_RE.test(name)) return { ok: false, error: 'invalid container name' };
  const result = await runDocker(['start', name], STOP_START_TIMEOUT_MS);
  return result.ok ? { ok: true } : result;
}

/** A compose project name Overdeck will pass to `docker compose -p`. */
export const COMPOSE_PROJECT_RE = /^[a-z0-9][a-z0-9_-]*$/;
const COMPOSE_START_TIMEOUT_MS = 120_000;

/** PAN-5809: whether the named container is running; `null` when docker is missing or the read failed. */
export async function isContainerRunning(name: string): Promise<boolean | null> {
  if (!CONTAINER_NAME_RE.test(name)) return false;
  const result = await runDocker(['ps', '--filter', `name=^${name}$`, '--format', '{{.Names}}'], LIST_TIMEOUT_MS);
  if (!result.ok) return null;
  return result.stdout.split('\n').map((line) => line.trim()).includes(name);
}

/**
 * PAN-5809: `docker compose -p <project> start <service>` — starts one stopped
 * service of an existing compose project (and its `depends_on`), found by its
 * labels, so it needs no compose file. A bare `start` would also rerun exited
 * one-shot init containers and boot unrelated services. Never `docker restart`:
 * restarting a workspace's frontend outside compose has emptied its shared
 * node_modules volume.
 */
export async function startComposeService(project: string, service: string): Promise<DockerResult> {
  if (!COMPOSE_PROJECT_RE.test(project)) return { ok: false, error: 'invalid compose project name' };
  if (!CONTAINER_NAME_RE.test(service)) return { ok: false, error: 'invalid compose service name' };
  const result = await runDocker(['compose', '-p', project, 'start', service], COMPOSE_START_TIMEOUT_MS);
  return result.ok ? { ok: true } : result;
}

const COMPOSE_DOWN_TIMEOUT_MS = 120_000;

/**
 * PAN-6752: `docker compose -p <project> down --remove-orphans`, found by its
 * labels so it needs no compose file. Never `-v`: named volumes are kept.
 */
export async function composeDownProject(project: string): Promise<DockerResult> {
  if (!COMPOSE_PROJECT_RE.test(project)) return { ok: false, error: 'invalid compose project name' };
  const result = await runDocker(['compose', '-p', project, 'down', '--remove-orphans'], COMPOSE_DOWN_TIMEOUT_MS);
  return result.ok ? { ok: true } : result;
}

/** Docker's zero time (`0001-01-01T00:00:00Z`) marks a container that never ran. */
const NEVER_FINISHED_YEAR = 1;

/**
 * PAN-6752 D5: parses `docker inspect --format '{{.Name}}\t{{.State.FinishedAt}}'`
 * into container name (leading `/` stripped) → epoch ms. A never-started
 * container (year 1) or an unparsable time maps to 0.
 */
export function parseFinishedAt(stdout: string): Map<string, number> {
  const finished = new Map<string, number>();
  for (const line of stdout.split('\n')) {
    const [rawName, rawAt] = line.split('\t');
    const name = rawName?.trim().replace(/^\//, '');
    if (!name || rawAt === undefined) continue;
    const at = Date.parse(rawAt.trim());
    const never = !Number.isFinite(at) || new Date(at).getUTCFullYear() <= NEVER_FINISHED_YEAR;
    finished.set(name, never ? 0 : at);
  }
  return finished;
}

/**
 * PAN-6752 D5: name → epoch ms of each container's `State.FinishedAt`; `null`
 * when the inspect failed. An empty input spawns nothing.
 */
export async function readContainersFinishedAt(ids: readonly string[]): Promise<Map<string, number> | null> {
  const valid = ids.filter((id) => CONTAINER_NAME_RE.test(id));
  if (valid.length === 0) return new Map();
  const result = await runDocker(['inspect', '--format', '{{.Name}}\t{{.State.FinishedAt}}', ...valid], LIST_TIMEOUT_MS);
  return result.ok ? parseFinishedAt(result.stdout) : null;
}
