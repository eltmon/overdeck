/**
 * PAN-5838 WI-10: the Sprite sweep removes a Sprite that answers 404, one that
 * never linked within 30 minutes, and one idle past the window; it keeps one on
 * any other API error, on a rejected token, on a failed delete, and while a
 * linked work agent runs there; with no record it builds no client. The idle
 * window runs under fake timers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SpriteMachineRecord } from '../../anywhere/sprites/machine-store.js';
import type { LinkedConversationActivity } from '../fly-machine-loops.js';
import { _resetSpriteMachineLoopsForTests, type SpriteMachineLoopDeps, sweepSpriteMachines } from '../sprite-machine-loops.js';
import { SpritesApiError, type SpriteInfo } from '../sprites-api.js';

const T0 = Date.parse('2026-12-03T12:00:00.000Z');

function record(overrides: Partial<SpriteMachineRecord> = {}): SpriteMachineRecord {
  return {
    id: 'rec-1',
    linkId: 'link-1',
    environmentId: 'env-1',
    spriteName: 'overdeck-sprite-1',
    spriteId: 'sprite-1',
    org: 'eltmon-eltmon',
    url: 'https://overdeck-sprite-1-x.sprites.app',
    label: 'sprite-1',
    projectKey: null,
    createdAt: new Date(T0).toISOString(),
    ...overrides,
  };
}

function harness(records: SpriteMachineRecord[], getSprite: (name: string) => Promise<SpriteInfo>, extra: Partial<SpriteMachineLoopDeps> = {}) {
  const deleteSprite = vi.fn(async () => undefined);
  const api = vi.fn(async () => ({ getSprite: vi.fn(getSprite), deleteSprite }));
  const removeLink = vi.fn(async () => undefined);
  const removeRecord = vi.fn(async () => undefined);
  const activity = vi.fn();
  const deps: Partial<SpriteMachineLoopDeps> = {
    listRecords: async () => records,
    api,
    listConversations: () => [],
    idleMinutes: async () => 30,
    removeLink,
    removeRecord,
    activity,
    now: () => Date.now(),
    activeLinkedAgentEnvironmentIds: () => new Set(),
    ...extra,
  };
  return { deps, api, deleteSprite, removeLink, removeRecord, activity };
}

const alive = async (name: string): Promise<SpriteInfo> => ({ id: 'x', name, organization: 'o', url: 'u', status: 'running' });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  _resetSpriteMachineLoopsForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('sweepSpriteMachines (PAN-5838 WI-10)', () => {
  it('builds no client with zero records', async () => {
    const h = harness([], alive);
    expect(await sweepSpriteMachines(h.deps)).toEqual([]);
    expect(h.api).not.toHaveBeenCalled();
  });

  it('removes a Sprite that answers 404 without a delete call', async () => {
    const h = harness([record()], async () => { throw new SpritesApiError('Reading Sprite failed: 404', 404); });
    expect(await sweepSpriteMachines(h.deps)).toEqual(['destroyed sprite-1: Sprite gone (404)']);
    expect(h.deleteSprite).not.toHaveBeenCalled();
    expect(h.removeLink).toHaveBeenCalledWith('link-1');
    expect(h.removeRecord).toHaveBeenCalledWith('rec-1');
    expect(h.activity).toHaveBeenCalledWith('Destroyed Sprite sprite-1: Sprite gone (404)', expect.objectContaining({ spriteName: 'overdeck-sprite-1' }), 'feed');
  });

  it('removes a record that never linked within 30 minutes, and keeps a younger one', async () => {
    const old = record({ id: 'rec-old', linkId: null, environmentId: null, label: 'sprite-old', spriteName: 'overdeck-sprite-old', createdAt: new Date(T0 - 31 * 60_000).toISOString() });
    const young = record({ id: 'rec-young', linkId: null, environmentId: null, label: 'sprite-young', createdAt: new Date(T0 - 10 * 60_000).toISOString() });
    const h = harness([old, young], alive);

    expect(await sweepSpriteMachines(h.deps)).toEqual(['destroyed sprite-old: provisioning never linked it']);
    expect(h.deleteSprite).toHaveBeenCalledWith('overdeck-sprite-old', { org: 'eltmon-eltmon', spriteId: 'sprite-1' });
    expect(h.removeLink).not.toHaveBeenCalled();
    expect(h.removeRecord).toHaveBeenCalledWith('rec-old');
    expect(h.removeRecord).not.toHaveBeenCalledWith('rec-young');
  });

  it('removes a Sprite idle past the window and keeps it before then', async () => {
    const h = harness([record()], alive);

    expect(await sweepSpriteMachines(h.deps)).toEqual([]);
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect(await sweepSpriteMachines(h.deps)).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await sweepSpriteMachines(h.deps)).toEqual(['destroyed sprite-1: no active conversation for 30 min']);
    expect(h.deleteSprite).toHaveBeenCalledTimes(1);
    expect(h.removeLink).toHaveBeenCalledWith('link-1');
  });

  it('restarts the idle clock while a conversation is active', async () => {
    let conversations: LinkedConversationActivity[] = [{ environmentId: 'env-1', releasedTo: null, status: 'active', lastActivityAt: null }];
    const h = harness([record()], alive, { listConversations: () => conversations });
    await sweepSpriteMachines(h.deps);
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    expect(await sweepSpriteMachines(h.deps)).toEqual([]);
    conversations = [];
    expect(await sweepSpriteMachines(h.deps)).toEqual([]);
    expect(h.deleteSprite).not.toHaveBeenCalled();
  });

  it('never removes a busy linked work agent environment for idleness', async () => {
    const h = harness([record()], alive, { activeLinkedAgentEnvironmentIds: () => new Set(['env-1']) });
    await sweepSpriteMachines(h.deps);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(await sweepSpriteMachines(h.deps)).toEqual([]);
    expect(h.deleteSprite).not.toHaveBeenCalled();
  });

  it('never removes for idleness when the window is 0', async () => {
    const h = harness([record()], alive, { idleMinutes: async () => 0 });
    await sweepSpriteMachines(h.deps);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(await sweepSpriteMachines(h.deps)).toEqual([]);
  });

  it('keeps the record on a 500', async () => {
    const h = harness([record()], async () => { throw new SpritesApiError('Reading Sprite failed: 500', 500); });
    expect(await sweepSpriteMachines(h.deps)).toEqual([]);
    expect(h.removeRecord).not.toHaveBeenCalled();
    expect(h.removeLink).not.toHaveBeenCalled();
  });

  it('keeps the record and reports a rejected token', async () => {
    const h = harness([record()], async () => { throw new SpritesApiError('rejected: 401', 401); });
    expect(await sweepSpriteMachines(h.deps)).toEqual(['could not check sprite-1: Sprites token rejected']);
    expect(h.removeRecord).not.toHaveBeenCalled();
  });

  it('keeps the link and record when the delete fails', async () => {
    const old = record({ linkId: null, environmentId: null, createdAt: new Date(T0 - 31 * 60_000).toISOString() });
    const h = harness([old], alive);
    h.deleteSprite.mockRejectedValueOnce(new SpritesApiError('Deleting Sprite failed: 500', 500));
    expect(await sweepSpriteMachines(h.deps)).toEqual(['could not delete sprite-1 (provisioning never linked it): Deleting Sprite failed: 500; will retry']);
    expect(h.removeRecord).not.toHaveBeenCalled();
    expect(h.activity).not.toHaveBeenCalled();
  });

  it('reports a missing token source instead of throwing', async () => {
    const h = harness([record()], alive, { api: async () => { throw new Error('No Sprites token for organization personal.'); } });
    expect(await sweepSpriteMachines(h.deps)).toEqual(['could not check 1 Sprite(s): No Sprites token for organization personal.']);
  });
});
