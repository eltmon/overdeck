/**
 * PAN-6386: the live output tail and exit status of a Bash command Claude Code
 * moved to the background. `BackgroundTasksContext` carries the conversation's
 * tracked tasks; `SimpleWorkEntryRow` (workLogRows.tsx) joins them to a Bash
 * work-log entry by `toolUseId`.
 */
import { createContext, useContext } from 'react';
import type { BackgroundTaskOutput } from '../chat-types';
import styles from '../../CommandDeck/styles/command-deck.module.css';
import { formatResultSize } from './workLogRows';

export const BackgroundTasksContext = createContext<readonly BackgroundTaskOutput[] | undefined>(undefined);

/** The tracked task for a Bash entry's `toolUseId`, or undefined for a non-Bash entry or an untracked id. */
export function useBackgroundTask(toolUseId: string | null): BackgroundTaskOutput | undefined {
  const tasks = useContext(BackgroundTasksContext);
  if (!toolUseId || !tasks) return undefined;
  return tasks.find((task) => task.toolUseId === toolUseId);
}

const MUTED = 'var(--muted-foreground)';
const DESTRUCTIVE = 'var(--destructive)';

/** D11/D12: the header's status text and its color. Running is never green. */
export function backgroundTaskStatusText(task: BackgroundTaskOutput): { text: string; color: string } {
  switch (task.status) {
    case 'running':
      return { text: 'running in background', color: MUTED };
    case 'completed':
      return task.exitCode !== undefined && task.exitCode !== 0
        ? { text: `exit ${task.exitCode}`, color: DESTRUCTIVE }
        : { text: `exit ${task.exitCode ?? 0}`, color: MUTED };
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
  const boxStyle = { height: `calc(${LIVE_TAIL_LINES} * 1.4em)`, overflow: 'hidden' as const };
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
        This output file is outside the session's task directory, so it is not shown.
      </div>
    );
  }
  if (task.unavailable === 'missing') {
    return (
      <div data-testid="background-task-output" className={styles.workLogResult}>
        The output file no longer exists.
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
