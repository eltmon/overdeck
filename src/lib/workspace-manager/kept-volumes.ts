/**
 * PAN-7308: what happens to the Docker volumes of a stack whose workspace goes.
 *
 * Caches and anonymous volumes go at once. Everything else may hold data that
 * somebody still needs, such as a database, so it stays for {@link KEEP_MS} and
 * goes then. A volume that another stack may use is never removed.
 *
 * The date is one small file per volume in the Overdeck home: the command line,
 * the Deacon and the dashboard all need it, and Docker cannot label an existing
 * volume. Without a readable file a volume has no date, and stays.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { getOverdeckHome } from '../paths.js';
import { parseDockerSize } from '../workspace/docker-size.js';
import type { KeptVolume } from './types.js';
import { RALLY_ID } from '../issue-id-pattern.js';

const execFileAsync = promisify(execFile);

/** How long a volume with data outlives its workspace. */
export const KEEP_MS = 7 * 24 * 60 * 60_000;

const PROJECT_LABEL = 'com.docker.compose.project';
const VOLUME_LABEL = 'com.docker.compose.volume';
const ANONYMOUS = /^[0-9a-f]{64}$/;

export type DockerRun = (args: string[]) => Promise<string>;
const dockerRun = (timeout: number): DockerRun => async (args) =>
  String((await execFileAsync('docker', args, { encoding: 'utf-8', timeout, maxBuffer: 32 * 1024 * 1024 })).stdout ?? '');
const defaultRun = dockerRun(30_000);

export interface StackContainer { project: string; image: string; mounts: Array<{ volume: string; path: string }> }
export interface StackVolume { name: string; project: string; label: string }

/** `remove`: a cache. `keep`: may hold data. `leave`: another stack may use it. */
export interface VolumePlan { name: string; action: 'remove' | 'keep' | 'leave'; what: string }

/** The names of images and data paths, for the text. An unknown volume is kept as well. */
const DATABASES: ReadonlyArray<[what: string, image: RegExp, path: RegExp]> = [
  ['Postgres', /postgres|postgis|pgvector|timescale/i, /\/(postgresql|pgdata)(\/|$)/i],
  ['MySQL or MariaDB', /mysql|mariadb|percona/i, /\/mysql(\/|$)/i],
  ['MongoDB', /mongo/i, /^\/data\/(db|configdb)(\/|$)|\/mongodb(\/|$)/i],
  ['Redis', /redis|valkey|keydb|dragonfly/i, /\/redis(\/|$)/i],
  ['database', /couchdb|cassandra|scylla|clickhouse|neo4j|influxdb|elasticsearch|opensearch|cockroach|mssql|sql-server|qdrant|weaviate|minio/i,
    /\/var\/lib\/(cassandra|clickhouse|influxdb|weaviate|couchdb)|\/(elasticsearch|opensearch)\/data|\/var\/opt\/mssql|\/qdrant\/storage/i],
];
const word = (words: string): RegExp => new RegExp(`(^|[-_./])(${words})([-_./]|$)`, 'i');
const CACHE = word('node[-_]?modules|cache|caches|pnpm[-_]?store|npm|yarn|gradle|m2|maven|cargo|target|build|dist|venv|next|nuxt|turbo|vite');
/** Caches whose last folder has a name of its own. */
const CACHE_PATH = /\/(\.m2\/repository|\.cargo\/(registry|git)|\.npm\/_cacache|pnpm\/store(\/v\d+)?|go\/pkg\/mod|\.cache\/[^/]+)\/*$/i;
const DATA = word('data|db|database|pgdata|postgres|mysql|mariadb|mongo|mongodb|redis|redisdata|sqlite|uploads|storage');

const lastFolder = (path: string): string => path.replace(/\/+$/, '').split('/').at(-1) ?? '';

/**
 * Only the volume's own name or the folder it is mounted on can say "cache": `/app/dist/media` lies in build
 * output and is none. A word for data in either keeps it.
 */
function isCache(label: string, paths: readonly string[]): boolean {
  if (DATA.test(label) || paths.some((path) => DATA.test(lastFolder(path)))) return false;
  return CACHE.test(label) || (paths.length > 0 && paths.every((path) => CACHE.test(lastFolder(path)) || CACHE_PATH.test(path)));
}

/** Pure: what to do with each volume of `project`, from what Docker listed before the stack went down. */
export function planStackVolumes(project: string, containers: readonly StackContainer[], volumes: readonly StackVolume[]): VolumePlan[] {
  const usersOf = (name: string) => containers.flatMap((container) =>
    container.mounts.filter((mount) => mount.volume === name).map((mount) => ({ ...container, path: mount.path })));

  const plans = volumes.filter((volume) => volume.project === project).map((volume): VolumePlan => {
    const users = usersOf(volume.name);
    // Compose labels a volume with the stack that made it. One with a name of its own is made to be shared.
    if (volume.name !== `${project}_${volume.label}` || users.some((user) => user.project !== project)) {
      return { name: volume.name, action: 'leave', what: 'shared' };
    }
    const database = DATABASES.find(([, image, path]) => users.some((user) => image.test(imageName(user.image)) || path.test(user.path)));
    if (database) return { name: volume.name, action: 'keep', what: `${database[0]} data` };
    const cache = isCache(volume.label, users.map((user) => user.path));
    return { name: volume.name, action: cache ? 'remove' : 'keep', what: cache ? 'cache' : 'data' };
  });

  // `down` without `-v` leaves the anonymous volumes of its containers behind.
  const anonymous = new Set(containers.filter((container) => container.project === project)
    .flatMap((container) => container.mounts.map((mount) => mount.volume)).filter((name) => ANONYMOUS.test(name)));
  for (const name of anonymous) {
    if (usersOf(name).every((user) => user.project === project)) plans.push({ name, action: 'remove', what: 'anonymous' });
  }
  return plans;
}

/** `ghcr.io/org/postgres:16` → `postgres`. */
const imageName = (image: string): string => image.replace(/@.*$/, '').replace(/:[^/:]*$/, '').split('/').at(-1) ?? image;

export interface DockerVolumeUse { containers: StackContainer[]; volumes: StackVolume[] }

/** Every container with its mounts, and every volume that Compose made. Throws when Docker cannot be read. */
export function readVolumeUse(run: DockerRun = defaultRun): Promise<DockerVolumeUse> {
  // One container that ends between `ps` and `inspect` fails the whole read, so it is read once more.
  return readVolumeUseOnce(run).catch(() => readVolumeUseOnce(run));
}

async function readVolumeUseOnce(run: DockerRun): Promise<DockerVolumeUse> {
  const lines = (stdout: string): string[] => stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  const ids = lines(await run(['ps', '-a', '-q', '--no-trunc']));
  const inspected = ids.length === 0 ? [] : JSON.parse(await run(['inspect', '--type', 'container', ...ids])) as Array<{
    Config?: { Image?: string; Labels?: Record<string, string> | null };
    Mounts?: Array<{ Type?: string; Name?: string; Destination?: string }>;
  }>;
  const volumes = lines(await run(['volume', 'ls', '--filter', `label=${PROJECT_LABEL}`, '--format', `{{.Name}}\t{{.Label "${PROJECT_LABEL}"}}\t{{.Label "${VOLUME_LABEL}"}}`]));
  return {
    containers: inspected.map((container) => ({
      project: container.Config?.Labels?.[PROJECT_LABEL] ?? '',
      image: container.Config?.Image ?? '',
      mounts: (container.Mounts ?? []).flatMap((mount) => (mount.Type === 'volume' && mount.Name ? [{ volume: mount.Name, path: mount.Destination ?? '' }] : [])),
    })),
    volumes: volumes.map((line) => {
      const [name = '', project = '', label = ''] = line.split('\t');
      return { name, project, label };
    }),
  };
}

// ─── The date ────────────────────────────────────────────────────────────────

/** Null when only a person removes it: nobody can ask whether it is still needed. */
export const keptUntil = (kept: Pick<KeptVolume, 'keptAt' | 'issueId' | 'noProject'>): string | null =>
  (kept.issueId && !kept.noProject ? new Date(Date.parse(kept.keptAt) + KEEP_MS).toISOString() : null);

/** `until 2026-12-31`, or what stands there without a date. */
const untilText = (kept: KeptVolume): string => {
  const until = keptUntil(kept);
  return until ? `until ${until.slice(0, 10)}` : 'until somebody removes it';
};

const recordsDir = (): string => join(getOverdeckHome(), 'kept-volumes');
const recordPath = (volume: string): string => {
  // Docker's own rule for a volume name; it is also what makes it one file name.
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(volume)) throw new Error(`Invalid volume name: ${JSON.stringify(volume)}`);
  return join(recordsDir(), `${volume}.json`);
};

const FEATURE = new RegExp(`(?:^|-)(feature-(${RALLY_ID}|[a-z][a-z0-9]*-\\d+)(-slot-\\d+|-strike)?)$`, 'i');

/** Every volume with a date. A file that cannot be read gives none, so its volume stays. */
export async function listKeptVolumes(): Promise<KeptVolume[]> {
  const files = await readdir(recordsDir()).catch(() => []);
  const read = await Promise.all(files.filter((file) => file.endsWith('.json')).map(async (file): Promise<KeptVolume | null> => {
    try {
      const kept = JSON.parse(await readFile(join(recordsDir(), file), 'utf-8')) as KeptVolume;
      return `${kept.volume}.json` === file && typeof kept.project === 'string' && Number.isFinite(Date.parse(kept.keptAt)) ? kept : null;
    } catch {
      return null;
    }
  }));
  return read.filter((kept) => kept !== null);
}

export async function forgetKeptVolume(volume: string): Promise<void> {
  await rm(recordPath(volume), { force: true });
}

export type AnnounceRemoval = (id: string, message: string, issueId: string | null) => Promise<unknown>;
const defaultAnnounce: AnnounceRemoval = async (id, message, issueId) =>
  (await import('../activity-logger.js')).emitActivityEntryPortable({ id, message, source: 'cloister', level: 'info', audience: 'feed', ...(issueId ? { issueId } : {}) });

/** A kept volume is deleted: its date goes, and the activity feed says so. Does nothing for any other volume. */
export async function keptVolumeRemoved(volume: string, how: string, announce: AnnounceRemoval = defaultAnnounce): Promise<void> {
  const kept = (await listKeptVolumes()).find((one) => one.volume === volume);
  if (!kept) return;
  await forgetKeptVolume(volume);
  const until = keptUntil(kept);
  const early = until && Date.now() < Date.parse(until) ? `, before its date (${until.slice(0, 10)})` : '';
  await announce(`kept-volume-removed:${volume}`, `Deleted the ${kept.what}${kept.issueId ? ` of ${kept.issueId}` : ''} in Docker volume ${volume}${early}: ${how}`, kept.issueId).catch(() => undefined);
}

/** Notes the date once. Only a close-out starts the time again. */
async function noteKeptVolume(kept: KeptVolume, startAgain: boolean): Promise<KeptVolume> {
  const earlier = (await listKeptVolumes()).find((one) => one.volume === kept.volume);
  if (earlier && !startAgain) return earlier;
  // The clean-up before this one may have seen the containers, and knows better what is in the volume.
  return writeRecord(earlier && kept.what === 'data' ? { ...kept, what: earlier.what } : kept);
}

async function writeRecord(kept: KeptVolume): Promise<KeptVolume> {
  const path = recordPath(kept.volume);
  await mkdir(recordsDir(), { recursive: true });
  const draft = `${path}.${process.pid}.tmp`;
  await writeFile(draft, `${JSON.stringify(kept, null, 2)}\n`);
  await rename(draft, path);
  return kept;
}

// ─── A stack goes ────────────────────────────────────────────────────────────

/** Where the project of an issue is, or null when none is registered here. */
export type ProjectPath = (issueId: string) => Promise<string | null>;
const defaultProjectPath: ProjectPath = async (issueId) => (await import('../overdeck/issue-projects.js')).resolveProjectForIssue(issueId)?.path ?? null;

export interface SettleOptions {
  /** A close-out: the 7 days start now, also for a volume that an earlier clean-up kept. */
  closeOut?: boolean;
  run?: DockerRun;
  now?: number;
  projectPath?: ProjectPath;
}

/**
 * Removes the caches of a stack that is down and dates the rest. `before` is
 * what Docker listed before `down`; null when that could not be read, and then
 * nothing is removed.
 */
export async function settleStackVolumes(project: string, before: DockerVolumeUse | null, options: SettleOptions = {}): Promise<{ steps: string[]; kept: KeptVolume[]; removed: string[]; unread?: string }> {
  const run = options.run ?? defaultRun;
  const steps: string[] = [];
  const kept: KeptVolume[] = [];
  const removed: string[] = [];
  if (!before) {
    const unread = `Kept the volumes of ${project}: Docker could not say what is in them`;
    return { steps: [unread], kept, removed, unread };
  }

  const issueId = FEATURE.exec(project)?.[2]?.toUpperCase() ?? null;
  // A failed look says nothing; the hourly one asks again.
  const noProject = issueId !== null && await (options.projectPath ?? defaultProjectPath)(issueId).then((path) => path === null, () => false);
  for (const plan of planStackVolumes(project, before.containers, before.volumes)) {
    if (plan.action === 'leave') {
      steps.push(`Left volume ${plan.name}: another stack may use it`);
    } else if (plan.action === 'remove') {
      try {
        await run(['volume', 'rm', plan.name]);
        removed.push(plan.name);
        steps.push(`Removed ${plan.what} volume ${plan.name}`);
      } catch (error) {
        steps.push(`Volume rm attempted for ${plan.name} (${firstLine(error)})`);
      }
    } else {
      const record: KeptVolume = {
        volume: plan.name, project, issueId, what: plan.what, keptAt: new Date(options.now ?? Date.now()).toISOString(), ...(noProject ? { noProject } : {}),
      };
      try {
        const noted = await noteKeptVolume(record, options.closeOut === true);
        kept.push(noted);
        steps.push(`Kept ${noted.what} in volume ${noted.volume} ${untilText(noted)}`);
      } catch (error) {
        steps.push(`Kept ${plan.what} in volume ${plan.name} without a date (${firstLine(error)})`);
      }
    }
  }
  return { steps, kept, removed };
}

const firstLine = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split('\n')[0]!;

/** Bytes per volume, null for one whose size Docker does not know. Docker measures each one, so this can take a while; null when it does not answer. */
export async function readVolumeSizes(run: DockerRun = dockerRun(60_000)): Promise<Map<string, number | null> | null> {
  try {
    const { Volumes } = JSON.parse(await run(['system', 'df', '-v', '--format', '{{json .}}'])) as { Volumes?: Array<{ Name?: string; Size?: string }> | null };
    return new Map((Volumes ?? []).flatMap(({ Name, Size }) => {
      const bytes = parseDockerSize(Size ?? '');
      return Name ? [[Name, Number.isFinite(bytes) ? bytes : null] as const] : [];
    }));
  } catch {
    return null;
  }
}

/** One line per kept volume, for the person who closes the issue. */
export async function describeKeptVolumes(kept: readonly KeptVolume[] | undefined, run?: DockerRun): Promise<string[]> {
  if (!kept || kept.length === 0) return [];
  const sizes = await readVolumeSizes(run);
  return kept.map((one) => {
    const bytes = sizes?.get(one.volume) ?? null;
    const size = bytes === null ? 'size unknown' : bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${(bytes / 1e6).toFixed(1)} MB`;
    return `The ${one.what} in Docker volume ${one.volume} (${size}) stays ${untilText(one)}${keptUntil(one) ? ', then Overdeck removes it' : ''}. The Resources page can remove it now`;
  });
}

// ─── The 7 days are over ─────────────────────────────────────────────────────

export interface ExpiryDeps {
  run: DockerRun;
  now: () => number;
  /** The tracker that holds the ticket, asked now. Throws without a clear answer. */
  liveState: (issueId: string) => Promise<'open' | 'closed'>;
  projectPath: ProjectPath;
  announce: AnnounceRemoval;
}

const defaultExpiryDeps: ExpiryDeps = {
  run: defaultRun,
  now: () => Date.now(),
  liveState: async (issueId) => (await import('../cloister/issue-closed.js')).readLiveTrackerIssueState(issueId),
  projectPath: defaultProjectPath,
  announce: defaultAnnounce,
};

/** Why this volume must not go, or null. Asked right before it goes, by the timer and by "Remove now". */
export function volumeInUse(volume: string, use: DockerVolumeUse): string | null {
  const user = use.containers.find((container) => container.mounts.some((mount) => mount.volume === volume));
  return user ? `a container of ${user.project || user.image} uses it` : null;
}

/** One hourly look: removes what is due, and drops the date of what is in use again. */
export async function removeExpiredVolumes(overrides: Partial<ExpiryDeps> = {}): Promise<string[]> {
  const records = await listKeptVolumes();
  if (records.length === 0) return [];
  const deps = { ...defaultExpiryDeps, ...overrides };
  let use: DockerVolumeUse;
  try {
    use = await readVolumeUse(deps.run);
  } catch {
    return []; // Docker cannot be read: nothing is known, nothing goes.
  }

  const actions: string[] = [];
  for (const kept of records) {
    const [, folder, , part] = FEATURE.exec(kept.project) ?? [];
    const project = kept.issueId ? await deps.projectPath(kept.issueId) : null;
    const back = !use.volumes.some((volume) => volume.name === kept.volume) ? 'it is gone already'
      : volumeInUse(kept.volume, use) ?? (project && folder && existsSync(join(project, 'workspaces', folder)) ? 'its workspace is back' : null);
    if (back) {
      await forgetKeptVolume(kept.volume);
      actions.push(`volume ${kept.volume} has no date any more: ${back}`);
      continue;
    }
    // Without its issue and project nobody can say whether it is still needed, so it shows no date either.
    if (kept.issueId && (kept.noProject ?? false) !== !project) {
      // It said "until somebody removes it" until now, so it gets a date that lies ahead, and 7 full days.
      const written = await writeRecord({ ...kept, noProject: !project, ...(project ? { keptAt: new Date(deps.now()).toISOString() } : {}) }).catch(() => null);
      if (project && written) actions.push(`volume ${kept.volume} has a date again: its project is known`);
      continue;
    }
    if (!kept.issueId || !project || deps.now() < Date.parse(kept.keptAt) + KEEP_MS) continue;
    // A slot is finished when it is merged, while its issue goes on.
    if (!part) {
      try {
        if (await deps.liveState(kept.issueId) !== 'closed') {
          await forgetKeptVolume(kept.volume);
          actions.push(`volume ${kept.volume} has no date any more: ${kept.issueId} is open`);
          continue;
        }
      } catch (error) {
        actions.push(`kept volume ${kept.volume}: the tracker gave no clear answer about ${kept.issueId} (${firstLine(error)})`);
        continue;
      }
    }
    try {
      // Docker refuses when a container took the volume meanwhile.
      await deps.run(['volume', 'rm', kept.volume]);
      const days = `${KEEP_MS / 86_400_000} days after its workspace`;
      await keptVolumeRemoved(kept.volume, `it goes ${days}`, deps.announce);
      actions.push(`removed ${kept.what} in volume ${kept.volume}, ${days}`);
    } catch (error) {
      actions.push(`could not remove volume ${kept.volume}: ${firstLine(error)}`);
    }
  }
  return actions;
}
