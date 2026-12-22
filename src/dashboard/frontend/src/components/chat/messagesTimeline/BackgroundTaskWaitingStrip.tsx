/**
 * PAN-7020: a strip above the composer naming the background Bash tasks a
 * turn left running after it ended, so an idle-looking conversation still
 * says what it is waiting on. Shown only while the session is alive, the
 * turn has ended, and at least one tracked task reads `running`.
 */
import { useEffect, useState } from 'react';
import type { BackgroundTaskOutput, WorkLogEntry } from '../chat-types';
import styles from '../../CommandDeck/styles/command-deck.module.css';

const MAX_VISIBLE_ROWS = 3;

/** A non-finite or negative duration reads as "0s" (a clock that has not caught up yet). */
export function formatRunningDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}m ${seconds}s`;
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  return `${hours}h ${String(minutes).padStart(2, '0')}m`;
}

function firstLine(text: string): string {
  const newlineIndex = text.indexOf('\n');
  return newlineIndex === -1 ? text : text.slice(0, newlineIndex);
}

export interface WaitingStripRow {
  task: BackgroundTaskOutput;
  entry: WorkLogEntry | undefined;
  description: string;
  startMs: number;
}

/** Running tasks only, newest launch first (`NaN` start times last). */
export function waitingStripRows(
  tasks: readonly BackgroundTaskOutput[],
  workLog: readonly WorkLogEntry[],
): WaitingStripRow[] {
  const rows = tasks
    .filter((task) => task.status === 'running')
    .map((task): WaitingStripRow => {
      const entry = workLog.find((e) => e.id === task.toolUseId);
      const startMs = entry ? Date.parse(entry.createdAt) : Date.parse(task.launchedAt ?? '');
      const description = entry?.detail || (entry?.command ? firstLine(entry.command) : undefined) || 'Background command';
      return { task, entry, description, startMs };
    });
  return rows.sort((a, b) => {
    const aNaN = Number.isNaN(a.startMs);
    const bNaN = Number.isNaN(b.startMs);
    if (aNaN || bNaN) return aNaN === bNaN ? 0 : aNaN ? 1 : -1;
    return b.startMs - a.startMs;
  });
}

export interface BackgroundTaskWaitingStripProps {
  tasks: readonly BackgroundTaskOutput[];
  workLog: readonly WorkLogEntry[];
  sessionAlive: boolean;
  turnActive: boolean;
  onReveal: (toolUseId: string) => void;
}

export function BackgroundTaskWaitingStrip({ tasks, workLog, sessionAlive, turnActive, onReveal }: BackgroundTaskWaitingStripProps) {
  const rows = sessionAlive && !turnActive ? waitingStripRows(tasks, workLog) : [];
  const hasRows = rows.length > 0;
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!hasRows) return;
    const interval = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [hasRows]);

  if (!hasRows) return null;

  const shown = rows.slice(0, MAX_VISIBLE_ROWS);
  const extra = rows.length - shown.length;

  return (
    <div
      className="shrink-0 px-[16px] pt-[4px]"
      data-testid="background-task-waiting-strip"
      aria-label={`Waiting on ${rows.length} background ${rows.length === 1 ? 'task' : 'tasks'}`}
    >
      <div className="mx-auto max-w-[760px] flex flex-col gap-[2px]">
        {shown.map(({ task, entry, description, startMs }) => {
          const duration = Number.isFinite(startMs) ? ` ${formatRunningDuration(nowMs - startMs)}` : '';
          const rowContent = (
            <>
              <span className={styles.workingDots}><span /><span /><span /></span>
              <span className="text-foreground truncate" title={description}>{description}</span>
              <span className="text-muted-foreground tabular-nums"> · running{duration}</span>
            </>
          );
          return entry ? (
            <button
              key={task.toolUseId}
              type="button"
              data-testid="background-task-waiting-row"
              className="text-xs flex items-center gap-[6px]"
              onClick={() => onReveal(task.toolUseId)}
            >
              {rowContent}
            </button>
          ) : (
            <div key={task.toolUseId} data-testid="background-task-waiting-row" className="text-xs flex items-center gap-[6px]">
              {rowContent}
            </div>
          );
        })}
        {extra > 0 && <div className="text-xs text-muted-foreground">+{extra} more</div>}
      </div>
    </div>
  );
}
