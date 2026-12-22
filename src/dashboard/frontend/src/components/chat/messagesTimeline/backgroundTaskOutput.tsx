/**
 * PAN-6386: the live output tail and exit status of a Bash command Claude Code
 * moved to the background. `BackgroundTasksContext` carries the conversation's
 * tracked tasks; `SimpleWorkEntryRow` (workLogRows.tsx) joins them to a Bash
 * work-log entry by `toolUseId`.
 */
import { createContext, useContext, useRef, useState } from 'react';
import type { BackgroundTaskOutput } from '../chat-types';
import styles from '../../CommandDeck/styles/command-deck.module.css';
import { formatResultSize } from './helpers';

export const BackgroundTasksContext = createContext<readonly BackgroundTaskOutput[] | undefined>(undefined);

export interface WorkEntryRevealRequest {
  toolUseId: string;
  nonce: number;
}

export interface WorkEntryReveal {
  request: WorkEntryRevealRequest | null;
  reveal: (toolUseId: string) => void;
  consume: (nonce: number) => void;
}

/** PAN-7020: a strip row asks the timeline to show one work-log entry. Scoped to one ConversationView. */
export const WorkEntryRevealContext = createContext<WorkEntryReveal | null>(null);

export function useWorkEntryRevealState(): WorkEntryReveal {
  const [request, setRequest] = useState<WorkEntryRevealRequest | null>(null);
  // Monotonic across clears, so MessagesTimeline's handled-nonce ref never sees a reused nonce.
  const nextNonce = useRef(0);
  return {
    request,
    reveal: (toolUseId) => { nextNonce.current += 1; setRequest({ toolUseId, nonce: nextNonce.current }); },
    consume: (nonce) => setRequest((prev) => (prev?.nonce === nonce ? null : prev)),
  };
}

/** The tracked task for a Bash entry's `toolUseId`, or undefined for a non-Bash entry or an untracked id. */
export function useBackgroundTask(toolUseId: string | null): BackgroundTaskOutput | undefined {
  const tasks = useContext(BackgroundTasksContext);
  if (!toolUseId || !tasks) return undefined;
  return tasks.find((task) => task.toolUseId === toolUseId);
}

const MUTED = 'var(--muted-foreground)';
const DESTRUCTIVE = 'var(--destructive)';

const OUTSIDE_SESSION_TEXT = "This output file is outside the session's task directory, so it is not shown.";
const MISSING_TEXT = 'The output file no longer exists.';

/** D11/D12: the header's status text and its color. Running is never green. */
export function backgroundTaskStatusText(task: BackgroundTaskOutput): { text: string; color: string } {
  switch (task.status) {
    case 'running':
      return { text: 'running in background', color: MUTED };
    case 'completed':
      // The scanner sets `completed` from the <status> tag and the exit code
      // separately from the summary text; a summary with no "exit code N"
      // leaves exitCode absent, and "exit 0" would be invented, not reported.
      if (task.exitCode === undefined) return { text: 'completed', color: MUTED };
      return task.exitCode !== 0
        ? { text: `exit ${task.exitCode}`, color: DESTRUCTIVE }
        : { text: 'exit 0', color: MUTED };
    case 'failed':
      return { text: task.exitCode !== undefined ? `failed · exit ${task.exitCode}` : 'failed', color: DESTRUCTIVE };
    case 'killed':
      return { text: 'stopped', color: MUTED };
    case 'unknown':
    default:
      return { text: 'no completion notice', color: MUTED };
  }
}

const LIVE_TAIL_LINES = 4;

/** The collapsed, fixed-height box shown while a background task runs. */
export function BackgroundTaskLiveTail({ task }: { task: BackgroundTaskOutput }) {
  // `.workLogResult` sets `white-space: pre-wrap`, which combined with a fixed
  // height and `overflow: hidden` could wrap a long selected line down past the
  // visible box, clipping the later (more recent) lines it exists to show.
  // `pre` disables wrapping here; the expanded block keeps wrapping.
  const boxStyle = { height: `calc(${LIVE_TAIL_LINES} * 1.4em)`, overflow: 'hidden' as const, whiteSpace: 'pre' as const };
  if (task.unavailable) {
    return (
      <div data-testid="background-task-live-tail" className={styles.workLogResult} style={{ ...boxStyle, color: MUTED }}>
        {task.unavailable === 'outside-session' ? OUTSIDE_SESSION_TEXT : MISSING_TEXT}
      </div>
    );
  }
  if (task.outputBytes === 0) {
    return (
      <div data-testid="background-task-live-tail" className={styles.workLogResult} style={{ ...boxStyle, color: MUTED }}>
        No output yet. A pipe into tail or another buffering command writes nothing until it ends.
      </div>
    );
  }
  const lines = task.tail.split('\n').slice(-LIVE_TAIL_LINES).join('\n');
  return (
    <pre data-testid="background-task-live-tail" className={styles.workLogResult} style={boxStyle}>
      {lines}
    </pre>
  );
}

/** The expanded block: the full tail (up to 40 lines), or why it is unavailable. */
export function BackgroundTaskOutputBlock({ task }: { task: BackgroundTaskOutput }) {
  if (task.unavailable === 'outside-session') {
    return (
      <div data-testid="background-task-output" className={styles.workLogResult}>
        {OUTSIDE_SESSION_TEXT}
      </div>
    );
  }
  if (task.unavailable === 'missing') {
    return (
      <div data-testid="background-task-output" className={styles.workLogResult}>
        {MISSING_TEXT}
      </div>
    );
  }
  const lineCount = task.tail === '' ? 0 : task.tail.split('\n').length;
  const caption = task.truncated
    ? `Last ${lineCount} lines of ${formatResultSize(task.outputBytes)}`
    : `Last ${lineCount} lines`;
  return (
    <div data-testid="background-task-output">
      <div className={styles.workLogDetail}>{caption}</div>
      <pre className={styles.workLogResult} style={{ maxHeight: '20em', overflow: 'auto' }}>{task.tail}</pre>
    </div>
  );
}
