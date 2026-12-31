import type { Role } from './role.js';
import { parsePermissionPrompt } from './permission-prompt.js';
import { MessageDeliveryFailed } from '../errors.js';
import {
  paneChoiceMenuSignature,
  parsePaneChoiceMenu,
  resumeSummaryChoiceIndex,
  type PaneChoiceMenu,
} from '../pane-choice-menu.js';
import {
  answerSessionPaneChoice,
  PANE_CAPTURE_LINES,
  readSessionPane,
  type SessionPaneChoiceDeps,
} from '../session-pane-choice.js';
import { refusedBeforeTyping } from '../terminal-backends/agent-pane-io.js';
import type { AgentPaneRef } from '../terminal-backends/types.js';

const AUTONOMOUS_RESUME_ROLES = new Set<Role>(['work', 'review', 'test', 'strike']);
const MAX_REASON_TITLE_CHARS = 160;
/** Claude Code's progress line while it compacts: a glyph, then one of these. */
const COMPACTION_PROGRESS_LINE = /^\s*\S (?:Compacting conversation|Running PreCompact hooks)…/;
/** The progress line stands just above the composer; older text is transcript. */
const COMPACTION_SCAN_LINES = 15;
const COMPACTION_POLL_MS = 500;
const COMPACTION_WAIT_MS = 5 * 60_000;

export type AgentResumePanePreparation =
  | { ready: true; action: 'clear' | 'resumed-from-summary' }
  | { ready: false; reason: string };

export interface AgentResumePaneDeps extends SessionPaneChoiceDeps {
  /**
   * The pane the resume just launched. A pane on a backend other than tmux is
   * read and keyed through that backend (review of #3992, M2); without one, or
   * for a tmux pane, the tmux pane-choice door runs as before.
   */
  pane?: AgentPaneRef;
  /**
   * PAN-8357: waits until the harness has drawn its screen, before the one look.
   * It gets the read of the same pane that the look reads.
   */
  settle?: (agentId: string, read: (id: string) => Promise<string>) => Promise<unknown>;
}

/**
 * Pane I/O for a pane that is not a tmux session: the backend's own read, and
 * raw keys. Herdr's `agent.prompt` refuses an agent blocked on a dialog
 * (`agent_blocked`), so the gate can only be crossed with keys.
 */
async function backendPaneChoiceDeps(pane: AgentPaneRef): Promise<SessionPaneChoiceDeps> {
  const { readHerdrPaneText } = await import('../terminal-backends/herdr.js');
  const { sendHerdrPaneKeys } = await import('../terminal-backends/agent-pane-io.js');
  return {
    capture: (_agentId, lines) => readHerdrPaneText(pane.paneId, lines, 'visible'),
    sendKey: (_agentId, key) => sendHerdrPaneKeys(pane.paneId, [key]),
    // The pane was just launched and every step reads it directly; a read
    // that fails is what reports it gone.
    sessionExists: async () => true,
  };
}

function isCompacting(screen: string): boolean {
  return screen.split('\n').filter((line) => line.trim() !== '')
    .slice(-COMPACTION_SCAN_LINES)
    .some((line) => COMPACTION_PROGRESS_LINE.test(line));
}

/**
 * PAN-8357: "Resume from summary" runs `/compact`. With a stored summary that
 * takes no time, but Claude Code can also compact from scratch, for half a
 * minute and more. A message typed meanwhile is only queued, so no record
 * confirms it and the delivery types it a second time or gives up. Wait for two
 * reads without the progress line, at most five minutes.
 */
async function waitForCompactionEnd(
  read: () => Promise<string>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  const deadline = Date.now() + COMPACTION_WAIT_MS;
  let clearReads = 0;
  while (clearReads < 2 && Date.now() < deadline) {
    await sleep(COMPACTION_POLL_MS);
    clearReads = isCompacting(await read().catch(() => '')) ? 0 : clearReads + 1;
  }
}

/** `Claude Code asks "<title>" (choices: <label>; <label>)` */
function claudeAsks(menu: PaneChoiceMenu): string {
  const choices = menu.options.map((option) => option.label).join('; ');
  return `Claude Code asks "${menu.title.slice(0, MAX_REASON_TITLE_CHARS)}" (choices: ${choices})`;
}

/**
 * Cross only Claude Code's known resume-summary gate before autonomous agent
 * continuation delivery. Every other pane choice remains untouched.
 *
 * On tmux an unreadable pane reads as an empty screen (`capture-pane` answers
 * `''` for a missing session), and the delivery that follows fails on its own.
 * On any other backend an unreadable pane FAILS SAFE: `ready: false`, so the
 * continuation is never typed blind into a screen that may hold the gate.
 */
export async function prepareAutonomousAgentResumePane(
  agentId: string,
  role: Role,
  deps: AgentResumePaneDeps = {},
): Promise<AgentResumePanePreparation> {
  const { pane, settle, ...overrides } = deps;
  const onOtherBackend = pane !== undefined && pane.backend !== 'tmux';
  const paneDeps: SessionPaneChoiceDeps = onOtherBackend
    ? { ...(await backendPaneChoiceDeps(pane)), ...overrides }
    : overrides;
  const capture = paneDeps.capture ?? readSessionPane;
  const read = (id: string) => capture(id, PANE_CAPTURE_LINES);

  if (settle) {
    try {
      await settle(agentId, read);
    } catch (error) {
      // By name: a static import of claude-readiness.js would close an import cycle.
      if (error instanceof Error && error.name === 'ClaudeResumeExitError') {
        return { ready: false, reason: error.message };
      }
      throw error;
    }
  }

  let screen = '';
  try {
    screen = await read(agentId);
  } catch (error) {
    if (onOtherBackend) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        ready: false,
        reason: `could not read ${pane.backend} pane ${pane.paneId} to check for a resume menu: ${detail}`,
      };
    }
  }

  // PAN-7057: a permission prompt is not always a numbered menu, so it is asked for first.
  if (parsePermissionPrompt(screen)) {
    return { ready: false, reason: 'Claude Code shows a permission prompt, and Overdeck does not answer it by itself' };
  }
  const menu = parsePaneChoiceMenu(screen, { mode: 'guard' });
  if (!menu) return { ready: true, action: 'clear' };

  const summaryIndex = resumeSummaryChoiceIndex(menu);
  if (summaryIndex === null) {
    return { ready: false, reason: `${claudeAsks(menu)}, and Overdeck does not answer this question by itself` };
  }
  if (!AUTONOMOUS_RESUME_ROLES.has(role)) {
    return { ready: false, reason: `${claudeAsks(menu)}, and an agent with the role ${role} may not answer it by itself` };
  }

  const result = await answerSessionPaneChoice(agentId, {
    selectedIndex: summaryIndex,
    signature: paneChoiceMenuSignature(menu),
  }, paneDeps);
  if (result.body.ok === true) {
    await waitForCompactionEnd(() => read(agentId), paneDeps.sleep);
    return { ready: true, action: 'resumed-from-summary' };
  }

  const error = typeof result.body.error === 'string' ? result.body.error : 'unknown pane-choice failure';
  return { ready: false, reason: `Overdeck chose "Resume from summary", but the question did not go away: ${error}` };
}

/** What stands on the screen instead of an answerable question; its message is the reason. */
function resumeBlockedError(reason: string): Error {
  const error = new Error(reason);
  error.name = 'ResumeBlockedError';
  return error;
}

/**
 * PAN-8357: Claude Code can draw its resume question after the one look. Then
 * the delivery meets it and types nothing: a Herdr refusal before typing, or a
 * `MessageDeliveryFailed` of the tmux paste (every one is before Enter). On
 * those two outcomes only, look once more, answer the question once and deliver
 * again. A PTY supervisor error can follow its Enter, so it passes through like
 * every other error.
 */
export function deliverPastResumeQuestion<
  // Generic, so that the delivery door is not imported: that would close an import cycle.
  Args extends unknown[],
  Result extends { ok: boolean; failure?: string },
>(
  deliver: (...args: Args) => Promise<Result>,
  { agentId, role, ...deps }: { agentId: string; role: Role } & Omit<AgentResumePaneDeps, 'settle'>,
): (...args: Args) => Promise<Result> {
  let answered = false;
  const answerNow = async (): Promise<boolean> => {
    if (answered) return false;
    const look = await prepareAutonomousAgentResumePane(agentId, role, deps);
    if (!look.ready) throw resumeBlockedError(look.reason);
    answered = look.action === 'resumed-from-summary';
    return answered;
  };
  return async (...args) => {
    let result: Result;
    try {
      result = await deliver(...args);
    } catch (error) {
      if (!(error instanceof MessageDeliveryFailed) || !(await answerNow())) throw error;
      return deliver(...args);
    }
    if (result.ok || !refusedBeforeTyping(result.failure) || !(await answerNow())) return result;
    return deliver(...args);
  };
}
