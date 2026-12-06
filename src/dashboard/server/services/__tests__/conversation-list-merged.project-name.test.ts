/**
 * PAN-6230 FR-3: the conversation list carries each row's project display name
 * (`projectName`) beside its registration key (`projectKey`), so a bot reading
 * it over MCP names the project the way the operator knows it. Local rows
 * resolve the name from this machine's registry; linked rows keep the name
 * their owner sent and never consult the local registry.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SharedConversationRow } from '@overdeck/contracts';

import type { MachineLink } from '../../../../lib/anywhere/link-store.js';
import type { LinkedConversationRecord } from '../../../../lib/overdeck/linked-conversations.js';

const { listProjectsAsync, listLinkedConversations, localRows } = vi.hoisted(() => ({
  listProjectsAsync: vi.fn(),
  listLinkedConversations: vi.fn(() => [] as unknown[]),
  localRows: { value: [] as Array<Record<string, unknown>> },
}));
vi.mock('../../../../lib/projects.js', () => ({ listProjectsAsync }));
vi.mock('../../../../lib/overdeck/linked-conversations.js', () => ({ listLinkedConversations }));
vi.mock('../../../../lib/lanes/remote-lanes.js', () => ({ listRemoteLanes: async () => [] }));
vi.mock('../../../../lib/lanes/lane-list-fields.js', () => ({ laneFieldsByRun: async () => new Map() }));
vi.mock('../../../../lib/environment-identity.js', () => ({ readEnvironmentIdentity: async () => ({ environmentId: 'env-desk' }) }));
vi.mock('../../../../lib/anywhere/link-store.js', () => ({ linksSnapshot: () => [LINK] }));
vi.mock('../../../../lib/overdeck/conversation-changes.js', () => ({ stampChangeTotals: (rows: unknown) => rows }));
vi.mock('../../../../lib/overdeck/conversation-list.js', () => ({ getConversationListWithVaultCopies: async () => localRows.value }));
vi.mock('../../../../lib/overdeck/conversation-reads.js', () => ({ getCachedMessages: vi.fn(), peekCachedMessages: vi.fn(), resolveSessionFile: vi.fn() }));
vi.mock('../../../../lib/overdeck/conversations.js', () => ({ listConversations: () => [] }));

import { getMergedConversationList, invalidateConversationMergeContext } from '../conversation-list-merged.js';

const LINK: MachineLink = {
  id: 'link-mac', environmentId: 'env-mac', label: 'mac', machineKey: 'ab'.repeat(32), token: `odk_${'1'.repeat(64)}`,
  access: 'operator', reverseTokenId: null, routes: [], createdAt: '2026-11-03T00:00:00.000Z', revokedAt: null,
};

function linked(name: string, extra: Partial<SharedConversationRow>): LinkedConversationRecord {
  return {
    id: 1, environmentId: 'env-mac', name, nativeSessionId: null, cachedAt: '2026-11-03T00:00:00.000Z', listHash: 'h',
    row: {
      name, title: null, nativeSessionId: null, harness: 'codex', model: 'm', status: 'active',
      sessionAlive: true, isWorking: false, lastActivityAt: null, projectKey: null, gitOrigin: null, cwd: null,
      issueId: null, tmuxSession: `conv-${name}`, releasedTo: null, createdAt: '2026-11-03T00:00:00.000Z',
      pullable: true, vaultId: null, ...extra,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  invalidateConversationMergeContext();
  listProjectsAsync.mockResolvedValue([{ key: 'od-registry', config: { name: 'overdeck', path: '/p/overdeck' } }]);
  listLinkedConversations.mockReturnValue([]);
});

describe('conversation list projectName (PAN-6230 FR-3)', () => {
  it('gives a local row its display name beside the registration key', async () => {
    localRows.value = [{ name: 'local-a', origin: 'local', projectKey: 'od-registry' }];
    const rows = (await getMergedConversationList(50, 0)) as Array<Record<string, unknown>>;
    expect(rows).toEqual([expect.objectContaining({ name: 'local-a', projectKey: 'od-registry', projectName: 'overdeck' })]);
  });

  it('leaves projectName null for a key that is not registered here', async () => {
    localRows.value = [{ name: 'local-b', origin: 'local', projectKey: 'gone-project' }, { name: 'local-c', origin: 'local', projectKey: null }];
    const rows = (await getMergedConversationList(50, 0)) as Array<Record<string, unknown>>;
    expect(rows.map((row) => row['projectName'])).toEqual([null, null]);
  });

  it('keeps a linked row\'s owner-sent name and never resolves its key here', async () => {
    localRows.value = [];
    // The owner's key happens to match a local key; the owner's name still wins.
    listLinkedConversations.mockReturnValue([linked('remote-a', { projectKey: 'od-registry', projectName: 'owner-name' }), linked('remote-b', { projectKey: 'od-registry' })]);
    const rows = (await getMergedConversationList(50, 0)) as Array<Record<string, unknown>>;
    expect(rows.map((row) => [row['remoteName'], row['projectKey'], row['projectName']])).toEqual([
      ['remote-a', 'od-registry', 'owner-name'],
      ['remote-b', 'od-registry', null],
    ]);
  });
});
