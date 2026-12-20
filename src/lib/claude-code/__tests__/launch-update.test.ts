/**
 * PAN-5108 FR-4/FR-7 end to end: update on refusal through the real
 * runLaunchUpdate and update queue, with only execFile mocked. Kept apart from
 * claude-code.test.ts because mocking node:child_process there would also
 * replace the exec its version tests rely on.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { execFileMock } = vi.hoisted(() => ({ execFileMock: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: execFileMock,
}));

// The real emitter would call the operator's dashboard.
const { emitMock } = vi.hoisted(() => ({ emitMock: vi.fn(async (_entry: { id?: string; message: string }) => true) }));
vi.mock('../../activity-logger.js', () => ({ emitActivityEntryPortable: emitMock }));

import { _resetLaunchUpdateStateForTests } from '../../fleet/harness-auto-update.js';
import { _resetUpdateQueueForTests, runQueuedUpdateCommand } from '../../fleet/harness-update-runner.js';
import { assertClaudeCodeSupportsModel } from '../requirements.js';

const NPM_PLAN = {
  method: 'npm' as const,
  argv: ['/usr/local/bin/npm', 'install', '-g', '--prefix', '/usr/local', '@anthropic-ai/claude-code@latest'],
  display: '/usr/local/bin/npm install -g --prefix /usr/local @anthropic-ai/claude-code@latest',
  runnable: true,
};
const NPM_INSTALL = { method: 'npm' as const, realPath: '/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js', npmPrefix: '/usr/local' };

describe('update on refusal end to end (PAN-5108)', () => {
  beforeEach(() => {
    execFileMock.mockReset();
    emitMock.mockClear();
    _resetLaunchUpdateStateForTests();
    _resetUpdateQueueForTests();
  });

  it('two concurrent launches run the update command once and both proceed', async () => {
    let updated = false;
    execFileMock.mockImplementation((_file: string, _args: string[], _opts: unknown, cb: (e: null, out: string, err: string) => void) => {
      setImmediate(() => {
        updated = true;
        cb(null, 'changed 1 package', '');
      });
      return { stdin: { end: vi.fn() } };
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const deps = {
      readVersion: async () => (updated ? '2.1.300' : '2.1.280'),
      detectInstall: () => NPM_INSTALL,
      upgradePlan: async () => NPM_PLAN,
      resolveRealPath: async (p: string) => p,
      autoUpdateEnabled: async () => true,
    };

    await expect(
      Promise.all([
        assertClaudeCodeSupportsModel('/usr/local/bin/claude', 'claude-sonnet-5-5', deps),
        assertClaudeCodeSupportsModel('/usr/local/bin/claude', 'claude-sonnet-5-5', deps),
      ]),
    ).resolves.toEqual([undefined, undefined]);

    expect(execFileMock).toHaveBeenCalledTimes(1);
    const [file, args, opts] = execFileMock.mock.calls[0]!;
    expect(file).toBe('/usr/local/bin/npm');
    expect(args).toEqual(NPM_PLAN.argv.slice(1));
    expect((opts as { env: NodeJS.ProcessEnv }).env.PATH?.startsWith('/usr/local/bin:')).toBe(true);
    // PAN-6891: only the launch that ran the command writes the start row and its result.
    expect(emitMock).toHaveBeenCalledTimes(2);
    const [start, result] = emitMock.mock.calls.map(([entry]) => entry);
    expect(start!.message).toContain('Claude Code: updating 2.1.280 at /usr/local/bin/claude');
    expect(result!.message).toContain('Claude Code: updated 2.1.280 -> 2.1.300');
    expect(result!.id).toBe(start!.id);
    log.mockRestore();
  });

  it('a launch that joins an in-flight background install of the same argv proceeds once the binary is new enough (review)', async () => {
    let updated = false;
    let finishInstall!: () => void;
    execFileMock.mockImplementation((_file: string, _args: string[], _opts: unknown, cb: (e: null, out: string, err: string) => void) => {
      finishInstall = () => {
        updated = true;
        cb(null, 'changed 1 package', '');
      };
      return { stdin: { end: vi.fn() } };
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    // The background updater (or "Update all") starts the npm install first.
    const background = runQueuedUpdateCommand(NPM_PLAN.argv, { timeoutMs: 600_000, pathDir: '/usr/local/bin' });
    const launch = assertClaudeCodeSupportsModel('/usr/local/bin/claude', 'claude-sonnet-5-5', {
      readVersion: async () => (updated ? '2.1.300' : '2.1.280'),
      detectInstall: () => NPM_INSTALL,
      upgradePlan: async () => NPM_PLAN,
      resolveRealPath: async (p: string) => p,
      autoUpdateEnabled: async () => true,
    });
    await new Promise((r) => setImmediate(r));
    finishInstall();

    await expect(launch).resolves.toBeUndefined();
    await expect(background).resolves.toEqual({ code: 0, output: 'changed 1 package' });
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(emitMock).not.toHaveBeenCalled();
    log.mockRestore();
  });
});
