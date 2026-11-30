import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';

const mocks = vi.hoisted(() => ({
  ensureInternalToken: vi.fn(),
}));

vi.mock('../../../lib/internal-token.js', () => ({
  INTERNAL_TOKEN_HEADER: 'x-pan-test-token',
  ensureInternalToken: mocks.ensureInternalToken,
}));

import { mergeCancelCommand, mergeIssueCommand, registerMergeCommands } from '../merge.js';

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
      headers: { 'x-pan-test-token': 'secret-token' },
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
      headers: { 'x-pan-test-token': 'secret-token' },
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

    it('exits non-zero when the dashboard does not answer', async () => {
      const { DashboardUnreachableError } = await import('../dashboard-call.js');
      const call = vi.fn().mockRejectedValue(new DashboardUnreachableError('ECONNREFUSED'));
      await mergeIssueCommand('PAN-123', call as never);
      expect(errorSpy).toHaveBeenCalledWith('The dashboard is not reachable: ECONNREFUSED');
      expect(process.exitCode).toBe(1);
    });
  });
});
