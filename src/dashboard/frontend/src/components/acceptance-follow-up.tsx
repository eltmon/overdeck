/**
 * PAN-7865: send a failed acceptance criterion back to its responsible worker.
 *
 * Role: the two parts a criterion row of `factory-results.tsx` adds. `FollowUpList`
 * shows every message that was sent for the criterion, with the failures it was
 * about, its delivery and its answers. `SendBackControl`, on a failed row only,
 * opens an inline preview and sends.
 *
 * The server decides who the owner is, whether a message may go out and whether
 * it is a repeat; this module renders its sentences. Nothing is posted before
 * Send is pressed, and a target other than the owner is always the lead's choice.
 *
 * `after` is the newest follow-up number the open preview showed. The preview is
 * never read again behind the lead's back, so a retry after a lost reply carries
 * the same number and the server answers with the follow-up that exists.
 */
import { useId, useRef, useState, type MouseEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { cn } from '../lib/utils';
import { dashboardMutationJsonHeaders } from '../lib/wsTransport';

type Delivery = { state: 'delivered' | 'queued' | 'not-sent' | 'unknown'; reason: string | null };
type AnswerStatus = 'done' | 'blocked' | 'failed';

/** One follow-up as the acceptance read lists it. */
export interface FollowUpSummary {
  number: number;
  target: string;
  commit: string;
  evaluationId: string;
  scenarioDigest: string;
  observations: Array<{ name: string; expected: string; actual: string; passed: boolean }>;
  sentBy: string;
  createdAt: string;
  delivery: Delivery;
  answers: Array<{ seq: number; status: AnswerStatus; commit: string | null; at: string }>;
}

interface StoredFollowUp {
  record: { number: number; target: string };
  outcome: { state: 'delivered' | 'queued' | 'not-sent'; reason: string | null } | null;
  answers: Array<{ seq: number; status: AnswerStatus; body: string }>;
}

interface FollowUpTarget {
  id: string;
  state: string;
  detail: string;
  running: boolean | null;
}

interface FollowUpPreview {
  ownerState: string | null;
  candidates: FollowUpTarget[];
  alternatives: FollowUpTarget[];
  target: FollowUpTarget | null;
  message: string | null;
  series: StoredFollowUp[];
  refusal: { reason: string; detail: string } | null;
}

type PreviewResult = { kind: 'ok'; preview: FollowUpPreview } | { kind: 'denied' } | { kind: 'error' };
type SendResult =
  | { kind: 'sent' | 'existing'; followUp: StoredFollowUp }
  | { kind: 'refused'; detail: string }
  | { kind: 'denied' }
  | { kind: 'error' }
  | { kind: 'no-reply' };

const LINK_CLASS = 'text-[12px] text-primary-ink hover:underline';
const DENIED = 'You do not have permission to send this.';

/** The panel sits inside rows that select themselves on `mousedown` (PAN-6515). */
export function stopRowEvents(event: MouseEvent): void {
  event.stopPropagation();
}

export function shortSha(sha: string): string {
  return sha.slice(0, 8);
}

function deliveryWords({ state, reason }: Delivery): string {
  if (state === 'unknown') return 'delivery not known';
  if (state === 'not-sent') return `not sent: ${reason ?? 'no reason recorded'}`;
  return state;
}

function storedDelivery({ outcome }: StoredFollowUp): string {
  return deliveryWords(outcome ?? { state: 'unknown', reason: null });
}

function followUpUrl(projectKey: string, issueId: string, evaluationId: string): string {
  return `/api/projects/${encodeURIComponent(projectKey)}/acceptance/${encodeURIComponent(issueId)}/${encodeURIComponent(evaluationId)}/follow-up`;
}

async function fetchPreview(url: string, target: string | null): Promise<PreviewResult> {
  try {
    const response = await fetch(target === null ? url : `${url}?target=${encodeURIComponent(target)}`);
    if (response.status === 401 || response.status === 403) return { kind: 'denied' };
    return response.ok ? { kind: 'ok', preview: (await response.json()) as FollowUpPreview } : { kind: 'error' };
  } catch {
    return { kind: 'error' };
  }
}

async function postFollowUp(url: string, body: { target: string; after: number }): Promise<SendResult> {
  try {
    const response = await fetch(url, { method: 'POST', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify(body) });
    if (response.status === 401 || response.status === 403) return { kind: 'denied' };
    const answer = (await response.json()) as { status?: string; detail?: string; followUp?: StoredFollowUp };
    if ((answer.status === 'sent' || answer.status === 'existing') && answer.followUp) return { kind: answer.status, followUp: answer.followUp };
    if (answer.status === 'refused' && answer.detail) return { kind: 'refused', detail: answer.detail };
    return { kind: 'error' };
  } catch {
    return { kind: 'no-reply' };
  }
}

function sendMessage(result: SendResult): string {
  switch (result.kind) {
    case 'sent':
      return `Follow-up ${result.followUp.record.number} to ${result.followUp.record.target}: ${storedDelivery(result.followUp)}.`;
    case 'existing':
      return `Follow-up ${result.followUp.record.number} already exists (${storedDelivery(result.followUp)}). Nothing new was sent.`;
    case 'refused':
      return `Not sent: ${result.detail}`;
    case 'denied':
      return DENIED;
    case 'error':
      return 'Overdeck could not complete this. Send again to check; the same follow-up is not sent twice.';
    case 'no-reply':
      return 'No reply from Overdeck. Send again to check; the same follow-up is not sent twice.';
  }
}

/** Every follow-up of a criterion, oldest first, each with the failures it was about. */
export function FollowUpList({ followUps }: { followUps: readonly FollowUpSummary[] }) {
  if (followUps.length === 0) return null;
  return (
    <ul className="mt-[4px] [overflow-wrap:anywhere]">
      {followUps.map((followUp) => (
        <li key={followUp.number} data-testid="acceptance-follow-up" className="text-muted-foreground">
          {[
            `Follow-up ${followUp.number}`,
            followUp.target,
            `revision ${shortSha(followUp.commit)}`,
            deliveryWords(followUp.delivery),
            ...followUp.answers.map((answer) => `Answer ${answer.seq}: ${answer.status}`),
          ].join(' · ')}
          <ul className="pl-[12px]">
            {followUp.observations.filter((observation) => !observation.passed).map((observation, index) => (
              <li key={`${index}:${observation.name}`}>
                {observation.name} · expected {observation.expected} · actual {observation.actual}
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
}

function targetState(target: FollowUpTarget): string {
  if (target.state !== 'ready') return target.state;
  if (target.running === null) return 'state not known';
  return target.running ? 'running' : 'stopped, sending starts it again';
}

function usePreview(url: string, target: string | null, enabled: boolean): PreviewResult | undefined {
  const { data } = useQuery({
    queryKey: ['acceptance-follow-up', url, target],
    queryFn: () => fetchPreview(url, target),
    enabled,
    // Fresh each time it opens, then fixed: what the lead read is what Send refers to.
    staleTime: Infinity,
    gcTime: 0,
  });
  return data;
}

function PreviewPanel({
  id,
  url,
  sending,
  onSend,
  onCancel,
}: {
  id: string;
  url: string;
  sending: boolean;
  onSend: (request: { target: string; after: number }) => void;
  onCancel: () => void;
}) {
  const [chosen, setChosen] = useState<string | null>(null);
  const radioName = useId();
  const ownerResult = usePreview(url, null, true);
  const chosenResult = usePreview(url, chosen, chosen !== null);
  const shown = chosen === null ? ownerResult : chosenResult;

  const owner = ownerResult?.kind === 'ok' ? ownerResult.preview : null;
  const preview = shown?.kind === 'ok' ? shown.preview : null;
  const needsChoice = owner !== null && owner.ownerState !== null && owner.ownerState !== 'ready';
  // With more than one possible owner, those are choices too. A single owner that cannot take it is not.
  const choices = owner ? [...(owner.candidates.length > 1 ? owner.candidates : []), ...owner.alternatives] : [];
  // The owner's own refusal is the sentence above the list.
  const refusal = chosen === null && needsChoice ? null : preview?.refusal;
  const ready = preview?.target && !preview.refusal && !sending ? { target: preview.target.id, after: preview.series.at(-1)?.record.number ?? 0 } : null;

  return (
    <div id={id} data-testid="acceptance-follow-up-preview" className="mt-[4px] border-l border-border pl-[8px] text-body-foreground [overflow-wrap:anywhere]">
      {needsChoice ? <p>No message can go to the responsible agent: {owner.refusal?.detail}</p> : null}
      {needsChoice && choices.length > 0 ? (
        <fieldset className="mt-[4px]">
          <legend>Choose who gets it</legend>
          {choices.map((choice) => (
            <label key={choice.id} className="flex items-baseline gap-[6px] py-[2px]">
              <input
                type="radio"
                name={radioName}
                checked={chosen === choice.id}
                onChange={() => setChosen(choice.id)}
              />
              <span>
                {choice.id} ({targetState(choice)})
              </span>
            </label>
          ))}
        </fieldset>
      ) : null}
      {!shown ? <p className="text-muted-foreground">Loading the preview…</p> : null}
      {shown?.kind === 'denied' ? <p>{DENIED}</p> : null}
      {shown?.kind === 'error' ? <p>The preview could not be loaded.</p> : null}
      {preview?.target && !(needsChoice && chosen === null) ? (
        <p data-testid="acceptance-follow-up-target">
          To: {preview.target.id} ({targetState(preview.target)})
        </p>
      ) : null}
      {preview?.series.flatMap((earlier) =>
        earlier.answers.map((answer) => (
          <div key={`${earlier.record.number}/${answer.seq}`} data-testid="acceptance-follow-up-answer" className="mt-[4px]">
            <p>
              Answer {answer.seq} to follow-up {earlier.record.number}: {answer.status}
            </p>
            <pre className="max-h-[240px] overflow-auto whitespace-pre-wrap font-mono text-[11px]">{answer.body}</pre>
          </div>
        )),
      )}
      {preview?.message ? (
        <pre data-testid="acceptance-follow-up-message" className="mt-[4px] max-h-[240px] overflow-auto whitespace-pre-wrap font-mono text-[11px]">
          {preview.message}
        </pre>
      ) : null}
      {refusal ? <p data-testid="acceptance-follow-up-refusal">Not sent: {refusal.detail}</p> : null}
      <div className="mt-[4px] flex gap-[12px]">
        <button
          type="button"
          data-testid="acceptance-follow-up-send"
          aria-disabled={!ready}
          className={cn(LINK_CLASS, !ready && 'cursor-not-allowed opacity-60')}
          onClick={() => {
            if (ready) onSend(ready);
          }}
        >
          Send
        </button>
        <button type="button" className={LINK_CLASS} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** The failed row's button, its inline preview and what became of the last send. */
export function SendBackControl({
  projectKey,
  issueId,
  receipt,
  followUps,
}: {
  projectKey: string;
  issueId: string;
  /** The failed result this row shows. */
  receipt: { evaluationId: string; commit: string; scenarioDigest: string };
  followUps: readonly FollowUpSummary[];
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  // Set in the click itself: a second click can come before `isPending` renders.
  const inFlight = useRef(false);
  const url = followUpUrl(projectKey, issueId, receipt.evaluationId);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  const mutation = useMutation({
    mutationFn: (request: { target: string; after: number }) => postFollowUp(url, request),
    onSuccess: (result) => {
      if (result.kind === 'sent' || result.kind === 'existing') close();
    },
    onSettled: () => {
      inFlight.current = false;
      return queryClient.invalidateQueries({ queryKey: ['acceptance', projectKey] });
    },
  });

  const newest = followUps.filter((followUp) => followUp.scenarioDigest === receipt.scenarioDigest).at(-1);
  const repeat = newest !== undefined && newest.delivery.state !== 'not-sent';
  return (
    // The clicks and mouse downs of every control in here stay out of the row.
    <div onMouseDown={stopRowEvents} onClick={stopRowEvents}>
      {repeat ? (
        <p data-testid="acceptance-follow-up-repeat" className="text-muted-foreground">
          {newest.commit === receipt.commit
            ? `Follow-up ${newest.number} was already sent for this result.`
            : `This check failed again after follow-up ${newest.number}. Overdeck does not send it again by itself.`}
        </p>
      ) : null}
      <button
        ref={trigger}
        type="button"
        data-testid="acceptance-send-back"
        aria-expanded={open}
        aria-controls={panelId}
        className={LINK_CLASS}
        onClick={() => {
          if (!open) mutation.reset();
          setOpen(!open);
        }}
      >
        {repeat ? 'Send again' : 'Send back to worker'}
      </button>
      {open ? (
        <PreviewPanel
          id={panelId}
          url={url}
          sending={mutation.isPending}
          onCancel={close}
          onSend={(request) => {
            if (inFlight.current) return;
            inFlight.current = true;
            mutation.mutate(request);
          }}
        />
      ) : null}
      {mutation.data ? (
        <p data-testid="acceptance-follow-up-state" role="status" className="text-muted-foreground">
          {sendMessage(mutation.data)}
        </p>
      ) : null}
    </div>
  );
}
