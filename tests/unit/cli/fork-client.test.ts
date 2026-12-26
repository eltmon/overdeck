import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forkConversationViaServer, isForkResultInProgress } from '../../../src/cli/commands/fork-client.js';
import { dashboardFilesChangedMessage } from '../../../src/lib/deploy/deployment-coherence.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('isForkResultInProgress', () => {
  it('is true only for timeout or non-failed in-flight fork statuses', () => {
    expect(isForkResultInProgress({ id: 1, name: 'a', tmuxSession: 'conv-a', timedOut: true, forkStatus: 'spawning' })).toBe(true);
    expect(isForkResultInProgress({ id: 2, name: 'b', tmuxSession: 'conv-b', forkStatus: 'handoff' })).toBe(true);
    expect(isForkResultInProgress({ id: 3, name: 'c', tmuxSession: 'conv-c', forkStatus: null })).toBe(false);
    expect(isForkResultInProgress({ id: 4, name: 'd', tmuxSession: 'conv-d', forkStatus: 'failed' })).toBe(false);
  });
});

describe('forkConversationViaServer', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
    process.env['OVERDECK_DASHBOARD_URL'] = 'http://127.0.0.1:3011';
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
    delete process.env['OVERDECK_DASHBOARD_URL'];
  });

  it('reports timedOut=true when the poll deadline expires while forkStatus is still in-flight', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ conversation: { id: 1, name: 'forked', tmuxSession: 'conv-forked', forkStatus: 'spawning' } }))
      .mockResolvedValue(jsonResponse({ id: 1, name: 'forked', tmuxSession: 'conv-forked', forkStatus: 'spawning' }));
    globalThis.fetch = fetchMock as typeof fetch;

    const resultPromise = forkConversationViaServer('source', { forkMode: 'summary' }, { timeoutMs: 2_000, pollMs: 1_000 });

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(resultPromise).resolves.toMatchObject({
      id: 1,
      name: 'forked',
      forkStatus: 'spawning',
      timedOut: true,
    });
  });

  it('reports timedOut=false when forkStatus clears before the deadline', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ conversation: { id: 2, name: 'done', tmuxSession: 'conv-done', forkStatus: 'spawning' } }))
      .mockResolvedValueOnce(jsonResponse({ id: 2, name: 'done', tmuxSession: 'conv-done', forkStatus: null }));
    globalThis.fetch = fetchMock as typeof fetch;

    const resultPromise = forkConversationViaServer('source', { forkMode: 'summary' }, { timeoutMs: 5_000, pollMs: 1_000 });

    await vi.advanceTimersByTimeAsync(1_000);

    await expect(resultPromise).resolves.toMatchObject({
      id: 2,
      name: 'done',
      forkStatus: null,
      timedOut: false,
    });
  });

  it('reports timedOut=false when the fork fails before the deadline', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ conversation: { id: 3, name: 'failed', tmuxSession: 'conv-failed', forkStatus: 'spawning' } }))
      .mockResolvedValueOnce(jsonResponse({ id: 3, name: 'failed', tmuxSession: 'conv-failed', forkStatus: 'failed', forkError: 'boom' }));
    globalThis.fetch = fetchMock as typeof fetch;

    const resultPromise = forkConversationViaServer('source', { forkMode: 'summary' }, { timeoutMs: 5_000, pollMs: 1_000 });

    await vi.advanceTimersByTimeAsync(1_000);

    await expect(resultPromise).resolves.toMatchObject({
      id: 3,
      name: 'failed',
      forkStatus: 'failed',
      forkError: 'boom',
      timedOut: false,
    });
  });

  it('keeps the handoff author model from the POST answer through polling (PAN-7121)', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        conversation: { id: 4, name: 'h', tmuxSession: 'conv-h', forkStatus: 'handoff' },
        handoffAuthorModel: { model: 'claude-opus-5-5', from: 'source-conversation' },
      }))
      .mockResolvedValueOnce(jsonResponse({ id: 4, name: 'h', tmuxSession: 'conv-h', forkStatus: null }));
    globalThis.fetch = fetchMock as typeof fetch;

    const resultPromise = forkConversationViaServer('source', { forkMode: 'handoff' }, { timeoutMs: 5_000, pollMs: 1_000 });

    await vi.advanceTimersByTimeAsync(1_000);

    await expect(resultPromise).resolves.toMatchObject({
      id: 4,
      forkStatus: null,
      handoffAuthorModel: { model: 'claude-opus-5-5', from: 'source-conversation' },
    });
  });

  it('polls by name and stops with the reason on 410 (PAN-7121)', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ conversation: { id: 5, name: '20261223-ab12', tmuxSession: 'conv-x', forkStatus: 'spawning' } }))
      .mockResolvedValueOnce(jsonResponse({ error: 'spawn failed', code: 'handoff-failed' }, 410));
    globalThis.fetch = fetchMock as typeof fetch;

    const resultPromise = forkConversationViaServer('source', { forkMode: 'handoff' }, { timeoutMs: 60_000, pollMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(resultPromise).resolves.toMatchObject({ forkStatus: 'failed', forkError: 'spawn failed', removed: true, timedOut: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe('http://127.0.0.1:3011/api/conversations/20261223-ab12');
  });

  it('stops with a generic reason on 404 (PAN-7121)', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ conversation: { id: 6, name: 'gone', tmuxSession: 'conv-gone', forkStatus: 'spawning' } }))
      .mockResolvedValueOnce(jsonResponse({ error: 'Conversation not found' }, 404));
    globalThis.fetch = fetchMock as typeof fetch;

    const resultPromise = forkConversationViaServer('source', { forkMode: 'handoff' }, { timeoutMs: 60_000, pollMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(resultPromise).resolves.toMatchObject({
      forkStatus: 'failed',
      forkError: 'the new conversation no longer exists; see the dashboard log',
      removed: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('forwards projectKey in the request body when provided', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ conversation: { id: 4, name: 'project-fork', tmuxSession: 'conv-4', forkStatus: null } }))
      .mockResolvedValue(jsonResponse({ id: 4, name: 'project-fork', tmuxSession: 'conv-4', forkStatus: null }));
    globalThis.fetch = fetchMock as typeof fetch;

    const resultPromise = forkConversationViaServer('source', { forkMode: 'handoff', projectKey: 'mind-your-now' }, { timeoutMs: 1_000, pollMs: 500 });
    await vi.advanceTimersByTimeAsync(500);
    await resultPromise;

    const init = fetchMock.mock.calls[0][1] as { body: string };
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ forkMode: 'handoff', projectKey: 'mind-your-now' });
  });

  it('forwards issueId in the request body when provided', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ conversation: { id: 4, name: 'issue-fork', tmuxSession: 'conv-4', forkStatus: null } }))
      .mockResolvedValue(jsonResponse({ id: 4, name: 'issue-fork', tmuxSession: 'conv-4', forkStatus: null }));
    globalThis.fetch = fetchMock as typeof fetch;

    const resultPromise = forkConversationViaServer('source', { forkMode: 'handoff', issueId: 'PAN-9005', focus: 'drive' }, { timeoutMs: 1_000, pollMs: 500 });
    await vi.advanceTimersByTimeAsync(500);
    await resultPromise;

    const init = fetchMock.mock.calls[0][1] as { body: string };
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ forkMode: 'handoff', issueId: 'PAN-9005', focus: 'drive' });
  });

  it('forwards fresh in the request body when provided (PAN-4565)', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ conversation: { id: 5, name: 'fresh-fork', tmuxSession: 'conv-5', forkStatus: null } }))
      .mockResolvedValue(jsonResponse({ id: 5, name: 'fresh-fork', tmuxSession: 'conv-5', forkStatus: null }));
    globalThis.fetch = fetchMock as typeof fetch;

    const resultPromise = forkConversationViaServer('source', { forkMode: 'handoff', fresh: true }, { timeoutMs: 1_000, pollMs: 500 });
    await vi.advanceTimersByTimeAsync(500);
    await resultPromise;

    const init = fetchMock.mock.calls[0][1] as { body: string };
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ forkMode: 'handoff', fresh: true });
  });
});

describe('forkConversationViaServer and a dashboard whose files changed (PAN-7119)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env['OVERDECK_DASHBOARD_URL'];
  });

  it('rejects with the cause and pan restart from the typed 500 body', async () => {
    process.env['OVERDECK_DASHBOARD_URL'] = 'http://127.0.0.1:3011';
    globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse({
      error: dashboardFilesChangedMessage({}),
      code: 'dashboard-files-changed',
      detail: "Cannot find module '/srv/overdeck/dist/dashboard/session-fork-C1k1Tlfq.js'",
    }, 500)) as typeof fetch;

    const error = await forkConversationViaServer('source', { forkMode: 'summary' }).then(() => null, (err: unknown) => err);

    expect(String((error as Error).message)).toContain("The dashboard's files were replaced on disk after it started");
    expect(String((error as Error).message)).toContain('pan restart');
  });
});
