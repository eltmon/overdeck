import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../agents/delivery.js', () => ({ deliverAgentMessage: vi.fn() }));
vi.mock('../../agents/liveness.js', () => ({ idleAgeMs: vi.fn() }));

import { _resetClosedIssueStopForTests, forgetStopNotice, issueClosedNow, stopAnswer, type ClosedIssueStopDeps } from '../closed-issue-stop.js';

const MINUTE = 60_000;
let now: number;
const deps = (overrides: Partial<ClosedIssueStopDeps> = {}) => ({
  maybeClosed: vi.fn(async () => true), liveState: vi.fn(async (): Promise<'open' | 'closed'> => 'closed'), idleMs: vi.fn((): number | null => 60 * MINUTE),
  tell: vi.fn(async (_session: string, _message: string) => undefined), announce: vi.fn(async (_id: string, _message: string, _issue: string) => 'appended'), now: () => now, ...overrides,
});
const down = () => vi.fn(async (): Promise<'open' | 'closed'> => { throw new Error('HTTP 502\nmore'); });

beforeEach(() => { _resetClosedIssueStopForTests(); now = Date.parse('2026-12-24T12:00:00Z'); });

describe('issueClosedNow (PAN-7311)', () => {
  it('believes a closed ticket', async () => {
    await expect(issueClosedNow('PAN-1', deps())).resolves.toBe(true);
  });

  it('does not ask the tracker about an issue that nothing calls closed', async () => {
    const d = deps({ maybeClosed: vi.fn(async () => false) });
    await expect(issueClosedNow('PAN-1', d)).resolves.toBe(false);
    expect(d.liveState).not.toHaveBeenCalled();
  });

  it('an old local state does not close an open ticket, and the tracker is asked again after five minutes', async () => {
    const liveState = vi.fn(async (): Promise<'open' | 'closed'> => 'open');
    const d = deps({ liveState });
    await expect(issueClosedNow('PAN-1', d)).resolves.toBe(false);
    now += 4 * MINUTE;
    await issueClosedNow('PAN-1', d);
    expect(liveState).toHaveBeenCalledTimes(1);
    now += MINUTE;
    liveState.mockResolvedValue('closed');
    await expect(issueClosedNow('PAN-1', d)).resolves.toBe(true);
    expect(d.announce).not.toHaveBeenCalled();
  });

  it('no answer stops nothing, and is said after an hour', async () => {
    const d = deps({ liveState: down() });
    for (let minute = 0; minute < 60; minute += 1, now += MINUTE) await expect(issueClosedNow('PAN-1', d)).resolves.toBe(false);
    expect(d.announce).not.toHaveBeenCalled();
    await expect(issueClosedNow('PAN-1', d)).resolves.toBe(false);
    expect(d.announce).toHaveBeenCalledWith(expect.stringMatching(/^closed-issue-doubt:PAN-1:\d+$/), expect.stringMatching(/PAN-1 is closed, so its agents and containers keep running.*HTTP 502$/), 'PAN-1');
  });

  it('says it once per outage, and again in the next one', async () => {
    const d = deps({ liveState: down() });
    const outage = async () => { for (let minute = 0; minute < 70; minute += 5, now += 5 * MINUTE) await issueClosedNow('PAN-1', d); };
    await outage();
    expect(d.announce).toHaveBeenCalledTimes(1);
    await issueClosedNow('PAN-1', deps());
    await outage();
    expect(d.announce).toHaveBeenCalledTimes(2);
    expect(d.announce.mock.calls[0]![0]).not.toBe(d.announce.mock.calls[1]![0]);
  });

  it('tries again when the entry could not be written', async () => {
    const d = deps({ liveState: down(), announce: vi.fn(async () => 'failed') });
    await issueClosedNow('PAN-1', d);
    now += 60 * MINUTE;
    await issueClosedNow('PAN-1', d);
    d.announce.mockResolvedValue('appended');
    for (let pass = 0; pass < 3; pass += 1, now += MINUTE) await issueClosedNow('PAN-1', d);
    expect(d.announce).toHaveBeenCalledTimes(2);
  });

  it('does not count an hour across a time in which nothing called the issue closed', async () => {
    const d = deps({ liveState: down() });
    await issueClosedNow('PAN-1', d);
    await issueClosedNow('PAN-1', deps({ maybeClosed: vi.fn(async () => false) }));
    now += 61 * MINUTE;
    await issueClosedNow('PAN-1', d);
    expect(d.announce).not.toHaveBeenCalled();
  });

  it('counts the hour again after an answer', async () => {
    const d = deps({ liveState: down() });
    await issueClosedNow('PAN-1', d);
    now += 59 * MINUTE;
    await issueClosedNow('PAN-1', deps());
    now += 2 * MINUTE;
    await issueClosedNow('PAN-1', d);
    expect(d.announce).not.toHaveBeenCalled();
  });
});

describe('a tracker that does not answer (PAN-7396)', () => {
  it('is asked ever more rarely, for all issues together, and the feed still says so after an hour', async () => {
    const liveState = vi.fn(async (): Promise<'open' | 'closed'> => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); });
    const d = deps({ liveState });
    for (let minute = 0; minute <= 60; minute += 1, now += MINUTE) {
      for (const issue of ['PAN-1', 'PAN-2', 'PAN-3']) await expect(issueClosedNow(issue, d)).resolves.toBe(false);
    }
    expect(liveState.mock.calls.length).toBeGreaterThan(3);
    expect(liveState.mock.calls.length).toBeLessThanOrEqual(10);
    expect(d.announce).toHaveBeenCalledTimes(3);

    now += 20 * MINUTE;
    liveState.mockResolvedValue('closed');
    await expect(issueClosedNow('PAN-1', d)).resolves.toBe(true);
    await expect(issueClosedNow('PAN-2', d)).resolves.toBe(true);
  });
});

describe('stopAnswer (PAN-7311)', () => {
  it.each([[60 * MINUTE], [10 * MINUTE], [null]])('stops an agent without recent work at once (%s)', async (idle) => {
    const d = deps({ idleMs: vi.fn(() => idle) });
    await expect(stopAnswer('agent-pan-1', 'PAN-1', d)).resolves.toBe('stop');
    expect(d.tell).not.toHaveBeenCalled();
  });

  it('tells an agent that just worked and the Flywheel once, and stops it two minutes later', async () => {
    const d = deps({ idleMs: vi.fn(() => 9 * MINUTE) });
    await expect(stopAnswer('agent-pan-1', 'PAN-1', d)).resolves.toBe('later');
    now += MINUTE;
    await expect(stopAnswer('agent-pan-1', 'PAN-1', d)).resolves.toBe('later');
    expect(d.tell.mock.calls.map(([session]) => session)).toEqual(['agent-pan-1', 'conv-flywheel']);
    expect(d.tell.mock.calls[0]![1]).toContain('Commit and push what you need now');
    now += MINUTE;
    await expect(stopAnswer('agent-pan-1', 'PAN-1', d)).resolves.toBe('stop');
  });

  it('sends the line of a worker without an agent record to its pane', async () => {
    const tellWorker = vi.fn(async (_message: string) => undefined);
    const d = deps({ idleMs: vi.fn(() => 0), tellWorker });
    await expect(stopAnswer('pan-1-a', 'PAN-1', d)).resolves.toBe('later');
    expect(tellWorker.mock.calls[0]![0]).toContain('Commit and push what you need now');
    expect(d.tell.mock.calls.map(([session, message]) => [session, message.includes('It was told')])).toEqual([['conv-flywheel', true]]);
  });

  it('keeps the rest of the notice for one that became idle, and the answer "stop" until it is stopped', async () => {
    await stopAnswer('pan-1-a', 'PAN-1', deps({ idleMs: vi.fn(() => 0) }));
    now += MINUTE;
    await expect(stopAnswer('pan-1-a', 'PAN-1', deps({ idleMs: vi.fn(() => null) }))).resolves.toBe('later');
    const d = deps({ idleMs: vi.fn(() => 0) });
    await stopAnswer('pan-1-b', 'PAN-1', d);
    now += MINUTE;
    await expect(Promise.all(['pan-1-a', 'pan-1-b'].map((id) => stopAnswer(id, 'PAN-1', d)))).resolves.toEqual(['stop', 'later']);
    now += MINUTE;
    await expect(Promise.all(['pan-1-a', 'pan-1-b'].map((id) => stopAnswer(id, 'PAN-1', d)))).resolves.toEqual(['stop', 'stop']);
    forgetStopNotice('pan-1-a');
    await expect(stopAnswer('pan-1-a', 'PAN-1', d)).resolves.toBe('later');
  });

  it('stops a session that cannot be reached after the same time', async () => {
    const d = deps({ idleMs: vi.fn(() => 0), tell: vi.fn(async () => { throw new Error('no pane'); }) });
    await expect(stopAnswer('agent-pan-1', 'PAN-1', d)).resolves.toBe('later');
    expect(d.tell.mock.calls.at(-1)?.[1 as never]).toContain('It could not be told');
    now += 2 * MINUTE;
    await expect(stopAnswer('agent-pan-1', 'PAN-1', d)).resolves.toBe('stop');
  });

  it('tells again when the issue was reopened and closed again within minutes', async () => {
    const d = deps({ idleMs: vi.fn(() => 0) });
    await stopAnswer('agent-pan-1', 'PAN-1', d);
    await issueClosedNow('PAN-1', deps({ liveState: vi.fn(async (): Promise<'open' | 'closed'> => 'open') }));
    now += 5 * MINUTE;
    await expect(stopAnswer('agent-pan-1', 'PAN-1', d)).resolves.toBe('later');
    expect(d.tell).toHaveBeenCalledTimes(4);
  });

  it('does not count a notice from an earlier close', async () => {
    const d = deps({ idleMs: vi.fn(() => 0) });
    await stopAnswer('agent-pan-1', 'PAN-1', d);
    now += 60 * MINUTE;
    await expect(stopAnswer('agent-pan-1', 'PAN-1', d)).resolves.toBe('later');
    expect(d.tell).toHaveBeenCalledTimes(4);
  });

  it('never stops a conversation', async () => {
    await expect(stopAnswer('conv-20261224-41cb', 'PAN-1', deps())).resolves.toBe('never');
  });
});
