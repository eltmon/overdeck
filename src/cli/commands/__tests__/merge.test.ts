import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';

const mocks = vi.hoisted(() => ({
  ensureInternalToken: vi.fn(),
}));

vi.mock('../../../lib/internal-token.js', () => ({
  INTERNAL_TOKEN_HEADER: 'x-pan-test-token',
  ensureInternalToken: mocks.ensureInternalToken,
}));

import { DashboardUnreachableError, isConnectionRefused } from '../dashboard-call.js';
import { MERGE_FOLLOW_LIMIT_MS, MERGE_FOLLOW_NO_RUN_LIMIT_MS, mergeCancelCommand, mergeIssueCommand, mergeVoidCommand, registerMergeCommands } from '../merge.js';

describe('merge CLI', () => {
  let fetchImpl: ReturnType<typeof vi.fn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchImpl = vi.fn();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.ensureInternalToken.mockReturnValue('secret-token');
    vi.stubEnv('OVERDECK_DASHBOARD_URL', 'http://dashboard.test/');
    vi.stubEnv('OVERDECK_AGENT_ID', 'conv-flywheel');
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('cancels a pending auto-merge with the internal token', async () => {
    fetchImpl.mockResolvedValue({ ok: true, status: 200, json: async () => ({ issueId: 'PAN-123' }) });

    await mergeCancelCommand('pan-123', fetchImpl as never);

    expect(fetchImpl).toHaveBeenCalledWith('http://dashboard.test/api/merge-train/auto-merge/PAN-123', {
      method: 'DELETE',
      headers: { 'x-pan-test-token': 'secret-token', 'x-overdeck-sender': 'conv-flywheel' },
    });
    expect(logSpy).toHaveBeenCalledWith('Cancelled auto-merge for PAN-123');
    expect(errorSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it('reports when duplicate actionable rows remain after a successful cancel', async () => {
    fetchImpl.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ issueId: 'PAN-123', remainingActionable: 2 }),
    });

    await mergeCancelCommand('PAN-123', fetchImpl as never);

    expect(logSpy).toHaveBeenCalledWith(
      "Cancelled auto-merge for PAN-123 (2 actionable row(s) remain — re-run 'pan merge cancel PAN-123' to clear the next one)",
    );
    expect(errorSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it('prints a non-zero cooldown-expired error when merge is already in progress', async () => {
    fetchImpl.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: 'Auto-merge cooldown has expired for PAN-123; merge is in progress' }),
    });

    await mergeCancelCommand('PAN-123', fetchImpl as never);

    expect(errorSpy).toHaveBeenCalledWith('Auto-merge cooldown has expired for PAN-123; merge is in progress');
    expect(process.exitCode).toBe(1);
  });

  it('prints a non-zero missing-entry error', async () => {
    fetchImpl.mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ error: 'No pending auto-merge for PAN-999' }),
    });

    await mergeCancelCommand('PAN-999', fetchImpl as never);

    expect(errorSpy).toHaveBeenCalledWith('No pending auto-merge for PAN-999');
    expect(process.exitCode).toBe(1);
  });

  it('says that a merge waiting in the queue was cancelled (PAN-7238)', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await mergeCancelCommand('pan-7176', vi.fn(async () => new Response(JSON.stringify({ queued: true, remainingActionable: 0 }))) as never);
    expect(log).toHaveBeenCalledWith('Cancelled the waiting merge of PAN-7176');
  });

  it('registers pan merge cancel <id>', () => {
    const program = new Command();
    registerMergeCommands(program);

    const merge = program.commands.find(command => command.name() === 'merge');
    const cancel = merge?.commands.find(command => command.name() === 'cancel');

    expect(cancel?.registeredArguments.map(argument => argument.name())).toEqual(['id']);
  });

  // PAN-3190: the action handler must not leak Commander's options object into
  // mergeCancelCommand's fetchImpl slot. Invoke through a real Commander parse
  // so a regression here fails this test, not the user.
  it('invokes cancel through the Commander registration', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ issueId: 'PAN-123' }) });
    vi.stubGlobal('fetch', fetchSpy);

    const program = new Command();
    program.exitOverride();
    registerMergeCommands(program);

    await program.parseAsync(['node', 'pan', 'merge', 'cancel', 'pan-123']);

    expect(fetchSpy).toHaveBeenCalledWith('http://dashboard.test/api/merge-train/auto-merge/PAN-123', {
      method: 'DELETE',
      headers: { 'x-pan-test-token': 'secret-token', 'x-overdeck-sender': 'conv-flywheel' },
    });
    expect(logSpy).toHaveBeenCalledWith('Cancelled auto-merge for PAN-123');
    expect(process.exitCode).toBeUndefined();
  });
  describe('pan merge <id> (PAN-5717)', () => {
    const response = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body }) as unknown as Response;

    it('posts the merge door with the internal token through a real Commander parse', async () => {
      const fetchSpy = vi.fn().mockResolvedValue(response(200, { success: true, message: 'Merged PAN-123 into main' }));
      vi.stubGlobal('fetch', fetchSpy);
      const program = new Command();
      program.exitOverride();
      registerMergeCommands(program);

      await program.parseAsync(['node', 'pan', 'merge', 'pan-123']);

      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toMatch(/\/api\/issues\/PAN-123\/merge$/);
      expect(init.method).toBe('POST');
      expect(init.headers).toMatchObject({ 'Content-Type': 'application/json', 'x-pan-test-token': 'secret-token' });
      expect(logSpy).toHaveBeenCalledWith('Merged PAN-123 into main');
      expect(process.exitCode).toBeUndefined();
    });

    it('still routes pan merge cancel <id> to the cancel subcommand', async () => {
      const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ issueId: 'PAN-9' }) });
      vi.stubGlobal('fetch', fetchSpy);
      const program = new Command();
      program.exitOverride();
      registerMergeCommands(program);

      await program.parseAsync(['node', 'pan', 'merge', 'cancel', 'PAN-9']);

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0]![0])).toContain('/api/merge-train/auto-merge/PAN-9');
    });

    it('refuses words in the wrong order (pan merge PAN-9 cancel) without posting anything', async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      const program = new Command();
      program.exitOverride();
      registerMergeCommands(program);
      program.commands.find((command) => command.name() === 'merge')!.exitOverride().configureOutput({ writeErr: () => {} });

      await expect(program.parseAsync(['node', 'pan', 'merge', 'PAN-9', 'cancel'])).rejects.toThrow(/too many arguments/);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('refuses an id that is not issue-shaped (pan merge help) without posting anything', async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      const program = new Command();
      program.exitOverride();
      registerMergeCommands(program);

      await program.parseAsync(['node', 'pan', 'merge', 'help']);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("'help' is not an issue id"));
      expect(process.exitCode).toBe(1);
    });

    it('exits 1 for a bare pan merge, printing help to stderr', async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const program = new Command();
      program.exitOverride();
      registerMergeCommands(program);

      await program.parseAsync(['node', 'pan', 'merge']);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('Usage:'));
      expect(process.exitCode).toBe(1);
    });

    it('exits non-zero with the gate refusal', async () => {
      const call = vi.fn().mockResolvedValue(response(409, { success: false, error: 'PR is not approved at its head' }));
      await mergeIssueCommand('PAN-123', call as never);
      expect(errorSpy).toHaveBeenCalledWith('Merge refused for PAN-123: PR is not approved at its head');
      expect(process.exitCode).toBe(1);
    });

    it('exits non-zero when the dashboard refuses the connection', async () => {
      const call = vi.fn().mockRejectedValue(fetchFailure('ECONNREFUSED'));
      await mergeIssueCommand('PAN-123', call as never);
      expect(errorSpy).toHaveBeenCalledWith('The dashboard is not reachable: fetch failed');
      expect(call).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBe(1);
    });
  });

  // PAN-5809: a live but slow dashboard is not "not reachable"; follow the merge run instead.
  describe('pan merge <id> when the merge request gets no answer (PAN-5809)', () => {
    const START = Date.parse('2026-12-03T12:00:00.000Z');
    const response = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body }) as unknown as Response;
    const queue = (...runs: unknown[]) => response(200, { queues: [], runs });
    const at = (offsetMs: number) => new Date(START + offsetMs).toISOString();

    /** A call whose merge POST fails with `postError`, and whose merge-queue reads answer from `polls` in turn (the last repeats). */
    function dashboard(postError: unknown, polls: Array<Response | Error>) {
      let poll = 0;
      return vi.fn(async (path: string) => {
        if (path.endsWith('/merge')) throw postError;
        const next = polls[Math.min(poll, polls.length - 1)]!;
        poll += 1;
        if (next instanceof Error) throw next;
        return next;
      });
    }

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(START);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('says the merge may still be running on a timeout, then reports the merged outcome', async () => {
      const call = dashboard(fetchFailure('UND_ERR_HEADERS_TIMEOUT'), [
        queue({ issueId: 'PAN-123', phase: 'merging', step: 'rebasing', updatedAt: at(1_000) }),
        queue({ issueId: 'PAN-123', phase: 'merged', updatedAt: at(9_000) }),
      ]);

      const run = mergeIssueCommand('PAN-123', call as never);
      await vi.runAllTimersAsync();
      await run;

      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('the merge may still be running on the dashboard'));
      expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('not reachable'));
      expect(call).toHaveBeenCalledWith('/api/merge-queue', expect.objectContaining({ method: 'GET' }));
      expect(logSpy).toHaveBeenLastCalledWith('Merged PAN-123');
      expect(process.exitCode).toBeUndefined();
    });

    it('reports the failed outcome with its reason after a dropped socket', async () => {
      const call = dashboard(fetchFailure('UND_ERR_SOCKET'), [
        queue({ issueId: 'PAN-123', phase: 'failed', notes: 'Polyrepo post-rebase verification failed for api at api-build', updatedAt: at(4_000) }),
      ]);

      const run = mergeIssueCommand('PAN-123', call as never);
      await vi.runAllTimersAsync();
      await run;

      expect(errorSpy).toHaveBeenCalledWith('Merge failed for PAN-123: Polyrepo post-rebase verification failed for api at api-build');
      expect(process.exitCode).toBe(1);
    });

    it('keeps polling through failed polls and ignores an earlier attempt\'s outcome', async () => {
      const call = dashboard(fetchFailure('UND_ERR_HEADERS_TIMEOUT'), [
        fetchFailure('UND_ERR_HEADERS_TIMEOUT'),
        queue({ issueId: 'PAN-123', phase: 'failed', notes: 'an older attempt', updatedAt: at(-60_000) }),
        queue({ issueId: 'PAN-123', phase: 'verifying', updatedAt: at(12_000) }),
        queue({ issueId: 'PAN-123', phase: 'merged', updatedAt: at(19_000) }),
      ]);

      const run = mergeIssueCommand('PAN-123', call as never);
      await vi.runAllTimersAsync();
      await run;

      expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('an older attempt'));
      expect(logSpy).toHaveBeenLastCalledWith('Merged PAN-123');
      expect(process.exitCode).toBeUndefined();
    });

    it('calls the outcome unknown when no run appears within the bound', async () => {
      const call = dashboard(fetchFailure('UND_ERR_HEADERS_TIMEOUT'), [queue()]);

      const run = mergeIssueCommand('PAN-123', call as never);
      await vi.runAllTimersAsync();
      await run;

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('No merge run for PAN-123 is on the dashboard, so the outcome is unknown'));
      expect(Date.now() - START).toBe(MERGE_FOLLOW_NO_RUN_LIMIT_MS);
      expect(process.exitCode).toBe(1);
    });

    it('calls the outcome unknown when the dashboard stops answering for the bound', async () => {
      const call = dashboard(fetchFailure('UND_ERR_HEADERS_TIMEOUT'), [fetchFailure('ECONNREFUSED')]);

      const run = mergeIssueCommand('PAN-123', call as never);
      await vi.runAllTimersAsync();
      await run;

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('The dashboard has not answered about PAN-123 for 2 minutes, so the outcome of the merge is unknown'));
      expect(Date.now() - START).toBe(MERGE_FOLLOW_NO_RUN_LIMIT_MS);
      expect(process.exitCode).toBe(1);
    });

    it('stops following a run that is still in flight at the limit', async () => {
      const call = dashboard(fetchFailure('UND_ERR_HEADERS_TIMEOUT'), [
        queue({ issueId: 'PAN-123', phase: 'queued', step: 'queued', updatedAt: at(1_000) }),
      ]);

      const run = mergeIssueCommand('PAN-123', call as never);
      await vi.runAllTimersAsync();
      await run;

      expect(errorSpy).toHaveBeenCalledWith('The merge of PAN-123 is still queued (queued) after 20 minutes; follow it on the dashboard.');
      expect(Date.now() - START).toBe(MERGE_FOLLOW_LIMIT_MS);
      expect(process.exitCode).toBe(1);
    });
  });

  describe('pan merge void (PAN-5966)', () => {
    it('posts the generation and reason to the void route and reports the result', async () => {
      const call = vi.fn().mockResolvedValue({
        ok: true, status: 200,
        json: async () => ({ voided: 'uat/min-dune-1128-3', statusReason: 'voided by the operator: gone', stackTeardown: 'done' }),
      });

      await mergeVoidCommand('uat/min-dune-1128-3', { reason: 'gone' }, call as never);

      expect(call).toHaveBeenCalledWith('/api/merge-train/generations/min-dune-1128-3/void', expect.objectContaining({
        method: 'POST', body: { reason: 'gone' },
      }));
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Voided uat/min-dune-1128-3'));
      expect(process.exitCode).toBeUndefined();
    });

    it('reports an already-voided batch as success', async () => {
      const call = vi.fn().mockResolvedValue({
        ok: true, status: 200,
        json: async () => ({ voided: 'uat/x-1', statusReason: 'voided by the operator: gone', stackTeardown: 'skipped', alreadyVoided: true }),
      });

      await mergeVoidCommand('uat/x-1', {}, call as never);

      expect(logSpy).toHaveBeenCalledWith('uat/x-1 was already voided (voided by the operator: gone); nothing changed.');
      expect(process.exitCode).toBeUndefined();
    });

    it('reports a refusal and exits 1', async () => {
      const call = vi.fn().mockResolvedValue({ ok: false, status: 409, json: async () => ({ error: 'uat/x-1 is already promoted' }) });

      await mergeVoidCommand('uat/x-1', {}, call as never);

      expect(errorSpy).toHaveBeenCalledWith('Void refused for uat/x-1: uat/x-1 is already promoted');
      expect(process.exitCode).toBe(1);
    });

    it('rejects a name that is not a generation name without calling the dashboard', async () => {
      const call = vi.fn();

      await mergeVoidCommand('feature/min-1142', {}, call as never);

      expect(call).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it('is registered as `pan merge void <generation> --reason [--abandon-partial]`', async () => {
      const program = new Command();
      registerMergeCommands(program);
      const merge = program.commands.find((c) => c.name() === 'merge')!;
      const voidCmd = merge.commands.find((c) => c.name() === 'void')!;
      expect(voidCmd.options.map((o) => o.long)).toEqual(expect.arrayContaining(['--reason', '--abandon-partial']));
    });

    it('PAN-5995: --abandon-partial posts abandonPartial with the reason and reports the abandon', async () => {
      const call = vi.fn().mockResolvedValue({
        ok: true, status: 200,
        json: async () => ({ voided: 'uat/min-dune-1128-3', statusReason: 'abandoned by the operator while partially promoted (landed: fe@m1; not landed: api): x', stackTeardown: 'done', abandoned: true }),
      });

      await mergeVoidCommand('uat/min-dune-1128-3', { reason: 'x', abandonPartial: true }, call as never);

      expect(call).toHaveBeenCalledWith('/api/merge-train/generations/min-dune-1128-3/void', expect.objectContaining({
        method: 'POST', body: { reason: 'x', abandonPartial: true },
      }));
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Abandoned uat/min-dune-1128-3'));
      expect(process.exitCode).toBeUndefined();
    });

    it('PAN-5995: --abandon-partial without --reason fails before calling the dashboard', async () => {
      const call = vi.fn();

      await mergeVoidCommand('uat/min-dune-1128-3', { abandonPartial: true }, call as never);

      expect(call).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });
  });

  describe('isConnectionRefused (PAN-5809)', () => {
    it('is true only when no connection was made', () => {
      expect(isConnectionRefused(fetchFailure('ECONNREFUSED'))).toBe(true);
      expect(isConnectionRefused(fetchFailure('ENOTFOUND'))).toBe(true);
      expect(isConnectionRefused(fetchFailure('UND_ERR_CONNECT_TIMEOUT'))).toBe(true);
      const aggregate = Object.assign(new Error('connect failed'), {
        errors: [Object.assign(new Error('v6'), { code: 'ECONNREFUSED' })],
      });
      expect(isConnectionRefused(new DashboardUnreachableError('fetch failed', { cause: new TypeError('fetch failed', { cause: aggregate }) }))).toBe(true);
      expect(isConnectionRefused(fetchFailure('UND_ERR_HEADERS_TIMEOUT'))).toBe(false);
      expect(isConnectionRefused(fetchFailure('UND_ERR_SOCKET'))).toBe(false);
      expect(isConnectionRefused(new DashboardUnreachableError('This operation was aborted'))).toBe(false);
    });
  });
});

/** The error `callDashboard` throws when Node's fetch fails with `code` as its cause. */
function fetchFailure(code: string): DashboardUnreachableError {
  return new DashboardUnreachableError('fetch failed', {
    cause: new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) }),
  });
}
