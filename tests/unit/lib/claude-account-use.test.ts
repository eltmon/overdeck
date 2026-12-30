/**
 * PAN-6360 D-1: the lib seam every use trigger calls.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ClaudeLaunchAccount, ClaudeSignInIdentity, TranscriptAccountEvidence } from '../../../src/lib/claude-account.js';
import {
  ensureOnCurrentClaudeAccount,
  MoveForUseTimeoutError,
  registerStrandedSessionMover,
  runInsideAccountMove,
  type ClaudeAccountUseDeps,
} from '../../../src/lib/claude-account-use.js';

const http = vi.hoisted(() => ({ dashboardFetch: vi.fn() }));
vi.mock('../../../src/lib/dashboard-client/agent-credential.js', () => ({ dashboardFetch: http.dashboardFetch }));

const SIGN_IN: ClaudeSignInIdentity = { accountUuid: 'uuid-current', organizationUuid: 'org-current' };
const OLD_STAMP: ClaudeLaunchAccount = { accountUuid: 'uuid-old', organizationUuid: 'org-old', launchedAt: '2026-12-09T10:00:00.000Z' };
const REFUSED: TranscriptAccountEvidence = { refusedAt: '2026-12-09T11:00:00.000Z' };
const NOT_REFUSED: TranscriptAccountEvidence = { refusedAt: null };

function deps(stamp: ClaudeLaunchAccount | null, evidence: TranscriptAccountEvidence | null, over: Partial<ClaudeAccountUseDeps> = {}): Partial<ClaudeAccountUseDeps> & { askDashboard: ReturnType<typeof vi.fn> } {
  return {
    readSignIn: async () => SIGN_IN,
    readLaunchAccount: async () => stamp,
    readTranscriptEvidence: async () => evidence,
    askDashboard: vi.fn(async () => ({ outcome: 'moved' as const })),
    ...over,
  } as Partial<ClaudeAccountUseDeps> & { askDashboard: ReturnType<typeof vi.fn> };
}

afterEach(() => {
  registerStrandedSessionMover(null);
});

describe('ensureOnCurrentClaudeAccount, out of process (no registered mover)', () => {
  it('an old stamp without a refusal never asks the dashboard (PAN-8182 D-5)', async () => {
    const d = deps(OLD_STAMP, NOT_REFUSED);
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', d)).toEqual({ outcome: 'not-stranded' });
    expect(d.askDashboard).not.toHaveBeenCalled();
  });

  it('no agent state or no transcript never asks the dashboard', async () => {
    const d = deps(OLD_STAMP, null);
    expect(await ensureOnCurrentClaudeAccount('conv-1', 'message', d)).toEqual({ outcome: 'not-stranded' });
    expect(d.askDashboard).not.toHaveBeenCalled();
  });

  it('a refusal older than the stamp never asks the dashboard', async () => {
    const d = deps({ ...OLD_STAMP, launchedAt: '2026-12-09T12:00:00.000Z' }, REFUSED);
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', d)).toEqual({ outcome: 'not-stranded' });
    expect(d.askDashboard).not.toHaveBeenCalled();
  });

  it('signed out is not-stranded', async () => {
    const d = deps(OLD_STAMP, REFUSED, { readSignIn: async () => null });
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', d)).toEqual({ outcome: 'not-stranded' });
    expect(d.askDashboard).not.toHaveBeenCalled();
  });

  it.each([['with a stamp', OLD_STAMP], ['without a stamp', null]])('a refusal %s asks the dashboard and answers its outcome', async (_name, stamp) => {
    const d = deps(stamp, REFUSED);
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'resume', d)).toEqual({ outcome: 'moved' });
    expect(d.askDashboard).toHaveBeenCalledWith('agent-pan-1', 'resume');
  });

  it('a dashboard that did not answer, or refused (403), is skipped so delivery goes ahead', async () => {
    const d = deps(OLD_STAMP, REFUSED, { askDashboard: async () => null });
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', d)).toEqual({ outcome: 'skipped' });
  });

  it('a client timeout mid-move is failed, not skipped, so the caller does not deliver (FR-8)', async () => {
    const d = deps(OLD_STAMP, REFUSED, { askDashboard: async () => { throw new MoveForUseTimeoutError(); } });
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', d)).toEqual({ outcome: 'failed', error: expect.stringContaining('3 minutes') });
  });

  it('an error in the check is skipped, never thrown', async () => {
    const d = deps(OLD_STAMP, REFUSED, { readSignIn: async () => { throw new Error('unreadable'); } });
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', d)).toEqual({ outcome: 'skipped' });
  });
});

describe('ensureOnCurrentClaudeAccount, in the dashboard', () => {
  it('uses the registered mover without the transcript pre-check', async () => {
    const mover = vi.fn(async () => ({ outcome: 'not-stranded' as const }));
    registerStrandedSessionMover(mover);
    const d = deps(null, REFUSED);

    expect(await ensureOnCurrentClaudeAccount('conv-1', 'composer', d)).toEqual({ outcome: 'not-stranded' });
    expect(mover).toHaveBeenCalledWith('conv-1', 'composer');
    expect(d.askDashboard).not.toHaveBeenCalled();
  });

  it('inside a move it is skipped, so a move never waits on itself', async () => {
    const mover = vi.fn(async () => ({ outcome: 'moved' as const }));
    registerStrandedSessionMover(mover);

    const outcome = await runInsideAccountMove(() => ensureOnCurrentClaudeAccount('agent-pan-1', 'message'));

    expect(outcome).toEqual({ outcome: 'skipped' });
    expect(mover).not.toHaveBeenCalled();
  });
});

describe('ensureOnCurrentClaudeAccount over HTTP (the default askDashboard)', () => {
  const refused = { readSignIn: async () => SIGN_IN, readLaunchAccount: async () => OLD_STAMP, readTranscriptEvidence: async () => REFUSED };

  it('posts the key and trigger and answers the dashboard outcome', async () => {
    http.dashboardFetch.mockResolvedValueOnce(new Response(JSON.stringify({ outcome: 'moved' }), { status: 200 }));

    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', refused)).toEqual({ outcome: 'moved' });
    expect(http.dashboardFetch).toHaveBeenCalledWith('/api/plan-usage/accounts/move-for-use', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ key: 'agent-pan-1', trigger: 'message' }),
    }));
  });

  it('a 403 (an isolated agent\'s token) is skipped', async () => {
    http.dashboardFetch.mockResolvedValueOnce(new Response('{}', { status: 403 }));
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', refused)).toEqual({ outcome: 'skipped' });
  });

  it('an outcome this version does not know (an older dashboard\'s busy) is skipped, so delivery goes ahead', async () => {
    http.dashboardFetch.mockResolvedValueOnce(new Response(JSON.stringify({ outcome: 'busy' }), { status: 200 }));
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', refused)).toEqual({ outcome: 'skipped' });
  });

  it('a dashboard that is not listening is skipped', async () => {
    http.dashboardFetch.mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', refused)).toEqual({ outcome: 'skipped' });
  });

  it('a connection dropped after the request was sent is failed, so nothing is delivered mid-move', async () => {
    http.dashboardFetch.mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }));
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', refused)).toEqual({
      outcome: 'failed',
      error: 'The connection to the dashboard dropped during the account move',
    });
  });
});

describe('ensureOnCurrentClaudeAccount with the agent\'s real files', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'claude-account-use-home-'));
    vi.stubEnv('OVERDECK_HOME', home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  function writeAgent(records: object[]): void {
    const transcript = join(home, 'session-1.jsonl');
    writeFileSync(transcript, records.map((record) => JSON.stringify(record)).join('\n'));
    const dir = join(home, 'agents', 'agent-pan-1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'state.json'), JSON.stringify({
      id: 'agent-pan-1', issueId: 'PAN-1', workspace: home, harness: 'claude-code', role: 'work',
      model: 'claude-sonnet-5', status: 'running', startedAt: '2026-12-09T09:00:00.000Z',
    }));
    writeFileSync(join(dir, 'sessions.json'), `${JSON.stringify({
      sessionId: 'session-1', at: '2026-12-09T09:00:00.000Z', source: 'hook', harness: 'claude-code', path: transcript,
    })}\n`);
  }

  const files = { readSignIn: async () => SIGN_IN };
  const refusal = { type: 'assistant', timestamp: '2026-12-09T11:00:00.000Z', isApiErrorMessage: true, apiError: 'stored_login_refused' };

  it('asks the dashboard when the transcript ends in a refusal', async () => {
    writeAgent([refusal]);
    const askDashboard = vi.fn(async () => ({ outcome: 'moved' as const }));
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', { ...files, askDashboard })).toEqual({ outcome: 'moved' });
  });

  it('does not ask when a normal reply is newest, or for a key without agent state', async () => {
    writeAgent([refusal, { type: 'assistant', timestamp: '2026-12-09T11:05:00.000Z', message: { content: 'Done.' } }]);
    const askDashboard = vi.fn(async () => ({ outcome: 'moved' as const }));
    expect(await ensureOnCurrentClaudeAccount('agent-pan-1', 'message', { ...files, askDashboard })).toEqual({ outcome: 'not-stranded' });
    expect(await ensureOnCurrentClaudeAccount('conv-1', 'message', { ...files, askDashboard })).toEqual({ outcome: 'not-stranded' });
    expect(askDashboard).not.toHaveBeenCalled();
  });
});
