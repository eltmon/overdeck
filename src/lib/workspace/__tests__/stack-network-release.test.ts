import { describe, expect, it, vi } from 'vitest';

import type { DockerNetworkRow } from '../orphan-networks.js';
import { releaseStackNetworks, releaseStoppedStackNetworks, type StackNetworkReleaseDeps } from '../stack-network-release.js';
import type { ComposeContainer } from '../stack-reclaim-docker.js';

const PROJECT = 'myn-feature-min-1209';
const DEVNET = `${PROJECT}_devnet`;

function container(state: string, project = PROJECT): ComposeContainer {
  return { id: 'c1', name: `${project}-dev-1`, state, composeProject: project, composeService: 'dev' };
}

function row(inPool: boolean, project = PROJECT): DockerNetworkRow {
  return { name: `${project}_devnet`, composeProject: project, composeNetwork: 'devnet', inPool };
}

function deps(overrides: Partial<StackNetworkReleaseDeps> = {}) {
  return {
    composeDown: vi.fn(async () => ({ ok: true as const })),
    listContainers: vi.fn(async (): Promise<ComposeContainer[] | null> => [container('running', 'other')]),
    listNetworkRows: vi.fn(async () => [row(true)]),
    removeNetworks: vi.fn(async () => ({ removed: [DEVNET], remaining: [] as string[], steps: [] })),
    ...overrides,
  };
}

describe('releaseStackNetworks (PAN-8174)', () => {
  it('takes the stack down and removes its networks, naming the ones the caller knows', async () => {
    const d = deps();
    expect(await releaseStackNetworks(PROJECT, [DEVNET], d)).toEqual({ kind: 'released', removed: [DEVNET], remaining: [] });
    // The project name is all that `down` gets: volumes are never part of a release.
    expect(d.composeDown.mock.calls).toEqual([[PROJECT]]);
    expect(d.removeNetworks).toHaveBeenCalledWith(PROJECT, { alsoNamed: [DEVNET] });
  });

  it('removes the networks also after a down that failed, because the proxy holds them', async () => {
    const d = deps({ composeDown: vi.fn(async () => ({ ok: false as const, error: 'Resource is still in use' })) });
    expect(await releaseStackNetworks(PROJECT, [DEVNET], d)).toMatchObject({ kind: 'released' });
  });

  it.each(['running', 'restarting', 'paused'])('touches no network while a container is %s', async (state) => {
    const d = deps({ listContainers: vi.fn(async () => [container(state)]) });
    expect(await releaseStackNetworks(PROJECT, [DEVNET], d)).toEqual({ kind: 'kept', error: 'a container is still in use' });
    expect(d.removeNetworks).not.toHaveBeenCalled();
  });

  it('touches no network when the containers cannot be listed, and gives the error of the down', async () => {
    const d = deps({
      composeDown: vi.fn(async () => ({ ok: false as const, error: 'docker not found' })),
      listContainers: vi.fn(async () => null),
    });
    expect(await releaseStackNetworks(PROJECT, [DEVNET], d)).toEqual({ kind: 'kept', error: 'docker not found' });
    expect(d.removeNetworks).not.toHaveBeenCalled();
  });

  it('is incomplete when the down worked and the containers cannot be listed, because the stack is gone', async () => {
    const d = deps({ listContainers: vi.fn(async () => null) });
    expect(await releaseStackNetworks(PROJECT, [DEVNET], d)).toEqual({ kind: 'incomplete', removed: [], remaining: [DEVNET], error: 'the containers could not be listed' });
    expect(d.removeNetworks).not.toHaveBeenCalled();
  });

  it('is incomplete when a network stays or the networks could not be listed', async () => {
    const remains = deps({ removeNetworks: vi.fn(async () => ({ removed: [], remaining: [DEVNET], steps: [] })) });
    expect(await releaseStackNetworks(PROJECT, [DEVNET], remains)).toEqual({ kind: 'incomplete', removed: [], remaining: [DEVNET], error: `network ${DEVNET} remains` });
    const unlisted = deps({ removeNetworks: vi.fn(async () => ({ removed: [DEVNET], remaining: [], steps: [], unlisted: 'daemon gone' })) });
    expect(await releaseStackNetworks(PROJECT, [DEVNET], unlisted)).toMatchObject({ kind: 'incomplete', error: 'daemon gone' });
  });
});

describe('releaseStoppedStackNetworks (PAN-8174)', () => {
  it('releases a stopped stack on a network from the pool', async () => {
    const d = deps({ listContainers: vi.fn(async () => [container('exited')]) });
    expect(await releaseStoppedStackNetworks(PROJECT, d)).toEqual([DEVNET]);
    expect(d.composeDown).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a container is active', { listContainers: vi.fn(async () => [container('exited'), container('running')]) }],
    ['the containers cannot be listed', { listContainers: vi.fn(async () => null) }],
    ['the networks cannot be listed', { listNetworkRows: vi.fn(async () => { throw new Error('daemon gone'); }) }],
    ['its networks lie outside the pools', { listNetworkRows: vi.fn(async () => [row(false), row(true, 'other')]) }],
  ])('does nothing when %s', async (_why, overrides) => {
    const d = deps({ listContainers: vi.fn(async () => [container('exited')]), ...overrides });
    expect(await releaseStoppedStackNetworks(PROJECT, d)).toEqual([]);
    expect(d.composeDown).not.toHaveBeenCalled();
    expect(d.removeNetworks).not.toHaveBeenCalled();
  });

  // PAN-8269: removing the network would cut the other stack off.
  it('keeps a network that a running container of another stack uses, and runs no down', async () => {
    const d = deps({
      listContainers: vi.fn(async () => [container('exited')]),
      listNetworkRows: vi.fn(async () => [{ ...row(true), inUseBy: ['overdeck-traefik', 'other-api-1'] }]),
    });
    expect(await releaseStoppedStackNetworks(PROJECT, d)).toEqual([]);
    expect(d.composeDown).not.toHaveBeenCalled();
    expect(d.removeNetworks).not.toHaveBeenCalled();
  });

  it('releases a network that only the proxy is on', async () => {
    const d = deps({
      listContainers: vi.fn(async () => [container('exited')]),
      listNetworkRows: vi.fn(async () => [{ ...row(true), inUseBy: ['overdeck-traefik'] }]),
    });
    expect(await releaseStoppedStackNetworks(PROJECT, d)).toEqual([DEVNET]);
    expect(d.composeDown).toHaveBeenCalledTimes(1);
  });

  it('throws when the release did not succeed', async () => {
    const d = deps({
      listContainers: vi.fn(async () => [container('exited')]),
      removeNetworks: vi.fn(async () => ({ removed: [], remaining: [DEVNET], steps: [] })),
    });
    await expect(releaseStoppedStackNetworks(PROJECT, d)).rejects.toThrow(`network ${DEVNET} remains`);
  });
});
