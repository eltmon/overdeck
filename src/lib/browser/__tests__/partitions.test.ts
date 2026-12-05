import { createHash } from 'node:crypto';
import * as NodePath from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  EXECUTION_HOST_UNSUPPORTED_MESSAGE,
  LOCAL_EXECUTION_HOST,
  environmentHash,
  isPartitionOfProfile,
  partitionDirectory,
  partitionKey,
  sweepUnlinkedPartitions,
} from '../partitions.js';

// PAN-6044 WI-4: partition keys, directories and the unlinked-partition sweep (ORCA-16).

const profilesDir = '/home/op/.overdeck/browser/profiles';
const linked = (environmentId: string) => ({ kind: 'linked', environmentId }) as const;
const hash16 = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);

describe('partitionKey', () => {
  it('is equal for equal partitions and differs by profile and host', () => {
    expect(partitionKey('default', LOCAL_EXECUTION_HOST)).toBe(partitionKey('default', { kind: 'local' }));
    expect(partitionKey('default', linked('env-a'))).toBe(partitionKey('default', linked('env-a')));
    expect(partitionKey('default', LOCAL_EXECUTION_HOST)).not.toBe(partitionKey('p-1', LOCAL_EXECUTION_HOST));
    expect(partitionKey('default', linked('env-a'))).not.toBe(partitionKey('default', linked('env-b')));
    expect(partitionKey('default', linked('env-a'))).not.toBe(partitionKey('default', LOCAL_EXECUTION_HOST));
  });

  it("keeps P1's local key shape", () => {
    expect(partitionKey('default', LOCAL_EXECUTION_HOST)).toBe(JSON.stringify(['default', null]));
  });
});

describe('partitionDirectory', () => {
  it("returns P1's profiles/default for the local default partition", () => {
    expect(partitionDirectory(profilesDir, 'default', LOCAL_EXECUTION_HOST)).toBe(NodePath.join(profilesDir, 'default'));
  });

  it('encodes the profile id like P1', () => {
    expect(partitionDirectory(profilesDir, 'work/team', LOCAL_EXECUTION_HOST)).toBe(NodePath.join(profilesDir, 'work%2Fteam'));
    expect(partitionDirectory(profilesDir, '..', LOCAL_EXECUTION_HOST)).toBe(NodePath.join(profilesDir, '%2E%2E'));
  });

  it('puts a linked partition in a sibling directory with a 16-hex suffix', () => {
    const directory = partitionDirectory(profilesDir, 'default', linked('env-a'));
    expect(NodePath.dirname(directory)).toBe(profilesDir);
    expect(NodePath.basename(directory)).toMatch(/^default@[0-9a-f]{16}$/);
    expect(NodePath.basename(directory)).toBe(`default@${hash16('env-a')}`);
    expect(environmentHash('env-a')).toBe(hash16('env-a'));
  });

  it("recognizes every directory of one profile's partitions", () => {
    expect(isPartitionOfProfile('p-1', 'p-1')).toBe(true);
    expect(isPartitionOfProfile(`p-1@${hash16('env-a')}`, 'p-1')).toBe(true);
    expect(isPartitionOfProfile('p-10', 'p-1')).toBe(false);
    expect(isPartitionOfProfile('p-1@nothex', 'p-1')).toBe(false);
  });

  it('names the unsupported linked host plainly', () => {
    expect(EXECUTION_HOST_UNSUPPORTED_MESSAGE).toMatch(/linked machine is not available yet/);
  });
});

describe('sweepUnlinkedPartitions', () => {
  it('deletes only unlinked @ directories and skips in-use ones', async () => {
    const unlinked = `default@${hash16('env-gone')}`;
    const stillLinked = `default@${hash16('env-a')}`;
    const busy = `p-1@${hash16('env-gone-busy')}`;
    const rm = vi.fn(async () => {});
    const deleted = await sweepUnlinkedPartitions({
      profilesDir,
      linkedEnvironmentIds: ['env-a'],
      inUse: new Set([NodePath.join(profilesDir, busy)]),
      readdir: async () => ['default', 'p-1', unlinked, stillLinked, busy, 'notes@x'],
      rm,
    });
    expect(deleted).toEqual([NodePath.join(profilesDir, unlinked)]);
    expect(rm).toHaveBeenCalledExactlyOnceWith(NodePath.join(profilesDir, unlinked), { recursive: true, force: true });
  });

  it('returns nothing when the profiles directory does not exist', async () => {
    const missing = Object.assign(new Error('missing'), { code: 'ENOENT' });
    const rm = vi.fn(async () => {});
    expect(
      await sweepUnlinkedPartitions({
        profilesDir,
        linkedEnvironmentIds: [],
        inUse: new Set(),
        readdir: async () => {
          throw missing;
        },
        rm,
      }),
    ).toEqual([]);
    expect(rm).not.toHaveBeenCalled();
  });
});
