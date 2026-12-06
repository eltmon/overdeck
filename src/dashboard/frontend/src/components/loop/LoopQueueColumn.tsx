/**
 * PAN-6143 (WI-6, FR-11..FR-14, D-6) — the Loop page's Queue column: every
 * Needs-you item, oldest first, answered in place where it is answerable
 * today — a question through the shared answer form, a plan through
 * `postPlanAction`, a single structured permission request through
 * `respondToChannelPermission` — and otherwise opened where it is answered
 * today (`item.open()`, PAN-6014). The Loop adds a place and keys, nothing new.
 *
 * Keyboard commands from the page arrive as `{ key, nonce }`: a row acts only
 * on a command addressed to its own key, and only when the nonce changes.
 * Enter on a row that is not a question is the page's job (`item.open()`).
 */
import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { respondToChannelPermission } from '../../App/api';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { postPlanAction } from '../../lib/planAction';
import { refreshDashboardState } from '../../lib/refresh-dashboard-state';
import type { NeedsYouItem } from '../../lib/selectors/needsYou';
import { allowOnceTarget } from '../../lib/simple/needsYouCards';
import type { PendingInputSubject } from '../../lib/store';
import type { Decision } from '../../lib/useDecisions';
import { useSharedTick } from '../../lib/useSharedTick';
import { RowButton } from '../home/sheet/RowButton';
import { PendingQuestionForm } from '../needsYou/PendingQuestionForm';
import { Kc, LoopColumn, LoopEmpty, LoopRow } from './LoopColumn';

export interface LoopQueueCommand {
  key: string;
  nonce: number;
}

export interface LoopQueuePick extends LoopQueueCommand {
  optionIndex: number;
}

export type LoopQueueItemKind = 'question' | 'plan' | 'permission' | 'open';

/** D-6: how a Queue item is answered. */
export function queueItemKind(item: NeedsYouItem): LoopQueueItemKind {
  const subject = item.subject;
  if (subject?.pendingAskUserQuestion && subject.pendingAskUserQuestion.questions.length > 0) return 'question';
  if (subject?.pendingProposedPlan) return 'plan';
  if (allowOnceTarget(subject)) return 'permission';
  return 'open';
}

/** FR-11: oldest `since` first; items without `since` last; otherwise the selector's order. */
export function sortQueueItems(items: readonly NeedsYouItem[]): NeedsYouItem[] {
  const at = (item: NeedsYouItem) => {
    const ms = item.since ? Date.parse(item.since) : NaN;
    return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
  };
  return items
    .map((item, index) => ({ item, index, at: at(item) }))
    .sort((a, b) => (a.at === b.at ? a.index - b.index : a.at - b.at))
    .map(({ item }) => item);
}

/** D-6: the Decision that carries a conversation's harness for the answer transport. */
/** The item's title without the `<ID> — ` prefix the selector adds; the kind line already shows the ID. */
function rowTitle(item: NeedsYouItem): string {
  const prefix = item.issueId ? `${item.issueId} — ` : null;
  return prefix && item.title.startsWith(prefix) ? item.title.slice(prefix.length) : item.title;
}

function decisionFor(subject: PendingInputSubject, decisions: readonly Decision[]): Decision | undefined {
  return decisions.find((d) => !d.remote && d.id === subject.agentId && (d.source === 'agent') === (subject.source === 'agent'));
}

function nonceFor(command: LoopQueueCommand | null, key: string): number | undefined {
  return command && command.key === key ? command.nonce : undefined;
}

/** Runs `action` when `nonce` changes after mount; a nonce present at mount was meant for another render. */
function useNonceAction(nonce: number | undefined, action: () => void) {
  const handled = useRef(nonce);
  const latest = useRef(action);
  useEffect(() => {
    latest.current = action;
  });
  useEffect(() => {
    if (nonce === undefined || handled.current === nonce) return;
    handled.current = nonce;
    void Promise.resolve().then(() => latest.current());
  }, [nonce]);
}

const WORD: Record<LoopQueueItemKind, string> = {
  question: 'Question',
  plan: 'Plan approval',
  permission: 'Permission',
  open: 'Needs you',
};

function wordFor(item: NeedsYouItem, kind: LoopQueueItemKind): string {
  if (kind !== 'open') return WORD[kind];
  if (item.kind === 'flywheel') return 'Flywheel';
  if (item.subject?.permissionView !== undefined || (item.subject?.permissionRequestIds.length ?? 0) > 0) return 'Permission';
  return WORD.open;
}

interface QueueRowProps {
  item: NeedsYouItem;
  decisions: readonly Decision[];
  selected: boolean;
  onSelect(key: string): void;
  now: Date;
  error: string | undefined;
  onError(toolUseId: string, message: string | undefined): void;
  pick: { optionIndex: number; nonce: number } | null;
  replyNonce: number | undefined;
  approveNonce: number | undefined;
  sendNonce: number | undefined;
}

function PlanAnswer({ item, subject, replyNonce, approveNonce }: { item: NeedsYouItem; subject: PendingInputSubject; replyNonce: number | undefined; approveNonce: number | undefined }) {
  const markPlanResolved = useAskUserQuestionUiStore((s) => s.markPlanResolved);
  const unmarkPlanResolved = useAskUserQuestionUiStore((s) => s.unmarkPlanResolved);
  const [feedback, setFeedback] = useState('');
  const [sending, setSending] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const toolUseId = subject.pendingProposedPlan?.toolUseId;
  const kind = subject.source === 'agent' ? 'agent' : 'conv';

  const act = async (action: 'approve-manual' | 'reject-feedback') => {
    if (sending) return;
    const text = feedback.trim();
    if (action === 'reject-feedback' && text.length === 0) return;
    setSending(true);
    if (toolUseId) markPlanResolved(toolUseId);
    try {
      await postPlanAction({ kind, id: subject.agentId, action, ...(action === 'reject-feedback' ? { feedback: text } : {}) });
    } catch (err) {
      if (toolUseId) unmarkPlanResolved(toolUseId);
      toast.error(`Plan action failed: ${err instanceof Error ? err.message : String(err)}`);
      setSending(false);
    }
  };

  useNonceAction(approveNonce, () => void act('approve-manual'));
  useNonceAction(replyNonce, () => inputRef.current?.focus());

  return (
    <div className="mt-2 space-y-1.5 text-[12.5px]">
      <div className="flex flex-wrap gap-1.5">
        <RowButton variant="primary" onClick={() => void act('approve-manual')} disabled={sending}>
          {sending ? 'Sending…' : <>Approve<Kc>A</Kc></>}
        </RowButton>
        <RowButton onClick={() => item.open()}>Read the plan</RowButton>
      </div>
      <div className="flex items-center gap-1.5">
        <input
          ref={inputRef}
          aria-label="Ask for changes"
          value={feedback}
          onChange={(e) => setFeedback(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') e.currentTarget.blur();
            else if (e.key === 'Enter') {
              e.preventDefault();
              void act('reject-feedback');
            }
          }}
          disabled={sending}
          placeholder="Or ask for changes (R)"
          className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-[12.5px] text-foreground placeholder:text-muted-foreground"
        />
        <RowButton onClick={() => void act('reject-feedback')} disabled={sending || feedback.trim().length === 0}>Send</RowButton>
      </div>
    </div>
  );
}

function PermissionAnswer({ subject, approveNonce }: { subject: PendingInputSubject; approveNonce: number | undefined }) {
  const queryClient = useQueryClient();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const target = allowOnceTarget(subject);

  const respond = async (behavior: 'allow' | 'deny') => {
    if (!target || sending) return;
    setSending(true);
    setError(null);
    // No try/finally: the React Compiler skips a component that has one.
    try {
      await respondToChannelPermission(target.agentId, target.requestId, behavior);
      // As Home's allowOnce does: the refresh drops the answered request from the store.
      await refreshDashboardState(queryClient);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setSending(false);
  };

  useNonceAction(approveNonce, () => void respond('allow'));

  return (
    <div className="mt-1.5">
      {subject.permissionCommand ? (
        <div className="overflow-x-auto whitespace-nowrap rounded-md border border-border bg-background px-2 py-1 font-mono text-[11.5px] text-body-foreground">
          {subject.permissionCommand}
        </div>
      ) : null}
      <div className="mt-1.5 flex gap-1.5">
        <RowButton variant="primary" onClick={() => void respond('allow')} disabled={sending}>
          {sending ? 'Sending…' : <>Allow once<Kc>A</Kc></>}
        </RowButton>
        <RowButton onClick={() => void respond('deny')} disabled={sending}>Deny</RowButton>
      </div>
      {error ? <p role="alert" className="mt-1 text-xs text-destructive">{error}</p> : null}
    </div>
  );
}

function QueueRow({ item, decisions, selected, onSelect, now, error, onError, pick, replyNonce, approveNonce, sendNonce }: QueueRowProps) {
  const kind = queueItemKind(item);
  const subject = item.subject;
  const pending = kind === 'question' ? subject?.pendingAskUserQuestion : undefined;
  const decision = subject ? decisionFor(subject, decisions) : undefined;

  let body;
  if (pending && subject) {
    body = (
      <>
        <p className="mt-0.5 text-[12.5px] text-body-foreground">{pending.questions[0]?.question}</p>
        <div className="mt-2">
          <PendingQuestionForm
            key={pending.toolUseId}
            target={{ kind: subject.source === 'agent' ? 'agent' : 'conv', id: subject.agentId, harness: decision?.harness ?? null }}
            pending={pending}
            error={error}
            onError={onError}
            density="desk"
            pick={pick}
            focusReplyNonce={replyNonce}
            sendNonce={sendNonce}
            onCannotSend={() => item.open()}
          />
        </div>
      </>
    );
  } else if (kind === 'plan' && subject) {
    body = (
      <>
        <p className="mt-0.5 text-[12.5px] text-body-foreground">Plan ready. Approve to start work.</p>
        <PlanAnswer item={item} subject={subject} replyNonce={replyNonce} approveNonce={approveNonce} />
      </>
    );
  } else if (kind === 'permission' && subject) {
    body = (
      <>
        <p className="mt-0.5 text-[12.5px] text-body-foreground">{subject.permissionSummary ?? item.ask}</p>
        <PermissionAnswer subject={subject} approveNonce={approveNonce} />
      </>
    );
  } else {
    body = (
      <>
        <p className="mt-0.5 text-[12.5px] text-body-foreground">{item.ask}</p>
        <div className="mt-1.5">
          <RowButton onClick={() => item.open()}>Open<Kc>↵</Kc></RowButton>
        </div>
      </>
    );
  }

  const age = formatRelativeTime(item.since, now);
  return (
    <LoopRow
      testId="loop-queue-row"
      rowKey={item.key}
      data={{ 'data-queue-key': item.key, 'data-kind': kind }}
      selected={selected}
      onSelect={onSelect}
      tone="needs-you"
      kind={(
        <>
          <span className="font-medium text-state-needs-you">{wordFor(item, kind)}</span>
          {item.issueId ? <><span aria-hidden>·</span><span className="font-mono-ui text-[11px] text-body-foreground">{item.issueId}</span></> : null}
          {age ? <><span aria-hidden>·</span><span>{age}</span></> : null}
        </>
      )}
      title={rowTitle(item)}
      body={body}
    />
  );
}

export interface LoopQueueColumnProps {
  items: readonly NeedsYouItem[];
  decisions: readonly Decision[];
  focused: boolean;
  selectedKey: string | null;
  onSelect(key: string): void;
  pick: LoopQueuePick | null;
  focusReplyNonce: LoopQueueCommand | null;
  approveNonce: LoopQueueCommand | null;
  sendNonce: LoopQueueCommand | null;
}

export function LoopQueueColumn({ items, decisions, focused, selectedKey, onSelect, pick, focusReplyNonce, approveNonce, sendNonce }: LoopQueueColumnProps) {
  const now = useSharedTick();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const setError = (toolUseId: string, message: string | undefined) => {
    setErrors((prev) => {
      if (prev[toolUseId] === message) return prev;
      const next = { ...prev };
      if (message === undefined) delete next[toolUseId];
      else next[toolUseId] = message;
      return next;
    });
  };
  const sorted = sortQueueItems(items);

  return (
    <LoopColumn
      index={1}
      title="Queue"
      count={items.length}
      focused={focused}
      sub="Every question, plan and permission waiting on you. Answer here; the agent carries on."
    >
      {sorted.length === 0 ? (
        <LoopEmpty title="Nothing is waiting on you" detail="New questions, plans and permissions land here." />
      ) : (
        sorted.map((item) => {
          const toolUseId = item.subject?.pendingAskUserQuestion?.toolUseId;
          return (
            <QueueRow
              key={item.key}
              item={item}
              decisions={decisions}
              selected={selectedKey === item.key}
              onSelect={onSelect}
              now={now}
              error={toolUseId ? errors[toolUseId] : undefined}
              onError={setError}
              pick={pick && pick.key === item.key ? { optionIndex: pick.optionIndex, nonce: pick.nonce } : null}
              replyNonce={nonceFor(focusReplyNonce, item.key)}
              approveNonce={nonceFor(approveNonce, item.key)}
              sendNonce={nonceFor(sendNonce, item.key)}
            />
          );
        })
      )}
    </LoopColumn>
  );
}
