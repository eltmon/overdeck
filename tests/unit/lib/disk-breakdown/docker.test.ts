import { describe, expect, it } from 'vitest';

import { parseDockerSystemDfVerbose, parseTotalReclaimed } from '../../../../src/lib/disk-breakdown/docker.js';

/** PAN-5846 WI-3: the `docker system df -v` parser (fixture in the shape probed on Docker 29.3.0). */

const NOW = '2026-12-03T12:00:00.000Z';
const ANON_UNUSED = 'a'.repeat(64);
const ANON_ATTACHED = 'b'.repeat(64);

const FIXTURE = JSON.stringify({
  Images: [
    { Repository: 'node', Tag: '22', Containers: '0', UniqueSize: '1.2GB', Size: '1.5GB' },
    { Repository: 'postgres', Tag: '17', Containers: '2', UniqueSize: '400MB', Size: '450MB' },
  ],
  Containers: [
    { Names: 'myn-gauntlet-api-1', Size: '12.5MB' },
    { Names: 'myn-gauntlet-db-1', Size: '1kB' },
  ],
  Volumes: [
    { Name: ANON_UNUSED, Labels: '', Links: '0', Size: '2.5GB' },
    { Name: ANON_ATTACHED, Labels: 'com.docker.compose.project=myn-gauntlet,com.docker.compose.volume=node_modules', Links: '1', Size: '300MB' },
    { Name: 'myn-gauntlet_pgdata', Labels: 'com.docker.compose.project=myn-gauntlet,com.docker.compose.version=2.30.0', Links: '1', Size: '700MB' },
    { Name: 'loose', Labels: '', Links: '0', Size: 'N/A' },
  ],
  BuildCache: [
    { ID: 'c1', InUse: 'false', Size: '1.8GB' },
    { ID: 'c2', InUse: 'true', Size: '36MB' },
    { ID: 'c3', InUse: 'false', Size: '200MB' },
  ],
});

function sourceOf(id: string) {
  const found = parseDockerSystemDfVerbose(FIXTURE, NOW).find((source) => source.id === id);
  if (!found) throw new Error(`no source ${id}`);
  return found;
}

describe('parseDockerSystemDfVerbose', () => {
  it('splits images into unused (with the image prune) and in use', () => {
    expect(sourceOf('docker:images-unused')).toMatchObject({
      kind: 'docker', label: 'Docker images (unused)', path: null, bytes: 1.2e9, count: 1, candidateAction: 'reclaim-docker-images',
      measuredAt: NOW, stale: false, newestChange: null,
    });
    expect(sourceOf('docker:images-in-use')).toMatchObject({ bytes: 400e6, count: 1, candidateAction: null });
  });

  it('counts only unattached anonymous volumes for the volume prune, and groups the rest by compose project', () => {
    expect(sourceOf('docker:volumes-anonymous')).toMatchObject({
      label: 'Docker anonymous volumes', bytes: 2.5e9, count: 1, candidateAction: 'reclaim-docker-volumes',
    });
    expect(sourceOf('docker:volumes-named:myn-gauntlet')).toMatchObject({
      label: 'Docker named volumes · myn-gauntlet', bytes: 1e9, count: 2, candidateAction: null,
    });
  });

  it('gives a volume that outlived its workspace a row of its own, with its date (PAN-7308)', () => {
    const kept = { volume: 'myn-gauntlet_pgdata', project: 'myn-gauntlet', issueId: 'ABC-1', what: 'Postgres data', keptAt: '2026-12-01T00:00:00.000Z' };
    const sources = parseDockerSystemDfVerbose(FIXTURE, NOW, [kept]);
    expect(sources.find((source) => source.id === 'docker:volume-kept:myn-gauntlet_pgdata')).toMatchObject({
      label: 'Postgres data · myn-gauntlet_pgdata', bytes: 700e6, issueId: 'ABC-1', candidateAction: 'remove-kept-volume', keptUntil: '2026-12-08T00:00:00.000Z',
    });
    expect(sources.find((source) => source.id === 'docker:volumes-named:myn-gauntlet')).toMatchObject({ bytes: 300e6, count: 1 });
  });

  it('counts an N/A volume size as 0 bytes', () => {
    expect(sourceOf('docker:volumes-named:none')).toMatchObject({ bytes: 0, count: 1, candidateAction: null });
  });

  it('sums only build cache records not in use', () => {
    expect(sourceOf('docker:build-cache')).toMatchObject({
      label: 'Docker build cache', bytes: 2e9, count: 2, candidateAction: 'reclaim-docker-build-cache',
    });
  });

  it('sums container writable layers with no action', () => {
    expect(sourceOf('docker:containers')).toMatchObject({ label: 'Docker container layers', bytes: 12_501_000, count: 2, candidateAction: null });
  });

  it('emits the fixed sources with zero bytes for an empty listing', () => {
    const sources = parseDockerSystemDfVerbose('{"Images":[],"Containers":[],"Volumes":[],"BuildCache":[]}', NOW);
    expect(sources.map((source) => [source.id, source.bytes])).toEqual([
      ['docker:images-unused', 0],
      ['docker:images-in-use', 0],
      ['docker:volumes-anonymous', 0],
      ['docker:build-cache', 0],
      ['docker:containers', 0],
    ]);
  });

  it('throws on malformed JSON or a non-object', () => {
    expect(() => parseDockerSystemDfVerbose('{"Images": [', NOW)).toThrow();
    expect(() => parseDockerSystemDfVerbose('[]', NOW)).toThrow('did not print a JSON object');
  });
});

describe('parseTotalReclaimed', () => {
  it('reads the reclaimed bytes line', () => {
    expect(parseTotalReclaimed('Deleted Volumes:\nabc\n\nTotal reclaimed space: 1.9GB\n')).toBe(1_900_000_000);
    expect(parseTotalReclaimed('Total reclaimed space: 0B')).toBe(0);
  });

  it('returns null without a parsable line', () => {
    expect(parseTotalReclaimed('nothing here')).toBeNull();
    expect(parseTotalReclaimed('Total reclaimed space: lots')).toBeNull();
  });
});
