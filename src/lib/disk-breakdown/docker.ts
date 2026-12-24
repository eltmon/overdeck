/**
 * PAN-5846 WI-3: parse `docker system df -v --format '{{json .}}'` into the
 * Docker sources of the disk breakdown, and read the freed bytes a prune
 * command prints. Pure: `measure.ts` runs the commands.
 */
import { parseDockerSize } from '../workspace/disk-cost.js';
import type { KeptVolume } from '../workspace-manager/types.js';
import { keptUntil } from '../workspace-manager/kept-volumes.js';
import type { MeasuredSource } from './build.js';

interface DockerDfVerbose {
  Images?: Array<{ Containers?: string; UniqueSize?: string }>;
  Containers?: Array<{ Size?: string }>;
  Volumes?: Array<{ Name?: string; Labels?: string; Links?: string; Size?: string }>;
  BuildCache?: Array<{ InUse?: string | boolean; Size?: string }>;
}

/** The entry id of a kept volume, before its name. */
export const KEPT_VOLUME_ID = 'docker:volume-kept:';

const ANONYMOUS_VOLUME_NAME = /^[0-9a-f]{64}$/;
const COMPOSE_PROJECT_LABEL = 'com.docker.compose.project';

/** A size docker prints as `N/A` (or anything unparsable) counts 0. */
function sizeOf(size: string | undefined): number {
  const bytes = parseDockerSize(size ?? '');
  return Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
}

/** `Labels` is comma-joined `k=v`; a value may itself contain `=`. */
function composeProjectOf(labels: string | undefined): string | null {
  for (const pair of (labels ?? '').split(',')) {
    const eq = pair.indexOf('=');
    if (eq > 0 && pair.slice(0, eq).trim() === COMPOSE_PROJECT_LABEL) return pair.slice(eq + 1).trim() || null;
  }
  return null;
}

function dockerSource(
  id: string,
  label: string,
  bytes: number,
  count: number,
  now: string,
  candidateAction: MeasuredSource['candidateAction'] = null,
): MeasuredSource {
  return { id, kind: 'docker', label, path: null, bytes, newestChange: null, measuredAt: now, stale: false, count, candidateAction };
}

/** Throws when `json` is not the JSON object docker prints. */
export function parseDockerSystemDfVerbose(json: string, now: string, keptVolumes: readonly KeptVolume[] = []): MeasuredSource[] {
  const parsed: unknown = JSON.parse(json);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('docker system df -v did not print a JSON object');
  }
  const df = parsed as DockerDfVerbose;

  let unusedImageBytes = 0;
  let unusedImageCount = 0;
  let usedImageBytes = 0;
  let usedImageCount = 0;
  for (const image of df.Images ?? []) {
    if (image.Containers === '0') {
      unusedImageBytes += sizeOf(image.UniqueSize);
      unusedImageCount += 1;
    } else {
      usedImageBytes += sizeOf(image.UniqueSize);
      usedImageCount += 1;
    }
  }

  let anonymousBytes = 0;
  let anonymousCount = 0;
  // Every other volume (named, or anonymous but still attached) by compose project.
  const byProject = new Map<string, { bytes: number; count: number }>();
  // PAN-7308: a volume with a date gets a row of its own.
  const dated = new Map(keptVolumes.map((kept) => [kept.volume, kept]));
  const keptSources: MeasuredSource[] = [];
  for (const volume of df.Volumes ?? []) {
    if (ANONYMOUS_VOLUME_NAME.test(volume.Name ?? '') && volume.Links === '0') {
      anonymousBytes += sizeOf(volume.Size);
      anonymousCount += 1;
      continue;
    }
    const kept = dated.get(volume.Name ?? '');
    if (kept) {
      const source = dockerSource(`${KEPT_VOLUME_ID}${kept.volume}`, `${kept.what} · ${kept.volume}`, sizeOf(volume.Size), 1, now, 'remove-kept-volume');
      keptSources.push({ ...source, issueId: kept.issueId, keptUntil: keptUntil(kept) });
      continue;
    }
    const project = composeProjectOf(volume.Labels) ?? 'none';
    const group = byProject.get(project) ?? { bytes: 0, count: 0 };
    group.bytes += sizeOf(volume.Size);
    group.count += 1;
    byProject.set(project, group);
  }

  let buildCacheBytes = 0;
  let buildCacheCount = 0;
  for (const record of df.BuildCache ?? []) {
    if (String(record.InUse) !== 'false') continue;
    buildCacheBytes += sizeOf(record.Size);
    buildCacheCount += 1;
  }

  const containers = df.Containers ?? [];
  const containerBytes = containers.reduce((sum, container) => sum + sizeOf(container.Size), 0);

  const sources: MeasuredSource[] = [
    dockerSource('docker:images-unused', 'Docker images (unused)', unusedImageBytes, unusedImageCount, now, 'reclaim-docker-images'),
    dockerSource('docker:images-in-use', 'Docker images (in use)', usedImageBytes, usedImageCount, now),
    dockerSource('docker:volumes-anonymous', 'Docker anonymous volumes', anonymousBytes, anonymousCount, now, 'reclaim-docker-volumes'),
    dockerSource('docker:build-cache', 'Docker build cache', buildCacheBytes, buildCacheCount, now, 'reclaim-docker-build-cache'),
    dockerSource('docker:containers', 'Docker container layers', containerBytes, containers.length, now),
  ];
  for (const [project, group] of [...byProject].sort(([a], [b]) => a.localeCompare(b))) {
    sources.push(dockerSource(`docker:volumes-named:${project}`, `Docker named volumes · ${project}`, group.bytes, group.count, now));
  }
  return [...sources, ...keptSources];
}

/** Bytes from a prune's `Total reclaimed space: 1.9GB` line; null when absent or unparsable. */
export function parseTotalReclaimed(stdout: string): number | null {
  const match = /Total reclaimed space:\s*(\S+)/.exec(stdout);
  if (!match) return null;
  const bytes = parseDockerSize(match[1]!);
  return Number.isFinite(bytes) ? bytes : null;
}
