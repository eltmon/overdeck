/**
 * PAN-8345: the dialog for development channels is dismissed in the pane that
 * shows it, Herdr or tmux, also when Herdr learns of the pane late.
 */
import { Effect } from 'effect';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({ backend: 'herdr' as 'herdr' | 'tmux' }));
const findHerdrAgentPane = vi.hoisted(() => vi.fn());
const readHerdrPaneText = vi.hoisted(() => vi.fn());
const herdrCall = vi.hoisted(() => vi.fn());
const capturePane = vi.hoisted(() => vi.fn());
const sendRawKeystroke = vi.hoisted(() => vi.fn());

vi.mock('../../tmux.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tmux.js')>()),
  capturePane,
  sendRawKeystroke,
}));
vi.mock('../../terminal-backends/launch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../terminal-backends/launch.js')>()),
  resolveLaunchBackend: async () => ({ name: host.backend }),
}));
vi.mock('../../terminal-backends/herdr.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../terminal-backends/herdr.js')>()),
  findHerdrAgentPane,
  readHerdrPaneText,
}));
vi.mock('../../terminal-backends/herdr-api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../terminal-backends/herdr-api.js')>()),
  getHerdrApiClient: () => ({ call: herdrCall }),
}));

const { dismissDevChannelsDialog } = await import('../supervisor-channels.js');
const { resolveAgentPaneIo } = await import('../../terminal-backends/agent-pane-io.js');

const DIALOG = 'WARNING: Loading development channels\n ❯ 1. I am using this for local development\n';

/** The dialog stays until the pane got `needed` Enters. */
let presses = 0;
let needed = 1;
const screen = async (): Promise<string> => (presses >= needed ? '> ready\n' : DIALOG);

async function dismiss(): Promise<boolean> {
  let returned = false;
  const done = dismissDevChannelsDialog('agent-x').then(() => { returned = true; });
  await vi.advanceTimersByTimeAsync(21_000);
  await Promise.race([done, Promise.resolve()]);
  return returned;
}

// The resolver imports its backends on first use, which fake timers do not wait for.
beforeAll(async () => {
  findHerdrAgentPane.mockResolvedValue(null);
  capturePane.mockResolvedValue('');
  await (await resolveAgentPaneIo('warm-up', { name: 'herdr' } as never)).read(1);
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  host.backend = 'herdr';
  presses = 0;
  needed = 1;
  findHerdrAgentPane.mockReset().mockResolvedValue(null);
  readHerdrPaneText.mockReset().mockImplementation(screen);
  herdrCall.mockReset().mockImplementation(async () => { presses += 1; return {}; });
  capturePane.mockReset().mockResolvedValue('');
  sendRawKeystroke.mockReset().mockImplementation(() => Effect.sync(() => { presses += 1; }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('dismissDevChannelsDialog', () => {
  it('presses Enter in a Herdr pane that appears at the third poll, until the dialog is gone', async () => {
    findHerdrAgentPane
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ paneId: 'p-1', terminalId: 't-1', workspaceId: 'w-1' });
    needed = 2;

    await expect(dismiss()).resolves.toBe(true);
    expect(herdrCall.mock.calls).toEqual([
      ['pane.send_keys', { pane_id: 'p-1', keys: ['enter'] }],
      ['pane.send_keys', { pane_id: 'p-1', keys: ['enter'] }],
    ]);
    expect(findHerdrAgentPane).toHaveBeenCalledTimes(3);
    expect(sendRawKeystroke).not.toHaveBeenCalled();
  });

  it('presses Enter in a tmux pane with its caller label', async () => {
    host.backend = 'tmux';
    capturePane.mockImplementation(screen);

    await expect(dismiss()).resolves.toBe(true);
    expect(sendRawKeystroke.mock.calls).toEqual([['agent-x', 'Enter', 'channels:dismiss-dev-dialog']]);
    expect(herdrCall).not.toHaveBeenCalled();
  });

  it('returns after 20 s and sends no key when no dialog shows', async () => {
    host.backend = 'tmux';
    capturePane.mockResolvedValue('> ready\n');
    let returned = false;
    const done = dismissDevChannelsDialog('agent-x').then(() => { returned = true; });

    await vi.advanceTimersByTimeAsync(19_000);
    expect(returned).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    await done;

    expect(sendRawKeystroke).not.toHaveBeenCalled();
    expect(herdrCall).not.toHaveBeenCalled();
  });
});
