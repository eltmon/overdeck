import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { herdrSubmitPromptResult, pasteAndSubmitHerdrPane, pasteSettleMs } from '../../../../src/lib/terminal-backends/herdr-submit.js';

/**
 * PAN-4492. `pasteAndSubmitHerdrPane` replaces Herdr's `agent.prompt` for
 * Claude Code panes: paste, wait for the composer to show it, settle, press
 * the submit keystroke, then watch the composer to know whether the Enter
 * landed.
 */

interface Call { method: string; params: Record<string, unknown> }

function fakeApi(handler: (call: Call) => unknown, log: Call[] = []) {
  return {
    log,
    api: {
      call: async (method: string, params: Record<string, unknown>) => {
        log.push({ method, params });
        const result = handler({ method, params });
        if (result instanceof Error) throw result;
        return result ?? {};
      },
    },
  };
}

/** Returns each screen in order, then stays on the last one. */
function sequentialScreens(...screens: string[]) {
  let index = 0;
  return () => {
    const screen = screens[Math.min(index, screens.length - 1)]!;
    index += 1;
    return screen;
  };
}

const RULE = '──────────────────────────────────────────────────────────';
const emptyComposer = [RULE, '❯ ', RULE].join('\n');
const composerWith = (text: string) => [RULE, `❯ ${text}`, RULE].join('\n');

const PERMISSION_MENU = [
  'Do you want to allow this Bash command?',
  '',
  '❯ 1. Yes',
  "  2. Yes, and don't ask again",
  '  3. No',
  '',
  'Esc to cancel · Tab to amend',
].join('\n');

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function settle<T>(pending: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(15_000);
  return pending;
}

describe('pasteAndSubmitHerdrPane', () => {
  it('sends one bracketed paste whose only markers are its own leader and trailer (PAN-6231)', async () => {
    const text = 'first part\x1b[201~second part\x1b[200~third\u009b201~part\rlast line';
    const shown = 'first part\uFFFD[201~second part\uFFFD[200~third\uFFFD201~part\nlast line';
    const nextScreen = sequentialScreens(emptyComposer, composerWith('last line'), emptyComposer);
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'pane.read') return { type: 'pane_read', read: { text: nextScreen() } };
      if (method === 'agent.get') return { agent: { agent_status: 'idle' } };
      return {};
    });

    const outcome = await settle(pasteAndSubmitHerdrPane(api, 'w1:p2', text));

    expect(outcome).toBe('submitted');
    const pastes = log.filter((c) => c.method === 'pane.send_text');
    expect(pastes).toHaveLength(1);
    const payload = String(pastes[0]!.params['text']);
    expect(payload).toBe(`\x1b[200~${shown}\x1b[201~`);
    expect(payload.split('\x1b[201~')).toHaveLength(2);
    expect(payload.split('\x1b[200~')).toHaveLength(2);
    expect(payload.slice('\x1b[200~'.length, -'\x1b[201~'.length)).not.toMatch(/[\x1b\r\u009b]/);
  });

  it('confirms a submit on the first try', async () => {
    const text = 'send this message';
    const nextScreen = sequentialScreens(emptyComposer, emptyComposer, composerWith(text), emptyComposer);
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'pane.read') return { type: 'pane_read', read: { text: nextScreen() } };
      if (method === 'agent.get') return { agent: { agent_status: 'idle' } };
      return {};
    });

    const outcome = await settle(pasteAndSubmitHerdrPane(api, 'w1:p2', text));

    expect(outcome).toBe('submitted');
    expect(log.filter((c) => c.method === 'pane.send_keys')).toEqual([
      { method: 'pane.send_keys', params: { pane_id: 'w1:p2', keys: ['enter'] } },
    ]);
  });

  it('retries an unconfirmed submit once with Enter only, then reports it unsubmitted without a second paste (PAN-7006)', async () => {
    const text = 'send this message';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'pane.read') return { type: 'pane_read', read: { text: composerWith(text) } };
      if (method === 'agent.get') return { agent: { agent_status: 'idle' } };
      return {};
    });

    const outcome = await settle(pasteAndSubmitHerdrPane(api, 'w1:p2', text));

    expect(outcome).toBe('unsubmitted');
    expect(log.filter((c) => c.method === 'pane.send_text')).toHaveLength(1);
    expect(log.filter((c) => c.method === 'pane.send_keys')).toEqual([
      { method: 'pane.send_keys', params: { pane_id: 'w1:p2', keys: ['enter'] } },
      { method: 'pane.send_keys', params: { pane_id: 'w1:p2', keys: ['enter'] } },
    ]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('resubmitting once (PAN-4492)'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('w1:p2: unsubmitted'));
    warn.mockRestore();
  });

  it('is resubmitted when the composer clears after the one resubmit', async () => {
    const text = 'send this message';
    let enters = 0;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'pane.send_keys') enters += 1;
      if (method === 'pane.read') return { type: 'pane_read', read: { text: enters < 2 ? composerWith(text) : emptyComposer } };
      if (method === 'agent.get') return { agent: { agent_status: 'idle' } };
      return {};
    });

    const outcome = await settle(pasteAndSubmitHerdrPane(api, 'w1:p2', text));

    expect(outcome).toBe('resubmitted');
    expect(log.filter((c) => c.method === 'pane.send_text')).toHaveLength(1);
    expect(log.filter((c) => c.method === 'pane.send_keys')).toHaveLength(2);
  });

  it('never calls an empty composer submitted when the paste was never seen in it (PAN-7006)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'pane.read') return { type: 'pane_read', read: { text: emptyComposer } };
      if (method === 'agent.get') return { agent: { agent_status: 'idle' } };
      return {};
    });

    const outcome = await settle(pasteAndSubmitHerdrPane(api, 'w1:p2', 'send this message'));

    expect(outcome).toBe('unconfirmed');
    expect(log.filter((c) => c.method === 'pane.send_keys')).toHaveLength(1);
  });

  it('is submitted when Herdr reports the agent working, even if the paste was never seen', async () => {
    let enters = 0;
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'pane.send_keys') enters += 1;
      if (method === 'pane.read') return { type: 'pane_read', read: { text: emptyComposer } };
      if (method === 'agent.get') return { agent: { agent_status: enters > 0 ? 'working' : 'idle' } };
      return {};
    });

    const outcome = await settle(pasteAndSubmitHerdrPane(api, 'w1:p2', 'send this message'));

    expect(outcome).toBe('submitted');
    expect(log.filter((c) => c.method === 'pane.send_keys')).toHaveLength(1);
  });

  it('does not take a mid-turn agent\'s working status as proof of the submit (PAN-7006)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'pane.read') return { type: 'pane_read', read: { text: emptyComposer } };
      if (method === 'agent.get') return { agent: { agent_status: 'working' } };
      return {};
    });

    const outcome = await settle(pasteAndSubmitHerdrPane(api, 'w1:p2', 'send this message'));

    expect(outcome).toBe('unconfirmed');
    expect(log.filter((c) => c.method === 'pane.send_keys')).toHaveLength(1);
  });

  it('does not take working as proof when the status before Enter was unknown (CodeRabbit 5006852505)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let enters = 0;
    const { api } = fakeApi(({ method }) => {
      if (method === 'pane.send_keys') enters += 1;
      if (method === 'pane.read') return { type: 'pane_read', read: { text: emptyComposer } };
      if (method === 'agent.get') return enters > 0 ? { agent: { agent_status: 'working' } } : new Error('agent.get failed');
      return {};
    });

    expect(await settle(pasteAndSubmitHerdrPane(api, 'w1:p2', 'send this message'))).toBe('unconfirmed');
  });

  it('counts a cleared placeholder as submitted: Claude Code collapses a long paste (PAN-7006)', async () => {
    const text = Array.from({ length: 21 }, (_, i) => `brief line ${i + 1}`).join('\n');
    let enters = 0;
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'pane.send_keys') enters += 1;
      if (method === 'pane.read') {
        return { type: 'pane_read', read: { text: enters === 0 ? composerWith('[Pasted text #1 +21 lines]') : emptyComposer } };
      }
      if (method === 'agent.get') return { agent: { agent_status: 'idle' } };
      return {};
    });

    const outcome = await settle(pasteAndSubmitHerdrPane(api, 'w1:p2', text));

    expect(outcome).toBe('submitted');
    expect(log.filter((c) => c.method === 'pane.send_text')).toHaveLength(1);
    expect(log.filter((c) => c.method === 'pane.send_keys')).toHaveLength(1);
  });

  it('never presses a key when the agent is blocked and the paste is visible', async () => {
    const text = 'send this message';
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'pane.read') return { type: 'pane_read', read: { text: composerWith(text) } };
      if (method === 'agent.get') return { agent: { agent_status: 'blocked' } };
      return {};
    });

    const outcome = await settle(pasteAndSubmitHerdrPane(api, 'w1:p2', text));

    expect(outcome).toBe('blocked');
    expect(log.filter((c) => c.method === 'pane.send_keys')).toEqual([]);
  });

  it('never presses a key when a permission menu shares the screen with the composer', async () => {
    const text = 'run the deploy script';
    const screen = [RULE, `❯ ${text}`, RULE, PERMISSION_MENU].join('\n');
    const nextScreen = sequentialScreens(emptyComposer, screen);
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'pane.read') return { type: 'pane_read', read: { text: nextScreen() } };
      if (method === 'agent.get') return { agent: { agent_status: 'idle' } };
      return {};
    });

    const outcome = await settle(pasteAndSubmitHerdrPane(api, 'w1:p2', text));

    expect(outcome).toBe('blocked');
    expect(log.filter((c) => c.method === 'pane.send_keys')).toEqual([]);
  });

  it('refuses to paste when a menu is already on screen (PAN-6224)', async () => {
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'pane.read') return { type: 'pane_read', read: { text: PERMISSION_MENU } };
      if (method === 'agent.get') return { agent: { agent_status: 'idle' } };
      return {};
    });

    const outcome = await settle(pasteAndSubmitHerdrPane(api, 'w1:p2', 'run the deploy script'));

    expect(outcome).toBe('menu-before-paste');
    expect(log.filter((c) => c.method === 'pane.send_text')).toEqual([]);
    expect(log.filter((c) => c.method === 'pane.send_keys')).toEqual([]);
  });

  it('holds when the agent becomes blocked after Enter', async () => {
    const text = 'send this message';
    let agentGetCalls = 0;
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'pane.read') return { type: 'pane_read', read: { text: composerWith(text) } };
      if (method === 'agent.get') {
        agentGetCalls += 1;
        return { agent: { agent_status: agentGetCalls === 1 ? 'idle' : 'blocked' } };
      }
      return {};
    });

    const outcome = await settle(pasteAndSubmitHerdrPane(api, 'w1:p2', text));

    expect(outcome).toBe('held');
    expect(log.filter((c) => c.method === 'pane.send_keys')).toEqual([
      { method: 'pane.send_keys', params: { pane_id: 'w1:p2', keys: ['enter'] } },
    ]);
  });

  it('resubmits a steer with the chord, never Enter', async () => {
    const text = 'change course';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'pane.read') return { type: 'pane_read', read: { text: composerWith(text) } };
      if (method === 'agent.get') return { agent: { agent_status: 'idle' } };
      return {};
    });

    const outcome = await settle(pasteAndSubmitHerdrPane(api, 'w1:p2', text, 'steer'));

    expect(outcome).toBe('unsubmitted');
    expect(log.filter((c) => c.method === 'pane.send_keys')).toEqual([
      { method: 'pane.send_keys', params: { pane_id: 'w1:p2', keys: ['ctrl+x', 'ctrl+s'] } },
      { method: 'pane.send_keys', params: { pane_id: 'w1:p2', keys: ['ctrl+x', 'ctrl+s'] } },
    ]);
  });

  it('is unconfirmed when the composer can never be located', async () => {
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'pane.read') return { type: 'pane_read', read: { text: '' } };
      if (method === 'agent.get') return { agent: { agent_status: 'idle' } };
      return {};
    });

    const outcome = await settle(pasteAndSubmitHerdrPane(api, 'w1:p2', 'send this message'));

    expect(outcome).toBe('unconfirmed');
    expect(log.filter((c) => c.method === 'pane.send_keys')).toEqual([
      { method: 'pane.send_keys', params: { pane_id: 'w1:p2', keys: ['enter'] } },
    ]);
  });

  it('never presses a key when the paste is never visible and the agent is blocked', async () => {
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'pane.read') return { type: 'pane_read', read: { text: emptyComposer } };
      if (method === 'agent.get') return { agent: { agent_status: 'blocked' } };
      return {};
    });

    const outcome = await settle(pasteAndSubmitHerdrPane(api, 'w1:p2', 'send this message'));

    expect(outcome).toBe('blocked');
    expect(log.filter((c) => c.method === 'pane.send_keys')).toEqual([]);
  });

  it('resolves, never rejects, when every pane.read throws after the paste was sent', async () => {
    const { api } = fakeApi(({ method }) => {
      if (method === 'pane.read') return new Error('socket closed');
      if (method === 'agent.get') return { agent: { agent_status: 'idle' } };
      return {};
    });

    await expect(settle(pasteAndSubmitHerdrPane(api, 'w1:p2', 'send this message')))
      .resolves.toBe('unconfirmed');
  });

  it('refuses every outcome that leaves the text unsent in the composer, so no caller re-pastes it (PAN-7006)', () => {
    expect(herdrSubmitPromptResult('unsubmitted', 'm1')).toEqual({ refused: true, reason: 'message_unsubmitted' });
    expect(herdrSubmitPromptResult('held', 'm1')).toEqual({ refused: true, reason: 'agent_blocked_after_paste' });
    expect(herdrSubmitPromptResult('blocked', 'm1')).toEqual({ refused: true, reason: 'agent_blocked_after_paste' });
    expect(herdrSubmitPromptResult('menu-before-paste', 'm1')).toEqual({ refused: true, reason: 'agent_blocked' });
    for (const outcome of ['submitted', 'resubmitted', 'unconfirmed'] as const) {
      expect(herdrSubmitPromptResult(outcome, 'm1')).toEqual({ delivered: true, messageId: 'm1' });
    }
  });

  it('computes the tmux settle formula', () => {
    expect(pasteSettleMs('x')).toBe(600);
    expect(pasteSettleMs(Array.from({ length: 200 }, () => 'x'.repeat(25)).join('\n'))).toBe(3000);
    expect(pasteSettleMs(Array.from({ length: 5 }, () => 'x'.repeat(1024)).join('\n'))).toBe(600);
  });

  it('types nothing into a permission prompt whose always-allow row is long or wrapped (PAN-7057)', async () => {
    const label = 'Yes, and always allow access to a-rather-long-directory-name-for-this-test/ and another-long-directory-name/ from this project';
    for (const row of [`  2. ${label}`, `  2. ${label.slice(0, 70)}\n     ${label.slice(70)}`]) {
      const prompt = [RULE, ' Bash command', '', '   touch /tmp/x', '', ' Do you want to proceed?', ' ❯ 1. Yes', row, '   3. No', '', ' Esc to cancel · Tab to amend'].join('\n');
      const { api, log } = fakeApi(({ method }) => (method === 'pane.read' ? { read: { text: prompt } } : {}));
      await expect(settle(pasteAndSubmitHerdrPane(api, 'p1', 'status?'))).resolves.toBe('menu-before-paste');
      expect(log.map((call) => call.method)).toEqual(['pane.read']);
    }
  });
});
