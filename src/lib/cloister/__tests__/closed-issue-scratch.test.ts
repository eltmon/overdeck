import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NetworkPausedError } from '../../network/network-call.js';
import { closedIssueSessions, closeQuestions, type ClosedIssueScratchDeps, type KnownClose } from '../closed-issue-scratch.js';

const NOW = new Date('2026-11-04T00:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;

const closedAgo = (hours: number) => ({ state: 'closed' as const, closedAt: new Date(NOW.getTime() - hours * HOUR_MS).toISOString() });

function deps(overrides: Partial<ClosedIssueScratchDeps> = {}) {
  return {
    agentIssues: vi.fn(async () => new Map([['agent-pan-1', 'PAN-1']])),
    issueStates: vi.fn(async (ids: readonly string[]) => new Map(ids.map((id) => [id, 'closed' as const]))),
    readIssue: vi.fn(async (_issueId: string) => closedAgo(1)),
    listAgentFolders: vi.fn(async () => ['agent-pan-1']),
    readSessionsIndex: vi.fn(async (_agentId: string): Promise<string | null> => '{"sessionId":"one"}\n'),
    now: () => Date.now(),
    log: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => { vi.useRealTimers(); });

describe('closeQuestions', () => {
  const later = (hours: number) => vi.setSystemTime(new Date(NOW.getTime() + hours * HOUR_MS));

  it('asks once about a young close, and again only when the day is over', async () => {
    const memory = new Map<string, KnownClose>();
    const d = deps();
    const ask = () => closeQuestions(d, memory).isClosedForADay('PAN-1');

    expect(await ask()).toBe(false);
    later(22.9);
    expect(await ask()).toBe(false);
    expect(d.readIssue).toHaveBeenCalledTimes(1);

    later(23.1);
    expect(await ask()).toBe(true);
    expect(d.readIssue).toHaveBeenCalledTimes(2);

    // The answer counts for 10 minutes, then it is asked again.
    later(23.2);
    expect(await ask()).toBe(true);
    expect(d.readIssue).toHaveBeenCalledTimes(2);
    later(23.3);
    d.readIssue.mockResolvedValue({ state: 'open', closedAt: null } as never);
    expect(await ask()).toBe(false);
    expect(d.readIssue).toHaveBeenCalledTimes(3);
  });

  it('asks again after a day when the issue is open, has no date, or the answer was unclear', async () => {
    const memory = new Map<string, KnownClose>();
    const readIssue = vi.fn(async (issueId: string) => {
      if (issueId === 'PAN-3') throw new Error('No configured project resolves PAN-3');
      return { state: issueId === 'PAN-1' ? 'open' as const : 'closed' as const, closedAt: null };
    });
    const askAll = async () => {
      const questions = closeQuestions(deps({ readIssue }), memory);
      return [await questions.isClosedForADay('PAN-1'), await questions.isClosedForADay('PAN-2'), await questions.isClosedForADay('PAN-3')];
    };

    expect(await askAll()).toEqual([false, false, false]);
    later(23);
    await askAll();
    expect(readIssue).toHaveBeenCalledTimes(3);
    later(24.1);
    await askAll();
    expect(readIssue).toHaveBeenCalledTimes(6);
  });

  it('asks at most 50 times per pass, and stops at the first missing answer', async () => {
    const d = deps({ readIssue: vi.fn(async () => closedAgo(30)) });
    const memory = new Map<string, KnownClose>();
    const pass = async () => {
      const questions = closeQuestions(d, memory);
      const due: string[] = [];
      for (let i = 1; i <= 60; i++) if (await questions.isClosedForADay(`PAN-${i}`)) due.push(`PAN-${i}`);
      return due;
    };

    expect(await pass()).toHaveLength(50);
    expect(d.readIssue).toHaveBeenCalledTimes(50);
    // The rest is asked by the next pass.
    expect(await pass()).toHaveLength(60);
    expect(d.readIssue).toHaveBeenCalledTimes(60);

    const offline = deps({ readIssue: vi.fn(async () => { throw new NetworkPausedError('api.github.com', 'offline', NOW.getTime() + HOUR_MS); }) });
    const empty = new Map<string, KnownClose>();
    const questions = closeQuestions(offline, empty);
    expect(await questions.isClosedForADay('PAN-1')).toBe(false);
    expect(await questions.isClosedForADay('PAN-2')).toBe(false);
    expect(offline.readIssue).toHaveBeenCalledTimes(1);
    expect(empty.size).toBe(0);
  });
});

describe('closedIssueSessions', () => {
  it('reads no sessions.json when no issue is closed', async () => {
    const d = deps({ issueStates: vi.fn(async () => new Map([['PAN-1', 'open' as const]])) });

    expect((await closedIssueSessions(d)).size).toBe(0);
    expect(d.listAgentFolders).not.toHaveBeenCalled();
    expect(d.readSessionsIndex).not.toHaveBeenCalled();
  });

  it('gives a session to an issue only when every agent that names it belongs to that issue', async () => {
    const sessions: Record<string, string[]> = {
      'planning-pan-1': ['shared-in-issue', 'plan'], 'agent-pan-1': ['shared-in-issue', 'with-conversation', 'with-other-issue'],
      'agent-pan-2': ['with-other-issue'], 'conv-7': ['with-conversation', 'conversation'], 'agent-pan-3': ['open'],
    };
    const d = deps({
      agentIssues: vi.fn(async () => new Map([['planning-pan-1', 'PAN-1'], ['agent-pan-1', 'pan-1'], ['agent-pan-2', 'PAN-2'], ['agent-pan-3', 'PAN-3']])),
      issueStates: vi.fn(async () => new Map([['PAN-1', 'closed' as const], ['PAN-2', 'closed' as const], ['PAN-3', 'open' as const]])),
      listAgentFolders: vi.fn(async () => Object.keys(sessions)),
      readSessionsIndex: vi.fn(async (agentId: string) => sessions[agentId]!.map((sessionId) => JSON.stringify({ sessionId })).join('\n')),
    });

    expect([...await closedIssueSessions(d)].sort()).toEqual([
      ['plan', { issueId: 'PAN-1', agentIds: ['planning-pan-1'] }],
      ['shared-in-issue', { issueId: 'PAN-1', agentIds: ['planning-pan-1', 'agent-pan-1'] }],
    ]);
  });

  it('is empty, and says so, when a sessions.json or the held states cannot be read', async () => {
    const unreadable = deps({ readSessionsIndex: vi.fn(async () => { throw new Error('EACCES: sessions.json'); }) });
    expect((await closedIssueSessions(unreadable)).size).toBe(0);
    expect(unreadable.log).toHaveBeenCalledWith(expect.stringContaining('EACCES: sessions.json'));

    const unknown = deps({ issueStates: vi.fn(async () => null) });
    expect((await closedIssueSessions(unknown)).size).toBe(0);
    expect(unknown.readSessionsIndex).not.toHaveBeenCalled();
  });
});
