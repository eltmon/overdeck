/** PAN-7838 WI-2: the end of a sign-in in the person's own browser. Time runs on fake timers. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type OwnSignIn, OwnSignIns, ownSignInMessage } from '../sign-in/own.js';
import { SIGN_IN_ASKER_CHECK_MS, SIGN_IN_TELL_AFTER_MS } from '../sign-in/watch.js';

const slack: OwnSignIn = { id: 'r1', agentId: 'agent-pan-1', agentKind: 'agent', issueId: 'PAN-1', site: 'Slack' };

function setup(...stored: OwnSignIn[]) {
  const pending = new Map(stored.map((request) => [request.id, request]));
  const settled: Array<[string, string]> = [];
  const askerEnded = vi.fn(async () => false);
  const notify = vi.fn(async (_request: OwnSignIn, _text: string) => undefined);
  const warn = vi.fn();
  const own = new OwnSignIns({
    pending: () => [...pending.values()],
    settle: (id, outcome) => {
      if (!pending.delete(id)) return false;
      settled.push([id, outcome]);
      return true;
    },
    askerEnded,
    notify,
    warn,
  });
  return { own, pending, settled, askerEnded, notify, warn };
}

const look = () => vi.advanceTimersByTimeAsync(SIGN_IN_ASKER_CHECK_MS);
const tell = () => vi.advanceTimersByTimeAsync(SIGN_IN_TELL_AFTER_MS);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('the person answers', () => {
  it.each(['done', 'declined'] as const)('%s ends the request, and one message follows after 10 s', async (outcome) => {
    const { own, settled, notify } = setup(slack);
    own.resume();
    expect(own.end('r1', outcome)).toBe(true);
    expect(settled).toEqual([['r1', outcome]]);
    await vi.advanceTimersByTimeAsync(SIGN_IN_TELL_AFTER_MS - 1);
    expect(notify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(notify.mock.calls).toEqual([[slack, ownSignInMessage(outcome, 'Slack')]]);
    await look();
    expect(notify).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends no message when sign_in_wait gave the end first', async () => {
    const { own, notify } = setup(slack);
    own.resume();
    own.end('r1', 'done');
    own.collected('r1');
    await tell();
    expect(notify).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('answers false for a request that is not pending, and tells nobody', async () => {
    const { own, notify } = setup();
    expect(own.end('r1', 'done')).toBe(false);
    await tell();
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('nobody answers', () => {
  it('looks every minute while a request is pending, and never without one', async () => {
    const { own, askerEnded } = setup(slack);
    expect(vi.getTimerCount()).toBe(0);
    own.resume();
    own.resume();
    expect(vi.getTimerCount()).toBe(1);
    await look();
    await look();
    expect(askerEnded).toHaveBeenCalledTimes(2);
    own.end('r1', 'done');
    await tell();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tells a living asker once about a request that expired', async () => {
    const { own, pending, notify } = setup(slack);
    own.resume();
    pending.clear();
    await look();
    await tell();
    await look();
    expect(notify.mock.calls).toEqual([[slack, 'Nobody signed in to Slack in 24 hours.']]);
  });

  it('sends nothing when sign_in_wait saw the expiry before the next look', async () => {
    const { own, pending, notify } = setup(slack);
    own.resume();
    pending.clear();
    own.collected('r1');
    await look();
    await tell();
    expect(notify).not.toHaveBeenCalled();
  });

  it.each([['pending', false], ['expired already', true]])('ends a request of an asker that ended without a message (%s)', async (_name, expired) => {
    const { own, pending, settled, askerEnded, notify } = setup(slack);
    own.resume();
    askerEnded.mockResolvedValue(true);
    if (expired) pending.clear();
    await look();
    await tell();
    expect(settled).toEqual(expired ? [] : [['r1', 'expired']]);
    expect(notify).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the request when the asker cannot be looked at, and warns with the kind of the error only', async () => {
    const { own, pending, askerEnded, warn } = setup(slack);
    own.resume();
    askerEnded.mockRejectedValueOnce(new TypeError('https://slack.com/?code=1'));
    await look();
    expect(pending.size).toBe(1);
    expect(warn.mock.calls).toEqual([['[sign-in] could not look at the asker: TypeError']]);
  });

  it('leaves an answer alone that comes while the asker is being looked at', async () => {
    const { own, settled, askerEnded, notify } = setup(slack);
    own.resume();
    let answer = (_ended: boolean): void => undefined;
    askerEnded.mockReturnValueOnce(new Promise<boolean>((resolve) => { answer = resolve; }));
    await look();
    own.end('r1', 'done');
    answer(true);
    await tell();
    expect(settled).toEqual([['r1', 'done']]);
    expect(notify).toHaveBeenCalledOnce();
  });
});

it('tells the agent how to go on after Done, and names no tab in any text', () => {
  expect(ownSignInMessage('done', 'Slack')).toContain('delegate_task with chrome: true');
  expect(ownSignInMessage('done', 'Slack')).toContain("browser 'overdeck'");
  for (const outcome of ['done', 'declined', 'expired'] as const) expect(ownSignInMessage(outcome, 'Slack')).not.toMatch(/\btab\b/);
});
