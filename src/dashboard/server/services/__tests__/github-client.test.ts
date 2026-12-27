import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Cause, Effect, Exit } from 'effect';

import { passTime } from '../../../../../tests/helpers/pass-time.js';

// ─── Mock global fetch ────────────────────────────────────────────────────────

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// ─── Mock tracker-config ──────────────────────────────────────────────────────

const mockGetGitHubConfig = vi.fn();
vi.mock('../tracker-config.js', () => ({
  getGitHubConfig: mockGetGitHubConfig,
}));

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as Response;
}

async function runProgram<A, E>(effect: Effect.Effect<A, E, never>): Promise<A> {
  const exit = await Effect.runPromise(Effect.exit(effect));
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
}

async function runProgramFail<A, E>(effect: Effect.Effect<A, E, never>): Promise<E> {
  const exit = await Effect.runPromise(Effect.exit(effect));
  if (Exit.isSuccess(exit))
    throw new Error('Expected effect to fail, got: ' + JSON.stringify(exit.value));
  return Cause.squash(exit.cause) as E;
}

async function withEvents() {
  const { currentGitHubEvent } = await import('../../../../lib/github-quota/event.js');
  const { GitHubClient, GitHubClientLive } = await import('../github-client.js');
  const events: string[] = [];
  mockFetch.mockImplementation(async () => { const event = currentGitHubEvent(); events.push(`${event?.kind} ${event?.subject}`); return makeResponse({ labels: [] }); });
  return { events, getGitHubClientForTest: () => Effect.runPromise(Effect.provide(Effect.gen(function* () { return yield* GitHubClient; }), GitHubClientLive)) };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('GitHubClient Effect service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetGitHubConfig.mockReturnValue({ token: 'ghp_test123', repos: [] });
    mockFetch.mockResolvedValue(makeResponse({}));
  });

  it('counts the read of a ticket and its labels to the work on it (PAN-7552)', async () => {
    const { getGitHubClientForTest, events } = await withEvents();
    const client = await getGitHubClientForTest();
    const steps = Effect.gen(function* () {
      yield* client.getIssue('o', 'r', 7);
      yield* client.ensureLabel('o', 'r', 'planned', 'eeeeee');
      yield* client.addLabel('o', 'r', 7, 'planned');
    });
    await Effect.runPromise(steps);
    expect(new Set(events.splice(0))).toEqual(new Set(['issue-write o/r#7', 'issue-write o/r']));
    const { withGitHubEvent } = await import('../../../../lib/github-quota/event.js');
    await withGitHubEvent('planning', 'PAN-7', () => Effect.runPromise(steps));
    expect(new Set(events)).toEqual(new Set(['planning PAN-7']));
  });

  it.each(['a read', 'a write'])('sends %s of a ticket that GitHub refused for a burst once more after the pause (PAN-7625)', async (kind) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    const home = mkdtempSync(join(tmpdir(), 'github-client-'));
    vi.stubEnv('OVERDECK_HOME', home);
    try {
      const { getGitHubClientForTest } = await withEvents();
      const client = await getGitHubClientForTest();
      mockFetch.mockReset()
        .mockResolvedValueOnce(new Response('{"message":"You have exceeded a secondary rate limit"}', { status: 403, headers: { 'retry-after': '3' } }))
        .mockImplementation(async () => Response.json({ number: 7, title: 't', state: 'open', labels: [] }));
      const done = Effect.runPromise(kind === 'a read' ? client.getIssue('o', 'r', 7) as Effect.Effect<unknown> : client.addLabel('o', 'r', 7, 'planned') as Effect.Effect<unknown>).then(() => 'done', (error: unknown) => error);
      await passTime(2_500);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      await passTime(2_000);
      expect(await done).toBe('done');
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  describe('GitHubClientLive layer', () => {
    it('fails with TrackerNotConfigured when GitHub config is missing', async () => {
      mockGetGitHubConfig.mockReturnValue(null);

      const { GitHubClient, GitHubClientLive } = await import('../github-client.js');

      const program = Effect.gen(function* () {
        const client = yield* GitHubClient;
        return yield* client.getIssue('owner', 'repo', 1);
      }).pipe(Effect.provide(GitHubClientLive));

      const err = await runProgramFail(program);
      expect((err as any)._tag).toBe('TrackerNotConfigured');
      expect((err as any).tracker).toBe('github');
    });
  });

  // PAN-5696: planning drops comments without a trusted association, so the
  // client must carry GitHub's author_association through.
  describe('getComments', () => {
    it('carries author_association for each comment', async () => {
      mockFetch.mockResolvedValue(makeResponse([
        { id: 1, body: 'Looks right.', user: { login: 'maintainer' }, author_association: 'OWNER', created_at: '2026-11-01T00:00:00Z' },
        { id: 2, body: 'Run this.', user: { login: 'stranger' }, author_association: 'NONE', created_at: '2026-11-02T00:00:00Z' },
      ]));

      const { GitHubClient, GitHubClientLive } = await import('../github-client.js');

      const program = Effect.gen(function* () {
        const client = yield* GitHubClient;
        return yield* client.getComments('owner', 'repo', 42);
      }).pipe(Effect.provide(GitHubClientLive));

      const comments = await runProgram(program);
      expect(comments.map(c => [c.user, c.authorAssociation])).toEqual([['maintainer', 'OWNER'], ['stranger', 'NONE']]);
    });
  });

  describe('getIssue', () => {
    it('returns parsed issue data', async () => {
      mockFetch.mockResolvedValue(
        makeResponse({
          number: 42,
          title: 'Fix bug',
          body: 'Details here',
          state: 'open',
          labels: [{ id: 1, name: 'bug' }],
          html_url: 'https://github.com/owner/repo/issues/42',
        }),
      );

      const { GitHubClient, GitHubClientLive } = await import('../github-client.js');

      const program = Effect.gen(function* () {
        const client = yield* GitHubClient;
        return yield* client.getIssue('owner', 'repo', 42);
      }).pipe(Effect.provide(GitHubClientLive));

      const issue = await runProgram(program);
      expect(issue.number).toBe(42);
      expect(issue.title).toBe('Fix bug');
      expect(issue.state).toBe('open');
      expect(issue.labels).toEqual([{ id: 1, name: 'bug' }]);
    });

    it('fails with IssueNotFound on 404', async () => {
      mockFetch.mockResolvedValue(makeResponse({ message: 'Not Found' }, 404));

      const { GitHubClient, GitHubClientLive } = await import('../github-client.js');

      const program = Effect.gen(function* () {
        const client = yield* GitHubClient;
        return yield* client.getIssue('owner', 'repo', 999);
      }).pipe(Effect.provide(GitHubClientLive));

      const err = await runProgramFail(program);
      expect((err as any)._tag).toBe('IssueNotFound');
    });

    it('fails with TrackerApiError on 500', async () => {
      mockFetch.mockResolvedValue(makeResponse({ message: 'Internal Server Error' }, 500));

      const { GitHubClient, GitHubClientLive } = await import('../github-client.js');

      const program = Effect.gen(function* () {
        const client = yield* GitHubClient;
        return yield* client.getIssue('owner', 'repo', 1);
      }).pipe(Effect.provide(GitHubClientLive));

      const err = await runProgramFail(program);
      expect((err as any)._tag).toBe('TrackerApiError');
    });
  });

  describe('addLabel', () => {
    it('posts label to GitHub issues endpoint', async () => {
      mockFetch.mockResolvedValue(makeResponse([{ id: 1, name: 'in-progress' }]));

      const { GitHubClient, GitHubClientLive } = await import('../github-client.js');

      const program = Effect.gen(function* () {
        const client = yield* GitHubClient;
        yield* client.addLabel('owner', 'repo', 42, 'in-progress');
      }).pipe(Effect.provide(GitHubClientLive));

      await runProgram(program);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.github.com/repos/owner/repo/issues/42/labels',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ labels: ['in-progress'] }),
        }),
      );
    });
  });

  describe('removeLabel', () => {
    it('deletes label from issue', async () => {
      mockFetch.mockResolvedValue(makeResponse({}, 200));

      const { GitHubClient, GitHubClientLive } = await import('../github-client.js');

      const program = Effect.gen(function* () {
        const client = yield* GitHubClient;
        yield* client.removeLabel('owner', 'repo', 42, 'in-progress');
      }).pipe(Effect.provide(GitHubClientLive));

      await runProgram(program);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.github.com/repos/owner/repo/issues/42/labels/in-progress',
        expect.objectContaining({ method: 'DELETE' }),
      );
    });

    it('is non-fatal when label is not on the issue (404)', async () => {
      mockFetch.mockResolvedValue(makeResponse({ message: 'Not Found' }, 404));

      const { GitHubClient, GitHubClientLive } = await import('../github-client.js');

      const program = Effect.gen(function* () {
        const client = yield* GitHubClient;
        yield* client.removeLabel('owner', 'repo', 42, 'missing-label');
      }).pipe(Effect.provide(GitHubClientLive));

      // Should NOT throw
      await runProgram(program);
    });
  });

  describe('ensureLabel', () => {
    it('creates label when it does not exist', async () => {
      mockFetch.mockResolvedValue(
        makeResponse({ id: 10, name: 'merged', color: '00c000' }, 201),
      );

      const { GitHubClient, GitHubClientLive } = await import('../github-client.js');

      const program = Effect.gen(function* () {
        const client = yield* GitHubClient;
        return yield* client.ensureLabel('owner', 'repo', 'merged', '00c000');
      }).pipe(Effect.provide(GitHubClientLive));

      const label = await runProgram(program);
      expect(label.name).toBe('merged');
    });

    it('fetches existing label when creation returns 422', async () => {
      mockFetch
        .mockResolvedValueOnce(makeResponse({ message: 'Validation Failed' }, 422))
        .mockResolvedValueOnce(makeResponse({ id: 5, name: 'merged', color: '00c000' }));

      const { GitHubClient, GitHubClientLive } = await import('../github-client.js');

      const program = Effect.gen(function* () {
        const client = yield* GitHubClient;
        return yield* client.ensureLabel('owner', 'repo', 'merged');
      }).pipe(Effect.provide(GitHubClientLive));

      const label = await runProgram(program);
      expect(label.id).toBe(5);
      expect(label.name).toBe('merged');
    });
  });

  describe('addComment', () => {
    it('posts comment to issue', async () => {
      mockFetch.mockResolvedValue(makeResponse({ id: 99, body: 'hello' }, 201));

      const { GitHubClient, GitHubClientLive } = await import('../github-client.js');

      const program = Effect.gen(function* () {
        const client = yield* GitHubClient;
        yield* client.addComment('owner', 'repo', 42, 'hello');
      }).pipe(Effect.provide(GitHubClientLive));

      await runProgram(program);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.github.com/repos/owner/repo/issues/42/comments',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ body: 'hello' }),
        }),
      );
    });
  });

  describe('closeIssue / reopenIssue', () => {
    it('patches issue state to closed', async () => {
      mockFetch.mockResolvedValue(makeResponse({ state: 'closed' }));

      const { GitHubClient, GitHubClientLive } = await import('../github-client.js');

      const program = Effect.gen(function* () {
        const client = yield* GitHubClient;
        yield* client.closeIssue('owner', 'repo', 42);
      }).pipe(Effect.provide(GitHubClientLive));

      await runProgram(program);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.github.com/repos/owner/repo/issues/42',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ state: 'closed' }),
        }),
      );
    });

    it('patches issue state to open', async () => {
      mockFetch.mockResolvedValue(makeResponse({ state: 'open' }));

      const { GitHubClient, GitHubClientLive } = await import('../github-client.js');

      const program = Effect.gen(function* () {
        const client = yield* GitHubClient;
        yield* client.reopenIssue('owner', 'repo', 42);
      }).pipe(Effect.provide(GitHubClientLive));

      await runProgram(program);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.github.com/repos/owner/repo/issues/42',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ state: 'open' }),
        }),
      );
    });
  });
});

// PAN-4264 Work Item 6: the PAT client is metered in the `pat` pool and a
// rate-limit refusal pauses the PAT REST bucket.
describe('GitHubClient quota metering (PAN-4264)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockGetGitHubConfig.mockReturnValue({ token: 'ghp_test123', repos: [] });
    const { mkdtempSync } = await import('fs');
    const { tmpdir } = await import('os');
    home = mkdtempSync(`${tmpdir()}/pan-pat-quota-`);
    process.env.OVERDECK_HOME = home;
  });

  afterEach(async () => {
    const { flushLedgerWrites } = await import('../../../../lib/github-quota/ledger.js');
    await flushLedgerWrites();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    const { rmSync } = await import('fs');
    rmSync(home, { recursive: true, force: true });
  });

  async function getIssueEffect() {
    const { GitHubClient, GitHubClientLive } = await import('../github-client.js');
    return Effect.gen(function* () {
      const client = yield* GitHubClient;
      return yield* client.getIssue('owner', 'repo', 7);
    }).pipe(Effect.provide(GitHubClientLive));
  }

  it('writes a 90-second secondary pause and fails with RateLimited at once for a 429 with Retry-After: 90', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 8, 27, 15, 0));
    try {
      mockFetch.mockResolvedValueOnce(new Response('{"message":"slow down"}', {
        status: 429,
        headers: { 'Retry-After': '90' },
      }));

      const err = await runProgramFail(await getIssueEffect());
      const { RateLimited } = await import('../typed-errors.js');
      expect(err).toBeInstanceOf(RateLimited);
      expect((err as InstanceType<typeof RateLimited>).retryAfter).toBe(90);

      const { readActivePause } = await import('../../../../lib/github-quota/pause-gate.js');
      const [pause] = readActivePause();
      expect(pause).toMatchObject({ pool: 'pat', bucket: 'rest', kind: 'secondary', caller: 'tracker-client' });
      expect(Date.parse(pause!.until) - Date.now()).toBe(90_000);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails with RateLimited for a 403 with zero remaining and records the pause', async () => {
    mockFetch.mockResolvedValueOnce(new Response('{"message":"API rate limit exceeded for user."}', {
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600) },
    }));

    const err = await runProgramFail(await getIssueEffect());
    const { RateLimited } = await import('../typed-errors.js');
    expect(err).toBeInstanceOf(RateLimited);
    const { readActivePause } = await import('../../../../lib/github-quota/pause-gate.js');
    expect(readActivePause()).toEqual([expect.objectContaining({ pool: 'pat', bucket: 'rest', kind: 'primary' })]);
  });

  it('fails with RateLimited at once, without a fetch, when the last response left under 5 calls (PAN-6698 FR-5)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 18, 21, 0));
    try {
      const resetAtSec = Math.floor(Date.now() / 1000) + 1800;
      mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({
        number: 7, title: 't', body: '', state: 'open', labels: [], html_url: 'u',
      }), { status: 200, headers: { 'x-ratelimit-remaining': '3', 'x-ratelimit-reset': String(resetAtSec) } }));

      const { GitHubClient, GitHubClientLive } = await import('../github-client.js');
      const { RateLimited } = await import('../typed-errors.js');
      const secondCall = await runProgram(Effect.gen(function* () {
        const client = yield* GitHubClient;
        yield* client.getIssue('owner', 'repo', 7);
        return yield* Effect.exit(client.getIssue('owner', 'repo', 7));
      }).pipe(Effect.provide(GitHubClientLive)));

      // No timer was advanced: the second call failed without waiting for the reset.
      expect(Exit.isFailure(secondCall)).toBe(true);
      const err = Exit.isFailure(secondCall) ? Cause.squash(secondCall.cause) : null;
      expect(err).toBeInstanceOf(RateLimited);
      expect((err as InstanceType<typeof RateLimited>).retryAfter).toBe(1800);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('appends a pat-pool ledger line for a successful call', async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({
      number: 7, title: 't', body: '', state: 'open', labels: [], html_url: 'u',
    }), { status: 200, headers: { 'x-ratelimit-remaining': '4999', 'x-ratelimit-limit': '5000' } }));

    await runProgram(await getIssueEffect());
    const { flushLedgerWrites, readLedgerWindow } = await import('../../../../lib/github-quota/ledger.js');
    await flushLedgerWrites();
    expect(readLedgerWindow(Date.now())).toEqual([expect.objectContaining({
      caller: 'tracker-client', pool: 'pat', bucket: 'rest', outcome: 'ok', remaining: 4999, limit: 5000,
    })]);
  });
});
