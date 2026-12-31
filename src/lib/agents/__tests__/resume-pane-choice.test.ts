import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const herdrApi = vi.hoisted(() => ({ call: vi.fn() }));

// The Herdr socket client is the only seam: the real `readHerdrPaneText` and
// `sendHerdrPaneKeys` run against it, so the test sees the exact requests.
vi.mock('../../terminal-backends/herdr-api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../terminal-backends/herdr-api.js')>();
  return { ...actual, getHerdrApiClient: () => herdrApi };
});

import type { Role } from '../role.js';
import { deliverPastResumeQuestion, prepareAutonomousAgentResumePane } from '../resume-pane-choice.js';
import { MessageDeliveryFailed } from '../../errors.js';
import { ClaudeResumeExitError, waitForClaudeResumeSurface } from '../../overdeck/claude-readiness.js';
import type { AgentPaneRef } from '../../terminal-backends/types.js';
import { CLAUDE_ACCOUNT_DIALOG, CLAUDE_COPY_CONFIRMATION } from '../../../../tests/fixtures/claude-account-dialog.js';
import {
  CLAUDE_RESUME_QUESTION_NEW,
  CLAUDE_RESUME_QUESTION_OLD,
} from '../../../../tests/fixtures/claude-resume-question.js';

const PERMISSION_REASON = 'Claude Code shows a permission prompt, and Overdeck does not answer it by itself';

/** A permission prompt as Claude Code draws it: a top rule, the tool title, the command. */
const DRAWN_PERMISSION_PROMPT = [
  '─'.repeat(60),
  ' Bash command',
  '',
  '   rm -rf build',
  '',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  "   2. Yes, and don't ask again",
  '   3. No',
  '',
  ' Esc to cancel · Tab to amend',
].join('\n');

const PERMISSION_MENU = [
  'Claude needs your permission to use Bash',
  '',
  '❯ 1. Yes',
  '  2. No',
  '',
  'Enter to confirm · Esc to cancel',
].join('\n');

const BASH_PERMISSION_MENU = [
  'Do you want to allow this Bash command?',
  '',
  '❯ 1. Yes',
  "  2. Yes, and don't ask again",
  '  3. No',
  '',
  'Esc to cancel · Tab to amend',
].join('\n');

const CLEAR_COMPOSER = [
  '● Resumed from a compacted summary.',
  '',
  '─────────────────────────────',
  '❯ ',
  '─────────────────────────────',
].join('\n');

function paneDeps(initialPane: string, afterAnswer = CLEAR_COMPOSER) {
  let captureCount = 0;
  return {
    capture: vi.fn(async () => {
      captureCount += 1;
      return captureCount < 3 ? initialPane : afterAnswer;
    }),
    sessionExists: vi.fn(async () => true),
    sendKey: vi.fn(async () => undefined),
    sleep: vi.fn(async () => undefined),
  };
}

const SCREENS = [
  ['old', CLAUDE_RESUME_QUESTION_OLD],
  ['new', CLAUDE_RESUME_QUESTION_NEW],
] as const;
const ROLES_BY_SCREEN = SCREENS.flatMap(([words, screen]) => (
  (['work', 'review', 'test', 'strike'] as Role[]).map((role) => [role, words, screen] as const)
));

describe('prepareAutonomousAgentResumePane (PAN-3636)', () => {
  it.each(ROLES_BY_SCREEN)(
    'selects Resume from summary for autonomous %s agents on the %s screen',
    async (role, _words, screen) => {
      const deps = paneDeps(screen);

      const result = await prepareAutonomousAgentResumePane('agent-pan-3411', role, deps);

      expect(result).toEqual({ ready: true, action: 'resumed-from-summary' });
      expect(deps.sendKey.mock.calls.map(([, key]) => key)).toEqual(['Enter']);
    },
  );

  it.each([
    ['the full-session option', ['❯ 1. Resume from summary (recommended)', "  2. Don't ask again"]],
    ['a recommended summary option', ['❯ 1. Resume from summary', '  2. Resume full session as-is', "  3. Don't ask again"]],
  ])('sends no key to a menu that lacks %s', async (_missing, rows) => {
    const deps = paneDeps([...rows, '', 'Enter to confirm · Esc to cancel'].join('\n'));

    const result = await prepareAutonomousAgentResumePane('agent-pan-3411', 'work', deps);

    expect(result.ready).toBe(false);
    expect(deps.sendKey).not.toHaveBeenCalled();
  });

  it('passes through immediately when the resumed session already has a composer', async () => {
    const deps = paneDeps(CLEAR_COMPOSER);

    const result = await prepareAutonomousAgentResumePane('agent-pan-3411', 'work', deps);

    expect(result).toEqual({ ready: true, action: 'clear' });
    expect(deps.sendKey).not.toHaveBeenCalled();
  });

  it('does not auto-answer arbitrary permission or AUQ menus', async () => {
    const deps = paneDeps(PERMISSION_MENU);

    const result = await prepareAutonomousAgentResumePane('agent-pan-3411', 'work', deps);

    expect(result).toEqual({ ready: false, reason: expect.stringContaining('Overdeck does not answer this question') });
    expect(deps.sendKey).not.toHaveBeenCalled();
  });

  it('names a permission prompt and sends it no key (PAN-8357)', async () => {
    const deps = paneDeps(DRAWN_PERMISSION_PROMPT);

    const result = await prepareAutonomousAgentResumePane('agent-pan-3411', 'work', deps);

    expect(result).toEqual({ ready: false, reason: PERMISSION_REASON });
    expect(deps.sendKey).not.toHaveBeenCalled();
  });

  it('does not auto-answer the resume gate for roles outside the autonomous delivery set', async () => {
    const deps = paneDeps(CLAUDE_RESUME_QUESTION_OLD);

    const result = await prepareAutonomousAgentResumePane('agent-pan-3411-plan', 'plan', deps);

    expect(result).toEqual({
      ready: false,
      reason: `Claude Code asks "This session is 4h 5m old and 146.9k tokens." (choices: Resume from summary; Resume full session as-is; Don't ask me again), and an agent with the role plan may not answer it by itself`,
    });
    expect(deps.sendKey).not.toHaveBeenCalled();
  });

  it('does not auto-answer the account dialog (PAN-6224)', async () => {
    const deps = paneDeps(CLAUDE_ACCOUNT_DIALOG);

    const result = await prepareAutonomousAgentResumePane('agent-pan-3411', 'work', deps);

    expect(result).toEqual({
      ready: false,
      reason: expect.stringMatching(/^Claude Code asks ".+" \(choices: .+\), and Overdeck does not answer this question by itself$/),
    });
    expect(deps.sendKey).not.toHaveBeenCalled();
  });

  it('does not auto-answer the copy confirmation (PAN-6224)', async () => {
    const deps = paneDeps(CLAUDE_COPY_CONFIRMATION);

    const result = await prepareAutonomousAgentResumePane('agent-pan-3411', 'work', deps);

    expect(result).toEqual({
      ready: false,
      reason: expect.stringMatching(/^Claude Code asks ".+" \(choices: .+\), and Overdeck does not answer this question by itself$/),
    });
    expect(deps.sendKey).not.toHaveBeenCalled();
  });

  it('fails closed when the typed pane-choice door cannot dismiss the menu', async () => {
    const deps = paneDeps(CLAUDE_RESUME_QUESTION_OLD, CLAUDE_RESUME_QUESTION_OLD);

    const result = await prepareAutonomousAgentResumePane('agent-pan-3411', 'work', deps);

    expect(result).toEqual({
      ready: false,
      reason: 'Overdeck chose "Resume from summary", but the question did not go away: Keystrokes were sent but the menu is still on screen — answer it from the terminal',
    });
    expect(deps.sendKey).toHaveBeenCalledWith('agent-pan-3411', 'Enter');
  });
});

describe('prepareAutonomousAgentResumePane on a Herdr pane (review of #3992, M2)', () => {
  const pane: AgentPaneRef = {
    backend: 'herdr',
    workspaceId: 'w1',
    paneId: 'w1:p7',
    terminalId: 'term-7',
    agentName: 'agent-pan-3960',
  };

  beforeEach(() => {
    herdrApi.call.mockReset();
  });

  function herdrScreens(...screens: string[]): void {
    let reads = 0;
    herdrApi.call.mockImplementation(async (method: string) => {
      if (method === 'pane.read') {
        const screen = screens[Math.min(reads, screens.length - 1)]!;
        reads += 1;
        return { type: 'pane_read', read: { text: screen } };
      }
      if (method === 'pane.send_keys') return {};
      throw new Error(`unexpected herdr call ${method}`);
    });
  }

  it.each(SCREENS)('selects Resume from summary with one pane.send_keys on the %s screen', async (_words, screen) => {
    herdrScreens(screen, screen, CLEAR_COMPOSER);

    const result = await prepareAutonomousAgentResumePane('agent-pan-3960', 'work', {
      pane,
      sleep: async () => undefined,
    });

    expect(result).toEqual({ ready: true, action: 'resumed-from-summary' });
    expect(herdrApi.call).toHaveBeenCalledWith(
      'pane.read',
      expect.objectContaining({ pane_id: 'w1:p7', source: 'visible' }),
    );
    expect(herdrApi.call.mock.calls.filter(([method]) => method === 'pane.send_keys'))
      .toEqual([['pane.send_keys', { pane_id: 'w1:p7', keys: ['enter'] }]]);
  });

  it('refuses to resume when the Herdr pane shows a permission menu the card parser drops', async () => {
    herdrScreens(BASH_PERMISSION_MENU);

    const result = await prepareAutonomousAgentResumePane('agent-pan-3960', 'work', { pane });

    expect(result).toEqual({ ready: false, reason: expect.stringContaining('Overdeck does not answer this question') });
    expect(herdrApi.call).not.toHaveBeenCalledWith('pane.send_keys', expect.anything());
  });

  it('passes through when the Herdr pane shows a composer', async () => {
    herdrScreens(CLEAR_COMPOSER);

    const result = await prepareAutonomousAgentResumePane('agent-pan-3960', 'work', { pane });

    expect(result).toEqual({ ready: true, action: 'clear' });
    expect(herdrApi.call).not.toHaveBeenCalledWith('pane.send_keys', expect.anything());
  });

  it('fails safe when the Herdr pane cannot be read — nothing is typed blind', async () => {
    herdrApi.call.mockRejectedValue(new Error('socket timeout'));

    const result = await prepareAutonomousAgentResumePane('agent-pan-3960', 'work', { pane });

    expect(result).toEqual({
      ready: false,
      reason: 'could not read herdr pane w1:p7 to check for a resume menu: socket timeout',
    });
    expect(herdrApi.call).not.toHaveBeenCalledWith('pane.send_keys', expect.anything());
  });

  it('keeps the tmux door for a tmux pane', async () => {
    const deps = paneDeps(CLEAR_COMPOSER);

    const result = await prepareAutonomousAgentResumePane('agent-pan-3960', 'work', {
      ...deps,
      pane: { ...pane, backend: 'tmux', paneId: 'agent-pan-3960' },
    });

    expect(result).toEqual({ ready: true, action: 'clear' });
    expect(deps.capture).toHaveBeenCalledWith('agent-pan-3960', 90);
    expect(herdrApi.call).not.toHaveBeenCalled();
  });
});

const herdrPane: AgentPaneRef = {
  backend: 'herdr',
  workspaceId: 'w1',
  paneId: 'w1:p7',
  terminalId: 'term-7',
  agentName: 'agent-pan-8357',
};

/** A Herdr pane that shows the screens in order, then the last one. */
function herdrPaneShows(...screens: string[]) {
  let reads = 0;
  herdrApi.call.mockImplementation(async (method: string) => {
    if (method === 'pane.read') {
      const screen = screens[Math.min(reads, screens.length - 1)]!;
      reads += 1;
      return { type: 'pane_read', read: { text: screen } };
    }
    return {};
  });
  return () => herdrApi.call.mock.calls.filter(([method]) => method === 'pane.send_keys').length;
}

describe('the resume question that comes late (PAN-8357)', () => {
  beforeEach(() => { herdrApi.call.mockReset(); });
  afterEach(() => { vi.useRealTimers(); });

  const settle = (id: string, read: (session: string) => Promise<string>) => (
    waitForClaudeResumeSurface(id, { read, probe: async () => 'alive' })
  );

  it('waits for a blank pane to show the question and answers it once', async () => {
    vi.useFakeTimers();
    const enters = herdrPaneShows(
      '', '', CLAUDE_RESUME_QUESTION_NEW, CLAUDE_RESUME_QUESTION_NEW, CLAUDE_RESUME_QUESTION_NEW, CLEAR_COMPOSER,
    );

    const pending = prepareAutonomousAgentResumePane('agent-pan-8357', 'work', { pane: herdrPane, settle });
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toEqual({ ready: true, action: 'resumed-from-summary' });
    expect(enters()).toBe(1);
  });

  it('returns only when the compaction that the answer started has ended', async () => {
    const compacting = [
      '❯ /compact',
      '✽ Compacting conversation… (4s)',
      '─'.repeat(40),
      '❯ ',
      '─'.repeat(40),
    ].join('\n');
    herdrPaneShows(
      CLAUDE_RESUME_QUESTION_NEW, CLAUDE_RESUME_QUESTION_NEW, CLEAR_COMPOSER,
      compacting, compacting, CLEAR_COMPOSER,
    );
    const sleep = vi.fn(async () => undefined);

    const result = await prepareAutonomousAgentResumePane('agent-pan-8357', 'work', { pane: herdrPane, sleep });

    expect(result).toEqual({ ready: true, action: 'resumed-from-summary' });
    // Look, drift check, confirm, two compacting reads and two clear ones.
    expect(herdrApi.call.mock.calls.filter(([method]) => method === 'pane.read')).toHaveLength(7);
  });

  it('stops waiting for a compaction after five minutes', async () => {
    vi.useFakeTimers();
    const compacting = ['✻ Compacting conversation… (9m)', '❯ '].join('\n');
    herdrPaneShows(CLAUDE_RESUME_QUESTION_NEW, CLAUDE_RESUME_QUESTION_NEW, CLEAR_COMPOSER, compacting);

    const pending = prepareAutonomousAgentResumePane('agent-pan-8357', 'work', { pane: herdrPane });
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toEqual({ ready: true, action: 'resumed-from-summary' });
  });

  it('reports a harness that exited during the wait', async () => {
    const enters = herdrPaneShows('');

    const result = await prepareAutonomousAgentResumePane('agent-pan-8357', 'work', {
      pane: herdrPane,
      settle: async () => { throw new ClaudeResumeExitError('Claude Code exited while resuming'); },
    });

    expect(result).toEqual({ ready: false, reason: 'Claude Code exited while resuming' });
    expect(enters()).toBe(0);
  });

  const refused = { ok: false, path: 'herdr' as const, failure: 'refused: agent_blocked — the agent is waiting at a dialog' };
  const landed = { ok: true, path: 'herdr' as const };
  const past = (deliver: ReturnType<typeof vi.fn>, deps: object = {}) => deliverPastResumeQuestion(deliver as never, {
    agentId: 'agent-pan-8357', role: 'work', pane: herdrPane, sleep: async () => undefined, ...deps,
  });

  it('answers after a Herdr refusal before typing and delivers again', async () => {
    const enters = herdrPaneShows(CLAUDE_RESUME_QUESTION_NEW, CLAUDE_RESUME_QUESTION_NEW, CLEAR_COMPOSER);
    const deliver = vi.fn().mockResolvedValueOnce(refused).mockResolvedValueOnce(landed);

    await expect(past(deliver)('agent-pan-8357', 'go on', 'test')).resolves.toEqual(landed);
    expect(enters()).toBe(1);
    expect(deliver.mock.calls).toEqual([['agent-pan-8357', 'go on', 'test'], ['agent-pan-8357', 'go on', 'test']]);
  });

  it('answers after a MessageDeliveryFailed of the tmux paste and delivers again', async () => {
    const deps = paneDeps(CLAUDE_RESUME_QUESTION_NEW);
    const deliver = vi.fn()
      .mockRejectedValueOnce(new MessageDeliveryFailed('a menu is on screen', 'agent-pan-8357', ''))
      .mockResolvedValueOnce(landed);

    const send = past(deliver, { ...deps, pane: { ...herdrPane, backend: 'tmux', paneId: 'agent-pan-8357' } });

    await expect(send('agent-pan-8357', 'go on', 'test')).resolves.toEqual(landed);
    expect(deps.sendKey.mock.calls.map(([, key]) => key)).toEqual(['Enter']);
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it('never answers a second time', async () => {
    const enters = herdrPaneShows(CLAUDE_RESUME_QUESTION_NEW, CLAUDE_RESUME_QUESTION_NEW, CLEAR_COMPOSER);
    const deliver = vi.fn().mockResolvedValue(refused);
    const send = past(deliver);

    await expect(send('agent-pan-8357', 'go on', 'test')).resolves.toEqual(refused);
    herdrPaneShows(CLAUDE_RESUME_QUESTION_NEW);
    await expect(send('agent-pan-8357', 'go on', 'test')).resolves.toEqual(refused);

    expect(enters()).toBe(1);
    expect(deliver).toHaveBeenCalledTimes(3);
  });

  it('keeps the first outcome when no menu is on screen', async () => {
    const enters = herdrPaneShows(CLEAR_COMPOSER);
    const deliver = vi.fn().mockResolvedValue(refused);

    await expect(past(deliver)('agent-pan-8357', 'go on', 'test')).resolves.toEqual(refused);
    expect(enters()).toBe(0);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('passes a supervisor error through without a key or a second delivery', async () => {
    const enters = herdrPaneShows(CLAUDE_RESUME_QUESTION_NEW);
    const error = new Error('MessageDeliveryFailed: supervisor delivery failed');
    const deliver = vi.fn().mockRejectedValue(error);

    await expect(past(deliver)('agent-pan-8357', 'go on', 'test')).rejects.toBe(error);
    expect(herdrApi.call).not.toHaveBeenCalled();
    expect(enters()).toBe(0);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('throws the reason with title and choices for another menu', async () => {
    const enters = herdrPaneShows(['Pick a theme', '', '❯ 1. Dark', '  2. Light', '', 'Enter to confirm · Esc to cancel'].join('\n'));
    const deliver = vi.fn().mockResolvedValue(refused);

    await expect(past(deliver)('agent-pan-8357', 'go on', 'test')).rejects.toMatchObject({
      name: 'ResumeBlockedError',
      message: 'Claude Code asks "Pick a theme" (choices: Dark; Light), and Overdeck does not answer this question by itself',
    });
    expect(enters()).toBe(0);
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});
