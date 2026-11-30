/**
 * PAN-5683 WI-1: pack group toggles expand a group into its member packs and
 * set each member's pack toggle in order. `listPacks` and `resolvePackGroup`
 * are mocked (real `PackGroupError`); `setSkillOverride` is mocked (real
 * parser and `SkillOverrideError`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listPacks: vi.fn(),
  resolvePackGroup: vi.fn(),
  setSkillOverride: vi.fn(),
}));

vi.mock('../../skill-packs/sources.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../skill-packs/sources.js')>()),
  listPacks: mocks.listPacks,
}));
vi.mock('../../skill-packs/groups.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../skill-packs/groups.js')>()),
  resolvePackGroup: mocks.resolvePackGroup,
}));
vi.mock('../store.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../store.js')>()),
  setSkillOverride: mocks.setSkillOverride,
}));

import { PackGroupError } from '../../skill-packs/groups.js';
import { SkillOverrideError } from '../store.js';
import { parsePackGroupOverrideUpdate, setPackGroupOverride } from '../pack-group-override.js';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolvePackGroup.mockResolvedValue(['remotion', 'hyperframes']);
  mocks.listPacks.mockResolvedValue([{ id: 'remotion' }, { id: 'hyperframes' }]);
  mocks.setSkillOverride.mockResolvedValue({ committed: true, sha: 'abc', pushed: true });
});

describe('parsePackGroupOverrideUpdate', () => {
  it('maps level, group and enabled', () => {
    const result = parsePackGroupOverrideUpdate({ level: 'global', group: 'video', enabled: true });
    expect(result).toEqual({ level: 'global', group: 'video', enabled: true });
  });

  it('maps issue level and upper-cases issueId', () => {
    const result = parsePackGroupOverrideUpdate({ level: 'issue', group: 'video', enabled: false, issueId: 'tst-1' });
    expect(result).toEqual({ level: 'issue', group: 'video', enabled: false, issueId: 'TST-1' });
  });

  it('refuses a body with both group and pack', () => {
    expect(() => parsePackGroupOverrideUpdate({ level: 'global', group: 'video', pack: 'remotion', enabled: true }))
      .toThrow('provide exactly one of skill, pack or group');
  });

  it('refuses a body with both group and skill', () => {
    expect(() => parsePackGroupOverrideUpdate({ level: 'global', group: 'video', skill: 'grilling', enabled: true }))
      .toThrow('provide exactly one of skill, pack or group');
  });

  it('refuses a missing group', () => {
    expect(() => parsePackGroupOverrideUpdate({ level: 'global', enabled: true })).toThrow('group must be a pack group name');
  });
});

describe('setPackGroupOverride', () => {
  it('sets each member pack toggle in order when every member is registered', async () => {
    const result = await setPackGroupOverride({ level: 'project', group: 'video', enabled: true, projectKey: 'tst' });

    expect(mocks.setSkillOverride).toHaveBeenNthCalledWith(1, { level: 'project', pack: 'remotion', enabled: true, projectKey: 'tst' });
    expect(mocks.setSkillOverride).toHaveBeenNthCalledWith(2, { level: 'project', pack: 'hyperframes', enabled: true, projectKey: 'tst' });
    expect(result).toEqual({
      group: 'video',
      results: [
        { pack: 'remotion', committed: true, sha: 'abc', pushed: true },
        { pack: 'hyperframes', committed: true, sha: 'abc', pushed: true },
      ],
    });
  });

  it('rejects with group-not-added naming the missing member, with zero setSkillOverride calls', async () => {
    mocks.listPacks.mockResolvedValue([{ id: 'remotion' }]);

    await expect(setPackGroupOverride({ level: 'global', group: 'video', enabled: true })).rejects.toMatchObject({
      code: 'group-not-added',
      message: 'pack group video has packs that are not added: hyperframes; add them first (add_skill_pack, or pan skills pack add --group video)',
    });
    expect(mocks.setSkillOverride).not.toHaveBeenCalled();
  });

  it('maps an unknown group to unknown-group', async () => {
    mocks.resolvePackGroup.mockRejectedValue(new PackGroupError('unknown pack group: nope (known: video)'));

    await expect(setPackGroupOverride({ level: 'global', group: 'nope', enabled: true })).rejects.toMatchObject({
      code: 'unknown-group',
      message: 'unknown pack group: nope (known: video)',
    });
    expect(mocks.setSkillOverride).not.toHaveBeenCalled();
  });

  it('appends which members already succeeded when a later member fails', async () => {
    mocks.setSkillOverride
      .mockResolvedValueOnce({ committed: true, sha: 'abc', pushed: true })
      .mockRejectedValueOnce(new SkillOverrideError('unknown-pack', 'unknown pack: hyperframes'));

    await expect(setPackGroupOverride({ level: 'global', group: 'video', enabled: true })).rejects.toMatchObject({
      code: 'unknown-pack',
      message: 'unknown pack: hyperframes (already set: remotion)',
    });
  });

  it('propagates a non-SkillOverrideError from setSkillOverride unchanged when it is the first member', async () => {
    const boom = new Error('boom');
    mocks.setSkillOverride.mockRejectedValueOnce(boom);

    await expect(setPackGroupOverride({ level: 'global', group: 'video', enabled: true })).rejects.toBe(boom);
  });

  it('appends which members already succeeded when a later member fails with a non-SkillOverrideError', async () => {
    const boom = new Error('boom');
    mocks.setSkillOverride
      .mockResolvedValueOnce({ committed: true, sha: 'abc', pushed: true })
      .mockRejectedValueOnce(boom);

    await expect(setPackGroupOverride({ level: 'global', group: 'video', enabled: true })).rejects.toBe(boom);
    expect(boom.message).toBe('boom (already set: remotion)');
  });
});
