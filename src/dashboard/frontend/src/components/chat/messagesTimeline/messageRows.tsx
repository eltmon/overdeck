import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, ClipboardList, GitBranchPlus, Loader2, Pencil, Split } from 'lucide-react';
import { toast } from 'sonner';
import { answeredQuestions, isReviewerContextMessage, isSummaryForkMessage, parseSlashCommandMessage, splitContextEnvelope } from '@overdeck/contracts';
import type { ChatMessage } from '../chat-types';
import { ChatMarkdown } from '../ChatMarkdown';
import { MessageSection } from '../headingLevels';
import { AnsweredQuestions } from './AnsweredQuestions';
import { TurnChangesCard } from './TurnChangesCard';
import type { TurnChanges } from './turnChanges';
import styles from '../../CommandDeck/styles/command-deck.module.css';
import { useComposerStore } from '../../../lib/composerStore';
import { sendNowQueued } from '../../../lib/composerSendNow';
import { useEditFromHereStore } from '../../../lib/conversationRewind';
import { forkFromResponse } from '../../CommandDeck/useConversationMutations';
import { openConversationRoute } from '../ConversationMachineBanner';
import { openImageLightbox } from '../ImageLightbox';
import { type AttachmentImageRef, extractAttachmentImageRefs, formatElapsed, formatTimestamp } from './helpers';
import { SlashCommandDivider } from './dividers';
import { MessageRoleIcon } from '../bookmarks/MessageRoleIcon';
import { ScheduledMessageRow } from './ScheduledMessageRow';
import { FirstMessageRow } from './FirstMessageRow';
import { ContextEnvelopeBlock } from './ContextEnvelopeBlock';
import { useCitationHighlight } from '../citations/citationHighlight';
import { useChannelMediaSrc } from '../../../lib/useChannelMediaSrc';
import { useConnectionPhase } from '../../../lib/connectionState';
import { heldMessageLine } from '../../../lib/heldMessages';
import { flywheelTickNote, stripFlywheelTickLines } from '../../../lib/flywheelTickLine';

/** PAN-8450: the line under a waiting message can take two lines and "Sending…" one, so a bubble that waited keeps its height. */
function useHeightKeptAfterWaiting(waiting: boolean) {
  const bubbleRef = useRef<HTMLDivElement>(null);
  const waitedHeight = useRef(0);
  useLayoutEffect(() => {
    const bubble = bubbleRef.current;
    if (!bubble) return;
    if (waiting) waitedHeight.current = bubble.getBoundingClientRect().height;
    else if (waitedHeight.current) bubble.style.minHeight = `${waitedHeight.current}px`;
  });
  return bubbleRef;
}

/** PAN-4642 WI-8: wraps a citable row body, painting pending-citation highlights.
 *  A separate component (not a conditional hook call) keeps the hook unconditional. */
function CitableText({
  conversationName,
  messageId,
  text,
  role,
  className,
  children,
}: {
  conversationName: string;
  messageId: string;
  text: string;
  role: 'assistant' | 'user';
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const cited = useCitationHighlight(ref, conversationName, messageId, text);
  return (
    <div
      ref={ref}
      className={className}
      data-cite-message-id={messageId}
      data-cite-role={role}
      data-cited={cited ? 'true' : undefined}
    >
      {children}
    </div>
  );
}

/** PAN-4493: clickable thumbnails for the image attachments a sent message references. */
function AttachmentThumbnails({ text }: { text: string }) {
  const refs = useMemo(() => extractAttachmentImageRefs(text), [text]);
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const visible = refs.filter((ref) => !failed.has(ref.url));
  if (visible.length === 0) return null;
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5" data-testid="user-message-attachments">
      {visible.map((ref) => (
        <AttachmentThumbnail
          key={ref.url}
          attachment={ref}
          onFailed={() => setFailed((prev) => new Set(prev).add(ref.url))}
        />
      ))}
    </div>
  );
}

/** PAN-4834 CP-2: in the phone app the image loads through the channel; the lightbox gets the `/api/…` URL. */
function AttachmentThumbnail({ attachment, onFailed }: { attachment: AttachmentImageRef; onFailed: () => void }) {
  const src = useChannelMediaSrc(attachment.url);
  return (
    <button
      type="button"
      className="cursor-zoom-in border-0 bg-transparent p-0"
      title={`View ${attachment.file}`}
      onClick={() => openImageLightbox(attachment.url, attachment.file)}
    >
      <img
        src={src}
        alt={attachment.file}
        loading="lazy"
        className="h-24 w-24 rounded border border-border object-cover"
        onError={onFailed}
      />
    </button>
  );
}

export function UserMessageRow({ message, cwd, issueId, bookmarkable, citeConversationName, sendNowConversationName, sendNowAgentId, editFromHereConversationName, editFromHereDisabled }: { message: ChatMessage; cwd?: string; issueId?: string | null; bookmarkable?: boolean; citeConversationName?: string; sendNowConversationName?: string; sendNowAgentId?: string; /** PAN-5852: the conversation whose Edit from here dialog this row opens; unset hides the button. */ editFromHereConversationName?: string; editFromHereDisabled?: boolean }) {
  // PAN-6644: read before any early return, so hook order never changes.
  const connectionPhase = useConnectionPhase();
  // CodeRabbit (PAN-6644 PR #6646, thread 4954936926): kept in this row, not
  // SendNowButton, because the button unmounts when the phase leaves 'live'
  // and a reconnect would otherwise forget a still-in-flight request.
  const [sendNowRunning, setSendNowRunning] = useState(false);
  const bubbleRef = useHeightKeptAfterWaiting(message.deliveryState === 'held-offline' && connectionPhase !== 'live');
  const slashCommand = parseSlashCommandMessage(message.text);
  if (slashCommand) {
    return <SlashCommandDivider command={slashCommand.command} createdAt={message.createdAt} />;
  }
  if (isSummaryForkMessage(message.text)) {
    return <ContextMessageBlock message={message} cwd={cwd} issueId={issueId} />;
  }
  if (isReviewerContextMessage(message.text)) {
    return <ReviewerContextBlock message={message} cwd={cwd} issueId={issueId} />;
  }

  if (message.deliveryState === 'subagent') {
    const { agentId, description } = message.deliveredToSubagent ?? { agentId: '', description: '' };
    return (
      <div className={`${styles.userMessageRow} relative`}>
        <MessageSection speaker="You">
        <div
          className={styles.userMessageBubble}
          title={`Claude Code routed this message to running subagent ${agentId}, not the main conversation.`}
        >
          <div className={styles.userMessageText}><ChatMarkdown text={message.text} cwd={cwd} issueId={issueId} /></div>
          <AttachmentThumbnails text={message.text} />
          <span className={styles.messageTimestamp}>{`Delivered to subagent · ${description}`}</span>
        </div>
        <MessageRoleIcon message={message} role="user" bookmarkable={false} className="ml-2 mt-3 shrink-0 text-muted-foreground opacity-70" />
        </MessageSection>
      </div>
    );
  }

  if (message.deliveryState === 'scheduled' && message.scheduled) {
    return <ScheduledMessageRow message={message} scheduled={message.scheduled} cwd={cwd} issueId={issueId} />;
  }

  if (message.deliveryState === 'held') {
    return (
      <div className={`${styles.userMessageRow} relative`}>
        <MessageSection speaker="You">
        <div
          className={styles.userMessageBubble}
          style={{ opacity: 0.6 }}
          title="Not sent yet: the agent is waiting on a permission prompt. This message sends itself once the prompt is answered. Cancel keeps its text."
        >
          <div className={styles.userMessageText}><ChatMarkdown text={message.text} cwd={cwd} issueId={issueId} /></div>
          <AttachmentThumbnails text={message.text} />
          <span className={styles.messageTimestamp}>
            Waiting: the agent needs a permission answer first
            {message.clientMessageId && <CancelMessageButton messageId={message.id} />}
          </span>
        </div>
        <MessageRoleIcon message={message} role="user" bookmarkable={false} className="ml-2 mt-3 shrink-0 text-muted-foreground opacity-70" />
        </MessageSection>
      </div>
    );
  }

  const isPending = message.id.startsWith('optimistic-') && !message.acknowledged;
  const isOptimistic = message.id.startsWith('optimistic-');
  // PAN-5237 FR-1: an opted-in Sending… bubble offers Cancel, except an in-flight
  // agent-endpoint send (no receipts) and while a cancel runs or was refused.
  const canCancel = isPending && !!message.clientMessageId && !!message.sendPhase
    && message.cancelState !== 'cancelling' && message.cancelState !== 'too-late'
    && !(message.sendPhase === 'in-flight' && message.sendRoute === 'agent');
  const pendingLabel = message.cancelState === 'cancelling' ? 'Cancelling…'
    : message.cancelState === 'too-late' ? "Already delivered, can't cancel"
      : message.cancelState === 'unconfirmed' ? "Couldn't confirm the cancel"
        : message.deliveryState === 'unknown' ? 'Delivery not confirmed'
          : message.received ? 'Sent' : 'Sending…';
  const pendingSpinner = message.cancelState !== 'too-late' && message.cancelState !== 'unconfirmed' && pendingLabel !== 'Sent';
  // PAN-8450: a message that waits for the server says so, in the normal bubble. Live, it only waits its turn.
  const waitingLine = message.deliveryState === 'held-offline' ? heldMessageLine(connectionPhase) : null;
  const isCitable = !!citeConversationName && !isPending && !isOptimistic;
  // PAN-6041: notes sent in a context envelope render as collapsed blocks after the text.
  const { text: visibleText, entries: contextEntries } = splitContextEnvelope(message.text);
  // PAN-8537: an answer to a question is shown as the question and the answer.
  const answered = answeredQuestions(visibleText);
  // PAN-7143: keep the line breaks the person typed.
  const userMessageText = answered ? <AnsweredQuestions answered={answered} cwd={cwd} issueId={issueId} />
    : visibleText.trim() ? <ChatMarkdown text={visibleText} cwd={cwd} issueId={issueId} softBreaks /> : null;
  if (message.deliveryState === 'first-message') {
    return (
      <FirstMessageRow message={message}>
        <div className={styles.userMessageText}>{userMessageText}</div>
        <ContextEnvelopeBlock entries={contextEntries} />
        <AttachmentThumbnails text={message.text} />
      </FirstMessageRow>
    );
  }
  return (
    <div className={`${styles.userMessageRow} group/msg relative`} data-message-id={message.id}>
      <MessageSection speaker="You">
      <div
        ref={bubbleRef}
        className={styles.userMessageBubble}
        style={isPending && !message.received && !waitingLine ? { opacity: 0.6 } : undefined}
        title={isPending && !waitingLine ? 'Pending — waiting for agent to process' : undefined}
      >
        {isCitable ? (
          <CitableText conversationName={citeConversationName!} messageId={message.id} text={visibleText} role="user" className={styles.userMessageText}>
            {userMessageText}
          </CitableText>
        ) : (
          <div className={styles.userMessageText}>{userMessageText}</div>
        )}
        <ContextEnvelopeBlock entries={contextEntries} />
        <AttachmentThumbnails text={message.text} />
        <span className={waitingLine ? styles.waitingMessageStatus : styles.messageTimestamp}>
          {message.author && (
            <span data-testid="user-message-author" style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', marginRight: '6px' }}>
              <img src={message.author.avatarUrl} alt="" width={16} height={16} style={{ width: '16px', height: '16px', borderRadius: '2px' }} />
              <span className="font-mono">@{message.author.login}</span>
            </span>
          )}
          {waitingLine ? (
            // Plain inline text, so a long line wraps as a sentence on a narrow screen.
            <span>
              {waitingLine}
              {canCancel && <CancelMessageButton messageId={message.id} />}
            </span>
          ) : isPending ? (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
              {pendingSpinner && (
                <svg style={{ width: '10px', height: '10px', animation: 'spin 1s linear infinite', color: 'var(--state-live-foreground)' }} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M21 12a9 9 0 11-6.219-8.56" />
                </svg>
              )}
              {pendingLabel}
              {canCancel && <CancelMessageButton messageId={message.id} />}
            </span>
          ) : (
            message.id.startsWith('optimistic-') ? (
              <>
                {connectionPhase === 'live' ? 'Sent · waiting for transcript' : 'Sent · connection lost, delivery unknown'}
                {connectionPhase === 'live' && sendNowConversationName && message.deliveryState !== 'unknown' && (
                  <SendNowButton
                    conversationName={sendNowConversationName}
                    agentId={sendNowAgentId}
                    running={sendNowRunning}
                    setRunning={setSendNowRunning}
                  />
                )}
              </>
            ) : formatTimestamp(message.createdAt)
          )}
          {editFromHereConversationName && !isOptimistic && !message.localCommand && (
            <EditFromHereButton conversationName={editFromHereConversationName} messageId={message.id} disabled={!!editFromHereDisabled} />
          )}
        </span>
      </div>
      <MessageRoleIcon
        message={message}
        role="user"
        bookmarkable={!!bookmarkable && !isPending && !message.id.startsWith('optimistic-')}
        className="ml-2 mt-3 shrink-0 text-muted-foreground opacity-70"
      />
      </MessageSection>
    </div>
  );
}

/** PAN-5852 FR-1: the pencil that opens Edit from here for this user message. */
function EditFromHereButton({ conversationName, messageId, disabled }: { conversationName: string; messageId: string; disabled: boolean }) {
  return (
    <button
      type="button"
      aria-label="Edit from here"
      title={disabled ? 'Wait for the current turn to finish, or interrupt it, to edit from here' : 'Edit from here'}
      disabled={disabled}
      onClick={() => useEditFromHereStore.getState().open(conversationName, messageId)}
      className="ml-1.5 inline-flex items-center border-0 bg-transparent p-0 align-middle text-muted-foreground hover:text-foreground disabled:cursor-default disabled:opacity-40"
    >
      <Pencil size={12} />
    </button>
  );
}

/** PAN-5852 D-23: fork the conversation through this response and open the fork. One click, no dialog. */
function ForkFromHereButton({ conversationName, messageId, lastRowId }: { conversationName: string; messageId: string; lastRowId: string | null }) {
  const [running, setRunning] = useState(false);
  const fork = async () => {
    setRunning(true);
    // No try/finally: React Compiler does not compile a component with a finally clause.
    const created = await forkFromResponse(conversationName, messageId, lastRowId).catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : String(error));
      return undefined;
    });
    setRunning(false);
    if (created) openConversationRoute(created.name);
  };
  return (
    <button
      type="button"
      aria-label="Fork from this response"
      title="Fork from this response: start a new conversation whose history ends here"
      disabled={running}
      aria-busy={running || undefined}
      onClick={() => { void fork(); }}
      className="ml-2 inline-flex items-center border-0 bg-transparent p-0 align-middle text-muted-foreground hover:text-foreground disabled:cursor-default disabled:opacity-60"
    >
      {running ? <Loader2 size={12} className="animate-spin" /> : <Split size={12} />}
    </button>
  );
}

/** PAN-5237: ` · Cancel` on a Sending…, held or waiting bubble. */
function CancelMessageButton({ messageId }: { messageId: string }) {
  return (
    <>
      {' · '}
      <button
        type="button"
        aria-label="Cancel this message"
        onClick={() => { void useComposerStore.getState().cancelSend(messageId); }}
        style={{ border: 'none', background: 'transparent', padding: 0, color: 'inherit', textDecoration: 'underline', cursor: 'pointer' }}
      >
        Cancel
      </button>
    </>
  );
}

/**
 * PAN-5353: ` · Send now` on a queued bubble — presses Claude Code's send-now chord.
 * `running`/`setRunning` are owned by `UserMessageRow` (PAN-6644 PR #6646, thread
 * 4954936926), since this button unmounts and remounts across a reconnect.
 */
function SendNowButton({ conversationName, agentId, running, setRunning }: {
  conversationName: string;
  agentId?: string;
  running: boolean;
  setRunning: (running: boolean) => void;
}) {
  return (
    <>
      {' · '}
      <button
        type="button"
        aria-label="Send now: queued messages"
        title="Interrupt the current turn and send every queued message now (Claude Code Ctrl+Enter)"
        disabled={running}
        onClick={() => { setRunning(true); void sendNowQueued(conversationName, agentId).finally(() => setRunning(false)); }}
        style={{ border: 'none', background: 'transparent', padding: 0, color: 'inherit', textDecoration: 'underline', cursor: running ? 'default' : 'pointer' }}
      >
        {running ? 'Sending now…' : 'Send now'}
      </button>
    </>
  );
}

function ContextMessageBlock({ message, cwd, issueId }: { message: ChatMessage; cwd?: string; issueId?: string | null }) {
  const [expanded, setExpanded] = useState(false);
  const cleanText = message.text
    .replace(/\n---\n\n\*\*Do not take any action\.\*\*.*$/s, '')
    .trim();

  return (
    <div className={styles.contextMessageRow}>
      <div className={styles.contextMessageBlock}>
        <button
          type="button"
          className={styles.contextMessageToggle}
          onClick={() => setExpanded((v) => !v)}
        >
          <GitBranchPlus size={14} className={styles.contextMessageIcon} />
          <span className={styles.contextMessageLabel}>Conversation Fork Summary</span>
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
        {expanded && (
          <div className={styles.contextMessageContent}>
            <ChatMarkdown text={cleanText} cwd={cwd} issueId={issueId} />
          </div>
        )}
      </div>
    </div>
  );
}

function ReviewerContextBlock({ message, cwd, issueId }: { message: ChatMessage; cwd?: string; issueId?: string | null }) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className={styles.contextMessageRow}>
      <div className={styles.contextMessageBlock}>
        <button
          type="button"
          className={styles.contextMessageToggle}
          onClick={() => setExpanded((v) => !v)}
        >
          <ClipboardList size={14} className={styles.contextMessageIcon} />
          <span className={styles.contextMessageLabel}>Review Context</span>
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
        {expanded && (
          <div className={styles.contextMessageContent}>
            <ChatMarkdown text={message.text} cwd={cwd} issueId={issueId} />
          </div>
        )}
      </div>
    </div>
  );
}

export function AssistantMessageRow({
  message,
  durationStart,
  isStreaming,
  turnChanges,
  cwd,
  issueId,
  bookmarkable,
  citeConversationName,
  forkFromHereConversationName,
  forkFromHereLastRowId,
}: {
  message: ChatMessage;
  durationStart: string;
  isStreaming: boolean;
  cwd?: string;
  issueId?: string | null;
  /** PAN-5295: this user turn's changes when this row is the turn's last assistant message. */
  turnChanges?: TurnChanges;
  bookmarkable?: boolean;
  citeConversationName?: string;
  /** PAN-5852 D-23: set only on a finished turn's last assistant row; the conversation to fork. */
  forkFromHereConversationName?: string;
  /** PAN-5852 D-6: the last server row the client rendered, sent as expectedLastRowId. */
  forkFromHereLastRowId?: string | null;
}) {
  const duration = message.completedAt
    ? formatElapsed(durationStart, message.completedAt)
    : null;

  const stillStreaming = isStreaming && !message.completedAt;
  // PAN-6814: the Flywheel's marker line is for the Flywheel page, not the reader.
  const visibleText = stripFlywheelTickLines(message.text);
  const tickNote = visibleText.trim() ? null : flywheelTickNote(message.text);
  const turnBody = tickNote
    ? <span data-testid="flywheel-tick-note" className="text-xs text-muted-foreground">{tickNote}</span>
    : <TurnBody text={visibleText} streaming={stillStreaming} cwd={cwd} issueId={issueId} />;

  const row = (
    <>
      <MessageRoleIcon
        message={message}
        role="assistant"
        bookmarkable={!!bookmarkable && !stillStreaming}
        className={styles.assistantMessageAvatar}
      />
      <div className={styles.assistantMessageContent}>
        {citeConversationName && !stillStreaming ? (
          <CitableText conversationName={citeConversationName} messageId={message.id} text={visibleText} role="assistant">
            {turnBody}
          </CitableText>
        ) : turnBody}
        {turnChanges && <TurnChangesCard turn={turnChanges} />}
        <div className={styles.messageMetadata}>
          <span className={styles.messageTimestamp}>
            {formatTimestamp(message.createdAt)}
          </span>
          {duration && (
            <>
              <span className={styles.messageSeparator}>&middot;</span>
              <span className={styles.messageTimestamp}>{duration}</span>
            </>
          )}
          {forkFromHereConversationName && !stillStreaming && (
            <ForkFromHereButton conversationName={forkFromHereConversationName} messageId={message.id} lastRowId={forkFromHereLastRowId ?? null} />
          )}
        </div>
      </div>
    </>
  );

  return (
    <div className={`${styles.assistantMessageRow} group/msg relative`} data-message-id={message.id}>
      {tickNote ? row : <MessageSection speaker="Agent">{row}</MessageSection>}
    </div>
  );
}

/* ── PAN-2908 C-VERB (#2967): structured verdict cards for completion/verdict
 *  messages. The per-turn line-budget collapse shipped and was REJECTED by
 *  the operator (2026-07-20: "let's not do this after all") — turns render in
 *  full; only the verdict card remains from the contract's item 1. */

function firstNonEmptyLine(text: string): string {
  return text.split('\n').find((line) => line.trim().length > 0) ?? '';
}

type VerdictTone = 'pass' | 'fail' | 'info';

function detectVerdict(line: string): { tone: VerdictTone } | null {
  if (/\b(all checks passed|review passed|tests? (all )?passed|work (is )?complete|fully green|ready to merge|merged successfully)\b/i.test(line)) return { tone: 'pass' };
  if (/\b(checks? (are )?failing|review failed|tests? (are )?failing|tests? failed|changes requested)\b/i.test(line)) return { tone: 'fail' };
  if (/^(✓|✔|✅)/.test(line.trim())) return { tone: 'pass' };
  if (/^(✗|❌)/.test(line.trim())) return { tone: 'fail' };
  return null;
}

const VERDICT_CARD_CLASS: Record<VerdictTone, string> = {
  pass: 'border-success/40 bg-success/10',
  fail: 'border-destructive/40 bg-destructive/10',
  info: 'border-info/40 bg-info/10',
};
const VERDICT_GLYPH: Record<VerdictTone, string> = { pass: '✓', fail: '✗', info: 'ℹ' };

/**
 * The assistant turn body: the full turn (no collapsing), with a structured
 * verdict card in place of the plain first line when the turn is a
 * completion/verdict message.
 */
export function TurnBody({ text, streaming, cwd, issueId }: { text: string; streaming: boolean; cwd?: string; issueId?: string | null }) {
  if (streaming) {
    return <ChatMarkdown text={text} isStreaming cwd={cwd} issueId={issueId} />;
  }

  const digest = firstNonEmptyLine(text);
  const verdict = detectVerdict(digest);
  if (!verdict) {
    return <ChatMarkdown text={text} cwd={cwd} issueId={issueId} />;
  }

  const rest = text.slice(text.indexOf(digest) + digest.length).replace(/^\n+/, '');
  return (
    <div>
      <div
        data-testid="turn-verdict-card"
        data-tone={verdict.tone}
        className={`mb-1.5 flex items-center gap-2 rounded-md border px-3 py-2 ${VERDICT_CARD_CLASS[verdict.tone]}`}
      >
        <span className="font-semibold">{VERDICT_GLYPH[verdict.tone]}</span>
        <span className="font-medium"><ChatMarkdown text={digest} cwd={cwd} issueId={issueId} /></span>
      </div>
      {rest && <ChatMarkdown text={rest} cwd={cwd} issueId={issueId} />}
    </div>
  );
}
