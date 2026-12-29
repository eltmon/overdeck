import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';

const execFileMock = vi.hoisted(() => vi.fn());

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFile: execFileMock,
  };
});

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    writeFile: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock('../../src/lib/config-yaml.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/config-yaml.js')>();
  return {
    ...actual,
    loadConfigSync: () => ({ config: { tmux: { configMode: 'inherit-user' } } }),
  };
});

/** Verbatim resume-gate menu from tests/lib/pane-choice-menu.test.ts. */
const RESUME_GATE_MENU = [
  'This session is 4h 5m old and 146.9k tokens.',
  '',
  'Resuming the full session will consume a substantial portion of your usage limits. We recommend resuming from a summary.',
  '',
  '❯ 1. Resume from summary (recommended)',
  '  2. Resume full session as-is',
  "  3. Don't ask me again",
  '',
  'Enter to confirm · Esc to cancel',
].join('\n');

const PERMISSION_PROMPT = [
  '─────────────────────────────',
  ' Bash command',
  '',
  '   touch /tmp/x',
  '',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. No',
  '',
  ' Esc to cancel · Tab to amend',
].join('\n');

const CLEAR_COMPOSER = [
  '● All done — the full task list is closed out.',
  '',
  '─────────────────────────────',
  '❯ ',
  '─────────────────────────────',
].join('\n');

/**
 * PAN-3261: the live gate is still up, but transcript output has rendered below
 * it, so the bottom-anchored detector no longer recognises the menu. This is
 * what every post-paste snapshot looked like during the conv/1599 incident.
 */
const MENU_BURIED_UNDER_OUTPUT = [
  RESUME_GATE_MENU,
  '',
  '● Monitor "web deploy after 6GB memory bump" stream ended',
].join('\n');

const PAYLOAD = 'CONVERSATION RESUME:\nverify-line-payload';
const VERIFY_LINE = 'verify-line-payload';

type Scenario = 'permission-with-copy' | 'permission-after-paste' | 'permission-after-submit' | 'menu' | 'composer' | 'verified' | 'menu-buried-after-paste' | 'permission';

function installTmuxScenario(scenario: Scenario): void {
  let submitted = false;
  let pasted = false;

  execFileMock.mockImplementation(
    (_command: string, args: string[], _options: unknown, callback: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
      const subcommand = args[0];
      if (subcommand === 'send-keys' && args.at(-1) === 'C-m') {
        submitted = true;
      }
      if (subcommand === 'paste-buffer') {
        pasted = true;
      }

      let stdout = '';
      if (subcommand === 'capture-pane') {
        if (scenario === 'menu') stdout = RESUME_GATE_MENU;
        if (scenario === 'permission') stdout = PERMISSION_PROMPT;
        // An earlier copy of the message, still in the scrollback above the prompt.
        if (scenario === 'permission-with-copy') stdout = `❯ ${VERIFY_LINE}\n\n${PERMISSION_PROMPT}`;
        if (scenario === 'permission-after-paste') stdout = pasted ? `❯ ${VERIFY_LINE}\n\n${PERMISSION_PROMPT}` : CLEAR_COMPOSER;
        if (scenario === 'permission-after-submit') stdout = submitted ? `❯ ${VERIFY_LINE}\n\n${PERMISSION_PROMPT}` : `${CLEAR_COMPOSER}\n${VERIFY_LINE}`;
        if (scenario === 'composer') stdout = CLEAR_COMPOSER;
        if (scenario === 'verified') stdout = submitted ? CLEAR_COMPOSER : `${CLEAR_COMPOSER}\n${VERIFY_LINE}`;
        if (scenario === 'menu-buried-after-paste') stdout = pasted ? MENU_BURIED_UNDER_OUTPUT : RESUME_GATE_MENU;
      }

      callback(null, { stdout, stderr: '' });
    },
  );
}

function enterCalls(): unknown[][] {
  return execFileMock.mock.calls.filter(([, args]) => (
    Array.isArray(args)
    && args[0] === 'send-keys'
    && args[1] === '-t'
    && args[2] === '=conv-test:'
    && args[3] === 'C-m'
  ));
}

describe('sendKeys blocking-menu guard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    execFileMock.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('rejects without typing when a blocking menu is on screen', async () => {
    installTmuxScenario('menu');
    const { MessageDeliveryFailed, sendKeys } = await import('../../src/lib/tmux.js');

    const delivery = Effect.runPromise(sendKeys('conv-test', PAYLOAD));
    const rejection = expect(delivery).rejects.toBeInstanceOf(MessageDeliveryFailed);
    await vi.advanceTimersByTimeAsync(3_500);

    await rejection;
    expect(enterCalls()).toHaveLength(0);
  });

  it.each(['permission', 'permission-with-copy'] as const)('types nothing at all into a permission prompt: %s (PAN-7057)', async (scenario) => {
    installTmuxScenario(scenario);
    const { MessageDeliveryFailed, sendKeys } = await import('../../src/lib/tmux.js');

    for (const text of ['1', 'ok', PAYLOAD]) {
      const rejection = expect(Effect.runPromise(sendKeys('conv-test', text))).rejects.toBeInstanceOf(MessageDeliveryFailed);
      await vi.advanceTimersByTimeAsync(4_000);
      await rejection;
    }
    const typed = execFileMock.mock.calls.filter(([, args]) => ['paste-buffer', 'send-keys'].includes((args as string[])[0]!));
    expect(typed).toEqual([]);
  });

  it('withholds Enter from a prompt that comes up while the paste settles (PAN-7057)', async () => {
    installTmuxScenario('permission-after-paste');
    const { MessageDeliveryFailed, sendKeys } = await import('../../src/lib/tmux.js');
    const rejection = expect(Effect.runPromise(sendKeys('conv-test', PAYLOAD))).rejects.toBeInstanceOf(MessageDeliveryFailed);
    await vi.advanceTimersByTimeAsync(4_000);
    await rejection;
    expect(enterCalls()).toHaveLength(0);
  });

  it('does not resend Enter onto a prompt that the submitted message led to (PAN-7057)', async () => {
    installTmuxScenario('permission-after-submit');
    const { sendKeys } = await import('../../src/lib/tmux.js');
    const delivery = Effect.runPromise(sendKeys('conv-test', PAYLOAD));
    await vi.advanceTimersByTimeAsync(5_000);
    await delivery;
    expect(enterCalls()).toHaveLength(1);
  });

  it('rejects when the menu was live before the paste but output has since buried it (PAN-3261)', async () => {
    installTmuxScenario('menu-buried-after-paste');
    const { MessageDeliveryFailed, sendKeys } = await import('../../src/lib/tmux.js');

    const delivery = Effect.runPromise(sendKeys('conv-test', PAYLOAD));
    const rejection = expect(delivery).rejects.toBeInstanceOf(MessageDeliveryFailed);
    await vi.advanceTimersByTimeAsync(3_500);

    await rejection;
    expect(enterCalls()).toHaveLength(0);
  });

  it('preserves fail-open submission for an idle composer when paste verification fails', async () => {
    installTmuxScenario('composer');
    const { sendKeys } = await import('../../src/lib/tmux.js');

    const delivery = Effect.runPromise(sendKeys('conv-test', PAYLOAD));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3_500);

    await expect(delivery).resolves.toBeUndefined();
    expect(enterCalls()).toHaveLength(1);
  });

  it('submits once when the pasted verify line is visible', async () => {
    installTmuxScenario('verified');
    const { sendKeys } = await import('../../src/lib/tmux.js');

    const delivery = Effect.runPromise(sendKeys('conv-test', PAYLOAD));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(delivery).resolves.toBeUndefined();
    expect(enterCalls()).toHaveLength(1);
  });
});
