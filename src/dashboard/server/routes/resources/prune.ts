import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { Effect } from 'effect';
import { HttpRouter } from 'effect/unstable/http';

import { keptVolumeRemoved } from '../../../../lib/workspace-manager/kept-volumes.js';
import { jsonResponse } from '../../http-helpers.js';
import { EventStoreService } from '../../services/domain-services.js';
import { httpHandler } from '../http-handler.js';
import { getCurrentDockerStats } from './shared.js';

const execFileAsync = promisify(execFile);

export const postPruneContainersRoute = HttpRouter.add(
  'POST',
  '/api/resources/docker/prune-containers',
  httpHandler(Effect.gen(function* () {
    const eventStore = yield* EventStoreService;
    const { stdout } = yield* Effect.tryPromise({
      try: () => execFileAsync('docker', ['container', 'prune', '-f'], { encoding: 'utf-8', timeout: 30000 }),
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
    yield* eventStore.append({ type: 'resources.updated', timestamp: new Date().toISOString(), payload: { resources: { containers: getCurrentDockerStats() } } });
    return jsonResponse({ ok: true, output: stdout.trim() });
  })),
);

export const deleteDockerNetworkRoute = HttpRouter.add(
  'DELETE',
  '/api/resources/docker/network/:name',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const name = params['name'] ?? '';
    const eventStore = yield* EventStoreService;

    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) {
      return jsonResponse({ error: 'Invalid network name' }, { status: 400 });
    }

    yield* Effect.tryPromise({
      try: () => execFileAsync('docker', ['network', 'rm', name], { encoding: 'utf-8', timeout: 10000 }),
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
    yield* eventStore.append({ type: 'resources.updated', timestamp: new Date().toISOString(), payload: { resources: { containers: getCurrentDockerStats() } } });
    return jsonResponse({ ok: true });
  })),
);

export const deleteDockerVolumeRoute = HttpRouter.add(
  'DELETE',
  '/api/resources/docker/volume/:name',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const name = params['name'] ?? '';
    const eventStore = yield* EventStoreService;

    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) {
      return jsonResponse({ error: 'Invalid volume name' }, { status: 400 });
    }

    yield* Effect.tryPromise({
      try: async () => {
        await execFileAsync('docker', ['volume', 'rm', name], { encoding: 'utf-8', timeout: 10000 });
        await keptVolumeRemoved(name, 'somebody deleted the volume by name');
      },
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
    yield* eventStore.append({ type: 'resources.updated', timestamp: new Date().toISOString(), payload: { resources: { containers: getCurrentDockerStats() } } });
    return jsonResponse({ ok: true });
  })),
);

/**
 * Why `docker volume prune` must not run now, or null when it may (PAN-5959).
 * Before Docker 23 (API 1.42) a volume prune also removes unused NAMED
 * volumes, such as a stopped workspace's database, so an older or unreadable
 * server is refused — the same rule the disk breakdown's prune action applies.
 * The client's API version is checked too: `DOCKER_API_VERSION` below 1.42
 * brings the old behaviour back even on a new server.
 */
export async function volumePruneRefusal(): Promise<string | null> {
  const unreadable = 'Refused: the Docker version cannot be read, so nothing is pruned';
  let serverVersion: string;
  let clientApiVersion: string;
  try {
    const { stdout } = await execFileAsync(
      'docker',
      ['version', '--format', '{{.Server.Version}}|{{.Client.APIVersion}}'],
      { encoding: 'utf-8', timeout: 10000 },
    );
    [serverVersion = '', clientApiVersion = ''] = stdout.trim().split('|');
  } catch {
    return unreadable;
  }
  const serverMajor = Number.parseInt(serverVersion.split('.')[0] ?? '', 10);
  const apiMatch = /^(\d+)\.(\d+)$/.exec(clientApiVersion.trim());
  if (!Number.isFinite(serverMajor) || !apiMatch) return unreadable;
  if (serverMajor < 23) return 'Refused: this Docker version also removes named volumes on volume prune (Docker 23 or later is needed)';
  const [apiMajor, apiMinor] = [Number(apiMatch[1]), Number(apiMatch[2])];
  if (apiMajor < 1 || (apiMajor === 1 && apiMinor < 42)) {
    return `Refused: the Docker client uses API ${clientApiVersion.trim()}, where volume prune also removes named volumes (API 1.42 or later is needed; check DOCKER_API_VERSION)`;
  }
  return null;
}

export const postPruneVolumesRoute = HttpRouter.add(
  'POST',
  '/api/resources/docker/prune-volumes',
  httpHandler(Effect.gen(function* () {
    const eventStore = yield* EventStoreService;
    const refusal = yield* Effect.promise(() => volumePruneRefusal());
    if (refusal !== null) return jsonResponse({ error: refusal }, { status: 409 });
    const { stdout } = yield* Effect.tryPromise({
      try: () => execFileAsync('docker', ['volume', 'prune', '-f'], { encoding: 'utf-8', timeout: 30000 }),
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
    yield* eventStore.append({ type: 'resources.updated', timestamp: new Date().toISOString(), payload: { resources: { containers: getCurrentDockerStats() } } });
    return jsonResponse({ ok: true, output: stdout.trim() });
  })),
);
