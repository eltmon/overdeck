/** PAN-2652 W6 + PAN-6558: a live conversation stream follows the conversation's current Claude session. */
import { Effect, Fiber, Stream } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

const listeners = vi.hoisted(() => ({ live: 0 }));

vi.mock('../../../../lib/overdeck/conversation-session-events.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/overdeck/conversation-session-events.js')>();
  return {
    ...actual,
    onConversationSessionChanged: (name: string, listener: (sessionId: string) => void) => {
      listeners.live++;
      const off = actual.onConversationSessionChanged(name, listener);
      return () => {
        listeners.live--;
        off();
      };
    },
  };
});

const { notifyConversationSessionChanged } = await import('../../../../lib/overdeck/conversation-session-events.js');
const { followConversationSession } = await import('../conversation-session-follow.js');

type Transcript = { sessionFile: string; model: string | null };
const transcript = (sessionFile: string): Transcript => ({ sessionFile, model: null });
/** A resolver that returns a new file on every call, so each notice is a real switch. */
function rotatingResolve(prefix: string) {
  let n = 0;
  return async () => transcript(`/${prefix}-${n++}.jsonl`);
}
/** Notice-driven cases keep the re-resolve timer out of the way. */
const NO_TICK = 3_600_000;

describe('followConversationSession (PAN-2652 W6)', () => {
  it('ac1: a session change re-opens with switched=true and interrupts the previous inner stream', async () => {
    const opened: boolean[] = [];
    const ended: boolean[] = [];
    const seen: string[] = [];
    const open = (_t: Transcript | null, switched: boolean) => {
      opened.push(switched);
      return Stream.concat(Stream.make(switched ? 'switched' : 'initial'), Stream.never).pipe(
        Stream.ensuring(Effect.sync(() => { ended.push(switched); })),
      );
    };
    const fiber = Effect.runFork(
      followConversationSession('conv-follow', rotatingResolve('follow'), open, NO_TICK).pipe(
        Stream.tap((event) => Effect.sync(() => { seen.push(event); })),
        Stream.runDrain,
      ),
    );
    await vi.waitFor(() => expect(seen).toEqual(['initial']));

    notifyConversationSessionChanged('conv-follow', 'b');
    await vi.waitFor(() => expect(seen).toEqual(['initial', 'switched']));
    expect(opened).toEqual([false, true]);
    expect(ended).toEqual([false]);

    notifyConversationSessionChanged('conv-follow', 'c');
    await vi.waitFor(() => expect(opened).toEqual([false, true, true]));
    await vi.waitFor(() => expect(ended).toEqual([false, true]));
    await Effect.runPromise(Fiber.interrupt(fiber));
  });

  it('ac2: interrupting the stream removes its session-changed listener', async () => {
    const before = listeners.live;
    let opened = false;
    const fiber = Effect.runFork(
      followConversationSession('conv-follow-2', rotatingResolve('follow-2'), () => {
        opened = true;
        return Stream.never;
      }, NO_TICK).pipe(Stream.runDrain),
    );
    await vi.waitFor(() => expect(opened).toBe(true));
    expect(listeners.live).toBe(before + 1);
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(listeners.live).toBe(before);
  });

  it('ignores session changes for another conversation', async () => {
    const opened: boolean[] = [];
    const fiber = Effect.runFork(
      followConversationSession('conv-follow-3', rotatingResolve('follow-3'), (_t, switched) => {
        opened.push(switched);
        return Stream.make('initial');
      }, NO_TICK).pipe(Stream.runDrain),
    );
    await vi.waitFor(() => expect(opened).toEqual([false]));
    notifyConversationSessionChanged('conv-other', 'b');
    notifyConversationSessionChanged('conv-follow-3', 'c');
    await vi.waitFor(() => expect(opened).toEqual([false, true]));
    await Effect.runPromise(Fiber.interrupt(fiber));
  });

  it('does not re-open on a notice whose resolved file is unchanged (PAN-6558)', async () => {
    const opened: string[] = [];
    let resolves = 0;
    const fiber = Effect.runFork(
      followConversationSession('conv-follow-4', async () => { resolves += 1; return transcript('/same.jsonl'); }, (t) => {
        opened.push(t?.sessionFile ?? 'null');
        return Stream.never;
      }, NO_TICK).pipe(Stream.runDrain),
    );
    await vi.waitFor(() => expect(opened).toEqual(['/same.jsonl']));
    notifyConversationSessionChanged('conv-follow-4', 'b');
    await vi.waitFor(() => expect(resolves).toBe(2));
    expect(opened).toEqual(['/same.jsonl']);
    await Effect.runPromise(Fiber.interrupt(fiber));
  });
});

describe('followConversationSession re-resolve timer (PAN-6558)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // Fake only the interval: the Effect runtime keeps its real scheduler.
  const useIntervalFakeTimers = () => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

  it('ac1: switches to a new file with switched=true after 5 s without a session-change notice', async () => {
    useIntervalFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    let file = '/a.jsonl';
    const opened: Array<[string, boolean]> = [];
    const ended: string[] = [];
    const fiber = Effect.runFork(
      followConversationSession('conv-tick-1', async () => transcript(file), (t, switched) => {
        const path = t?.sessionFile ?? 'null';
        opened.push([path, switched]);
        return Stream.never.pipe(Stream.ensuring(Effect.sync(() => { ended.push(path); })));
      }).pipe(Stream.runDrain),
    );
    await vi.waitFor(() => expect(opened).toEqual([['/a.jsonl', false]]));

    file = '/b.jsonl';
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(opened).toEqual([['/a.jsonl', false], ['/b.jsonl', true]]));
    await vi.waitFor(() => expect(ended).toEqual(['/a.jsonl']));
    expect(console.log).toHaveBeenCalledWith(
      '[conv-stream] conv-tick-1: transcript re-resolved to /b.jsonl without a session-change notice',
    );
    await Effect.runPromise(Fiber.interrupt(fiber));
  });

  it('ac2: an unchanged or null resolve on a tick keeps the current inner stream', async () => {
    useIntervalFakeTimers();
    let next: Transcript | null = transcript('/same.jsonl');
    let resolves = 0;
    const opened: string[] = [];
    const ended: string[] = [];
    const fiber = Effect.runFork(
      followConversationSession('conv-tick-2', async () => { resolves += 1; return next; }, (t) => {
        const path = t?.sessionFile ?? 'null';
        opened.push(path);
        return Stream.never.pipe(Stream.ensuring(Effect.sync(() => { ended.push(path); })));
      }).pipe(Stream.runDrain),
    );
    await vi.waitFor(() => expect(opened).toEqual(['/same.jsonl']));

    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(resolves).toBe(2));
    next = null;
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(resolves).toBe(3));

    expect(opened).toEqual(['/same.jsonl']);
    expect(ended).toEqual([]);
    await Effect.runPromise(Fiber.interrupt(fiber));
  });

  it('ac3: interrupting the stream clears the re-resolve interval', async () => {
    useIntervalFakeTimers();
    const before = vi.getTimerCount();
    let opened = false;
    const fiber = Effect.runFork(
      followConversationSession('conv-tick-3', async () => transcript('/c.jsonl'), () => {
        opened = true;
        return Stream.never;
      }).pipe(Stream.runDrain),
    );
    await vi.waitFor(() => expect(opened).toBe(true));
    expect(vi.getTimerCount()).toBe(before + 1);
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(vi.getTimerCount()).toBe(before);
  });
});
