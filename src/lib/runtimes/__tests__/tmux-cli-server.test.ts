/**
 * PAN-5743 (PAN-1798): tmuxCreateSession starts the managed tmux server in its own unit
 * before `new-session`, so a session never founds the server with its spawn's environment.
 * Both the server start and tmux itself are mocked; no real socket is touched.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const order = vi.hoisted(() => [] as string[]);

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const execFile = (() => { throw new Error('use the promisified form'); }) as unknown as typeof actual.execFile;
  (execFile as unknown as Record<symbol, unknown>)[promisify.custom] = async (file: string, args: string[]) => {
    order.push(`${file} ${args.includes('new-session') ? 'new-session' : args[0]}`);
    return { stdout: '', stderr: '' };
  };
  return { ...actual, execFile };
});

vi.mock('../../tmux.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tmux.js')>()),
  ensureOverdeckTmuxServerAsync: vi.fn(async () => { order.push('ensure-server'); }),
}));

const { tmuxCreateSession } = await import('../tmux-cli.js');
const { ensureOverdeckTmuxServerAsync } = await import('../../tmux.js');

beforeEach(() => { order.length = 0; vi.mocked(ensureOverdeckTmuxServerAsync).mockClear(); });

describe('tmuxCreateSession (PAN-5743)', () => {
  it('ensures the managed server before it creates the session', async () => {
    await tmuxCreateSession('agent-x', '/tmp', 'true', { EXTRA: 'value' });
    expect(order).toEqual(['ensure-server', 'tmux new-session']);
  });

  it('starts the server with the scrubbed child env, never the spawn env', async () => {
    await tmuxCreateSession('agent-x', '/tmp', 'true', { KIMI_API_KEY: 'sk-fixture' });
    const env = vi.mocked(ensureOverdeckTmuxServerAsync).mock.calls[0]![0];
    expect(env['KIMI_API_KEY']).toBeUndefined();
  });
});
