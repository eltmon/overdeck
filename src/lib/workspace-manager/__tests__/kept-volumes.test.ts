import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  describeKeptVolumes, keptUntil, keptVolumeRemoved, listKeptVolumes, planStackVolumes, readVolumeUse, removeExpiredVolumes, settleStackVolumes,
  type ExpiryDeps, type SettleOptions,
} from '../kept-volumes.js';

const DAY = 86_400_000;
const START = Date.parse('2026-12-24T12:00:00Z');
const STACK = 'shop-feature-abc-12';
const ANONYMOUS = 'a'.repeat(64);

/** A Docker with the answers of `docker ps`, `inspect`, `volume ls` and `volume rm`, in their real shape. */
function fakeDocker() {
  const containers = new Map<string, { project: string; image: string; mounts: Array<[volume: string, path: string]> }>();
  const volumes = new Map<string, { project: string; label: string }>();
  const removed: string[] = [];
  const state = { down: false };
  const run = vi.fn(async (args: string[]): Promise<string> => {
    if (state.down) throw new Error('Cannot connect to the Docker daemon\nmore');
    if (args[0] === 'ps') return `${[...containers.keys()].join('\n')}\n`;
    if (args[0] === 'inspect') {
      return JSON.stringify(args.slice(3).map((id) => containers.get(id)!).map(({ project, image, mounts }) => ({
        Config: { Image: image, Labels: project ? { 'com.docker.compose.project': project } : null },
        Mounts: [{ Type: 'bind', Source: '/src', Destination: '/app' }, ...mounts.map(([Name, Destination]) => ({ Type: 'volume', Name, Destination }))],
      })));
    }
    if (args[0] === 'volume' && args[1] === 'ls') return [...volumes].map(([name, { project, label }]) => `${name}\t${project}\t${label}`).join('\n');
    if (args[0] === 'volume' && args[1] === 'rm') {
      const name = args[2]!;
      if ([...containers.values()].some(({ mounts }) => mounts.some(([volume]) => volume === name))) throw new Error('volume is in use');
      volumes.delete(name);
      removed.push(name);
      return `${name}\n`;
    }
    if (args[0] === 'system') return JSON.stringify({ Volumes: [...volumes.keys()].map((Name) => ({ Name, Size: '1.234GB' })) });
    throw new Error(`unexpected docker ${args.join(' ')}`);
  });
  const volume = (label: string, project = STACK, name = `${project}_${label}`) => { volumes.set(name, { project, label }); return name; };
  return { run, containers, volumes, removed, state, volume };
}

let home: string;
let docker: ReturnType<typeof fakeDocker>;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7308-'));
  vi.stubEnv('OVERDECK_HOME', home);
  docker = fakeDocker();
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

/** `down` between the two reads, as docker.ts does it. */
async function takeDown(project = STACK, options: SettleOptions = {}) {
  const before = await readVolumeUse(docker.run).catch(() => null);
  for (const [id, container] of docker.containers) if (container.project === project) docker.containers.delete(id);
  return settleStackVolumes(project, before, { run: docker.run, now: START, projectPath: async () => home, ...options });
}
const dates = async () => Object.fromEntries((await listKeptVolumes()).map((kept) => [kept.volume, keptUntil(kept)?.slice(0, 10) ?? null]));

describe('planStackVolumes (PAN-7308)', () => {
  const plan = (label: string, image: string | null, path = '/x') => planStackVolumes(STACK,
    image ? [{ project: STACK, image, mounts: [{ volume: `${STACK}_${label}`, path }] }] : [],
    [{ name: `${STACK}_${label}`, project: STACK, label }])[0];

  it.each([
    ['store', 'pgvector/pgvector:pg16', '/var/lib/postgresql/data', 'Postgres data'],
    ['store', 'registry.example:5000/team/mysql@sha256:abc', '/x', 'MySQL or MariaDB data'],
    ['store', 'mariadb:11', '/x', 'MySQL or MariaDB data'],
    ['store', 'mongo:7', '/data/db', 'MongoDB data'],
    ['cache', 'redis:7-alpine', '/data', 'Redis data'],
    ['build', 'own-image:1', '/var/lib/postgresql/data', 'Postgres data'],
    ['search', 'elasticsearch:8', '/x', 'database data'],
    ['uploads', 'own-image:1', '/app/uploads', 'data'],
    ['something', 'own-image:1', '/app/x', 'data'],
    ['build-data', 'own-image:1', '/app/x', 'data'],
    ['files', 'own-image:1', '/srv/build/files', 'data'],
    ['media', 'own-image:1', '/app/dist/media', 'data'],
    ['npm', 'verdaccio/verdaccio:6', '/verdaccio/storage', 'data'],
    ['pgdata', null, '', 'data'],
    ['something', null, '', 'data'],
  ])('keeps %s of %s at %s', (label, image, path, what) => {
    expect(plan(label, image, path)).toMatchObject({ action: 'keep', what });
  });

  it.each([
    ['container-node-modules', 'own-image:1', '/work/node_modules'],
    ['deps', 'own-image:1', '/work/node_modules'],
    ['gradle-cache', 'own-image:1', '/home/dev/.gradle'],
    ['target', 'own-image:1', '/work/target'],
    ['maven', 'own-image:1', '/home/dev/.m2/repository'],
    ['crates', 'own-image:1', '/usr/local/.cargo/registry/'],
    ['mods', 'own-image:1', '/go/pkg/mod'],
    ['node_modules', null, ''],
  ])('removes the cache %s of %s', (label, image, path) => {
    expect(plan(label, image, path)).toMatchObject({ action: 'remove' });
  });

  it('leaves a volume that a container of another stack mounts, and one with a name of its own', () => {
    const volumes = [{ name: `${STACK}_node_modules`, project: STACK, label: 'node_modules' }, { name: 'team-cache', project: STACK, label: 'cache' }];
    const other = [{ project: 'other-stack', image: 'x', mounts: [{ volume: `${STACK}_node_modules`, path: '/x' }] }];
    expect(planStackVolumes(STACK, other, volumes).map(({ action }) => action)).toEqual(['leave', 'leave']);
  });

  it('says nothing about the volumes of other stacks', () => {
    expect(planStackVolumes(STACK, [], [{ name: 'shop-main_pgdata', project: 'shop-main', label: 'pgdata' }])).toEqual([]);
  });
});

describe('a stack goes (PAN-7308)', () => {
  it('removes caches and anonymous volumes at once, and keeps the database for 7 days', async () => {
    const [pg, cache] = [docker.volume('pgdata'), docker.volume('node-modules')];
    docker.containers.set('c1', { project: STACK, image: 'postgres:16', mounts: [[pg, '/var/lib/postgresql/data']] });
    docker.containers.set('c2', { project: STACK, image: 'app', mounts: [[cache, '/work/node_modules'], [ANONYMOUS, '/tmp/x']] });
    const { steps, kept } = await takeDown();
    expect(docker.removed).toEqual([cache, ANONYMOUS]);
    expect(steps).toContain(`Kept Postgres data in volume ${pg} until 2026-12-31`);
    expect(kept).toMatchObject([{ volume: pg, issueId: 'ABC-12', what: 'Postgres data' }]);
    expect(await describeKeptVolumes(kept, docker.run)).toEqual([expect.stringMatching(/^The Postgres data in Docker volume shop-feature-abc-12_pgdata \(1\.2 GB\) stays until 2026-12-31/)]);
  });

  it('a later clean-up neither deletes a kept volume nor moves its date; a close-out starts the 7 days again', async () => {
    const pg = docker.volume('pgdata');
    await takeDown();
    await takeDown(STACK, { now: START + 3 * DAY });
    expect(await dates()).toEqual({ [pg]: '2026-12-31' });
    await takeDown(STACK, { now: START + 3 * DAY, closeOut: true });
    expect(await dates()).toEqual({ [pg]: '2027-01-03' });
    expect(docker.removed).toEqual([]);
  });

  it('the close-out changes the date only: what the merge saw in the volume stays', async () => {
    const pg = docker.volume('store');
    docker.containers.set('c1', { project: STACK, image: 'postgres:16', mounts: [[pg, '/var/lib/postgresql/data']] });
    await takeDown();
    const { kept } = await takeDown(STACK, { now: START + DAY, closeOut: true });
    expect(kept).toMatchObject([{ what: 'Postgres data', keptAt: '2026-12-25T12:00:00.000Z' }]);
  });

  it('shows no date for a stack that names no issue, because the timer cannot ask about it', async () => {
    docker.volume('pgdata', 'shop');
    const { steps, kept } = await takeDown('shop');
    expect(steps).toEqual(['Kept data in volume shop_pgdata until somebody removes it']);
    expect(keptUntil(kept[0]!)).toBeNull();
    expect((await describeKeptVolumes(kept, docker.run))[0]).toContain('stays until somebody removes it. The Resources page');
  });

  it('keeps the database of a Rally stack for 7 days, because its name gives the issue US100 (PAN-6605)', async () => {
    docker.volume('pgdata', 'shop-feature-us100');
    const { kept } = await takeDown('shop-feature-us100');
    expect(kept[0]!.issueId).toBe('US100');
    expect(keptUntil(kept[0]!)?.slice(0, 10)).toBe('2026-12-31');
  });

  it('shows no date from the first moment when the issue has no project here, and one when nobody could look', async () => {
    docker.volume('pgdata');
    expect((await takeDown(STACK, { projectPath: async () => null })).steps[0]).toContain('until somebody removes it');
    expect((await takeDown(STACK, { projectPath: async () => { throw new Error('x'); }, closeOut: true })).steps[0]).toContain('until 2026-12-31');
  });

  it('reads Docker once more when a container ends between the list and the question', async () => {
    const pg = docker.volume('pgdata');
    docker.containers.set('c1', { project: STACK, image: 'postgres:16', mounts: [[pg, '/x']] });
    const run = vi.fn(docker.run).mockImplementationOnce(docker.run).mockRejectedValueOnce(new Error('No such container: c0'));
    expect((await readVolumeUse(run)).containers).toHaveLength(1);
    const down = vi.fn(async () => { throw new Error('down'); });
    await expect(readVolumeUse(down)).rejects.toThrow('down');
    expect(down).toHaveBeenCalledTimes(2);
  });

  it('removes nothing when Docker cannot be read', async () => {
    docker.volume('node-modules');
    docker.state.down = true;
    expect((await takeDown()).steps).toEqual([`Kept the volumes of ${STACK}: Docker could not say what is in them`]);
    expect(docker.removed).toEqual([]);
  });

  it('keeps a volume without a date when the date cannot be written', async () => {
    const pg = docker.volume('pgdata');
    writeFileSync(join(home, 'kept-volumes'), 'in the way');
    expect((await takeDown()).steps[0]).toContain(`Kept data in volume ${pg} without a date`);
    expect(docker.removed).toEqual([]);
  });
});

describe('removeExpiredVolumes (PAN-7308)', () => {
  const liveState = vi.fn<ExpiryDeps['liveState']>();
  const announce = vi.fn(async (_id: string, _message: string, _issue: string | null) => true);
  const look = (days: number) => removeExpiredVolumes({ announce, run: docker.run, now: () => START + days * DAY, liveState, projectPath: async () => home });
  let pg: string;
  beforeEach(async () => { announce.mockClear(); liveState.mockReset().mockResolvedValue('closed'); pg = docker.volume('pgdata'); await takeDown(); });

  it('waits 7 days, asks the tracker right then, and removes the volume', async () => {
    expect(await look(6.9)).toEqual([]);
    expect(liveState).not.toHaveBeenCalled();
    expect(await look(7)).toEqual([`removed data in volume ${pg}, 7 days after its workspace`]);
    expect(liveState).toHaveBeenCalledWith('ABC-12');
    expect(docker.removed).toEqual([pg]);
    expect(await dates()).toEqual({});
    expect(announce.mock.calls).toEqual([[`kept-volume-removed:${pg}`, expect.stringContaining(`Deleted the data of ABC-12 in Docker volume ${pg}`), 'ABC-12']]);
  });

  it.each([
    ['the issue is open again', () => { liveState.mockResolvedValue('open'); }, 8],
    ['its workspace is back', () => { mkdirSync(join(home, 'workspaces', 'feature-abc-12'), { recursive: true }); }, 1],
    ['a stopped container uses it', () => { docker.containers.set('c9', { project: STACK, image: 'postgres:16', mounts: [[pg, '/x']] }); }, 1],
  ])('drops the date and keeps the volume when %s', async (_name, change, days) => {
    change();
    await look(days);
    expect(docker.removed).toEqual([]);
    expect(announce).not.toHaveBeenCalled();
    expect(await dates()).toEqual({});
  });

  it('keeps the volume and its date without a clear answer', async () => {
    liveState.mockRejectedValue(new Error('HTTP 502'));
    expect((await look(8))[0]).toContain('gave no clear answer about ABC-12 (HTTP 502)');
    docker.state.down = true;
    expect(await look(8)).toEqual([]);
    expect(docker.removed).toEqual([]);
    expect(await dates()).toEqual({ [pg]: '2026-12-31' });
  });

  it('never removes a volume whose date cannot be read, nor one without a date', async () => {
    writeFileSync(join(home, 'kept-volumes', `${pg}.json`), '{ half');
    docker.volume('other', 'shop-main');
    await look(400);
    expect(docker.removed).toEqual([]);
  });

  it('does not ask about the issue of a merged slot, which goes on', async () => {
    const slot = docker.volume('pgdata', `${STACK}-slot-2`);
    await takeDown(`${STACK}-slot-2`);
    liveState.mockResolvedValue('open');
    await look(8);
    expect(docker.removed).toEqual([slot]);
  });

  it('takes the date away while the issue has no project here, and gives it a new one afterwards', async () => {
    const without = (days: number) => removeExpiredVolumes({ announce, run: docker.run, now: () => START + days * DAY, liveState, projectPath: async () => null });
    await without(1);
    expect(await dates()).toEqual({ [pg]: null });
    await without(60);
    expect(docker.removed).toEqual([]);
    expect(liveState).not.toHaveBeenCalled();
    // Back after its date: it said "until somebody removes it", so it gets 7 full days, with a date.
    await look(60);
    expect(docker.removed).toEqual([]);
    expect(await dates()).toEqual({ [pg]: '2027-03-01' });
    await look(67);
    expect(docker.removed).toEqual([pg]);
  });

  it('says in the feed when a kept volume goes before its date, and nothing about any other volume', async () => {
    vi.useFakeTimers({ now: START + DAY });
    try {
      await keptVolumeRemoved('shop-main_pgdata', 'x', announce);
      expect(announce).not.toHaveBeenCalled();
      await keptVolumeRemoved(pg, 'somebody chose "Remove now"', announce);
      expect(announce.mock.calls[0]![1]).toBe(`Deleted the data of ABC-12 in Docker volume ${pg}, before its date (2026-12-31): somebody chose "Remove now"`);
      expect(await dates()).toEqual({});
    } finally { vi.useRealTimers(); }
  });

  it('forgets a volume that is gone', async () => {
    docker.volumes.clear();
    await look(1);
    expect(existsSync(join(home, 'kept-volumes')) && readdirSync(join(home, 'kept-volumes'))).toEqual([]);
  });
});
