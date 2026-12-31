/**
 * PAN-6365 WI-3: one bot's task list on the Bots page, from `GET /api/bot-tasks?bot=<clientId>`,
 * newest first. It is mounted only while its Tasks toggle is open, so it polls only then. The
 * report text, links and failure reason come from an outside bot: they render as plain text,
 * and a link becomes an anchor only when it is http(s).
 */
import { useQuery } from '@tanstack/react-query';
import { useNow } from '../../hooks/useNow';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { expiresInText } from '../Settings/anywhere/anywhereApi';
import { TrackerIssueLink } from '../issue-link/TrackerIssueLink';
import { STATUS_BADGE, safeLinkHref } from './botTaskModel';
import { botTasksQueryKey, loadBotTasks, type BotTaskRow } from './botTasksApi';

// The badge class strings of BotRow.tsx's BADGE_CLASS (not imported: BotRow imports this module).
const BADGE_CLASS: Record<'neutral' | 'done' | 'bad', string> = {
  neutral: 'badge-bg-muted border-border text-muted-foreground',
  done: 'badge-bg-success badge-border-success text-success',
  bad: 'badge-bg-destructive badge-border-destructive text-destructive',
};

function metaLine(task: BotTaskRow, now: Date): string {
  let line = `from ${task.sender.label} · ${formatRelativeTime(task.createdAt, now)}`;
  if (task.files.length > 0) line += ` · ${task.files.length} file${task.files.length === 1 ? '' : 's'}`;
  if (task.status === 'queued' || task.status === 'claimed') line += ` · expires ${expiresInText(task.expiresAt, now)}`;
  return line;
}

/** Addresses a bot gave. Only an http(s) one is a link; everything else is text. Also the evidence of an item (`items-board.tsx`). */
export function OutsideLinks({ label, links }: { label: string; links: readonly string[] }) {
  return (
    <ul aria-label={label} className="space-y-0.5 text-xs">
      {links.map((link, index) => {
        const href = safeLinkHref(link);
        return (
          <li key={`${index}-${link}`} className="break-all">
            {href ? (
              <TrackerIssueLink href={href} rel="noreferrer noopener" className="text-primary underline">
                {link}
              </TrackerIssueLink>
            ) : (
              <span className="text-muted-foreground">{link}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function TaskReport({ task }: { task: BotTaskRow }) {
  const report = task.report;
  if (!report) return null;
  return (
    <div className="mt-1 space-y-1">
      {report.text && (
        <p data-testid="bot-task-report" className="whitespace-pre-wrap text-sm text-foreground">
          {report.text}
        </p>
      )}
      {report.links.length > 0 && (
        <OutsideLinks label="Links" links={report.links} />
      )}
      {task.status === 'failed' && report.reason && (
        <p data-testid="bot-task-reason" className="text-xs text-destructive">
          Failed: {report.reason}
        </p>
      )}
    </div>
  );
}

export function BotTaskList({ clientId, id }: { clientId: string; id: string }) {
  const now = useNow();
  const tasks = useQuery({
    queryKey: botTasksQueryKey(clientId),
    queryFn: () => loadBotTasks(clientId),
    refetchInterval: 5000,
    retry: false,
  });

  let body;
  if (tasks.isPending) {
    body = <p className="text-xs text-muted-foreground">Loading tasks…</p>;
  } else if (tasks.isError) {
    body = (
      <p role="alert" className="text-xs text-destructive">
        {tasks.error.message}
      </p>
    );
  } else if (tasks.data.length === 0) {
    body = <p className="text-xs text-muted-foreground">No tasks sent to this bot yet.</p>;
  } else {
    body = (
      <ul aria-label="Tasks" className="divide-y divide-border">
        {tasks.data.map((task) => {
          const badge = STATUS_BADGE[task.status];
          return (
            <li key={task.id} data-testid="bot-task-row" data-status={task.status} className="py-2">
              <div className="flex items-start gap-2">
                <span
                  data-testid="bot-task-badge"
                  className={`inline-flex h-5 shrink-0 items-center border px-1.5 text-xs font-medium ${BADGE_CLASS[badge.tone]}`}
                >
                  {badge.text}
                </span>
                <p className="line-clamp-2 min-w-0 text-sm text-foreground" title={task.text}>
                  {task.text}
                </p>
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground">{metaLine(task, now)}</p>
              <TaskReport task={task} />
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <div id={id} data-testid="bot-task-list" className="mt-2 border-t border-border pt-2">
      {body}
    </div>
  );
}
