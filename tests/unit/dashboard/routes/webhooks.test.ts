/**
 * Tests for webhooks route (PAN-905)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Effect } from 'effect';
import { HttpServerResponse } from 'effect/http';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import {
  handleCheckSuite,
  handleCheckRun,
  handleIssueComment,
  handlePullRequest,
  handlePullRequestReview,
  handlePullRequestReviewThread,
  handleStatus,
  isPolyrepoMemberRepository,
} from '../../../../src/lib/webhook-handlers.js';
import { webhookRepositoryRole } from '../../../../src/dashboard/server/services/tracker-config.js';
import { runWebhookHandler, verifySignature, _resetWebhookSecretForTests, _setWebhookReplayGuardForTests } from '../../../../src/dashboard/server/routes/webhooks.ts';
import { setActiveGitHubState } from '../../../../src/lib/github-state/active.js';
import { REPLAY_SCOPES, SignedReplayGuard } from '../../../../src/lib/signed-delivery-replay.ts';
import { eventually } from '../../../helpers/eventually.js';
import { setCurrentManagedBotTracker } from '../../../../src/dashboard/server/services/managed-bots/routes-port.ts';
import { countWebhookEvent, _resetWebhookEventCounterForTests } from '../../../../src/dashboard/server/services/webhook-event-counter.ts';
import { testDelivery } from '../../../../src/cli/commands/doctor-github-delegation.ts';

vi.mock('node:fs', () => ({
  existsSync: vi.fn(),
}));

vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(),
}));

vi.mock('../../../../src/lib/webhook-handlers.js', () => ({
  handleCheckSuite: vi.fn(),
  handleCheckRun: vi.fn(),
  handleIssueComment: vi.fn(),
  handlePullRequest: vi.fn(),
  handlePullRequestReview: vi.fn(),
  handlePullRequestReviewThread: vi.fn(),
  handleStatus: vi.fn(),
  isPolyrepoMemberRepository: vi.fn(async () => false),
}));
vi.mock('../../../../src/dashboard/server/services/tracker-config.js', () => ({
  webhookRepositoryRole: vi.fn(() => ({ code: true, tickets: true })),
}));

const { forgetAppInstallations, takeIssueEvent, dropGitHubIssue, resetPollCadence, handleDeploymentStatus, delegateGitHub } = vi.hoisted(() => ({
  forgetAppInstallations: vi.fn(),
  delegateGitHub: vi.fn(async () => ({ kind: 'done', reason: '' })),
  resetPollCadence: vi.fn(),
  takeIssueEvent: vi.fn(() => false),
  dropGitHubIssue: vi.fn(() => false),
  handleDeploymentStatus: vi.fn(async () => null),
}));

vi.mock('../../../../src/lib/github-app-installations.js', () => ({ forgetAppInstallations }));
vi.mock('../../../../src/dashboard/server/services/factory-github.js', () => ({ delegateGitHub }));
vi.mock('../../../../src/dashboard/server/services/factory-release.js', () => ({ handleDeploymentStatus }));

vi.mock('../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ resetPollCadence, takeIssueEvent, dropGitHubIssue }),
}));

const mockExistsSync = existsSync as unknown as ReturnType<typeof vi.fn>;
const mockReadFile = readFile as unknown as ReturnType<typeof vi.fn>;
const mockRole = vi.mocked(webhookRepositoryRole);
const KNOWN = { code: true, tickets: true };
const UNKNOWN = { code: false, tickets: false };

describe('verifySignature', () => {
  it('returns true for a valid HMAC-SHA256 signature', () => {
    const secret = 'my-secret';
    const body = '{"action":"opened"}';
    const { createHmac } = require('node:crypto');
    const expected = `sha256=${createHmac('sha256', secret).update(body, 'utf-8').digest('hex')}`;

    expect(verifySignature(body, expected, secret)).toBe(true);
  });

  it('returns false for an invalid signature', () => {
    expect(verifySignature('body', 'sha256=invalid', 'secret')).toBe(false);
  });

  it('returns false when lengths differ', () => {
    expect(verifySignature('body', 'short', 'secret')).toBe(false);
  });
});

describe('runWebhookHandler', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.OVERDECK_DEV_WEBHOOKS;
    vi.clearAllMocks();
    _resetWebhookSecretForTests();
    // PAN-5701: a fresh replay guard per case (its file reads and writes hit the fs mocks and fail softly).
    _setWebhookReplayGuardForTests(new SignedReplayGuard(REPLAY_SCOPES.githubWebhook, () => '/nonexistent/webhook-replays.json'));
    mockExistsSync.mockReturnValue(true);
    mockReadFile.mockResolvedValue('test-webhook-secret');
    mockRole.mockReturnValue(KNOWN);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('returns 200 with received:true for a valid request', async () => {
    const body = JSON.stringify({ repository: { full_name: 'test-owner/test-repo' } });
    const { createHmac } = await import('node:crypto');
    const signature = `sha256=${createHmac('sha256', 'test-webhook-secret').update(body, 'utf-8').digest('hex')}`;

    const response = await Effect.runPromise(runWebhookHandler(body, {
      'x-github-event': 'pull_request',
      'x-hub-signature-256': signature,
    }));

    expect(response.status).toBe(200);
  });

  it('returns 401 for an invalid HMAC signature', async () => {
    const body = JSON.stringify({ repository: { full_name: 'test-owner/test-repo' } });

    const response = await Effect.runPromise(runWebhookHandler(body, {
      'x-github-event': 'pull_request',
      'x-hub-signature-256': 'sha256=invalidsignature12345678901234567890123456789012345678901234',
    }));

    expect(response.status).toBe(401);
  });

  it('returns 400 when X-Hub-Signature-256 is missing and secret is set', async () => {
    const body = JSON.stringify({ repository: { full_name: 'test-owner/test-repo' } });

    const response = await Effect.runPromise(runWebhookHandler(body, {
      'x-github-event': 'pull_request',
    }));

    expect(response.status).toBe(400);
  });

  it('returns 400 when X-GitHub-Event header is missing', async () => {
    const body = JSON.stringify({ repository: { full_name: 'test-owner/test-repo' } });

    const response = await Effect.runPromise(runWebhookHandler(body, {
      'x-hub-signature-256': 'sha256=abc',
    }));

    expect(response.status).toBe(400);
  });

  it('returns 403 for an untracked repository', async () => {
    mockRole.mockReturnValue(UNKNOWN);
    const body = JSON.stringify({ repository: { full_name: 'evil-owner/evil-repo' } });
    const { createHmac } = await import('node:crypto');
    const signature = `sha256=${createHmac('sha256', 'test-webhook-secret').update(body, 'utf-8').digest('hex')}`;

    const response = await Effect.runPromise(runWebhookHandler(body, {
      'x-github-event': 'pull_request',
      'x-hub-signature-256': signature,
    }));

    expect(response.status).toBe(403);
  });

  it('returns 503 when no secret is configured and dev mode is off', async () => {
    mockExistsSync.mockReturnValue(false);
    const body = JSON.stringify({ repository: { full_name: 'test-owner/test-repo' } });

    const response = await Effect.runPromise(runWebhookHandler(body, {
      'x-github-event': 'pull_request',
    }));

    expect(response.status).toBe(503);
  });

  it('passes through when no secret is configured but OVERDECK_DEV_WEBHOOKS=1', async () => {
    mockExistsSync.mockReturnValue(false);
    process.env.OVERDECK_DEV_WEBHOOKS = '1';
    const body = JSON.stringify({ repository: { full_name: 'test-owner/test-repo' } });

    const response = await Effect.runPromise(runWebhookHandler(body, {
      'x-github-event': 'pull_request',
    }));

    expect(response.status).toBe(200);
  });

  it('returns 200 for unknown event types (GitHub expects 200)', async () => {
    const body = JSON.stringify({ repository: { full_name: 'test-owner/test-repo' } });
    const { createHmac } = await import('node:crypto');
    const signature = `sha256=${createHmac('sha256', 'test-webhook-secret').update(body, 'utf-8').digest('hex')}`;

    const response = await Effect.runPromise(runWebhookHandler(body, {
      'x-github-event': 'ping',
      'x-hub-signature-256': signature,
    }));

    expect(response.status).toBe(200);
  });

  it('returns 400 for invalid JSON body', async () => {
    const body = 'not valid json';
    const { createHmac } = await import('node:crypto');
    const signature = `sha256=${createHmac('sha256', 'test-webhook-secret').update(body, 'utf-8').digest('hex')}`;

    const response = await Effect.runPromise(runWebhookHandler(body, {
      'x-github-event': 'pull_request',
      'x-hub-signature-256': signature,
    }));

    expect(response.status).toBe(400);
  });

  it('dispatches the parsed payload to the matching handler after the response resolves', async () => {
    const body = JSON.stringify({ repository: { full_name: 'test-owner/test-repo' }, action: 'created' });
    const { createHmac } = await import('node:crypto');
    const signature = `sha256=${createHmac('sha256', 'test-webhook-secret').update(body, 'utf-8').digest('hex')}`;

    await Effect.runPromise(runWebhookHandler(body, {
      'x-github-event': 'check_run',
      'x-hub-signature-256': signature,
    }));

    await new Promise((r) => setImmediate(r));

    expect(handleCheckRun).toHaveBeenCalledTimes(1);
    expect(handleCheckRun).toHaveBeenCalledWith(JSON.parse(body));
  });

  it('answers a replayed signed body 200 and dispatches it once, even with new unsigned headers (PAN-5701)', async () => {
    const body = JSON.stringify({ repository: { full_name: 'test-owner/test-repo' }, action: 'completed' });
    const { createHmac } = await import('node:crypto');
    const signature = `sha256=${createHmac('sha256', 'test-webhook-secret').update(body, 'utf-8').digest('hex')}`;

    const first = await Effect.runPromise(runWebhookHandler(body, { 'x-github-event': 'check_run', 'x-hub-signature-256': signature, 'x-github-delivery': 'd-1' }));
    const replay = await Effect.runPromise(runWebhookHandler(body, { 'x-github-event': 'check_suite', 'x-hub-signature-256': signature, 'x-github-delivery': 'd-2' }));
    await new Promise((r) => setImmediate(r));

    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(handleCheckRun).toHaveBeenCalledTimes(1);
    expect(handleCheckSuite).not.toHaveBeenCalled();
  });

  it('does not let a refused delivery block the genuine one (PAN-5701)', async () => {
    const body = JSON.stringify({ repository: { full_name: 'test-owner/test-repo' }, action: 'completed' });
    const { createHmac } = await import('node:crypto');
    const signature = `sha256=${createHmac('sha256', 'test-webhook-secret').update(body, 'utf-8').digest('hex')}`;

    mockRole.mockReturnValueOnce(UNKNOWN);
    expect((await Effect.runPromise(runWebhookHandler(body, { 'x-github-event': 'check_run', 'x-hub-signature-256': signature }))).status).toBe(403);
    expect((await Effect.runPromise(runWebhookHandler(body, { 'x-github-event': 'check_run', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) }))).status).toBe(401);
    await Effect.runPromise(runWebhookHandler(body, { 'x-github-event': 'check_run', 'x-hub-signature-256': signature }));
    await new Promise((r) => setImmediate(r));
    expect(handleCheckRun).toHaveBeenCalledTimes(1);
  });

  it('dispatches a redelivery after the first dispatch failed (PAN-5701)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    (handleCheckRun as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('boom'));
    const body = JSON.stringify({ repository: { full_name: 'test-owner/test-repo' }, action: 'rerequested' });
    const { createHmac } = await import('node:crypto');
    const signature = `sha256=${createHmac('sha256', 'test-webhook-secret').update(body, 'utf-8').digest('hex')}`;

    await Effect.runPromise(runWebhookHandler(body, { 'x-github-event': 'check_run', 'x-hub-signature-256': signature }));
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    await Effect.runPromise(runWebhookHandler(body, { 'x-github-event': 'check_run', 'x-hub-signature-256': signature }));
    await new Promise((r) => setImmediate(r));
    expect(handleCheckRun).toHaveBeenCalledTimes(2);
  });

  it('answers 200 only when a request for a named bot is stored, and takes it again when it was not (PAN-8194)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const github = vi.fn(async () => true);
    setCurrentManagedBotTracker({ github, checked: () => undefined } as never);
    try {
      const { createHmac } = await import('node:crypto');
      for (const event of ['issue_comment', 'pull_request', 'pull_request_review', 'pull_request_review_comment', 'issues']) {
        const body = JSON.stringify({ repository: { full_name: 'test-owner/test-repo' }, action: event });
        const signature = `sha256=${createHmac('sha256', 'test-webhook-secret').update(body, 'utf-8').digest('hex')}`;
        const send = async (): Promise<number> => (await Effect.runPromise(runWebhookHandler(body, { 'x-github-event': event, 'x-hub-signature-256': signature }))).status;
        github.mockClear();
        github.mockRejectedValueOnce(new Error('not stored'));
        expect(await send(), event).toBe(503);
        for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
        expect(await send(), event).toBe(200);
        expect(github).toHaveBeenCalledTimes(2);
      }
      expect(delegateGitHub).not.toHaveBeenCalled();
    } finally {
      setCurrentManagedBotTracker(null);
    }
  });

  it('does not dispatch a signed body whose own timestamps are over a day old (PAN-5701)', async () => {
    const stale = new Date(Date.now() - 25 * 3_600_000).toISOString();
    const body = JSON.stringify({ repository: { full_name: 'test-owner/test-repo' }, action: 'completed', check_run: { completed_at: stale } });
    const { createHmac } = await import('node:crypto');
    const signature = `sha256=${createHmac('sha256', 'test-webhook-secret').update(body, 'utf-8').digest('hex')}`;
    const response = await Effect.runPromise(runWebhookHandler(body, { 'x-github-event': 'check_run', 'x-hub-signature-256': signature }));
    await new Promise((r) => setImmediate(r));
    expect(response.status).toBe(200);
    expect(handleCheckRun).not.toHaveBeenCalled();
  });

  describe('deployment_status (PAN-6518)', () => {
    const sign = async (body: string) => {
      const { createHmac } = await import('node:crypto');
      return `sha256=${createHmac('sha256', 'test-webhook-secret').update(body, 'utf-8').digest('hex')}`;
    };
    const flush = async () => {
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    };

    it('wakes release verification once per signed body', async () => {
      const body = JSON.stringify({
        repository: { full_name: 'test-owner/test-repo' },
        deployment: { id: 12 },
        deployment_status: { id: 205, state: 'failure', updated_at: new Date().toISOString() },
      });
      const signature = await sign(body);
      await Effect.runPromise(runWebhookHandler(body, { 'x-github-event': 'deployment_status', 'x-hub-signature-256': signature }));
      await flush();
      expect(handleDeploymentStatus).toHaveBeenCalledTimes(1);
      expect(handleDeploymentStatus).toHaveBeenCalledWith(JSON.parse(body));

      await Effect.runPromise(runWebhookHandler(body, { 'x-github-event': 'deployment_status', 'x-hub-signature-256': signature }));
      await flush();
      expect(handleDeploymentStatus).toHaveBeenCalledTimes(1);
    });

    it('never treats a green check_suite as a deployment', async () => {
      const body = JSON.stringify({
        repository: { full_name: 'test-owner/test-repo' },
        action: 'completed',
        check_suite: { conclusion: 'success', head_sha: 'a'.repeat(40), updated_at: new Date().toISOString() },
      });
      await Effect.runPromise(runWebhookHandler(body, { 'x-github-event': 'check_suite', 'x-hub-signature-256': await sign(body) }));
      await flush();
      expect(handleCheckSuite).toHaveBeenCalledTimes(1);
      expect(handleDeploymentStatus).not.toHaveBeenCalled();
    });

    it('answers a 25-hour-old deployment_status stale and does not dispatch it', async () => {
      const body = JSON.stringify({
        repository: { full_name: 'test-owner/test-repo' },
        deployment: { id: 12 },
        deployment_status: { id: 205, state: 'success', updated_at: new Date(Date.now() - 25 * 3_600_000).toISOString() },
      });
      const response = await Effect.runPromise(
        runWebhookHandler(body, { 'x-github-event': 'deployment_status', 'x-hub-signature-256': await sign(body) }),
      );
      await flush();
      expect(response.status).toBe(200);
      const raw = (response.body as { body?: Uint8Array } | null)?.body;
      expect(JSON.parse(raw ? new TextDecoder().decode(raw) : '{}')).toMatchObject({ stale: true });
      expect(handleDeploymentStatus).not.toHaveBeenCalled();
    });
  });

  it('answers 503 to a copy that arrives mid-dispatch, and a restart mid-dispatch leaves a redelivery free (PAN-5701)', async () => {
    let finish: () => void = () => {};
    (handleCheckRun as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const body = JSON.stringify({ repository: { full_name: 'test-owner/test-repo' }, action: 'created', check_run: { started_at: new Date().toISOString() } });
    const { createHmac } = await import('node:crypto');
    const signature = `sha256=${createHmac('sha256', 'test-webhook-secret').update(body, 'utf-8').digest('hex')}`;
    const headers = { 'x-github-event': 'check_run', 'x-hub-signature-256': signature };

    expect((await Effect.runPromise(runWebhookHandler(body, headers))).status).toBe(200);
    await new Promise((r) => setImmediate(r));
    const copy = await Effect.runPromise(runWebhookHandler(body, headers));
    expect(copy.status).toBe(503);
    expect(copy.headers['retry-after']).toBe('60');
    // A dashboard restart before the dispatch finished: a fresh guard has no record of it.
    _setWebhookReplayGuardForTests(new SignedReplayGuard(REPLAY_SCOPES.githubWebhook, () => '/nonexistent/webhook-replays.json'));
    expect((await Effect.runPromise(runWebhookHandler(body, headers))).status).toBe(200);
    finish();
    await new Promise((r) => setImmediate(r));
    expect(handleCheckRun).toHaveBeenCalledTimes(2);
  });

  it('logs a dispatch failure and still returns 200 when the handler rejects', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = new Error('boom');
    (handleCheckRun as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(error);

    const body = JSON.stringify({ repository: { full_name: 'test-owner/test-repo' }, action: 'created' });
    const { createHmac } = await import('node:crypto');
    const signature = `sha256=${createHmac('sha256', 'test-webhook-secret').update(body, 'utf-8').digest('hex')}`;

    const response = await Effect.runPromise(runWebhookHandler(body, {
      'x-github-event': 'check_run',
      'x-hub-signature-256': signature,
    }));

    await new Promise((r) => setImmediate(r));

    expect(response.status).toBe(200);
    expect(consoleErrorSpy).toHaveBeenCalledWith('[webhook] Dispatch failed for check_run:', error);

    consoleErrorSpy.mockRestore();
  });

  describe('events about the GitHub App itself (PAN-7657)', () => {
    let number = 0;
    const send = async (event: string, sign = true) => {
      const body = JSON.stringify({ action: 'added', installation: { id: 8, account: { login: 'acme' } }, repositories_added: [{ full_name: `acme/new-${number += 1}` }] });
      const { createHmac } = await import('node:crypto');
      const response = await Effect.runPromise(runWebhookHandler(body, {
        'x-github-event': event, 'x-hub-signature-256': `sha256=${createHmac('sha256', sign ? 'test-webhook-secret' : 'another').update(body, 'utf-8').digest('hex')}`,
      }));
      if (response.status === 200) await eventually(() => expect(forgetAppInstallations).toHaveBeenCalled());
      return response.status;
    };
    beforeEach(() => { forgetAppInstallations.mockClear(); });

    it.each(['installation', 'installation_repositories'])('%s makes Overdeck forget who has the App', async (event) => {
      expect(await send(event)).toBe(200);
      expect(forgetAppInstallations).toHaveBeenCalledTimes(1);
      expect(handleCheckRun).not.toHaveBeenCalled();
    });

    it('takes none with a wrong signature, and no other event without a repository', async () => {
      expect(await send('installation', false)).toBe(401);
      expect(await send('installation_target')).toBe(403);
      expect(await send('check_run')).toBe(403);
      expect(forgetAppInstallations).not.toHaveBeenCalled();
    });

    it('takes none while no secret is set, also when unsigned ones are allowed for development', async () => {
      _resetWebhookSecretForTests();
      mockExistsSync.mockReturnValue(false);
      expect(await send('installation')).toBe(503);
      process.env.OVERDECK_DEV_WEBHOOKS = '1';
      expect(await send('installation')).toBe(403);
      expect(forgetAppInstallations).not.toHaveBeenCalled();
    });
  });

  describe('GitHub issue delegation', () => {
    const body = '{ "repository": { "full_name": "acme/web" }, "action": "created" }';
    async function send(event: string, signed = true) {
      const { createHmac } = await import('node:crypto');
      const signature = 'sha256=' + createHmac('sha256', 'test-webhook-secret').update(body).digest('hex');
      const response = await Effect.runPromise(runWebhookHandler(body, {
        'x-github-event': event,
        'x-hub-signature-256': signed ? signature : undefined,
      }));
      await vi.dynamicImportSettled();
      return response;
    }

    it.each([true, false])('passes the exact body and verified=%s after the existing handler', async (signed) => {
      if (!signed) {
        mockExistsSync.mockReturnValue(false);
        process.env.OVERDECK_DEV_WEBHOOKS = '1';
      }
      expect((await send('issue_comment', signed)).status).toBe(200);
      expect(handleIssueComment).toHaveBeenCalledBefore(delegateGitHub);
      expect(delegateGitHub).toHaveBeenCalledExactlyOnceWith({ event: 'issue_comment', body, verified: signed, payload: JSON.parse(body) });
    });

    it('keeps the issues cadence reset and HTTP 200 when delegation throws', async () => {
      delegateGitHub.mockRejectedValueOnce(new Error('unavailable'));
      expect((await send('issues')).status).toBe(200);
      expect(resetPollCadence).toHaveBeenCalledWith('github', 'acme/web');
      expect(resetPollCadence).toHaveBeenCalledBefore(delegateGitHub);
    });

    it('releases an unavailable delivery and confirms the successful retry', async () => {
      delegateGitHub.mockResolvedValueOnce({ kind: 'unavailable', reason: 'access_unproven' });
      expect((await send('issue_comment')).status).toBe(200);
      expect((await send('issue_comment')).status).toBe(200);
      const replay = await send('issue_comment');
      const raw = (replay.body as { body?: Uint8Array } | null)?.body;
      expect(JSON.parse(new TextDecoder().decode(raw))).toMatchObject({ duplicate: true });
      expect(delegateGitHub).toHaveBeenCalledTimes(2);
    });
  });

  describe('poll cadence reset (PAN-4507)', () => {
    async function send(event: string, more: object = {}) {
      const body = JSON.stringify({ repository: { full_name: 'test-owner/test-repo' }, action: 'edited', ...more });
      const { createHmac } = await import('node:crypto');
      const signature = `sha256=${createHmac('sha256', 'test-webhook-secret').update(body, 'utf-8').digest('hex')}`;
      const response = await Effect.runPromise(runWebhookHandler(body, {
        'x-github-event': event,
        'x-hub-signature-256': signature,
      }));
      await new Promise((r) => setImmediate(r));
      return response;
    }

    it('resets the GitHub poll cadence for an issues event from a tracked repo', async () => {
      const response = await send('issues');

      expect(response.status).toBe(200);
      expect(resetPollCadence).toHaveBeenCalledTimes(1);
      expect(resetPollCadence).toHaveBeenCalledWith('github', 'test-owner/test-repo');
    });

    it.each([
      ['a ticket that is taken over', 'issues', { issue: { number: 1 } }, true, 1, 0],
      ['a comment on a ticket', 'issue_comment', { issue: { number: 1 } }, true, 1, 0],
      ['one that cannot be taken over', 'issues', { issue: { number: 1 } }, false, 1, 1],
      ['a deleted ticket', 'issues', { action: 'deleted', issue: { number: 1 } }, true, 0, 1],
      ['a comment on a pull request', 'issue_comment', { issue: { number: 1, pull_request: {} } }, true, 0, 0],
    ])('reads the list again only for what it cannot take over: %s (PAN-7574)', async (_name, event, more, takes, taken, resets) => {
      takeIssueEvent.mockReset().mockReturnValue(takes);
      resetPollCadence.mockClear();
      expect((await send(event, more)).status).toBe(200);
      expect(takeIssueEvent).toHaveBeenCalledTimes(taken);
      if (taken) expect(takeIssueEvent).toHaveBeenCalledWith('test-owner/test-repo', more.issue);
      expect(resetPollCadence).toHaveBeenCalledTimes(resets);
      takeIssueEvent.mockReset().mockReturnValue(false);
    });

    it.each(['deleted', 'transferred'])('takes a ticket out when it is %s, and reads the list only when that cannot be done (PAN-7656)', async (action) => {
      takeIssueEvent.mockClear();
      for (const [taken, resets, number] of [[true, 0, 7], [false, 1, 8]] as const) {
        dropGitHubIssue.mockReset().mockReturnValue(taken);
        resetPollCadence.mockClear();
        expect((await send('issues', { action, issue: { number } })).status).toBe(200);
        expect(dropGitHubIssue).toHaveBeenCalledWith('test-owner/test-repo', number);
        expect(resetPollCadence).toHaveBeenCalledTimes(resets);
      }
      expect(takeIssueEvent).not.toHaveBeenCalled();
    });

    it('does not reset the cadence for a check_run event', async () => {
      await send('check_run');

      expect(resetPollCadence).not.toHaveBeenCalled();
    });

    it('accepts only PR freshness events from a polyrepo member repo no config names (PAN-6816)', async () => {
      mockRole.mockReturnValue(UNKNOWN);
      vi.mocked(isPolyrepoMemberRepository).mockResolvedValue(true);

      expect((await send('pull_request')).status).toBe(200);
      expect(handlePullRequest).toHaveBeenCalledTimes(1);
      for (const event of ['issues', 'issue_comment', 'deployment_status', 'pull_request_review_comment']) {
        expect((await send(event)).status).toBe(403);
      }
      expect(delegateGitHub).not.toHaveBeenCalled();
      expect(handleDeploymentStatus).not.toHaveBeenCalled();
      vi.mocked(isPolyrepoMemberRepository).mockResolvedValue(false);
    });

    it('rejects an issues event from an untracked repo without a reset', async () => {
      mockRole.mockReturnValue(UNKNOWN);

      const response = await send('issues');

      expect(response.status).toBe(403);
      expect(resetPollCadence).not.toHaveBeenCalled();
    });
  });
});

describe('the GitHub state store takes webhooks (PAN-6698 WI-13)', () => {
  const deliver = async (event: string, payload: object) => {
    const body = JSON.stringify({ repository: { full_name: 'test-owner/test-repo' }, ...payload });
    const { createHmac } = await import('node:crypto');
    const signature = `sha256=${createHmac('sha256', 'test-webhook-secret').update(body, 'utf-8').digest('hex')}`;
    return Effect.runPromise(runWebhookHandler(body, { 'x-github-event': event, 'x-hub-signature-256': signature }));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    _resetWebhookSecretForTests();
    _setWebhookReplayGuardForTests(new SignedReplayGuard(REPLAY_SCOPES.githubWebhook, () => '/nonexistent/webhook-replays.json'));
    mockExistsSync.mockReturnValue(true);
    mockReadFile.mockResolvedValue('test-webhook-secret');
    mockRole.mockReturnValue(KNOWN);
  });

  it.each(['workflow_run', 'push', 'pull_request'])('hands it a %s event', async (event) => {
    const onWebhook = vi.fn();
    const stop = setActiveGitHubState({ onWebhook, headBranchOf: () => null });
    expect((await deliver(event, { after: event })).status).toBe(200);
    stop();
    expect(onWebhook).toHaveBeenCalledWith(event, expect.objectContaining({ after: event }));
  });

  it('a store that throws never stops the event\'s other work', async () => {
    const stop = setActiveGitHubState({ onWebhook: () => { throw new Error('broken'); }, headBranchOf: () => null });
    expect((await deliver('check_run', {})).status).toBe(200);
    stop();
    expect(handleCheckRun).toHaveBeenCalledTimes(1);
  });

  it('ignores a workflow_run delivery older than a day', async () => {
    const onWebhook = vi.fn();
    const stop = setActiveGitHubState({ onWebhook, headBranchOf: () => null });
    await deliver('workflow_run', { workflow_run: { updated_at: '2020-01-01T00:00:00Z' } });
    stop();
    expect(onWebhook).not.toHaveBeenCalled();
  });
});

describe('tickets in one repository and code in another one (PAN-8020)', () => {
  const onWebhook = vi.fn();
  let stop: () => void;
  const deliver = async (repository: string, event: string, payload: object = {}) => {
    const body = JSON.stringify({ repository: { full_name: repository }, ...payload });
    const { createHmac } = await import('node:crypto');
    const signature = `sha256=${createHmac('sha256', 'test-webhook-secret').update(body, 'utf-8').digest('hex')}`;
    const response = await Effect.runPromise(runWebhookHandler(body, { 'x-github-event': event, 'x-hub-signature-256': signature }));
    await new Promise((r) => setImmediate(r));
    return { status: response.status, body: JSON.parse(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body)) as { ignored?: string } };
  };
  const issue = { number: 12, title: 'x' };

  beforeEach(() => {
    vi.clearAllMocks();
    _resetWebhookSecretForTests();
    _setWebhookReplayGuardForTests(new SignedReplayGuard(REPLAY_SCOPES.githubWebhook, () => '/nonexistent/webhook-replays.json'));
    mockExistsSync.mockReturnValue(true);
    mockReadFile.mockResolvedValue('test-webhook-secret');
    mockRole.mockImplementation((name) => ({ code: name === 'o/code', tickets: name === 'o/tickets' }));
    stop = setActiveGitHubState({ onWebhook, headBranchOf: () => null });
  });
  afterEach(() => { stop(); mockRole.mockReturnValue(KNOWN); });

  it.each([
    ['o/code', 'issues', { issue, action: 'closed' }],
    ['o/code', 'issue_comment', { issue }],
    ['o/tickets', 'pull_request', {}],
    ['o/tickets', 'check_run', {}],
    ['o/tickets', 'check_suite', {}],
    ['o/tickets', 'push', {}],
    ['o/tickets', 'issue_comment', { issue: { ...issue, pull_request: {} } }],
  ])('%s: a %s event is answered 200 and changes nothing', async (repository, event, payload) => {
    const { status, body } = await deliver(repository, event, payload);
    expect(status).toBe(200);
    expect(body.ignored).toMatch(/repository$/);
    expect(body.ignored).not.toContain('o/');
    for (const call of [onWebhook, takeIssueEvent, dropGitHubIssue, resetPollCadence, delegateGitHub, handlePullRequest, handleCheckRun, handleCheckSuite, handleIssueComment]) expect(call).not.toHaveBeenCalled();
  });

  it('takes the ticket and its comment over from the tickets repository', async () => {
    takeIssueEvent.mockReturnValue(true);
    expect((await deliver('o/tickets', 'issues', { issue, action: 'edited' })).body.ignored).toBeUndefined();
    expect(takeIssueEvent).toHaveBeenCalledWith('o/tickets', issue);
    await deliver('o/tickets', 'issue_comment', { issue });
    expect(delegateGitHub).toHaveBeenLastCalledWith(expect.objectContaining({ event: 'issue_comment' }));
    takeIssueEvent.mockReturnValue(false);
  });

  it('takes pull requests and the comments on them over from the code repository', async () => {
    await deliver('o/code', 'pull_request');
    await deliver('o/code', 'issue_comment', { issue: { ...issue, pull_request: {} } });
    expect(handlePullRequest).toHaveBeenCalledTimes(1);
    expect(handleIssueComment).toHaveBeenCalledTimes(1);
  });

  it('still refuses a repository that nothing names', async () => {
    expect((await deliver('o/other', 'issues', { issue })).status).toBe(403);
  });
});

describe('one log line a minute for accepted deliveries (PAN-6889)', () => {
  let log: ReturnType<typeof vi.spyOn>;
  let warn: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;
  let sequence = 0;

  /** Every body is different: the replay guard answers an identical one as a duplicate. */
  const newBody = () => JSON.stringify({ repository: { full_name: 'test-owner/test-repo' }, sequence: sequence++ });
  const deliver = async (event: string, body = newBody(), signature?: string) => {
    const { createHmac } = await import('node:crypto');
    const valid = `sha256=${createHmac('sha256', 'test-webhook-secret').update(body, 'utf-8').digest('hex')}`;
    return Effect.runPromise(runWebhookHandler(body, { 'x-github-event': event, 'x-hub-signature-256': signature ?? valid }));
  };
  const settle = () => new Promise((r) => setImmediate(r));

  beforeEach(() => {
    // Only Date: the detached dispatch needs the real setImmediate.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.clearAllMocks();
    _resetWebhookSecretForTests();
    _resetWebhookEventCounterForTests();
    _setWebhookReplayGuardForTests(new SignedReplayGuard(REPLAY_SCOPES.githubWebhook, () => '/nonexistent/webhook-replays.json'));
    mockExistsSync.mockReturnValue(true);
    mockReadFile.mockResolvedValue('test-webhook-secret');
    mockRole.mockReturnValue(KNOWN);
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    log.mockRestore();
    warn.mockRestore();
    error.mockRestore();
    vi.useRealTimers();
  });

  it('logs 42 deliveries in one minute as one line', async () => {
    for (let i = 0; i < 38; i++) await deliver('check_run');
    for (let i = 0; i < 4; i++) await deliver('check_suite');
    expect(log).not.toHaveBeenCalled();

    vi.advanceTimersByTime(60_000);
    await deliver('check_run');
    expect(log.mock.calls).toEqual([['[webhook] 42 events in 60s: test-owner/test-repo check_run=38, check_suite=4']]);
  });

  it('logs a failed dispatch at once, and still counts the delivery', async () => {
    const boom = new Error('boom');
    (handleCheckRun as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(boom);
    await deliver('check_run');
    await settle();
    expect(error).toHaveBeenCalledWith('[webhook] Dispatch failed for check_run:', boom);
    expect(log).not.toHaveBeenCalled();

    vi.advanceTimersByTime(60_000);
    await deliver('check_run');
    expect(log.mock.calls).toEqual([['[webhook] 1 events in 60s: test-owner/test-repo check_run=1']]);
  });

  it('logs a refused signature, a stale and a duplicate delivery at once and does not count them', async () => {
    const body = newBody();
    await deliver('check_run', body);
    await settle();
    await deliver('check_run', body);
    expect(log.mock.calls).toEqual([['[webhook] Duplicate check_run delivery from test-owner/test-repo ignored']]);

    expect((await deliver('check_run', newBody(), 'sha256=bad')).status).toBe(401);
    const old = new Date(Date.now() - 25 * 3_600_000).toISOString();
    await deliver('check_run', JSON.stringify({ repository: { full_name: 'test-owner/test-repo' }, check_run: { completed_at: old } }));
    expect(warn.mock.calls).toEqual([
      ['[webhook] Invalid HMAC signature — rejecting'],
      ['[webhook] Stale check_run delivery from test-owner/test-repo ignored'],
    ]);

    vi.advanceTimersByTime(60_000);
    await deliver('check_run');
    expect(log).toHaveBeenLastCalledWith('[webhook] 1 events in 60s: test-owner/test-repo check_run=1');
  });
});

describe('the test delivery of pan doctor (PAN-7792)', () => {
  let log: ReturnType<typeof vi.spyOn>;
  let warn: ReturnType<typeof vi.spyOn>;
  let onWebhook: ReturnType<typeof vi.fn>;
  let stop: () => void;
  let guard: SignedReplayGuard;

  /** The body and headers doctor sends, unchanged. */
  const deliver = async (repository: string) => {
    const { body, headers } = testDelivery(repository, 'test-webhook-secret');
    return await Effect.runPromise(runWebhookHandler(body, headers));
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.clearAllMocks();
    _resetWebhookSecretForTests();
    _resetWebhookEventCounterForTests();
    guard = new SignedReplayGuard(REPLAY_SCOPES.githubWebhook, () => '/nonexistent/webhook-replays.json');
    _setWebhookReplayGuardForTests(guard);
    mockExistsSync.mockReturnValue(true);
    mockReadFile.mockResolvedValue('test-webhook-secret');
    mockRole.mockImplementation((name) => (name === 'acme/web' ? KNOWN : UNKNOWN));
    onWebhook = vi.fn();
    stop = setActiveGitHubState({ onWebhook, headBranchOf: () => null });
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    stop();
    log.mockRestore();
    warn.mockRestore();
    vi.useRealTimers();
  });

  it('is signed and refused for a repository the dashboard does not accept', async () => {
    expect((await deliver('acme/other')).status).toBe(403);
    expect(warn).toHaveBeenCalledWith('[webhook] Repository not allowed: acme/other');
  });

  it('is answered as stale for an accepted repository, and nothing records it', async () => {
    const claim = vi.spyOn(guard, 'claim');

    const response = await deliver('acme/web');

    expect(response.status).toBe(200);
    expect(await HttpServerResponse.toWeb(response).json()).toEqual({ received: true, stale: true, event: 'ping' });
    expect(claim).not.toHaveBeenCalled();
    expect(onWebhook).not.toHaveBeenCalled();
    // The counter prints a minute when the next delivery arrives, so none was counted.
    vi.advanceTimersByTime(60_000);
    countWebhookEvent('check_run', 'acme/web');
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('events in 60s'));
  });
});
