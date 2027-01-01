/**
 * PAN-8345: Stop presses Escape in the pane that holds the conversation, Herdr
 * or tmux, and answers ok only for a key that somebody got. The liveness door
 * and the pane resolver are the real ones; the backends are mocked.
 */
import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({ backend: 'herdr' as 'herdr' | 'tmux' }));
const findHerdrAgentPane = vi.hoisted(() => vi.fn());
const probeHerdrAgentLiveness = vi.hoisted(() => vi.fn());
const herdrCall = vi.hoisted(() => vi.fn(async (_method: string, _params: unknown) => ({})));
const sendRawKeystroke = vi.hoisted(() => vi.fn());
const tmuxExecAsync = vi.hoisted(() => vi.fn());
const tmuxSessions = vi.hoisted(() => new Set<string>());
const isHarnessProcessAlive = vi.hoisted(() => vi.fn());

vi.mock('../conversations.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../conversations.js')>()),
  getConversationByName: (name: string) => ({ name, tmuxSession: `conv-${name}`, harness: 'pi', status: 'active' }),
}));
vi.mock('../../tmux.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tmux.js')>()),
  sendRawKeystroke,
  tmuxExecAsync,
  isHarnessProcessAlive,
  sessionExists: (name: string) => Effect.succeed(tmuxSessions.has(name)),
}));
vi.mock('../../host-tools.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../host-tools.js')>()),
  resolveHostTool: () => '/usr/bin/tmux',
}));
vi.mock('../../tmux-session-snapshot.js', () => ({ tmuxSessionNameSnapshot: async () => tmuxSessions }));
vi.mock('../../terminal-backends/select.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../terminal-backends/select.js')>()),
  hostTerminalBackendName: async () => host.backend,
}));
vi.mock('../../terminal-backends/launch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../terminal-backends/launch.js')>()),
  resolveLaunchBackend: async () => ({ name: host.backend }),
}));
vi.mock('../../terminal-backends/herdr.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../terminal-backends/herdr.js')>()),
  findHerdrAgentPane,
  probeHerdrAgentLiveness,
}));
vi.mock('../../terminal-backends/herdr-api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../terminal-backends/herdr-api.js')>()),
  getHerdrApiClient: () => ({ call: herdrCall }),
}));

const { handleConversationAbort } = await import('../conversation-delivery.js');

const NO_TERMINAL = 'Stop reached nobody: no running agent was found in the terminal of this conversation.';
const KEY_NOT_SENT = 'Stop may not have reached the agent. Try again, or press Esc in the Terminal tab.';

async function abort(): Promise<{ status: number; body: unknown }> {
  const response = await handleConversationAbort('pi-abort');
  const body = (response.body as { body: Uint8Array }).body;
  return { status: response.status, body: JSON.parse(new TextDecoder().decode(body)) };
}

function inHerdr(): void {
  findHerdrAgentPane.mockResolvedValue({ paneId: 'p-1', terminalId: 't-1', workspaceId: 'w-1' });
  probeHerdrAgentLiveness.mockResolvedValue({ kind: 'alive' });
}

function inTmux(): void {
  tmuxSessions.add('conv-pi-abort');
  isHarnessProcessAlive.mockResolvedValue(true);
}

beforeEach(() => {
  host.backend = 'herdr';
  tmuxSessions.clear();
  findHerdrAgentPane.mockReset().mockResolvedValue(null);
  probeHerdrAgentLiveness.mockReset().mockResolvedValue({ kind: 'absent' });
  herdrCall.mockReset().mockResolvedValue({});
  sendRawKeystroke.mockReset().mockReturnValue(Effect.void);
  tmuxExecAsync.mockReset();
  isHarnessProcessAlive.mockReset().mockResolvedValue(false);
});

describe('handleConversationAbort', () => {
  it('presses Escape once in the Herdr pane and nothing in tmux', async () => {
    inHerdr();

    await expect(abort()).resolves.toEqual({ status: 200, body: { ok: true, key: 'Escape' } });
    expect(herdrCall).toHaveBeenCalledTimes(1);
    expect(herdrCall).toHaveBeenCalledWith('pane.send_keys', { pane_id: 'p-1', keys: ['esc'] });
    expect(sendRawKeystroke).not.toHaveBeenCalled();
    expect(tmuxExecAsync).not.toHaveBeenCalled();
  });

  it.each(['tmux', 'herdr'] as const)('presses Escape once in tmux on a %s host that holds no Herdr pane', async (backend) => {
    host.backend = backend;
    inTmux();

    await expect(abort()).resolves.toEqual({ status: 200, body: { ok: true, key: 'Escape' } });
    expect(sendRawKeystroke).toHaveBeenCalledTimes(1);
    expect(sendRawKeystroke).toHaveBeenCalledWith('conv-pi-abort', 'Escape', 'conversation-abort');
    expect(herdrCall).not.toHaveBeenCalled();
  });

  it.each([
    ['no pane and no session', () => {}],
    ['a Herdr pane back at its shell', () => probeHerdrAgentLiveness.mockResolvedValue({ kind: 'exited' })],
    ['a dead tmux pane', () => { tmuxSessions.add('conv-pi-abort'); }],
    ['a dead tmux pane on a tmux host', () => { host.backend = 'tmux'; tmuxSessions.add('conv-pi-abort'); }],
  ])('answers 409 and sends no key for %s', async (_case, arrange) => {
    arrange();

    await expect(abort()).resolves.toEqual({ status: 409, body: { error: NO_TERMINAL, code: 'no-terminal' } });
    expect(herdrCall).not.toHaveBeenCalled();
    expect(sendRawKeystroke).not.toHaveBeenCalled();
  });

  it('answers 503 when the key press throws', async () => {
    inHerdr();
    herdrCall.mockRejectedValue(new Error('herdr socket closed'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(abort()).resolves.toEqual({ status: 503, body: { error: KEY_NOT_SENT, code: 'key-not-sent' } });
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});
