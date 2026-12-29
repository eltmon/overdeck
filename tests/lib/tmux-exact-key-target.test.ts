/**
 * PAN-7970: raw keys go to the exact tmux pane. tmux matches a bare `-t name`
 * against session names by prefix, so a key for a session that is gone would
 * reach a sibling such as `<name>-review`.
 */
import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const execFileMock = vi.hoisted(() => vi.fn());

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFile: execFileMock,
  };
});

vi.mock('../../src/lib/config-yaml.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/config-yaml.js')>();
  return {
    ...actual,
    loadConfigSync: () => ({ config: { tmux: { configMode: 'inherit-user' } } }),
  };
});

const { sendRawKeystroke } = await import('../../src/lib/tmux.js');
const { TmuxError } = await import('../../src/lib/errors.js');

type ExecCallback = (err: Error | null, stdout: string, stderr: string) => void;

let sessions: string[] = [];
let received: Array<{ session: string; keys: string[] }> = [];

/** Resolve `-t` as tmux does: `=name:` is exact, a bare name also matches by prefix. */
function resolveTarget(target: string): string | undefined {
  if (target.startsWith('=')) return sessions.find((name) => name === target.slice(1).replace(/:$/, ''));
  return sessions.find((name) => name === target) ?? sessions.find((name) => name.startsWith(target));
}

function fakeTmux(_command: string, args: string[], _options: unknown, callback: ExecCallback): void {
  const at = args.indexOf('-t');
  if (at >= 0) {
    const target = args[at + 1]!;
    const session = resolveTarget(target);
    if (!session) {
      callback(new Error(`can't find session: ${target.replace(/^=|:$/g, '')}`), '', '');
      return;
    }
    if (args[0] === 'send-keys' || args[0] === 'paste-buffer') {
      received.push({ session, keys: args[0] === 'send-keys' ? args.slice(at + 2) : ['<paste>'] });
    }
  }
  callback(null, '', '');
}

beforeEach(() => {
  sessions = [];
  received = [];
  execFileMock.mockReset();
  execFileMock.mockImplementation(fakeTmux);
});

describe('sendRawKeystroke exact target', () => {
  it('emits one send-keys call for the exact pane, and only the named session gets the key', async () => {
    sessions = ['agent-x-1-review', 'agent-x-1'];

    await Effect.runPromise(sendRawKeystroke('agent-x-1', '2'));

    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(execFileMock.mock.calls[0]![1]).toEqual(['send-keys', '-t', '=agent-x-1:', '2']);
    expect(received).toEqual([{ session: 'agent-x-1', keys: ['2'] }]);
  });

  it('fails when the session is gone and sends nothing to a sibling with the same prefix', async () => {
    sessions = ['agent-x-1-review'];

    const error = await Effect.runPromise(Effect.flip(sendRawKeystroke('agent-x-1', '2')));

    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(execFileMock.mock.calls[0]![1]).toEqual(['send-keys', '-t', '=agent-x-1:', '2']);
    expect(received).toEqual([]);
    expect(error).toBeInstanceOf(TmuxError);
    expect(error.command).toBe('send-raw-key');
    expect(error.message).toBe("can't find session: agent-x-1");
  });

  it('rejects a Promise caller with the TmuxError itself', async () => {
    const rejection = await Effect.runPromise(sendRawKeystroke('agent-x-1', '2')).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(rejection).toBeInstanceOf(TmuxError);
    expect(rejection).toMatchObject({ command: 'send-raw-key', message: "can't find session: agent-x-1" });
  });

  it('refuses an invalid session name before tmux is called', async () => {
    const error = await Effect.runPromise(Effect.flip(sendRawKeystroke('=agent-x-1:', '2')));

    expect(error.command).toBe('send-raw-key');
    expect(execFileMock).not.toHaveBeenCalled();
  });
});
