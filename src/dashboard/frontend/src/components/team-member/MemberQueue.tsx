/**
 * One shared project's queue on the teammate's `/team` page (PAN-6520 FR-1, D-2, D-12).
 *
 * It reads `GET /api/team/projects/:projectKey/queue` every 5 s and shows each open task with its owner and the
 * questions its agents are waiting on. An editor answers a question (the first answer to an unowned task makes them
 * its owner), claims an unowned task or one whose owner is inactive, and releases a task they own. A viewer reads
 * only. Another person's active (or not yet checked) task shows "Owned by <login>" with its controls off.
 *
 * What the teammate asked for waits for the owner of the host (PAN-7885): "Your messages" above the tasks shows what
 * waits and what was decided, in the words of the host.
 *
 * Each task row has a Notes button that shows the task's team notes inline (`TaskNotesPanel`, PAN-6521).
 *
 * A refused mutation shows the server's sentence in an alert line and refetches the queue. When a refetch fails after
 * one successful load, the page keeps the last queue, says the host is unreachable and turns every control off until
 * a refetch succeeds; a 401 or 403 shows the revoked text instead.
 */
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';
import { OwnerBadge } from '../project/team/OwnerBadge';
import { TaskNotesPanel } from '../team-social/TaskNotesPanel';

const MUTED = 'text-[11px] text-muted-foreground';
const TEXT = 'text-[13px] text-foreground';
const LINK_BUTTON_CLASS = 'self-start text-[11px] font-medium text-primary hover:underline disabled:opacity-50';
const PRIMARY_BUTTON_CLASS = 'self-start rounded bg-primary px-3 py-1.5 text-[11px] font-semibold text-primary-foreground disabled:opacity-50';
const DENIED_TEXT = 'This access was revoked. Ask the host for a new link.';
export const QUEUE_REFETCH_MS = 5000;

export type QueueOwner = { kind: 'member'; userId: string; login: string } | { kind: 'operator'; login: string | null };
export type OwnerStatus = 'active' | 'inactive' | 'unknown';

export interface QueueDecision {
  decisionId: string;
  agentId: string;
  kind: 'question' | 'operator-decision';
  askedAt: string;
  questions: Array<{ question: string; header: string; context?: string; multiSelect: boolean; options: Array<{ label: string; description: string }> }>;
}

export interface QueueTask {
  issueId: string;
  title: string;
  state: string;
  owner: QueueOwner | null;
  ownerRevision: number;
  ownerStatus: OwnerStatus | null;
  agents: Array<{ agentId: string; role: string; status: string }>;
  decisions: QueueDecision[];
}

/** A request of this teammate at the host's approval gate. */
export interface QueueMessage {
  id: string;
  kind: string;
  issueId: string;
  text: string;
  state: 'waits' | 'approved' | 'ended';
  status: string;
}

export interface QueueBody {
  projectKey: string;
  principal: { kind: 'member'; userId: string; login: string } | { kind: 'operator'; login: string | null };
  role: string;
  canAnswer: boolean;
  generatedAt: string;
  assignees: Array<{ userId: string; login: string }>;
  tasks: QueueTask[];
  messages: QueueMessage[];
}

/**
 * A failed queue read; `status` is the HTTP status, 0 for a network failure. `detail` is the host's own sentence when
 * it answered with one (for example how to repair an unreadable ownership file); null when it did not answer.
 */
class QueueRequestError extends Error {
  constructor(readonly status: number, message: string, readonly detail: string | null = null) {
    super(message);
  }
}

function projectPath(projectKey: string): string {
  return `/api/team/projects/${encodeURIComponent(projectKey)}`;
}

async function fetchQueue(projectKey: string): Promise<QueueBody> {
  let response: Response;
  try {
    response = await fetch(`${projectPath(projectKey)}/queue`, { credentials: 'include' });
  } catch (error) {
    throw new QueueRequestError(0, error instanceof Error ? error.message : String(error));
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
    const detail = typeof body?.error === 'string' && body.error.includes(' ') ? body.error : null;
    throw new QueueRequestError(response.status, `HTTP ${response.status}`, detail);
  }
  return (await response.json()) as QueueBody;
}

/** POSTs a mutation; resolves the server's refusal sentence, or null on success. */
async function postMutation(path: string, body: unknown): Promise<string | null> {
  try {
    const response = await fetch(path, { method: 'POST', credentials: 'include', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify(body) });
    if (response.ok) return null;
    const answer = (await response.json().catch(() => null)) as { error?: unknown } | null;
    return typeof answer?.error === 'string' ? answer.error : `The host refused the request (HTTP ${response.status}).`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function isDenied(error: Error | null): boolean {
  return error instanceof QueueRequestError && (error.status === 401 || error.status === 403);
}

function isOwnedBy(owner: QueueOwner | null, principal: QueueBody['principal']): boolean {
  if (owner === null) return false;
  if (principal.kind === 'operator') return owner.kind === 'operator';
  return owner.kind === 'member' && owner.userId === principal.userId;
}

function DecisionForm(props: { decision: QueueDecision; disabled: boolean; canAnswer: boolean; onSend: (answers: string[]) => void }) {
  const { decision } = props;
  const [choices, setChoices] = useState<string[][]>(() => decision.questions.map(() => []));
  const [others, setOthers] = useState<string[]>(() => decision.questions.map(() => ''));
  const answers = decision.questions.map((_, i) => ((others[i] ?? '').trim() !== '' ? (others[i] ?? '').trim() : (choices[i] ?? []).join(', ')));
  const complete = answers.every((answer) => answer !== '');

  function choose(index: number, label: string, multiSelect: boolean, checked: boolean) {
    setChoices((current) => current.map((selected, i) => {
      if (i !== index) return selected;
      if (!multiSelect) return [label];
      return checked ? [...selected.filter((item) => item !== label), label] : selected.filter((item) => item !== label);
    }));
  }

  return (
    <form
      className="flex flex-col gap-2 pl-3"
      aria-label={`Question ${decision.decisionId}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (complete && !props.disabled) props.onSend(answers);
      }}
    >
      {decision.questions.map((question, index) => (
        <fieldset key={`${decision.decisionId}-${index}`} className="flex flex-col gap-1" disabled={props.disabled || !props.canAnswer}>
          <legend className={MUTED}>{question.header}</legend>
          <span className={TEXT}>{question.question}</span>
          {question.context ? <span className={MUTED}>{question.context}</span> : null}
          {question.options.map((option) => (
            <label key={option.label} className="flex items-baseline gap-2 text-[13px] text-foreground">
              <input
                type={question.multiSelect ? 'checkbox' : 'radio'}
                aria-label={option.label}
                name={`${decision.decisionId}-${index}`}
                value={option.label}
                checked={(choices[index] ?? []).includes(option.label)}
                onChange={(event) => choose(index, option.label, question.multiSelect, event.target.checked)}
              />
              <span>{option.label}</span>
              {option.description ? <span className={MUTED}>{option.description}</span> : null}
            </label>
          ))}
          {props.canAnswer ? (
            <label className="flex items-baseline gap-2 text-[11px] text-muted-foreground">
              Other
              <input
                type="text"
                className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1 text-[13px] text-foreground"
                value={others[index] ?? ''}
                onChange={(event) => setOthers((current) => current.map((value, i) => (i === index ? event.target.value : value)))}
              />
            </label>
          ) : null}
        </fieldset>
      ))}
      {props.canAnswer ? (
        <button type="submit" className={PRIMARY_BUTTON_CLASS} disabled={props.disabled || !complete}>
          Send
        </button>
      ) : null}
    </form>
  );
}

function TaskRow(props: { task: QueueTask; queue: QueueBody; offline: boolean; busy: boolean; mutate: (path: string, body: unknown) => void }) {
  const { task, queue } = props;
  const mine = isOwnedBy(task.owner, queue.principal);
  const ownedByOther = task.owner !== null && !mine && (task.ownerStatus === 'active' || task.ownerStatus === 'unknown');
  const off = props.offline || props.busy;
  const issuePath = `${projectPath(queue.projectKey)}/issues/${encodeURIComponent(task.issueId)}`;
  const canClaim = queue.canAnswer && queue.principal.kind === 'member' && (task.owner === null || task.ownerStatus === 'inactive');
  const canRelease = queue.canAnswer && queue.principal.kind === 'member' && mine;
  const principal = queue.principal;
  const [notesOpen, setNotesOpen] = useState(false);

  return (
    <li className="flex flex-col gap-2 border-b border-border pb-3">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className={TEXT}>{task.issueId}</span>
        <span className={TEXT}>{task.title}</span>
        <span className={MUTED}>{task.state}</span>
        {task.owner ? <OwnerBadge login={task.owner.login} /> : <span className={MUTED}>Unowned</span>}
        {ownedByOther ? <span className={MUTED}>Owned by {task.owner?.login ?? 'the host operator'}</span> : null}
      </div>
      {canClaim && principal.kind === 'member' ? (
        <button type="button" className={LINK_BUTTON_CLASS} disabled={off} onClick={() => props.mutate(`${issuePath}/owner`, { expectedRevision: task.ownerRevision, owner: { kind: 'member', userId: principal.userId } })}>
          Claim
        </button>
      ) : null}
      {canRelease ? (
        <button type="button" className={LINK_BUTTON_CLASS} disabled={off} onClick={() => props.mutate(`${issuePath}/owner`, { expectedRevision: task.ownerRevision, owner: null })}>
          Release
        </button>
      ) : null}
      <button type="button" className={LINK_BUTTON_CLASS} aria-expanded={notesOpen} disabled={props.offline} onClick={() => setNotesOpen(!notesOpen)}>
        Notes
      </button>
      {notesOpen ? <TaskNotesPanel projectKey={queue.projectKey} issueId={task.issueId} audience="member" /> : null}
      {task.decisions.map((decision) => (
        <DecisionForm
          key={decision.decisionId}
          decision={decision}
          canAnswer={queue.canAnswer}
          disabled={off || ownedByOther}
          onSend={(answers) => props.mutate(`${issuePath}/answer`, { agentId: decision.agentId, decisionId: decision.decisionId, ownerRevision: task.ownerRevision, answers })}
        />
      ))}
    </li>
  );
}

export function MemberQueue({ projectKey }: { projectKey: string }) {
  const queue = useQuery({
    queryKey: ['team-member-queue', projectKey],
    queryFn: () => fetchQueue(projectKey),
    refetchInterval: QUEUE_REFETCH_MS,
    retry: false,
  });
  const [alert, setAlert] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function mutate(path: string, body: unknown) {
    setBusy(true);
    setAlert(null);
    const refusal = await postMutation(path, body);
    setBusy(false);
    if (refusal !== null) setAlert(refusal);
    void queue.refetch();
  }

  if (isDenied(queue.error)) return <span role="alert" className={TEXT}>{DENIED_TEXT}</span>;
  if (queue.isPending) return <span className={MUTED}>Loading the queue…</span>;
  const detail = queue.error instanceof QueueRequestError ? queue.error.detail : null;
  if (!queue.data) {
    return <span role="alert" className={TEXT}>{detail ? `${detail} Answers are off until it is fixed.` : 'The host is unreachable. Answers are off until it reconnects.'}</span>;
  }

  const data = queue.data;
  const offline = queue.error !== null;
  return (
    <div className="flex flex-col gap-2">
      {offline ? (
        <span role="status" className={TEXT}>
          {detail
            ? `${detail} Showing the queue from ${new Date(queue.dataUpdatedAt).toLocaleTimeString()}. Answers are off until it is fixed.`
            : `The host is unreachable. Showing the queue from ${new Date(queue.dataUpdatedAt).toLocaleTimeString()}. Answers are off until it reconnects.`}
        </span>
      ) : null}
      {data.canAnswer ? null : <span className={MUTED}>Viewers can read the queue but not answer.</span>}
      {alert ? <span role="alert" className="text-[11px] text-destructive">{alert}</span> : null}
      {data.messages.length > 0 ? (
        <section className="flex flex-col gap-1 border-b border-border pb-3">
          <h3 className={MUTED}>Your messages</h3>
          <ul className="flex flex-col gap-2" aria-label="Your messages">
            {data.messages.map((message) => (
              <li key={message.id} className="flex flex-col">
                <span className={`${TEXT} line-clamp-3 whitespace-pre-wrap break-words`}>{message.text}</span>
                <span className={MUTED}>{message.issueId} · {message.status}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {data.tasks.length === 0 ? (
        <span className={MUTED}>No open work in this project.</span>
      ) : (
        <ul className="flex flex-col gap-3" aria-label={`Queue of ${projectKey}`}>
          {data.tasks.map((task) => (
            <TaskRow key={task.issueId} task={task} queue={data} offline={offline} busy={busy} mutate={(path, body) => void mutate(path, body)} />
          ))}
        </ul>
      )}
    </div>
  );
}
