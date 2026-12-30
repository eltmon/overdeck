/** PAN-7720 WI-3: the spaces and the people of a Google Chat connection, within the call budget. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectErrorCode, DirectoryToMachineFrame, IntegrationChatCall, IntegrationChatError, IntegrationChatSpace, IntegrationUser, MachineToDirectoryFrame } from '@overdeck/contracts';

import { GoogleChatListError, GoogleChatPlaceError, listGoogleChatMembers, listGoogleChatSpaces } from '../google-chat-lists.js';
import { IntegrationRequestError, type IntegrationDirectoryPort } from '../integration-requests.js';

type PeopleCall = Extract<IntegrationChatCall, { op: 'people' }>;
/** People and the next page, a refusal of the Worker, a directory error, or no answer at all. */
type PeopleAnswer = { people: IntegrationUser[]; nextPage?: string } | { refusal: IntegrationChatError } | { code: ConnectErrorCode } | 'silent';

/** Answers `spaces` with `spaces`, and each `people` call with `people(call)` after `delayMs`. */
function fakeDirectory(spaces: readonly IntegrationChatSpace[], people: (call: PeopleCall) => PeopleAnswer = () => ({ people: [] }), delayMs = 0) {
  const handlers = new Map<string, Set<(frame: DirectoryToMachineFrame) => void>>();
  const calls: IntegrationChatCall[] = [];
  const emit = (frame: DirectoryToMachineFrame) => { for (const handler of [...(handlers.get(frame.type) ?? [])]) handler(frame); };
  const directory: IntegrationDirectoryPort = {
    isOnline: () => true,
    send: (frame: MachineToDirectoryFrame) => {
      if (frame.type !== 'integration-chat') throw new Error(`unexpected ${frame.type}`);
      const { requestId, call } = frame;
      calls.push(call);
      if (call.op === 'spaces') {
        queueMicrotask(() => emit({ type: 'integration-chat-result', requestId, ok: true, answer: { op: 'spaces', spaces } }));
      } else if (call.op === 'people') {
        const answer = people(call);
        if (answer === 'silent') return true;
        setTimeout(() => {
          if ('code' in answer) emit({ type: 'error', requestId, code: answer.code, message: 'directory text' });
          else if ('refusal' in answer) emit({ type: 'integration-chat-result', requestId, ok: false, error: answer.refusal, retryAfterSeconds: answer.refusal === 'try_later' ? 60 : null });
          else emit({ type: 'integration-chat-result', requestId, ok: true, answer: { op: 'people', people: answer.people, nextPage: answer.nextPage ?? null } });
        }, delayMs);
      }
      return true;
    },
    on: (type, handler) => {
      const set = handlers.get(type) ?? new Set();
      handlers.set(type, set);
      set.add(handler as (frame: DirectoryToMachineFrame) => void);
      return () => void set.delete(handler as (frame: DirectoryToMachineFrame) => void);
    },
  };
  return { directory, calls, peopleCalls: () => calls.filter((call): call is PeopleCall => call.op === 'people') };
}

const space = (id: string, name: string | null = id, direct = false): IntegrationChatSpace => ({ space: id, name, direct });
const ADA = { id: '1001', name: 'Ada' };
const BO = { id: '1002', name: 'Bo' };
const CY = { id: '1003', name: 'Cy' };
const member = ({ id, name }: IntegrationUser) => ({ id, name, displayName: name });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** Runs every timer and answers the outcome. */
async function settled<T>(promise: Promise<T>): Promise<T | Error> {
  const outcome = promise.catch((error: unknown) => error as Error);
  await vi.runAllTimersAsync();
  return outcome;
}

describe('listGoogleChatSpaces', () => {
  it('sorts by name with the unnamed last and leaves out direct messages', async () => {
    const { directory } = fakeDirectory([space('CCCC', null), space('BBBB', 'zoo'), space('DDDD', null, true), space('EEEE', '\u0007 '), space('AAAA', 'Team\u0000')]);
    await expect(listGoogleChatSpaces({ directory }, '1001')).resolves.toEqual({
      spaces: [{ id: 'AAAA', name: 'Team' }, { id: 'BBBB', name: 'zoo' }, { id: 'CCCC', name: null }, { id: 'EEEE', name: null }],
      truncated: false,
    });
  });

  it('is truncated when overdeck.ai answered its most, 500', async () => {
    const many = Array.from({ length: 500 }, (_, i) => space(`S${i}`, `s${i}`, i === 0));
    await expect(listGoogleChatSpaces(fakeDirectory(many), '1001')).resolves.toMatchObject({ truncated: true, spaces: { length: 499 } });
    await expect(listGoogleChatSpaces(fakeDirectory(many.slice(1)), '1001')).resolves.toMatchObject({ truncated: false });
  });

  it('keeps the error of the directory', async () => {
    await expect(listGoogleChatSpaces({ directory: null }, '1001')).rejects.toMatchObject({ name: 'IntegrationRequestError', code: 'offline' });
  });
});

describe('listGoogleChatMembers', () => {
  it('returns each person of all pages once, by name, asks the newest space first and nothing about a direct message', async () => {
    const fake = fakeDirectory([space('BBBB'), space('DDDD', null, true), space('AAAA')], ({ space: id, page }) => {
      if (id === 'AAAA') return { people: [BO, CY] };
      return page === null ? { people: [CY], nextPage: 'p2' } : { people: [ADA, CY] };
    });
    expect(await settled(listGoogleChatMembers(fake, '1001'))).toEqual({ members: [ADA, BO, CY].map(member), truncated: false });
    expect(fake.calls).toEqual([
      { op: 'spaces' },
      { op: 'people', space: 'BBBB', page: null },
      { op: 'people', space: 'BBBB', page: 'p2' },
      { op: 'people', space: 'AAAA', page: null },
    ]);
  });

  it.each(['unknown_space', 'not_allowed', 'refused'] as const)('skips a space that answers %s', async (refusal) => {
    const fake = fakeDirectory([space('GONE'), space('AAAA')], ({ space: id }) => (id === 'GONE' ? { refusal } : { people: [BO] }));
    expect(await settled(listGoogleChatMembers(fake, '1001'))).toEqual({ members: [member(BO)], truncated: false });
  });

  it.each([
    ['try_later', { refusal: 'try_later' }],
    ['upstream_unavailable', { code: 'upstream_unavailable' }],
    ['timeout', 'silent'],
  ] as const)('stops at %s: it answers the people found so far, or fails when there are none', async (reason, answer) => {
    const some = fakeDirectory([space('AAAA'), space('BBBB'), space('CCCC')], ({ space: id }) => (id === 'AAAA' ? { people: [BO] } : answer));
    expect(await settled(listGoogleChatMembers(some, '1001'))).toEqual({ members: [member(BO)], truncated: true });
    expect(some.peopleCalls()).toHaveLength(2);

    const none = fakeDirectory([space('AAAA'), space('BBBB')], () => answer);
    const error = await settled(listGoogleChatMembers(none, '1001'));
    expect(error instanceof GoogleChatListError ? error.reason : (error as IntegrationRequestError).code).toBe(reason);
    expect(none.peopleCalls()).toHaveLength(1);
  });

  it('does not wait for try_later', async () => {
    const fake = fakeDirectory([space('AAAA'), space('BBBB')], ({ space: id }) => (id === 'AAAA' ? { people: [BO] } : { refusal: 'try_later' }));
    const settledWith = vi.fn();
    void listGoogleChatMembers(fake, '1001').then(settledWith);
    // The fake directory answers at once, and `try_later` asks for 60 seconds.
    await vi.advanceTimersByTimeAsync(100);
    expect(settledWith).toHaveBeenCalledWith({ members: [member(BO)], truncated: true });
  });

  it('throws any other error of the directory, also after it found people', async () => {
    const fake = fakeDirectory([space('AAAA'), space('BBBB')], ({ space: id }) => (id === 'AAAA' ? { people: [BO] } : { code: 'not_target_machine' }));
    expect(await settled(listGoogleChatMembers(fake, '1001'))).toMatchObject({ name: 'IntegrationRequestError', code: 'not_target_machine' });
  });

  it('makes 20 calls for 21 spaces, and is complete with 20', async () => {
    const spaces = Array.from({ length: 21 }, (_, i) => space(`S${i}`));
    const cut = fakeDirectory(spaces, () => ({ people: [BO] }));
    expect(await settled(listGoogleChatMembers(cut, '1001'))).toEqual({ members: [member(BO)], truncated: true });
    expect(cut.peopleCalls()).toHaveLength(20);

    const whole = fakeDirectory(spaces.slice(1), () => ({ people: [BO] }));
    expect(await settled(listGoogleChatMembers(whole, '1001'))).toMatchObject({ truncated: false });
    expect(whole.peopleCalls()).toHaveLength(20);
  });

  it('starts no call later than 15 seconds after the first', async () => {
    const fake = fakeDirectory(Array.from({ length: 10 }, (_, i) => space(`S${i}`)), () => ({ people: [BO] }), 5_000);
    expect(await settled(listGoogleChatMembers(fake, '1001'))).toEqual({ members: [member(BO)], truncated: true });
    // At 0, 5, 10 and 15 seconds; the next one would start at 20.
    expect(fake.peopleCalls()).toHaveLength(4);
  });

  it('is an empty list without spaces', async () => {
    expect(await settled(listGoogleChatMembers(fakeDirectory([space('DDDD', null, true)]), '1001'))).toEqual({ members: [], truncated: false });
  });

  describe('of one space (PAN-7895)', () => {
    const spaces = [space('BBBB', 'Ops'), space('AAAA', 'Te\u0000am'), space('CCCC', null), space('DDDD', null, true)];

    it('asks only that space, all its pages, and names it', async () => {
      const fake = fakeDirectory(spaces, ({ page }) => (page === null ? { people: [CY], nextPage: 'p2' } : { people: [ADA] }));
      expect(await settled(listGoogleChatMembers(fake, '1001', 'AAAA'))).toEqual({ members: [ADA, CY].map(member), truncated: false, place: { id: 'AAAA', name: 'Team' } });
      expect(fake.peopleCalls().map((call) => call.space)).toEqual(['AAAA', 'AAAA']);
      expect(await settled(listGoogleChatMembers(fake, '1001', 'CCCC'))).toMatchObject({ place: { id: 'CCCC', name: null } });
    });

    it.each(['GONE', 'DDDD'])('refuses a space that is not in the list: %s', async (place) => {
      const fake = fakeDirectory(spaces);
      expect(await settled(listGoogleChatMembers(fake, '1001', place))).toBeInstanceOf(GoogleChatPlaceError);
      expect(fake.peopleCalls()).toEqual([]);
    });

    it('fails when the space is refused, so nobody reads it as a space without people', async () => {
      expect(await settled(listGoogleChatMembers(fakeDirectory(spaces, () => ({ refusal: 'unknown_space' })), '1001', 'AAAA'))).toBeInstanceOf(GoogleChatPlaceError);
      expect(await settled(listGoogleChatMembers(fakeDirectory(spaces, () => ({ refusal: 'refused' })), '1001', 'AAAA'))).toMatchObject({ name: 'GoogleChatListError', reason: 'refused' });
    });

    it('is cut off after 20 calls, and not because the list of spaces is', async () => {
      const endless = fakeDirectory(spaces, () => ({ people: [BO], nextPage: 'more' }));
      expect(await settled(listGoogleChatMembers(endless, '1001', 'AAAA'))).toMatchObject({ truncated: true });
      expect(endless.peopleCalls()).toHaveLength(20);
      const many = Array.from({ length: 500 }, (_, i) => space(`S${i}`));
      expect(await settled(listGoogleChatMembers(fakeDirectory(many, () => ({ people: [BO] })), '1001', 'S7'))).toMatchObject({ truncated: false });
    });
  });
});
