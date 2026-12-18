import { afterEach, describe, expect, it, vi } from 'vitest';

const EXIT_SENTINEL = new Error('exitCli sentinel');
const exitCli = vi.fn(async (_code: number) => {
  throw EXIT_SENTINEL;
});

vi.mock('../../../src/cli/exit.js', () => ({ exitCli: (code: number) => exitCli(code) }));

vi.mock('../../../src/lib/prereqs/jq.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/prereqs/jq.js')>();
  return { ...actual, ensureJqInstalled: vi.fn() };
});

const { ensureJqInstalled } = await import('../../../src/lib/prereqs/jq.js');
const { setupHooksCommand } = await import('../../../src/cli/commands/setup/hooks.js');

describe('setupHooksCommand jq gate (PAN-6656)', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('a failed jq outcome exits 1 with the outcome message and fix, and the output never mentions sudo', async () => {
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    vi.mocked(ensureJqInstalled).mockResolvedValue({
      status: 'failed',
      message: 'Could not download jq 1.8.1 from https://…: HTTP 503',
      fix: 'Check network access to github.com, then run pan install again',
    });

    // 1. setupHooksCommand rejects with the sentinel; exitCli was called with 1; the
    // console output contains the outcome's message and fix.
    await expect(setupHooksCommand({ harness: 'claude-code' })).rejects.toBe(EXIT_SENTINEL);
    expect(exitCli).toHaveBeenCalledWith(1);
    const output = logs.join('\n');
    expect(output).toContain('Could not download jq 1.8.1 from https://…: HTTP 503');
    expect(output).toContain('Check network access to github.com, then run pan install again');

    // 2. In the same run, the console output never contains sudo.
    expect(output).not.toContain('sudo');

    logSpy.mockRestore();
  });
});
