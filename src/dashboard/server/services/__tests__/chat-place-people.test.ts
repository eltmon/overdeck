/** PAN-8220 D-8: a place is settled only when every person in it is known to be allowed. In doubt somebody is left. */
import type { IntegrationInstallView } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatPlaceRef } from '../../../../lib/overdeck/chat-place-records.js';

const mocks = vi.hoisted(() => ({ slack: vi.fn(), google: vi.fn(), tokens: vi.fn(), identity: vi.fn() }));
vi.mock('../slack-web-api.js', () => ({ listSlackChannelMembers: mocks.slack }));
vi.mock('../google-chat-lists.js', () => ({ listGoogleChatMembers: mocks.google }));
vi.mock('../integration-tokens.js', () => ({ currentIntegrationTokens: mocks.tokens }));
vi.mock('../directory-client.js', () => ({ currentDirectoryClient: () => null }));
vi.mock('../../../../lib/environment-identity.js', () => ({ ensureEnvironmentIdentity: mocks.identity }));

import { everybodyAllowed } from '../chat-place-people.js';
import { type IntegrationInstalls, setIntegrationInstalls } from '../integration-installs.js';

const HERE = 'env-here';
const TOKENS = { tokens: true };
const CHANNEL: ChatPlaceRef = { provider: 'slack', installationId: 'T1', place: 'C0WEB' };
const TEAM: ChatPlaceRef = { provider: 'google-chat', installationId: '1001', place: 'AAAA' };
const person = (id: string) => ({ id, name: id, displayName: id });
const people = (ids: string[], truncated = false) => ({ members: ids.map(person), truncated });

function install(ref: ChatPlaceRef, extra: Partial<IntegrationInstallView> = {}): void {
  const view = { provider: ref.provider, workspaceId: ref.installationId, environmentId: HERE, installer: { id: 'ADA', name: 'Ada' }, allowlist: [{ id: 'BO', name: 'Bo' }], ...extra };
  setIntegrationInstalls({
    get: async (provider: string, workspaceId: string) => (provider === view.provider && workspaceId === view.workspaceId ? view : null),
  } as unknown as IntegrationInstalls);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.identity.mockResolvedValue({ environmentId: HERE });
  mocks.tokens.mockReturnValue(TOKENS);
});
afterEach(() => setIntegrationInstalls(null));

describe.each([
  ['a Slack channel', CHANNEL, mocks.slack],
  ['a Google Chat space', TEAM, mocks.google],
])('everybodyAllowed in %s', (_what, ref, list) => {
  beforeEach(() => install(ref));

  it('is true for the installer and allowed people, and reads that place only', async () => {
    list.mockResolvedValue(people(['ADA', 'BO']));
    expect(await everybodyAllowed(ref)).toBe(true);
    expect(list.mock.calls.map((call) => call.slice(1))).toEqual([[ref.installationId, ref.place]]);
  });

  it('is true for the installer alone', async () => {
    install(ref, { allowlist: [] });
    list.mockResolvedValue(people(['ADA']));
    expect(await everybodyAllowed(ref)).toBe(true);
  });

  it('is false when one person is not allowed', async () => {
    list.mockResolvedValue(people(['ADA', 'BO', 'CY']));
    expect(await everybodyAllowed(ref)).toBe(false);
  });

  it.each([
    ['cut off', people(['ADA', 'BO'], true)],
    ['empty', people([])],
  ])('is false when the list is %s', async (_case, answer) => {
    list.mockResolvedValue(answer);
    expect(await everybodyAllowed(ref)).toBe(false);
  });

  it('is false when the list cannot be read', async () => {
    list.mockRejectedValue(new Error('no answer'));
    expect(await everybodyAllowed(ref)).toBe(false);
  });

  it('is false, without a read, for a connection of another machine, an unknown one, or before any is known', async () => {
    install(ref, { environmentId: 'env-other' });
    expect(await everybodyAllowed(ref)).toBe(false);
    install({ ...ref, installationId: 'another' });
    expect(await everybodyAllowed(ref)).toBe(false);
    setIntegrationInstalls(null);
    expect(await everybodyAllowed(ref)).toBe(false);
    expect(list).not.toHaveBeenCalled();
  });

  it('is false when the connections or the identity of this machine cannot be read', async () => {
    mocks.identity.mockRejectedValue(new Error('corrupt'));
    expect(await everybodyAllowed(ref)).toBe(false);
    setIntegrationInstalls({ get: async () => { throw new Error('offline'); } } as unknown as IntegrationInstalls);
    expect(await everybodyAllowed(ref)).toBe(false);
    expect(list).not.toHaveBeenCalled();
  });
});

it('is false for Slack without its tokens', async () => {
  install(CHANNEL);
  mocks.tokens.mockReturnValue(null);
  expect(await everybodyAllowed(CHANNEL)).toBe(false);
  expect(mocks.slack).not.toHaveBeenCalled();
});
