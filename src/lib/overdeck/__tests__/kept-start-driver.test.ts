/** PAN-8169 WI-3: the driver that starts a waiting conversation and delivers its kept messages. */
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { KeptStartDriver, KeptStartDriverDeps } from '../kept-start-driver.js';
import { delivered, fakeDeps, newWorld, useTestHome, type FakeWorld } from './kept-start-harness.js';

const { closeOverdeckDatabase } = await import('../infra.js');
const { archiveConversation, getConversationByName, markConversationEnded } = await import('../conversations.js');
const store = await import('../conversation-scheduled-messages.js');
const kept = await import('../kept-start.js');
const { createKeptStartDriver } = await import('../kept-start-driver.js');
const { readStartWait, setStartWait } = await import('../start-wait-registry.js');

const NAME = 'fresh';
let restore: () => void;
let home: string;
let world: FakeWorld;
let drivers: { driver: KeptStartDriver; unsubscribe: () => void }[];

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-30T12:00:00.000Z') });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  closeOverdeckDatabase();
  ({ home, restore } = useTestHome());
  world = newWorld();
  drivers = [];
  setStartWait(NAME, null);
});

afterEach(() => {
  for (const { driver, unsubscribe } of drivers) { unsubscribe(); driver.stop(); }
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  restore();
});

async function drive(overrides: Partial<KeptStartDriverDeps> = {}) {
  const deps = await fakeDeps(world, overrides);
  const driver = createKeptStartDriver(deps);
  drivers.push({ driver, unsubscribe: kept.onKeptStartWake(driver.wake) });
  return { driver, deps };
}
function create(text = 'first', name = NAME, beganInSimpleView = false) {
  kept.createKeptConversation({ name, tmuxSession: `conv-${name}`, cwd: home, harness: 'claude-code', claudeSessionId: `id-${name}`, model: 'claude-opus-5-6' }, text, beganInSimpleView);
  kept.wakeKeptStart(name);
}
const conv = (name = NAME) => getConversationByName(name)!;
const wait = (name = NAME) => readStartWait(conv(name));
const rows = () => store.listScheduledMessages(NAME, { includeDelivered: true }).map((row) => [row.text, row.status, row.resetSource]);
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('a conversation that can start', () => {
  it('starts at once, delivers its message once and stops waiting', async () => {
    const { deps } = await drive();
    create();
    await pass(0);
    expect(delivered(world)).toEqual(['first']);
    expect(world.launches).toEqual([`id-${NAME}`]);
    expect(conv().awaitingStart).toBeNull();
    expect(wait()).toBeNull();
    expect(rows()).toEqual([['first', 'delivered', 'start']]);
    expect(deps.deliverNext).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('says that it has started once its message went out, and not after a failed launch (PAN-8319)', async () => {
    world.launchError = 'the pane is gone';
    const atStart: string[][] = [];
    const { deps } = await drive({ started: vi.fn(() => void atStart.push(delivered(world))) });
    create();
    await pass(60_000);
    expect(deps.started).not.toHaveBeenCalled();
    world.launchError = null;
    kept.keepMessageForStart(NAME, 'again');
    kept.wakeKeptStart(NAME, { retry: true });
    await pass(60_000);
    expect(deps.started).toHaveBeenCalledTimes(1);
    expect(deps.started).toHaveBeenCalledWith(NAME);
    expect(atStart[0]).toHaveLength(1);
  });

  it('starts empty when there is no message', async () => {
    const { deps } = await drive();
    create('');
    await pass(0);
    expect(world.launches).toHaveLength(1);
    expect(deps.deliver).not.toHaveBeenCalled();
    expect(conv().awaitingStart).toBeNull();
  });

  it('launches once for several wakes', async () => {
    await drive();
    create();
    kept.wakeKeptStart(NAME);
    kept.wakeKeptStart(NAME);
    await pass(60_000);
    expect(world.launches).toHaveLength(1);
    expect(delivered(world)).toEqual(['first']);
  });

  it('launches once when two dashboards see it', async () => {
    await drive();
    await drive();
    create();
    await pass(60_000);
    expect(delivered(world)).toEqual(['first']);
    expect(world.launches).toHaveLength(1);
  });
});

describe('a conversation that waits', () => {
  it('starts within five seconds after the install, with the changed, not the cancelled, and the added message', async () => {
    world.ready.agent = false;
    const { deps } = await drive();
    create('first');
    kept.keepMessageForStart(NAME, 'second');
    kept.keepMessageForStart(NAME, 'third');
    await pass(60_000);
    expect(wait()).toEqual({ state: 'working', line: 'Still installing Claude Code', action: null });
    expect(deps.readiness.installer.start).toHaveBeenCalledTimes(1);
    expect(world.launches).toEqual([]);

    const [first, second] = store.listScheduledMessages(NAME);
    store.editScheduledMessage(NAME, first!.id, 'first, changed', Date.now());
    store.cancelScheduledMessage(NAME, second!.id);
    kept.keepMessageForStart(NAME, 'fourth');
    world.ready.agent = true;
    await pass(5_000);
    expect(delivered(world)).toEqual(['first, changed\n\nthird\n\nfourth']);
  });

  it('starts empty when every message was cancelled', async () => {
    world.ready.agent = false;
    const { deps } = await drive();
    create();
    await pass(0);
    store.cancelScheduledMessage(NAME, store.listScheduledMessages(NAME)[0]!.id);
    world.ready.agent = true;
    await pass(5_000);
    expect(world.launches).toHaveLength(1);
    expect(deps.deliver).not.toHaveBeenCalled();
    expect(conv().awaitingStart).toBeNull();
  });

  it('starts within thirty seconds after a sign-in that came ten minutes later, and never without one', async () => {
    world.ready.signedIn = false;
    const { deps } = await drive();
    create();
    await pass(10 * 60_000);
    expect(wait()).toMatchObject({ state: 'needs-you', action: { kind: 'sign-in', terminal: 'claude' } });
    expect(world.launches).toEqual([]);
    expect(rows()).toEqual([['first', 'pending', 'start']]);
    const asked = vi.mocked(deps.readiness.signInGap).mock.calls.length;
    await pass(60_000);
    expect(vi.mocked(deps.readiness.signInGap).mock.calls.length - asked).toBeLessThanOrEqual(2);

    world.ready.signedIn = true;
    await pass(30_000);
    expect(delivered(world)).toEqual(['first']);
  });

  it('launches nothing while a sign-in is missing that Overdeck cannot offer (PAN-8248)', async () => {
    const { deps } = await drive();
    vi.mocked(deps.readiness.signInGap).mockResolvedValue({ kind: 'unavailable-sign-in' });
    create();
    await pass(10 * 60_000);
    expect(wait()).toMatchObject({ state: 'needs-you', action: null });
    expect(deps.startRuntime).not.toHaveBeenCalled();
    expect(rows()).toEqual([['first', 'pending', 'start']]);
  });

  it('asks once for a sign-in that several conversations need', async () => {
    world.ready.signedIn = false;
    const { deps } = await drive();
    create('a', 'one');
    create('b', 'two');
    create('c', 'three');
    await pass(0);
    expect(deps.readiness.signInGap).toHaveBeenCalledTimes(1);
  });

  it('asks for each folder, because a project can sign in (PAN-8132)', async () => {
    world.ready.signedIn = false;
    const { deps } = await drive();
    create('a', 'one');
    kept.createKeptConversation({ name: 'b', tmuxSession: 'conv-b', cwd: join(home, 'project'), harness: 'claude-code', claudeSessionId: 'id-b', model: 'claude-opus-5-6' }, 'two');
    kept.wakeKeptStart('b');
    await pass(0);
    expect(vi.mocked(deps.readiness.signInGap).mock.calls.map(([, , folder]) => folder.cwd)).toEqual([home, join(home, 'project')]);
  });

  it('tells the pages only about a change', async () => {
    world.ready.signedIn = false;
    const { deps } = await drive();
    create();
    await pass(60_000);
    expect(deps.notify).toHaveBeenCalledTimes(1);
  });

  it('starts a failed install again only after Try again', async () => {
    world.ready.agent = false;
    world.ready.installFails = true;
    const { deps } = await drive();
    create();
    await pass(60_000);
    expect(wait()).toEqual({ state: 'failed', line: 'Claude Code could not be installed', action: { kind: 'retry' } });
    expect(conv().awaitingStart).toBe('waiting');
    expect(deps.readiness.installer.start).toHaveBeenCalledTimes(1);

    kept.wakeKeptStart(NAME, { retry: true });
    await pass(0);
    expect(vi.mocked(deps.readiness.installer.start).mock.calls).toEqual([['claude', 'boot'], ['claude', 'button']]);
  });
});

describe('during the launch', () => {
  /** A runtime that waits before it delivers, like one whose agent still starts. */
  async function slowStart(overrides: Partial<KeptStartDriverDeps> = {}) {
    let go!: () => void;
    const gate = new Promise<void>((resolve) => { go = resolve; });
    const base = await fakeDeps(world);
    const made = await drive({
      startRuntime: vi.fn(async (input, seams = {}) => base.startRuntime(input, {
        ...seams, deliver: async (...args) => { await gate; return seams.deliver!(...args); },
      })),
      ...overrides,
    });
    return { ...made, go };
  }

  it('includes a message that is added before the paste', async () => {
    const { go } = await slowStart();
    create();
    await pass(0);
    expect(wait()).toEqual({ state: 'starting', line: 'Starting Claude Code', action: null });
    kept.keepMessageForStart(NAME, 'added');
    go();
    await pass(0);
    expect(delivered(world)).toEqual(['first\n\nadded']);
  });

  it('sends a command alone and hands the rest to the queue', async () => {
    const { deps } = await drive();
    kept.createKeptConversation({ name: NAME, tmuxSession: `conv-${NAME}`, cwd: home, harness: 'claude-code' }, '/review this');
    kept.keepMessageForStart(NAME, 'second');
    kept.wakeKeptStart(NAME);
    await pass(0);
    expect(delivered(world)).toEqual(['/review this']);
    expect(rows()).toEqual([['/review this', 'delivered', 'start'], ['second', 'pending', null]]);
    expect(deps.deliverNext).toHaveBeenCalledExactlyOnceWith(NAME);
  });

  it.each([
    ['stopped', () => markConversationEnded(NAME)],
    ['archived', () => archiveConversation(NAME)],
  ])('leaves no session and pastes nothing when the conversation is %s', async (_case, end) => {
    const { go, deps } = await slowStart();
    create();
    await pass(0);
    end();
    go();
    await pass(60_000);
    expect(deps.deliver).not.toHaveBeenCalled();
    expect(world.live.size).toBe(0);
    expect(rows()).toEqual([['first', 'pending', 'start']]);
    expect(wait()).toBeNull();

    kept.retryStart(NAME);
    kept.wakeKeptStart(NAME);
    await pass(0);
    expect(delivered(world)).toEqual(['first']);
  });

  it('does not repeat a message that had arrived when a stop hit, and resumes its session', async () => {
    const base = await fakeDeps(world);
    const { deps } = await drive({
      deliver: vi.fn(async (...args: Parameters<KeptStartDriverDeps['deliver']>) => {
        const result = await base.deliver(...args);
        markConversationEnded(NAME);
        return result;
      }),
    });
    create();
    await pass(0);
    expect(world.live.size).toBe(0);
    expect(rows()).toEqual([['first', 'sending', 'start']]);

    kept.retryStart(NAME);
    kept.wakeKeptStart(NAME);
    await pass(20_000);
    expect(delivered(world)).toEqual(['first']);
    expect(conv().awaitingStart).toBeNull();
    expect(deps.resume).toHaveBeenCalledExactlyOnceWith(NAME, 'operator');
  });
});

describe('a message that arrived in a session that is gone (PAN-8248)', () => {
  /** What a killed process leaves: the attempt, its claimed message, and a transcript that has it. */
  function arrived(...others: string[]): void {
    kept.createKeptConversation({ name: NAME, tmuxSession: `conv-${NAME}`, cwd: home, harness: 'claude-code', claudeSessionId: `id-${NAME}` }, 'first');
    kept.claimKeptMessages(NAME, kept.beginStartAttempt(NAME)!);
    for (const text of others) kept.keepMessageForStart(NAME, text);
    world.transcripts.set(`id-${NAME}`, ['first']);
  }

  it('is resumed once at boot', async () => {
    arrived();
    const { driver, deps } = await drive({ resume: vi.fn(async () => { expect(conv().awaitingStart).toBeNull(); }) });
    driver.start();
    await pass(10 * 60_000);
    expect(deps.resume).toHaveBeenCalledExactlyOnceWith(NAME, 'system');
    expect(delivered(world)).toEqual(['first']);
    expect(world.launches).toEqual([]);
    expect(rows()).toEqual([['first', 'delivered', 'start']]);
  });

  it.each([
    ['when a message is left, because its delivery resumes', () => arrived('second'), {}],
    ['when the session is alive', () => { arrived(); world.live.set(NAME, `id-${NAME}`); }, {}],
    ['while Overdeck shuts down', arrived, { isDraining: () => true }],
  ])('is not resumed %s', async (_case, seed, overrides) => {
    seed();
    const { driver, deps } = await drive(overrides);
    driver.start();
    await pass(10 * 60_000);
    expect(conv().awaitingStart).toBeNull();
    expect(deps.resume).not.toHaveBeenCalled();
    expect(vi.mocked(deps.deliverNext).mock.calls).toEqual(rows().length > 1 ? [[NAME]] : []);
  });

  it.each([
    ['the launch then fails', 0],
    ['the settling of the failed launch is interrupted', 1],
  ])('is resumed once when %s', async (_case, interruptions) => {
    const base = await fakeDeps(world);
    let left = interruptions;
    const { deps } = await drive({
      deliver: vi.fn(async (...args: Parameters<KeptStartDriverDeps['deliver']>) => {
        await base.deliver(...args);
        world.live.delete(NAME);
        return { ok: false, path: 'tmux' as const, failure: 'session gone' };
      }),
      stopRuntime: vi.fn(async (row) => {
        if (left-- > 0) throw new Error('backend away');
        await base.stopRuntime(row);
      }),
    });
    create();
    await pass(10 * 60_000);
    expect(deps.resume).toHaveBeenCalledExactlyOnceWith(NAME, 'system');
    expect(delivered(world)).toEqual(['first']);
    expect(world.launches).toHaveLength(1);
  });
});

describe('a launch that fails', () => {
  /** A launch that fails only when `fail` is called. */
  async function failsLater() {
    const fails: (() => void)[] = [];
    const { deps } = await drive({
      startRuntime: vi.fn(() => new Promise<{ ok: false; error: string }>((resolve) => { fails.push(() => resolve({ ok: false, error: 'the pane is gone' })); })),
    });
    create();
    await pass(1_000);
    return { deps, fail: () => fails.at(-1)!() };
  }

  it('waits out the pause also when a message is added while it runs (PAN-8248)', async () => {
    const { deps, fail } = await failsLater();
    kept.keepMessageForStart(NAME, 'second');
    fail();
    await pass(4_999);
    expect(deps.startRuntime).toHaveBeenCalledTimes(1);
    await pass(1);
    expect(deps.startRuntime).toHaveBeenCalledTimes(2);
  });

  it('starts again at once when a person pressed Try again while it ran (PAN-8248)', async () => {
    const { deps, fail } = await failsLater();
    kept.wakeKeptStart(NAME, { retry: true });
    fail();
    await pass(0);
    expect(deps.startRuntime).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['Try again', () => { kept.retryStart(NAME); kept.wakeKeptStart(NAME, { retry: true }); }, 'first'],
    ['a new message', () => { kept.keepMessageForStart(NAME, 'again'); }, 'first\n\nagain'],
  ])('is tried three times, keeps its message, and starts again with %s', async (_case, again, text) => {
    world.launchError = 'the pane is gone';
    const { deps } = await drive();
    create();
    await pass(4_999);
    expect(deps.startRuntime).toHaveBeenCalledTimes(1);
    await pass(1);
    expect(deps.startRuntime).toHaveBeenCalledTimes(2);
    await pass(30_000);
    expect(deps.startRuntime).toHaveBeenCalledTimes(3);
    await pass(10 * 60_000);
    expect(deps.startRuntime).toHaveBeenCalledTimes(3);
    expect(conv()).toMatchObject({ awaitingStart: 'failed', spawnError: 'the pane is gone' });
    expect(wait()).toEqual({ state: 'failed', line: 'Claude Code did not start', action: { kind: 'retry' } });
    expect(rows()).toEqual([['first', 'pending', 'start']]);
    expect(vi.getTimerCount()).toBe(0);

    again();
    await pass(5_000);
    expect(deps.startRuntime).toHaveBeenCalledTimes(5);
    world.launchError = null;
    await pass(30_000);
    expect(delivered(world)).toEqual([text]);
  });

  it('is tried once when another try cannot help, and says why also after a restart of Overdeck', async () => {
    world.launchError = "Codex exited before readiness.\n\nError: Cannot find module '/app/dist/codex-app-server-host.js'";
    const { deps } = await drive();
    create();
    await pass(10 * 60_000);
    expect(deps.startRuntime).toHaveBeenCalledTimes(1);
    const shown = { state: 'failed', line: 'Claude Code did not start, because a part of Overdeck is missing. Install Overdeck again.', action: { kind: 'retry' } };
    expect(wait()).toEqual(shown);
    setStartWait(NAME, null); // what the memory of a new process holds
    expect(wait()).toEqual(shown);
    expect(conv().spawnError).toBe(world.launchError);
  });

  it('waits out the pause also when a message is added', async () => {
    world.launchError = 'the pane is gone';
    const { deps } = await drive();
    create();
    await pass(1_000);
    kept.keepMessageForStart(NAME, 'second');
    await pass(3_999);
    expect(deps.startRuntime).toHaveBeenCalledTimes(1);
    world.launchError = null;
    await pass(1);
    expect(delivered(world)).toEqual(['first\n\nsecond']);
  });

  it('gives Claude Code a new session id for every new launch', async () => {
    const base = await fakeDeps(world);
    let refused = 2;
    await drive({
      deliver: vi.fn(async (...args: Parameters<KeptStartDriverDeps['deliver']>) =>
        (refused-- > 0 ? { ok: false, path: 'tmux' as const, failure: 'refused: agent_blocked' } : base.deliver(...args))),
    });
    create();
    await pass(2 * 60_000);
    expect(new Set(world.launches).size).toBe(3);
    expect(delivered(world)).toEqual(['first']);
    expect(conv().claudeSessionId).toBe(world.launches[2]);
  });

  it('does not count a launch that failed because Overdeck shuts down, and starts nothing then', async () => {
    let draining = false;
    const { deps } = await drive({
      isDraining: () => draining,
      startRuntime: vi.fn(async () => { draining = true; return { ok: false as const, error: 'shutting down' }; }),
    });
    create();
    await pass(5 * 60_000);
    expect(deps.startRuntime).toHaveBeenCalledTimes(1);
    expect(conv().awaitingStart).toBe('waiting');
  });

  it('settles the attempt later when an error interrupts the settling', async () => {
    let broken = 1;
    const base = await fakeDeps(world);
    world.launchError = 'no pane';
    const { deps } = await drive({
      stopRuntime: vi.fn(async (row) => {
        if (broken-- > 0) throw new Error('backend away');
        await base.stopRuntime(row);
      }),
    });
    create();
    await pass(0);
    world.launchError = null;
    await pass(40_000);
    expect(delivered(world)).toEqual(['first']);
    expect(deps.startRuntime).toHaveBeenCalledTimes(2);
  });
});

describe('a claimed message whose fate is not clear', () => {
  it('is not sent again and offers Try again', async () => {
    const { deps } = await drive({
      deliver: vi.fn(async () => ({ ok: false, path: 'tmux' as const, failure: 'timeout' })),
      readEvidence: async () => 'unknown',
    });
    create();
    await pass(10 * 60_000);
    expect(deps.deliver).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual([['first', 'pending', 'start']]);
    const expected = { state: 'failed', line: 'Overdeck could not check whether your message arrived', action: { kind: 'retry' } };
    expect(wait()).toEqual(expected);
    // Also after a restart, when only the row is left.
    setStartWait(NAME, null);
    expect(wait()).toEqual(expected);
  });

  it('counts as sent when the text shows up in the transcript', async () => {
    const base = await fakeDeps(world);
    const { deps } = await drive({
      deliver: vi.fn(async (...args: Parameters<KeptStartDriverDeps['deliver']>) => {
        setTimeout(() => void base.deliver(...args), 3_000);
        return { ok: false, path: 'tmux' as const, failure: 'timeout' };
      }),
    });
    create();
    await pass(10 * 60_000);
    expect(delivered(world)).toEqual(['first']);
    expect(deps.stopRuntime).not.toHaveBeenCalled();
    expect(world.launches).toHaveLength(1);
    expect(conv().awaitingStart).toBeNull();
  });
});

describe('the question about the account (PAN-8316)', () => {
  const ACCOUNT_WAIT = { state: 'needs-you', line: 'Which account do you have?', action: { kind: 'account' } };
  const CHATGPT = { harness: 'codex', model: 'gpt-6.1-terra', effort: null } as const;
  // A turn that answers the question plans the next one; `pass(10)` covers both.
  const ask = () => create('first', NAME, true);
  const nothingHappened = (deps: KeptStartDriverDeps) => {
    expect(deps.readiness.installer.start).not.toHaveBeenCalled();
    expect(deps.readiness.signInGap).not.toHaveBeenCalled();
    expect(world.launches).toEqual([]);
  };

  it('asks before anything is installed', async () => {
    world.ready.agent = false;
    const { deps } = await drive();
    ask();
    await pass(60_000);
    expect(wait()).toEqual(ACCOUNT_WAIT);
    expect(rows()).toEqual([['first', 'pending', 'start']]);
    nothingHappened(deps);
  });

  it('asks also when the accounts cannot be read, or the answer takes too long', async () => {
    const startAccount = vi.fn<KeptStartDriverDeps['startAccount']>().mockRejectedValueOnce(new Error('no config')).mockReturnValue(new Promise(() => {}));
    const { deps } = await drive({ startAccount });
    ask();
    await pass(10);
    expect(wait()).toEqual(ACCOUNT_WAIT);
    setStartWait(NAME, null);
    await pass(15_000);
    expect(wait()).toEqual(ACCOUNT_WAIT);
    nothingHappened(deps);
  });

  it('goes on after a sign-in elsewhere, with the program of that account', async () => {
    const startAccount = vi.fn<KeptStartDriverDeps['startAccount']>(async () => ({ kind: 'ask' }));
    const { deps } = await drive({ startAccount });
    ask();
    await pass(10 * 60_000);
    const asked = startAccount.mock.calls.length;
    await pass(5 * 60_000);
    expect(startAccount.mock.calls.length - asked).toBeLessThanOrEqual(11);

    startAccount.mockResolvedValue({ kind: 'go', program: CHATGPT });
    await pass(30_010);
    expect(delivered(world)).toEqual(['first']);
    expect(conv()).toMatchObject({ harness: 'codex', model: CHATGPT.model, awaitingStart: null });
    expect(vi.mocked(deps.readiness.signInGap).mock.calls.every(([harness]) => harness === 'codex')).toBe(true);
  });

  it('goes on at once with the program of the row when its account is signed in', async () => {
    await drive({ startAccount: async () => ({ kind: 'go', program: null }) });
    ask();
    await pass(10);
    expect(delivered(world)).toEqual(['first']);
    expect(conv()).toMatchObject({ harness: 'claude-code', model: 'claude-opus-5-6', awaitingStart: null });
  });

  it('a restart keeps the question, and launches nothing', async () => {
    await drive();
    ask();
    await pass(10);
    for (const value of ['ask-account', 'change-account']) {
      if (value === 'change-account') kept.changeStartAccount(NAME, null);
      for (const { driver, unsubscribe } of drivers.splice(0)) { unsubscribe(); driver.stop(); }
      setStartWait(NAME, null);
      const { driver, deps } = await drive();
      driver.start();
      await pass(60_000);
      expect(conv().awaitingStart).toBe(value);
      expect(wait()).toEqual(ACCOUNT_WAIT);
      nothingHappened(deps);
    }
  });

  it('is there again after a stop and a resume', async () => {
    const { deps } = await drive();
    ask();
    await pass(10);
    markConversationEnded(NAME);
    await pass(5_000);
    expect(wait()).toBeNull();
    kept.retryStart(NAME);
    kept.wakeKeptStart(NAME, { retry: true });
    await pass(10);
    expect(wait()).toEqual(ACCOUNT_WAIT);
    nothingHappened(deps);
  });

  it('another account gets all its tries, whatever the first one used up', async () => {
    world.launchError = 'the pane is gone';
    const { deps } = await drive({ startAccount: async () => ({ kind: 'go', program: null }) });
    ask();
    await pass(6_000);
    expect(deps.startRuntime).toHaveBeenCalledTimes(2);
    kept.changeStartAccount(NAME, CHATGPT);
    kept.wakeKeptStart(NAME, { retry: true, otherProgram: true });
    await pass(6_000);
    expect(deps.startRuntime).toHaveBeenCalledTimes(4);
    expect(conv().awaitingStart).toBe('waiting');
    await pass(30_000);
    expect(deps.startRuntime).toHaveBeenCalledTimes(5);
    expect(conv().awaitingStart).toBe('failed');
  });

  it('only a person ends the question of a person, also when an account is signed in', async () => {
    world.ready.signedIn = false;
    const { deps } = await drive({ startAccount: async () => ({ kind: 'go', program: null }) });
    ask();
    await pass(10);
    expect(wait()).toMatchObject({ action: { kind: 'sign-in' } });
    kept.changeStartAccount(NAME, null);
    world.ready.signedIn = true;
    kept.wakeKeptStart(NAME);
    await pass(60_000);
    expect(wait()).toEqual(ACCOUNT_WAIT);
    expect(world.launches).toEqual([]);

    kept.changeStartAccount(NAME, CHATGPT);
    kept.wakeKeptStart(NAME, { retry: true });
    await pass(10);
    expect(delivered(world)).toEqual(['first']);
    expect(deps.deliver).toHaveBeenCalledTimes(1);
  });

  it('a choice while the accounts are read wins over their answer', async () => {
    let answer!: (value: Awaited<ReturnType<KeptStartDriverDeps['startAccount']>>) => void;
    world.ready.signedIn = false;
    await drive({ startAccount: () => new Promise((resolve) => { answer = resolve; }) });
    ask();
    await pass(10);
    kept.changeStartAccount(NAME, CHATGPT);
    answer({ kind: 'go', program: { harness: 'antigravity', model: 'gemini-4-carbon', effort: null } });
    await pass(10);
    expect(conv()).toMatchObject({ harness: 'codex', awaitingStart: 'waiting' });
    expect(wait()).toMatchObject({ action: { kind: 'sign-in', terminal: 'codex' } });
  });

  it('a change during a check starts only after a new check', async () => {
    const checks: string[] = [];
    let end!: () => void;
    const base = await fakeDeps(world);
    const shown: (string | undefined)[] = [];
    await drive({ notify: () => shown.push(wait()?.line), readiness: { ...base.readiness, signInGap: vi.fn(async (harness) => {
      checks.push(harness);
      if (harness === 'claude-code') await new Promise<void>((resolve) => { end = resolve; });
      return harness === 'claude-code' ? { kind: 'sign-in' as const } : null;
    }) } });
    create();
    await pass(10);
    kept.changeStartAccount(NAME, CHATGPT);
    kept.wakeKeptStart(NAME, { retry: true });
    expect(world.launches).toEqual([]);

    end();
    await pass(10);
    expect(shown).toEqual(['Starting Codex', undefined]);
    expect(checks).toEqual(['claude-code', 'codex']);
    expect(delivered(world)).toEqual(['first']);
    expect(world.launches).toHaveLength(1);
  });

  it('a conversation from the full view is never asked', async () => {
    const { deps } = await drive();
    create();
    await pass(10);
    expect(deps.startAccount).not.toHaveBeenCalled();
    expect(delivered(world)).toEqual(['first']);
  });
});
