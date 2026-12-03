/**
 * PAN-5838 WI-7: addSpriteMachine refuses early without creating a Sprite,
 * writes the record before linking, links home → Sprite one way over the Sprite
 * URL, and rolls back (delete, unlink, forget) on any failure after create;
 * removeSpriteMachineForLink deletes unless keepServer and always forgets; the
 * spend cap counts Sprite records.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MachineLinkView } from '@overdeck/contracts';

import type { MachineLink } from '../../../../lib/anywhere/link-store.js';
import {
  _resetSpriteMachineStoreForTests,
  _settleSpriteMachineWritesForTests,
  listSpriteMachines,
  upsertSpriteMachine,
} from '../../../../lib/anywhere/sprites/machine-store.js';
import { type SpriteCreated, SpriteMachineError, type SpriteProvisionResult } from '../../../../lib/anywhere/sprites/provision.js';
import { checkRemoteSpendCap } from '../../../../lib/remote/remote-agents.js';
import { SpritesApiError } from '../../../../lib/remote/sprites-api.js';
import { MachineLinkError } from '../machine-link-service.js';
import {
  _resetSpriteMachineServiceForTests,
  addSpriteMachine,
  removeSpriteMachineForLink,
  type SpriteMachineServiceDeps,
} from '../sprite-machine-service.js';

const ENV_ID = '7a1b2c3d-9a4d-4c2b-8e1f-0a1b2c3d4e5f';
const SPRITE: SpriteProvisionResult = {
  spriteName: 'overdeck-sprite-1a2b3c4d',
  spriteId: 'sprite-5ee4925a',
  org: 'eltmon-eltmon',
  url: 'https://overdeck-sprite-1a2b3c4d-bo7au.sprites.app',
  label: 'sprite-1a2b3c4d',
  environmentId: ENV_ID,
  pairingCode: `odp_${'ab'.repeat(32)}`,
  routeUrl: 'wss://overdeck-sprite-1a2b3c4d-bo7au.sprites.app/ws/link',
};
const LINK = { id: 'link-1', environmentId: ENV_ID, label: 'sprite-1a2b3c4d' } as MachineLink;
const VIEW = { id: 'link-1', environmentId: ENV_ID, label: 'sprite-1a2b3c4d' } as MachineLinkView;

const originalHome = process.env.OVERDECK_HOME;
let home: string;

function fakes(overrides: Partial<SpriteMachineServiceDeps> = {}) {
  const events: string[] = [];
  const deps = {
    loadConfig: vi.fn(async () => ({ remote: { enabled: true, max_concurrent_agents: 3 } })),
    hasSpriteToken: vi.fn(() => true),
    checkCap: vi.fn(() => ({ allowed: true })),
    provision: vi.fn(async (_input: unknown, onCreated: (sprite: SpriteCreated) => Promise<void>) => {
      events.push('create');
      await onCreated(SPRITE);
      return SPRITE;
    }),
    destroy: vi.fn(async () => { events.push('destroy'); }),
    createMachineLink: vi.fn(async () => {
      events.push(`link:records=${(await listSpriteMachines()).length}`);
      return { link: LINK, view: VIEW };
    }),
    removeLink: vi.fn(async () => null),
    ensureProject: vi.fn(async () => undefined),
    linkFetch: vi.fn(async () => ({ status: 201, json: { name: 'conv-sprite-1' } })),
    notifyLinksChanged: vi.fn(),
    newId: () => 'rec-1',
    now: () => '2026-12-03T00:00:00.000Z',
    log: vi.fn(),
    yamlSetsRemoteEnabled: vi.fn(async () => false),
    ...overrides,
  };
  return { deps, events };
}

const RECORD = {
  id: 'rec-1',
  linkId: 'link-1',
  environmentId: ENV_ID,
  spriteName: SPRITE.spriteName,
  spriteId: SPRITE.spriteId,
  org: SPRITE.org,
  url: SPRITE.url,
  label: 'sprite-1a2b3c4d',
  projectKey: null,
  createdAt: '2026-12-03T00:00:00.000Z',
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-5838-sprite-service-'));
  process.env.OVERDECK_HOME = home;
  _resetSpriteMachineStoreForTests();
  _resetSpriteMachineServiceForTests();
});

afterEach(async () => {
  await _settleSpriteMachineWritesForTests();
  _resetSpriteMachineStoreForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('addSpriteMachine (PAN-5838 WI-7)', () => {
  it('writes the record before linking, links one way over the Sprite URL, and patches the record', async () => {
    const { deps, events } = fakes();
    const result = await addSpriteMachine({}, deps);

    expect(events).toEqual(['create', 'link:records=1']);
    expect(deps.createMachineLink).toHaveBeenCalledWith({
      transport: { url: SPRITE.routeUrl, kind: 'public', pairingCode: SPRITE.pairingCode },
      bothWays: false,
      access: 'operator',
    });
    expect(result.link).toBe(VIEW);
    expect(await listSpriteMachines()).toEqual([RECORD]);
    expect(result.record).toEqual(RECORD);
    expect(deps.notifyLinksChanged).toHaveBeenCalledTimes(1);
    expect(deps.destroy).not.toHaveBeenCalled();
    expect(deps.ensureProject).not.toHaveBeenCalled();
  });

  it('clones the project and starts a Claude Code conversation through the link', async () => {
    const { deps } = fakes();
    const result = await addSpriteMachine({ projectKey: 'overdeck', message: 'hello', model: 'claude-sonnet-5-5' }, deps);

    expect(deps.ensureProject).toHaveBeenCalledWith({ spriteName: SPRITE.spriteName, org: SPRITE.org }, 'overdeck');
    expect(deps.linkFetch).toHaveBeenCalledWith(ENV_ID, '/api/conversations', {
      method: 'POST',
      actor: 'operator',
      body: { message: 'hello', projectKey: 'overdeck', harness: 'claude-code', model: 'claude-sonnet-5-5', effort: undefined },
    });
    expect(result.conversation).toMatchObject({ environmentId: ENV_ID, name: 'conv-sprite-1', path: `/conv/@${ENV_ID}/conv-sprite-1` });
    expect(result.record.projectKey).toBe('overdeck');
  });

  it.each([
    ['remote-disabled', { loadConfig: vi.fn(async () => ({ remote: { enabled: false } })) }, {}],
    ['no-sprite-token', { hasSpriteToken: vi.fn(() => false) }, {}],
    ['harness-unsupported', {}, { harness: 'codex' }],
    ['bad-request', {}, { message: 'hello' }],
    ['cap-reached', { checkCap: vi.fn(() => ({ allowed: false, message: 'Remote agent cap reached: 2/2' })) }, {}],
  ] as const)('refuses with %s before creating any Sprite', async (code, overrides, input) => {
    const { deps } = fakes(overrides as Partial<SpriteMachineServiceDeps>);
    const error = await addSpriteMachine(input, deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SpriteMachineError);
    expect(error).toMatchObject({ code });
    expect(deps.provision).not.toHaveBeenCalled();
    expect(await listSpriteMachines()).toEqual([]);
  });

  it('counts adds still provisioning toward the cap', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const oneSlot = (_config: unknown, pending: number) => ({ allowed: pending < 1, message: 'Remote agent cap reached: 1/1' });
    const first = fakes({
      checkCap: vi.fn(oneSlot),
      provision: vi.fn(async (_input: unknown, onCreated: (sprite: SpriteCreated) => Promise<void>) => {
        await gate;
        await onCreated(SPRITE);
        return SPRITE;
      }),
    });
    const pending = addSpriteMachine({}, first.deps);
    await new Promise((resolve) => setImmediate(resolve));

    const second = fakes({ checkCap: vi.fn(oneSlot) });
    await expect(addSpriteMachine({}, second.deps)).rejects.toMatchObject({ code: 'cap-reached' });
    expect(second.deps.provision).not.toHaveBeenCalled();

    release();
    await pending;
  });

  it('rolls back the Sprite, the link and the record when linking fails, naming the Sprite URL', async () => {
    const { deps, events } = fakes({
      createMachineLink: vi.fn(async () => { throw new MachineLinkError('unreachable', 'Could not reach the machine', {}); }),
    });
    const error = await addSpriteMachine({}, deps).catch((e: unknown) => e);

    expect(error).toMatchObject({ code: 'unreachable' });
    expect((error as Error).message).toContain(SPRITE.url);
    expect(events).toEqual(['create', 'destroy']);
    expect(deps.destroy).toHaveBeenCalledWith(expect.objectContaining({ spriteName: SPRITE.spriteName, spriteId: SPRITE.spriteId }));
    expect(deps.removeLink).not.toHaveBeenCalled();
    expect(await listSpriteMachines()).toEqual([]);
  });

  it('removes the link too when a step after linking fails', async () => {
    const { deps } = fakes({ ensureProject: vi.fn(async () => { throw new Error('clone failed'); }) });
    await expect(addSpriteMachine({ projectKey: 'overdeck' }, deps)).rejects.toThrow('clone failed');
    expect(deps.destroy).toHaveBeenCalledTimes(1);
    expect(deps.removeLink).toHaveBeenCalledWith('link-1');
    expect(await listSpriteMachines()).toEqual([]);
  });

  it('keeps the record for the sweep when the delete fails too', async () => {
    const { deps } = fakes({
      createMachineLink: vi.fn(async () => { throw new Error('link broke'); }),
      destroy: vi.fn(async () => { throw new SpritesApiError('Deleting Sprite failed: 500', 500); }),
    });
    await expect(addSpriteMachine({}, deps)).rejects.toThrow('link broke');
    expect(await listSpriteMachines()).toEqual([{ ...RECORD, linkId: null, environmentId: null }]);
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('so the sweep deletes it later'));
  });

  it('releases the cap slot after a failed provision', async () => {
    const failing = fakes({ provision: vi.fn(async () => { throw new SpriteMachineError('node-too-old', 'old'); }) });
    await expect(addSpriteMachine({}, failing.deps)).rejects.toMatchObject({ code: 'node-too-old' });
    const oneSlot = (_config: unknown, pending: number) => ({ allowed: pending < 1 });
    const next = fakes({ checkCap: vi.fn(oneSlot) });
    await expect(addSpriteMachine({}, next.deps)).resolves.toMatchObject({ record: { id: 'rec-1' } });
  });
});

describe('removeSpriteMachineForLink (PAN-5838 WI-7)', () => {
  it('returns null for a link that is not a Sprite', async () => {
    const { deps } = fakes();
    expect(await removeSpriteMachineForLink({ id: 'other' }, { keepServer: false }, deps)).toBeNull();
    expect(deps.destroy).not.toHaveBeenCalled();
  });

  it('deletes the Sprite and forgets the record', async () => {
    await upsertSpriteMachine(RECORD);
    const { deps } = fakes();
    expect(await removeSpriteMachineForLink({ id: 'link-1' }, { keepServer: false }, deps)).toEqual({ destroyed: true });
    expect(deps.destroy).toHaveBeenCalledWith(RECORD);
    expect(await listSpriteMachines()).toEqual([]);
  });

  it('keeps the Sprite with keepServer and still forgets the record', async () => {
    await upsertSpriteMachine(RECORD);
    const { deps } = fakes();
    expect(await removeSpriteMachineForLink({ id: 'link-1' }, { keepServer: true }, deps)).toEqual({ destroyed: false });
    expect(deps.destroy).not.toHaveBeenCalled();
    expect(await listSpriteMachines()).toEqual([]);
  });

  it('maps a rejected token to sprite-token-rejected and keeps the record', async () => {
    await upsertSpriteMachine(RECORD);
    const { deps } = fakes({ destroy: vi.fn(async () => { throw new SpritesApiError('rejected: 401', 401); }) });
    await expect(removeSpriteMachineForLink({ id: 'link-1' }, { keepServer: false }, deps)).rejects.toMatchObject({ code: 'sprite-token-rejected' });
    expect(await listSpriteMachines()).toHaveLength(1);
  });
});

describe('checkRemoteSpendCap counts Sprites (PAN-5838 FR-8)', () => {
  it('refuses at max_concurrent_agents 1 with one Sprite record', async () => {
    await upsertSpriteMachine(RECORD);
    const result = checkRemoteSpendCap({ remote: { max_concurrent_agents: 1 } }, { listActiveRemoteAgentStates: () => [], countFlyMachines: () => 0 });
    expect(result).toMatchObject({ allowed: false, current: 1, cap: 1 });
    expect(result.message).toContain('Fly machines and Sprites');
  });

  it('fails closed on a corrupt Sprite store only when a cap applies', () => {
    const corrupt = () => { throw new Error('Sprite machine store has an unexpected shape'); };
    expect(checkRemoteSpendCap({ remote: {} }, { listActiveRemoteAgentStates: () => [], countFlyMachines: () => 0, countSpriteMachines: corrupt }).allowed).toBe(true);
    expect(() => checkRemoteSpendCap({ remote: { max_concurrent_agents: 2 } }, { listActiveRemoteAgentStates: () => [], countFlyMachines: () => 0, countSpriteMachines: corrupt }))
      .toThrow('unexpected shape');
  });
});
