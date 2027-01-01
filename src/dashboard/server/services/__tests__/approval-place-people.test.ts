/** PAN-8410 WI-2: which service is asked who is in a place. */
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ ids: vi.fn(), outside: vi.fn(), tokens: vi.fn() }));
vi.mock('../slack-web-api.js', () => ({ listSlackChannelMemberIds: mocks.ids, isOutsideSlackWorkspace: mocks.outside }));
vi.mock('../integration-tokens.js', () => ({ currentIntegrationTokens: mocks.tokens }));

import { LAST_LOOK_MS, makeLastLook, PlaceTooBig } from '../approval-last-look.js';
import { placePeople } from '../approval-place-people.js';
import { ChatFiles } from '../chat-files.js';

const TOKENS = { tokens: true };
const CHANNEL = { provider: 'slack', installationId: 'T1', place: 'C1' } as const;
const SPACE = { provider: 'google-chat', installationId: '42', place: 'AAAA' } as const;

beforeEach(() => {
  vi.resetAllMocks();
  mocks.tokens.mockReturnValue(TOKENS);
});

it('asks Slack for the members of the channel and about one person', async () => {
  mocks.ids.mockResolvedValue({ ids: ['U1'], truncated: false });
  mocks.outside.mockResolvedValue(true);
  expect(await placePeople.members(CHANNEL)).toEqual(['U1']);
  expect(await placePeople.isOutside(CHANNEL, 'U1')).toBe(true);
  expect(mocks.ids).toHaveBeenCalledWith({ tokens: TOKENS }, 'T1', 'C1');
  expect(mocks.outside).toHaveBeenCalledWith({ tokens: TOKENS }, 'T1', 'U1');
});

it('refuses a channel whose list was cut off, and Slack without its tokens', async () => {
  mocks.ids.mockResolvedValue({ ids: ['U1'], truncated: true });
  await expect(placePeople.members(CHANNEL)).rejects.toBeInstanceOf(PlaceTooBig);
  mocks.tokens.mockReturnValue(null);
  await expect(placePeople.members(CHANNEL)).rejects.toThrow('not connected');
  await expect(placePeople.isOutside(CHANNEL, 'U1')).rejects.toThrow('not connected');
});

it('Google Chat is not asked, and the person is still checked', async () => {
  const entry = { door: 'google-chat', payload: {}, placeKey: 'AAAA', placeLabel: 'Team', context: { outgoing: { person: { id: '7', name: 'Mia' } } } } as never;
  const { members, trouble } = makeLastLook({ people: placePeople, files: new ChatFiles() });
  expect(await members(SPACE)).toBeNull();
  const allows = vi.fn(async () => true);
  expect(await trouble(entry, { account: () => '42', allows }, { personId: '7', members: null })).toBeNull();
  allows.mockResolvedValue(false);
  expect(await trouble(entry, { account: () => '42', allows }, { personId: '7', members: null })).toBe('Not sent: Mia is not on your list any more.');
  expect([mocks.ids.mock.calls, mocks.outside.mock.calls, mocks.tokens.mock.calls]).toEqual([[], [], []]);
});

it('the list for a new rule has the same limit of time', async () => {
  vi.useFakeTimers();
  mocks.ids.mockReturnValue(new Promise(() => undefined));
  const failed = expect(makeLastLook({ people: placePeople, files: new ChatFiles() }).members(CHANNEL)).rejects.toThrow('too long');
  await vi.advanceTimersByTimeAsync(LAST_LOOK_MS);
  await failed;
  vi.useRealTimers();
});
