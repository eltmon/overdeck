/** PAN-7881 D-18, PAN-7892 D-8, PAN-7885: whether somebody else can write, from the lists on this machine only. */
import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const local = vi.hoisted(() => ({
  installs: [] as unknown[] | null,
  rally: { delegation: false, allowedUsers: [] as string[] },
  triggers: vi.fn(async (): Promise<unknown[]> => []),
  shares: vi.fn(async (): Promise<Record<string, { scopeKind: string }>> => ({})),
  members: [] as unknown[],
  foreignPeer: false,
}));
vi.mock('../../../../lib/sharing/share-record.js', () => ({ readShareRecords: local.shares }));
vi.mock('../../../../lib/access-tokens.js', async (original) => ({ ...(await original<object>()), listActiveRecordsOfKind: (kind: string) => (kind === 'member' ? local.members : []) }));
vi.mock('../peer-owners.js', () => ({ hasForeignPeer: () => local.foreignPeer }));
vi.mock('../integration-installs.js', () => ({ currentIntegrationInstalls: () => ({ peek: () => local.installs }) }));
vi.mock('../../../../lib/config-yaml.js', async (original) => ({ ...(await original<object>()), loadConfigSync: () => ({ config: { integrations: { rally: local.rally } } }) }));
vi.mock('../../../../lib/triggers/store.js', () => ({ listTriggers: local.triggers }));
vi.mock('../../../../lib/projects.js', async (original) => ({ ...(await original<object>()), getProjectSync: (key: string) => (key === 'gone' ? null : { name: key }) }));
vi.mock('../../../../lib/tracker/factory.js', () => ({
  createJiraTrackerForProject: (key: string) => {
    if (key === 'signed-out') throw new Error('no credentials');
    return { site: `${key}.example` };
  },
}));

const { othersCanWrite } = await import('../approval-gate-facts.js');
const { jiraOwner, rallyOwner, resetGateOwnersForTests } = await import('../gate-owners.js');

const install = (provider: string, ...people: string[]) => ({ provider, installer: { id: 'U1', name: 'Ed' }, allowlist: people.map((id) => ({ id, name: id })) });
const jira = (projectKey: string, ...people: string[]) => ({ target: { kind: 'jira', projectKey, startLabel: 'overdeck', allowedActors: people.map((id) => ({ id, name: id })) } });
const rally = (...allowedUsers: string[]) => ({ delegation: true, allowedUsers });
const know = async (): Promise<void> => {
  await rallyOwner({ currentUser: async () => 'U1' });
  await jiraOwner('web.example', { currentUser: () => Effect.succeed({ id: 'U1', name: 'Ed' }) } as never);
};

describe('othersCanWrite', () => {
  beforeEach(() => {
    local.installs = [];
    local.rally = { delegation: false, allowedUsers: [] };
    local.triggers.mockReset().mockResolvedValue([]);
    local.shares.mockReset().mockResolvedValue({});
    local.members = [];
    local.foreignPeer = false;
    resetGateOwnersForTests();
  });

  it.each([
    ['nobody else is on a list', [install('slack'), install('google-chat', 'U1'), install('linear', 'U1')], false],
    ['somebody is on the Slack list', [install('slack', 'U2')], true],
    ['somebody is on the Google Chat list', [install('google-chat', 'U1', 'U2')], true],
    ['somebody is on the Linear list', [install('linear', 'U2')], true],
    ['the lists are not known yet', null, false],
  ])('%s', async (_case, rows, expected) => {
    local.installs = rows;
    expect(await othersCanWrite()).toBe(expected);
  });

  it('counts a Jira trigger and a Rally list with another person', async () => {
    await know();
    local.triggers.mockResolvedValue([{ target: { kind: 'conversation', conversation: 'otter' } }, jira('web', 'U1', 'U2')]);
    expect(await othersCanWrite()).toBe(true);
    local.triggers.mockResolvedValue([]);
    local.rally = rally('U1', 'U2');
    expect(await othersCanWrite()).toBe(true);
    local.rally = { ...local.rally, delegation: false };
    expect(await othersCanWrite()).toBe(false);
  });

  it('does not count the owner alone', async () => {
    await know();
    local.triggers.mockResolvedValue([jira('web', 'U1')]);
    local.rally = rally('U1');
    expect(await othersCanWrite()).toBe(false);
  });

  it('counts a person as another one while the owner is not known', async () => {
    local.rally = rally('U1');
    expect(await othersCanWrite()).toBe(true);
    local.rally = rally();
    for (const project of ['web', 'gone', 'signed-out']) {
      local.triggers.mockResolvedValue([jira(project, 'U1')]);
      expect(await othersCanWrite(), project).toBe(true);
    }
  });

  it('counts a shared conversation, and no shared timelapse (PAN-7885)', async () => {
    local.shares.mockResolvedValue({ BCDFGHJK: { scopeKind: 'timelapse' } });
    expect(await othersCanWrite()).toBe(false);
    local.shares.mockResolvedValue({ BCDFGHJK: { scopeKind: 'timelapse' }, LMNPQRST: { scopeKind: 'conversation' } });
    expect(await othersCanWrite()).toBe(true);
  });

  it('counts a teammate with a credential (PAN-7885)', async () => {
    local.members = [{ id: 'T1' }];
    expect(await othersCanWrite()).toBe(true);
  });

  it('counts a linked machine or a connected app of somebody else (PAN-7886)', async () => {
    local.foreignPeer = true;
    expect(await othersCanWrite()).toBe(true);
  });

  it('counts a share file that cannot be read as a share (PAN-7885)', async () => {
    local.shares.mockRejectedValue(new Error('invalid JSON'));
    expect(await othersCanWrite()).toBe(true);
  });

  it('still answers when the triggers cannot be read', async () => {
    local.triggers.mockRejectedValue(new Error('not JSON'));
    expect(await othersCanWrite()).toBe(false);
  });
});
