/** PAN-7501: which piece of work a GitHub request belongs to. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const records = vi.hoisted(() => [] as Array<{ kind: string; subject: string; requests: number }>);
vi.mock('../event-record.js', () => ({ recordGitHubEvent: async (record: { kind: string; subject: string; requests: number }) => { records.push(record); } }));

const { Effect } = await import('effect');
const { gitHubNetworkCall } = await import('../github-door.js');
const { currentGitHubEvent, GITHUB_EVENT_CEILINGS, outsideGitHubEvent, withGitHubEvent } = await import('../event.js');
const { addToWireTally, startWireCount } = await import('../../network/wire-count.js');
const { resetNetworkForTests } = await import('../../network/network-call.js') as { resetNetworkForTests?: () => void };

/** One call through the door that sends this many requests. */
const send = (requests = 1) => gitHubNetworkCall({ caller: 'review', write: false }, async () => {
  addToWireTally({ requests, connections: 0, estimated: false });
  return currentGitHubEvent()?.subject ?? null;
});
let stop: () => void;

beforeEach(() => {
  resetNetworkForTests?.();
  records.length = 0;
  stop = startWireCount('api.github.com', () => {});
});
afterEach(() => { stop(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('withGitHubEvent (PAN-7501)', () => {
  it('counts what is sent inside, and leaves one line when it ends', async () => {
    await withGitHubEvent('review', 'PAN-1', async () => { await send(); await send(3); });
    expect(records).toEqual([expect.objectContaining({ kind: 'review', subject: 'PAN-1', requests: 4, ceiling: GITHUB_EVENT_CEILINGS.review, from: 'other' })]);
  });

  it('leaves no line when nothing was sent, and gives the result or the error of its function', async () => {
    expect(await withGitHubEvent('review', 'PAN-1', () => 7)).toBe(7);
    await expect(withGitHubEvent('review', 'PAN-1', async () => { throw new Error('no'); })).rejects.toThrow('no');
    expect(records).toEqual([]);
  });

  it('counts a call that failed, and writes the line also when the work failed', async () => {
    await expect(withGitHubEvent('merge', 'PAN-1', () => gitHubNetworkCall({ caller: 'merge', write: true }, async () => {
      addToWireTally({ requests: 1, connections: 0, estimated: false });
      throw new Error('HTTP 500');
    }))).rejects.toThrow('HTTP 500');
    expect(records).toEqual([expect.objectContaining({ kind: 'merge', requests: 1 })]);
  });

  it('gives a request to the outer event', async () => {
    await withGitHubEvent('merge', 'PAN-1', async () => {
      await send();
      expect(await withGitHubEvent('review', 'PAN-2', () => send())).toBe('PAN-1');
    });
    expect(records).toEqual([expect.objectContaining({ kind: 'merge', subject: 'PAN-1', requests: 2 })]);
  });

  it('keeps the step after a merge apart from the merge around it (PAN-7520)', async () => {
    await withGitHubEvent('merge', 'PAN-1', async () => {
      await send();
      expect(await withGitHubEvent('after-merge', 'PAN-1', async () => { await send(2); return currentGitHubEvent()?.kind; })).toBe('after-merge');
      expect(currentGitHubEvent()?.kind).toBe('merge');
      await send();
    });
    expect(records.map(({ kind, requests }) => [kind, requests])).toEqual([['after-merge', 2], ['merge', 2]]);
  });

  it('lets work that nobody waited for go on as its own event when the outer one ended (PAN-7520)', async () => {
    let goOn = (): void => undefined;
    const ended = new Promise<void>((resolve) => { goOn = resolve; });
    let advisory: Promise<string | null> | undefined;
    await withGitHubEvent('after-merge', 'PAN-1', async () => {
      advisory = withGitHubEvent('advisory', 'PAN-2', async () => { await send(); await ended; return send(3); });
      await send();
    });
    goOn();
    expect(await advisory).toBe('PAN-2');
    expect(records.map(({ kind, requests }) => [kind, requests])).toEqual([['after-merge', 2], ['advisory', 3]]);
  });

  it('starts the next merge outside the one that ended (PAN-7520)', async () => {
    await withGitHubEvent('merge', 'PAN-1', async () => {
      await outsideGitHubEvent(async () => {
        expect(currentGitHubEvent()).toBeNull();
        expect(await withGitHubEvent('merge', 'PAN-2', () => send())).toBe('PAN-2');
      });
      expect(currentGitHubEvent()?.subject).toBe('PAN-1');
    });
    expect(records.map(({ subject }) => subject)).toEqual(['PAN-2']);
  });

  it('gives a timer that fires after the end no event', async () => {
    let late: Promise<string | null> | undefined;
    await withGitHubEvent('close-out', 'PAN-1', async () => {
      await send();
      setTimeout(() => { late = send(); }, 5);
    });
    await vi.waitFor(() => expect(late).toBeDefined()); // wall-clock-ok: a timer of 5 ms, and the wait is for its call
    expect(await late).toBeNull();
    expect(records).toEqual([expect.objectContaining({ requests: 1 })]);
  });

  it('keeps 20 events apart that run at once through Effect.runPromise and yield', async () => {
    const ids = Array.from({ length: 20 }, (_, index) => `PAN-${index}`);
    const work = Effect.gen(function* () {
      yield* Effect.yieldNow;
      const child = yield* Effect.forkChild(Effect.promise(() => send()));
      yield* Effect.sleep(1);
      const own = yield* Effect.promise(() => send());
      yield* Effect.yieldNow;
      return [own, yield* Effect.promise(() => send())];
    });
    const seen = await Promise.all(ids.map((id) => withGitHubEvent('review', id, () => Effect.runPromise(work))));
    expect(seen).toEqual(ids.map((id) => [id, id]));
    expect(Object.fromEntries(records.map(({ subject, requests }) => [subject, requests]))).toEqual(Object.fromEntries(ids.map((id) => [id, 3])));
  });

  it('counts at least one for a call in a process that does not watch its requests', async () => {
    stop();
    await withGitHubEvent('close-out', 'PAN-1', async () => {
      await gitHubNetworkCall({ caller: 'cli', write: false }, async () => 1);
      // A gh process says how many it sent.
      await send(3);
    });
    expect(records).toEqual([expect.objectContaining({ requests: 4 })]);
  });

  it('names an event above its ceiling once, and sends all of it', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const ceiling = GITHUB_EVENT_CEILINGS['test-result'];
    await withGitHubEvent('test-result', 'PAN-1', async () => { for (let i = 0; i < ceiling + 3; i += 1) await send(); });
    expect(log.mock.calls).toEqual([[`[github-budget] test-result PAN-1 sent ${ceiling + 1} requests, and its ceiling is ${ceiling}`]]);
    expect(records).toEqual([expect.objectContaining({ requests: ceiling + 3 })]);
  });
});
