/**
 * The host operator's Shared queue panel in the Team dialog (PAN-6520 FR-1, FR-3, D-2, D-13).
 *
 * It reads the same shared queue the teammates see (`GET /api/team/projects/:projectKey/queue`) and shows one row per
 * task: issue, title, owner (or "Unowned"), ownership revision and open questions. The host takes a task for itself
 * (Take), releases it (Release) or assigns it to an eligible teammate (Assign to); each sends
 * `POST …/issues/:issueId/owner` with the revision it saw, so a task that changed hands meanwhile is refused and the
 * panel refetches. The task the dialog was opened from renders first, marked `aria-current`.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport';
import { QUEUE_REFETCH_MS, type QueueBody, type QueueTask } from '../../team-member/MemberQueue';
import { teamAuditQueryKey } from './useDashboardAccess';

const MUTED = 'text-[11px] text-muted-foreground';
const TEXT = 'text-[13px] text-foreground';
const LINK_BUTTON_CLASS = 'text-[11px] font-medium text-primary hover:underline disabled:opacity-50';
const SELECT_CLASS = 'rounded-md border border-input bg-background px-2 py-1 text-[11px] text-foreground disabled:opacity-50';

type Owner = { kind: 'member'; userId: string } | { kind: 'operator' } | null;

function queuePath(projectKey: string): string {
  return `/api/team/projects/${encodeURIComponent(projectKey)}`;
}

async function fetchQueue(projectKey: string): Promise<QueueBody> {
  const response = await fetch(`${queuePath(projectKey)}/queue`);
  const body = (await response.json().catch(() => ({}))) as { error?: unknown };
  if (!response.ok) {
    throw new Error(typeof body.error === 'string' && body.error.includes(' ') ? body.error : `The shared queue cannot be loaded (${typeof body.error === 'string' ? body.error : `HTTP ${response.status}`}).`);
  }
  if (!Array.isArray((body as Partial<QueueBody>).tasks)) throw new Error('The shared queue answer was not understood.');
  return body as QueueBody;
}

/** POSTs an ownership change; resolves the server's refusal sentence, or null on success. */
async function postOwner(projectKey: string, issueId: string, expectedRevision: number, owner: Owner): Promise<string | null> {
  try {
    const response = await fetch(`${queuePath(projectKey)}/issues/${encodeURIComponent(issueId)}/owner`, {
      method: 'POST',
      headers: await dashboardMutationJsonHeaders(),
      body: JSON.stringify({ expectedRevision, owner }),
    });
    if (response.ok) return null;
    const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
    return typeof body?.error === 'string' ? body.error : `The host refused the change (HTTP ${response.status}).`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function ordered(tasks: QueueTask[], issueId: string | null | undefined): QueueTask[] {
  if (!issueId) return tasks;
  const wanted = issueId.toUpperCase();
  return [...tasks.filter((task) => task.issueId.toUpperCase() === wanted), ...tasks.filter((task) => task.issueId.toUpperCase() !== wanted)];
}

function TaskRow(props: { task: QueueTask; current: boolean; assignees: QueueBody['assignees']; busy: boolean; change: (owner: Owner) => void }) {
  const { task } = props;
  const questions = task.decisions.length;
  return (
    <li aria-current={props.current ? 'true' : undefined} className="flex flex-col gap-1 border-b border-border pb-2">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className={TEXT}>{task.issueId}</span>
        <span className={TEXT}>{task.title}</span>
        <span className={MUTED}>{task.owner ? task.owner.login ?? 'operator' : 'Unowned'}</span>
        <span className={MUTED}>#{task.ownerRevision}</span>
        <span className={MUTED}>{questions === 1 ? '1 open question' : `${questions} open questions`}</span>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {task.owner?.kind !== 'operator' ? (
          <button type="button" className={LINK_BUTTON_CLASS} disabled={props.busy} onClick={() => props.change({ kind: 'operator' })}>
            Take
          </button>
        ) : null}
        {task.owner !== null ? (
          <button type="button" className={LINK_BUTTON_CLASS} disabled={props.busy} onClick={() => props.change(null)}>
            Release
          </button>
        ) : null}
        {props.assignees.length > 0 ? (
          <label className={`flex items-center gap-1 ${MUTED}`}>
            Assign to
            <select
              className={SELECT_CLASS}
              value=""
              disabled={props.busy}
              onChange={(event) => {
                if (event.target.value) props.change({ kind: 'member', userId: event.target.value });
              }}
            >
              <option value="">Choose a teammate</option>
              {props.assignees.map((assignee) => (
                <option key={assignee.userId} value={assignee.userId}>
                  {assignee.login}
                </option>
              ))}
            </select>
          </label>
        ) : null}
      </div>
    </li>
  );
}

export function SharedQueuePanel({ projectKey, issueId }: { projectKey: string; issueId?: string | null }) {
  // Refreshes while the dialog stays open, like the teammates' page, so new work and ownership changes show up.
  const queue = useQuery({ queryKey: ['team-shared-queue', projectKey], queryFn: () => fetchQueue(projectKey), retry: false, refetchInterval: QUEUE_REFETCH_MS });
  const queryClient = useQueryClient();
  const [alert, setAlert] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function change(task: QueueTask, owner: Owner) {
    setBusy(true);
    setAlert(null);
    const refusal = await postOwner(projectKey, task.issueId, task.ownerRevision, owner);
    setBusy(false);
    if (refusal !== null) setAlert(refusal);
    void queue.refetch();
    // Every attempt (allowed or refused) adds Access log lines.
    void queryClient.invalidateQueries({ queryKey: teamAuditQueryKey(projectKey) });
  }

  let body;
  if (queue.isPending) {
    body = <span className={MUTED}>Loading the shared queue…</span>;
  } else if (queue.error) {
    body = (
      <div className="flex flex-col gap-1">
        <span role="alert" className="text-[11px] text-destructive">{queue.error.message}</span>
        <button type="button" className={`self-start ${LINK_BUTTON_CLASS}`} onClick={() => void queue.refetch()}>
          Try again
        </button>
      </div>
    );
  } else if (queue.data.tasks.length === 0) {
    body = <span className={MUTED}>No open work in this project.</span>;
  } else {
    const data = queue.data;
    body = (
      <ul className="flex flex-col gap-2" aria-label="Shared queue tasks">
        {ordered(data.tasks, issueId).map((task) => (
          <TaskRow
            key={task.issueId}
            task={task}
            current={Boolean(issueId) && task.issueId.toUpperCase() === issueId?.toUpperCase()}
            assignees={data.assignees}
            busy={busy}
            change={(owner) => void change(task, owner)}
          />
        ))}
      </ul>
    );
  }

  return (
    <details open className="flex flex-col gap-2">
      <summary className="cursor-pointer text-[13px] text-foreground">Shared queue</summary>
      <div className="flex flex-col gap-2 pt-2">
        {alert ? <span role="alert" className="text-[11px] text-destructive">{alert}</span> : null}
        {body}
      </div>
    </details>
  );
}
