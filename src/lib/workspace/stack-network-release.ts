/**
 * PAN-8174: give the Docker networks of a stopped workspace stack back.
 *
 * `docker stop` keeps a stack's network, and `overdeck-traefik` is attached to
 * it, so `docker compose down` alone answers "Resource is still in use" and
 * leaves the network (with exit code 0 or 1, depending on the version). The
 * release therefore looks at what is left after the `down` and lets
 * `removeComposeProjectNetworks` detach the proxy and remove the network.
 *
 * A network that a running container of another stack uses stays, and the
 * stack keeps its containers (PAN-8269): removing it would cut that stack off.
 *
 * Named volumes are always kept. The caller holds the stack lock; nothing here
 * takes it, because the lock is not re-entrant.
 */
import { type ComposeProjectNetworkRemoval, removeComposeProjectNetworks } from '../workspace-manager/docker.js';
import { type DockerNetworkRow, listDockerNetworkRows } from './orphan-networks.js';
import { type ComposeContainer, composeDownProject, listComposeContainers } from './stack-reclaim-docker.js';
import { TRAEFIK_CONTAINER } from './traefik-connect.js';

/** Container states that mean the stack is in use. */
export const ACTIVE_CONTAINER_STATES: ReadonlySet<string> = new Set(['running', 'restarting', 'paused']);

export type StackNetworkRelease =
  /** The containers and the networks are gone. */
  | { kind: 'released'; removed: string[]; remaining: [] }
  /** The containers are gone, but a network stays or Docker did not list them. */
  | { kind: 'incomplete'; removed: string[]; remaining: string[]; error: string }
  /** No network was touched: a container is in use or Docker could not be read. */
  | { kind: 'kept'; error: string };

export interface StackNetworkReleaseDeps {
  composeDown: (project: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  listContainers: () => Promise<ComposeContainer[] | null>;
  /** Throws when docker cannot be read. */
  listNetworkRows: () => Promise<DockerNetworkRow[]>;
  removeNetworks: (project: string, options: { alsoNamed: readonly string[] }) => Promise<ComposeProjectNetworkRemoval>;
}

function resolveDeps(deps: Partial<StackNetworkReleaseDeps>): StackNetworkReleaseDeps {
  return {
    composeDown: composeDownProject,
    listContainers: () => listComposeContainers({ all: true }),
    listNetworkRows: listDockerNetworkRows,
    removeNetworks: removeComposeProjectNetworks,
    ...deps,
  };
}

function isActive(containers: readonly ComposeContainer[], project: string): boolean {
  return containers.some((container) => container.composeProject === project && ACTIVE_CONTAINER_STATES.has(container.state));
}

/**
 * True when a network of the project has a running container besides the proxy.
 * The caller has ruled out an active container of the project itself.
 */
export function usedByAnotherStack(project: string, rows: readonly DockerNetworkRow[]): boolean {
  return rows.some((row) => row.composeProject === project && (row.inUseBy ?? []).some((name) => name !== TRAEFIK_CONTAINER));
}

/**
 * Takes the stopped stack down and removes its networks. `networks` names the
 * ones the caller knows, so that one the `down` removed counts as removed too.
 */
export async function releaseStackNetworks(
  project: string,
  networks: readonly string[],
  deps: Partial<StackNetworkReleaseDeps> = {},
): Promise<StackNetworkRelease> {
  const d = resolveDeps(deps);
  const down = await d.composeDown(project);
  const containers = await d.listContainers();
  if (containers === null && down.ok) {
    // The `down` took the containers away, so the caller has to know that the stack is gone.
    return { kind: 'incomplete', removed: [], remaining: [...networks], error: 'the containers could not be listed' };
  }
  if (containers === null || isActive(containers, project)) {
    return { kind: 'kept', error: down.ok ? 'a container is still in use' : down.error };
  }
  // Also after a `down` that failed: the proxy on the network is enough to make it fail.
  const { removed, remaining, unlisted } = await d.removeNetworks(project, { alsoNamed: networks });
  if (remaining.length > 0) return { kind: 'incomplete', removed, remaining, error: `network ${remaining.join(', ')} remains` };
  if (unlisted !== undefined) return { kind: 'incomplete', removed, remaining, error: unlisted };
  return { kind: 'released', removed, remaining: [] };
}

/**
 * After a stop: releases the stack when none of its containers is active, no
 * other stack uses its networks, and one of them takes a place in Docker's
 * address pool. A stack on its own subnet stays as it is, because its network takes no place that anybody
 * waits for. Returns the removed networks; throws when a release was tried and
 * did not succeed.
 */
export async function releaseStoppedStackNetworks(
  project: string,
  deps: Partial<StackNetworkReleaseDeps> = {},
): Promise<string[]> {
  const d = resolveDeps(deps);
  const [containers, rows] = await Promise.all([d.listContainers(), d.listNetworkRows().catch(() => null)]);
  if (containers === null || rows === null || isActive(containers, project)) return [];
  const own = rows.filter((row) => row.composeProject === project);
  if (!own.some((row) => row.inPool) || usedByAnotherStack(project, own)) return [];
  const release = await releaseStackNetworks(project, own.map((row) => row.name), d);
  if (release.kind !== 'released') throw new Error(release.error);
  return release.removed;
}
