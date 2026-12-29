/**
 * PAN-4268: resolveAgentPaneIo binds one agent's pane reads and navigation keys
 * to the backend that holds it, and falls back to tmux on a Herdr host whose
 * agent Herdr does not hold — the same fallback deliverAgentMessage takes.
 */
import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TmuxError } from '../../errors.js';

import type { TerminalBackend } from '../types.js';

const capturePane = vi.hoisted(() => vi.fn(async (_id: string, _lines?: number) => 'tmux screen'));
const sendRawKeystroke = vi.hoisted(() => vi.fn());
const tmuxExecAsync = vi.hoisted(() => vi.fn(async (_args: string[], _options?: unknown) => ({ stdout: '', stderr: '' })));
const findHerdrAgentPane = vi.hoisted(() =>
  vi.fn(async (_id: string): Promise<{ paneId: string; terminalId: string; workspaceId: string } | null> => null),
);
const readHerdrPaneText = vi.hoisted(() => vi.fn(async (_paneId: string, _lines: number, _source?: string) => 'herdr screen'));
const herdrCall = vi.hoisted(() => vi.fn(async (_method: string, _params: unknown) => ({})));

vi.mock('../../tmux.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tmux.js')>()),
  capturePane,
  sendRawKeystroke,
  tmuxExecAsync,
}));
vi.mock('../herdr.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../herdr.js')>()),
  findHerdrAgentPane,
  readHerdrPaneText,
}));
vi.mock('../herdr-api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../herdr-api.js')>()),
  getHerdrApiClient: () => ({ call: herdrCall }),
}));

const { resolveAgentPaneIo } = await import('../agent-pane-io.js');

const tmuxHost = { name: 'tmux' } as TerminalBackend;
const herdrHost = { name: 'herdr' } as TerminalBackend;

describe('resolveAgentPaneIo', () => {
  beforeEach(() => {
    capturePane.mockClear();
    sendRawKeystroke.mockReset();
    sendRawKeystroke.mockReturnValue(Effect.void);
    tmuxExecAsync.mockClear();
    findHerdrAgentPane.mockReset();
    findHerdrAgentPane.mockResolvedValue(null);
    readHerdrPaneText.mockClear();
    herdrCall.mockClear();
  });

  it('uses tmux capture-pane and send-keys on a tmux host', async () => {
    const io = await resolveAgentPaneIo('conv-x', tmuxHost);
    expect(io.backend).toBe('tmux');
    await expect(io.read(60)).resolves.toBe('tmux screen');
    expect(capturePane).toHaveBeenCalledWith('conv-x', 60);
    await io.sendKey('Down');
    expect(sendRawKeystroke).toHaveBeenCalledWith('conv-x', 'Down', 'input-target');
    expect(findHerdrAgentPane).not.toHaveBeenCalled();
  });

  it('uses the Herdr pane on a Herdr host that holds it', async () => {
    findHerdrAgentPane.mockResolvedValue({ paneId: 'p-1', terminalId: 't-1', workspaceId: 'w-1' });
    const io = await resolveAgentPaneIo('conv-x', herdrHost);
    expect(io.backend).toBe('herdr');
    await expect(io.read(60)).resolves.toBe('herdr screen');
    expect(readHerdrPaneText).toHaveBeenCalledWith('p-1', 60, 'visible');
    await io.sendKey('Down');
    expect(herdrCall).toHaveBeenCalledWith('pane.send_keys', { pane_id: 'p-1', keys: ['down'] });
    expect(capturePane).not.toHaveBeenCalled();
    expect(sendRawKeystroke).not.toHaveBeenCalled();
  });

  it('falls back to tmux on a Herdr host that holds no pane for the agent', async () => {
    const io = await resolveAgentPaneIo('conv-legacy', herdrHost);
    expect(io.backend).toBe('tmux');
    expect(findHerdrAgentPane).toHaveBeenCalledWith('conv-legacy');
    await io.read(60);
    expect(capturePane).toHaveBeenCalledWith('conv-legacy', 60);
    await io.sendKey('Escape');
    expect(sendRawKeystroke).toHaveBeenCalledWith('conv-legacy', 'Escape', 'input-target');
  });

  it('rejects sendKey with the TmuxError that sendRawKeystroke fails with', async () => {
    const error = new TmuxError({ command: 'send-raw-key', message: "can't find session: conv-x" });
    sendRawKeystroke.mockReturnValue(Effect.fail(error));
    const io = await resolveAgentPaneIo('conv-x', tmuxHost);
    await expect(io.sendKey('Down')).rejects.toBe(error);
  });

  describe('pressSendNow', () => {
    it('sends exactly one pane.send_keys call for the send-now chord on a Herdr pane', async () => {
      findHerdrAgentPane.mockResolvedValue({ paneId: 'p-1', terminalId: 't-1', workspaceId: 'w-1' });
      const io = await resolveAgentPaneIo('conv-x', herdrHost);
      await io.pressSendNow();
      expect(herdrCall).toHaveBeenCalledTimes(1);
      expect(herdrCall).toHaveBeenCalledWith('pane.send_keys', { pane_id: 'p-1', keys: ['ctrl+x', 'ctrl+s'] });
    });

    it('sends exactly one tmux send-keys call for the send-now chord on a tmux host', async () => {
      const io = await resolveAgentPaneIo('conv-x', tmuxHost);
      await io.pressSendNow();
      expect(tmuxExecAsync).toHaveBeenCalledTimes(1);
      const [args] = tmuxExecAsync.mock.calls[0]!;
      expect(args.slice(0, 2)).toEqual(['send-keys', '-t']);
      expect(args.slice(-2)).toEqual(['C-x', 'C-s']);
      expect(sendRawKeystroke).not.toHaveBeenCalled();
    });

    it('falls back to the tmux send-keys call on a Herdr host that holds no pane for the agent', async () => {
      const io = await resolveAgentPaneIo('conv-legacy', herdrHost);
      await io.pressSendNow();
      expect(tmuxExecAsync).toHaveBeenCalledTimes(1);
      const [args] = tmuxExecAsync.mock.calls[0]!;
      expect(args.slice(0, 2)).toEqual(['send-keys', '-t']);
      expect(args.slice(-2)).toEqual(['C-x', 'C-s']);
      expect(herdrCall).not.toHaveBeenCalled();
    });
  });
});
