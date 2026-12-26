/**
 * ComposerFooter (PAN-451)
 *
 * The message composition area at the bottom of the ConversationPanel.
 * Layout:
 *   ┌───────────────────────────────────────┐
 *   │  ComposerPromptEditor (Lexical)       │
 *   ├──────────────────────────────────────-┤
 *   │  [ModelPicker]  [EffortPicker]  [Send]│
 *   └───────────────────────────────────────┘
 */

import { memo, useState, useRef, useCallback, useEffect } from 'react';
import { AlertCircle } from 'lucide-react';
import { toast } from 'sonner';
import { getHarnessBehavior } from '@overdeck/contracts';
import { isServerWriteBlocked } from '../../lib/connectionState';
import { isNativeShell } from '../../lib/nativeShell';
import type { LexicalEditor } from 'lexical';
import { $createParagraphNode, $createTextNode, $getRoot } from 'lexical';
import { ComposerOutageLine } from './ComposerOutageLine';
import { ComposerPromptEditor, loadDraft } from './ComposerPromptEditor';
import { skillContextForConversation } from './skillSlashCommands';
import { useConversationChangesContext } from './conversationChanges/ConversationChangesScope';
import { clearDraft } from '../../lib/composerDraft';
import { enqueueConversationSend } from '../../lib/composerSendQueue';
import { deliverQueuedPrompt } from './queuedPromptSend';
import { VoiceWidget } from './VoiceWidget';
import { saveStoredHarness, saveStoredModel } from './ModelPicker';
import type { Harness } from '../shared/ModelPicker';
import { getDefaultConversationModel } from './defaultConversationModel';
import type { DeliverAs } from './SendModeMenu';
import { LimitResetNotice } from './LimitResetNotice';
import { USAGE_LIMITS_COMMAND, useUsageLimitsBanner } from './UsageLimitsBanner';
import { useCompactAndSend } from './useCompactAndSend';
import { useCachedUsageSettings } from '../plan-usage/useUsageSettings';
import { useScheduledMessages } from './scheduledMessages';
import { useComposerEffort, type EffortResolution } from './useComposerEffort';
import { ComposerToolbar } from './ComposerToolbar';
import { VaultContinueDialog } from './VaultContinueDialog';
import { conversationMachineState, isLiveMachineState, MachineReadOnlyNotice } from './ConversationMachineBanner';
import { VaultContinuityNotice } from './VaultContinuityNotice';
import { HandoffNotice } from './HandoffNotice';
import { HeldKickoffConflictError, HeldKickoffNotice, kickoffUnchanged, startHeldKickoff, useHeldKickoff, useSeedHeldKickoff } from './heldKickoff';
import { useComposerRestoreTarget } from './useComposerRestoreTarget';
import { sendNowQueued } from '../../lib/composerSendNow';
import { openImageLightbox, useImageLightboxStore } from './ImageLightbox';
import { ComposerAttachmentStrip } from './ComposerAttachmentStrip';
import { ComposerUploadNotice } from './ComposerUploadNotice';
import { cancelUploadWait, keepUnsentText, textInBox, uploadsBeforeSend } from './uploadsBeforeSend';
import { useComposerAttachments } from './useComposerAttachments';
import { usePendingComposerCommand } from './usePendingComposerCommand';
import { isPortableComposerCommand } from '../../lib/composerCommandText';
import { CitationChips } from './citations/CitationChips';
import { ContextChips } from './citations/ContextChips';
import {
  CHIP_MESSAGE_MAX_LENGTH,
  chipMessageTooLongText,
  composeChipMessage,
  deliverContextChips,
  getContextChips,
  useContextChips,
} from '../../lib/composerContextChips';
import { consumeCitations, getConversationCitations, useConversationCitations } from '../../lib/composerCitations';
import { composePromptWithCitations } from '../../lib/citationFormat';
import { useHandoffNotice } from './continueOnDevice/handoffNoticeStore';
import type { ContextWindowSnapshot } from '../../lib/contextWindow';
import type { Conversation } from '../CommandDeck/ConversationList';
import type { SubagentRoutingNotice } from '../../lib/subagentRouting';
import {
  useComposerStore,
  useConversationSending,
  useWaitingForUploads,
  getComposerRestoreTarget,
  getConversationAttachments,
  sendConversationMessage,
  sendFailureDetails,
  getAttachmentAccept,
  type SendFailureDetails,
} from '../../lib/composerStore';
import { useConversationRewindStore } from '../../lib/conversationRewind';
import styles from '../CommandDeck/styles/command-deck.module.css';

// Pending-attachment state and its upload pump live in `lib/composerStore.ts` so they
// survive a pane unmount (PAN-1591 renders only the active pane). `PendingAttachment`,
// the upload/delete API, and `revokePreviewUrl` moved there with them.

// ─── Props ────────────────────────────────────────────────────────────────────

interface ComposerFooterProps {
  conversation: Conversation;
  /** Called with the message text the instant it is sent — use for optimistic display */
  onSend?: (text: string, clientMessageId?: string) => void;
  /** Called after the send POST resolves successfully. */
  onSendAcknowledged?: (text: string, clientMessageId?: string) => void;
  /** Called when the POST fails — parent preserves the original prompt/command lane. */
  onSendFailed?: (text: string, kind: 'command' | 'prompt', details?: SendFailureDetails) => void;
  /** Agent ID for agent sessions (uses /api/agents/* endpoints instead of /api/conversations/*) */
  agentId?: string;
  /**
   * Current context-window snapshot for this conversation. Rendered as a
   * `<ContextWindowMeter>` in the toolbar right-cluster, mirroring t3code's
   * placement (right side, just before the send button).
   */
  contextWindowUsage?: ContextWindowSnapshot | null;
  /** Claude Code's agent selector shows a subagent, not the main agent,
   * receiving typed input (PAN-4268). */
  subagentNotice?: SubagentRoutingNotice;
  /** Effort read from the session transcript (PAN-4255). */
  observedEffort?: string | null;
  /** Agent-backed panels: the agent's launch/pinned effort and its source (PAN-4255). */
  effortResolution?: EffortResolution | null;
}

function isPiConversation(conversation: Conversation): boolean {
  return conversation.harness === 'ohmypi' || conversation.harness === 'pi';
}

function openComposerUi(
  conversation: Conversation,
  action: 'handoff' | 'fork',
  focus?: string,
): void {
  window.dispatchEvent(new CustomEvent('overdeck:open-fork-modal', {
    detail: {
      conversation,
      mode: action === 'handoff' ? 'handoff' : 'summary',
      focus,
    },
  }));
}

// ─── Component ────────────────────────────────────────────────────────────────

function ComposerFooterInput({
  conversation,
  onSend,
  onSendAcknowledged,
  onSendFailed,
  agentId,
  contextWindowUsage = null,
  subagentNotice = null,
  observedEffort = null,
  effortResolution = null,
}: ComposerFooterProps) {
  const [model, setModel] = useState<string>(conversation.model ?? getDefaultConversationModel());
  // Existing conversations are bound to the harness they were spawned with.
  // Falling back to a global localStorage default here caused the picker to
  // display the *last globally-picked* harness for any conversation whose
  // harness column was null, then send that harness on the next /switch-model
  // call — silently rewriting the conversation's runtime. Default to
  // 'claude-code' (the safe runtime) when the conversation has no stored
  // harness; do NOT consult localStorage.
  const [harness, setHarness] = useState<Harness>(conversation.harness ?? 'claude-code');
  const usageLimitsBanner = useUsageLimitsBanner(model, harness); // PAN-6057 /usage-limits
  const { idleCompaction } = useCachedUsageSettings();
  const compactSend = useCompactAndSend({ conversationName: conversation.name, idleCompaction, harness, isWorking: Boolean(conversation.isWorking), usage: contextWindowUsage }); // PAN-6057
  // Plain values for handleSubmit: a method call on the objects would make the compiler infer the whole object as a dependency.
  const showUsageLimitsBanner = usageLimitsBanner.show;
  const { compact: compactBeforeSend, send: compactAndSend, tokensLabel: compactTokensLabel } = compactSend;
  const [deliverAs, setDeliverAs] = useState<DeliverAs>('auto');
  const [compactPending, setCompactPending] = useState(false);
  const fileRootId = useConversationChangesContext()?.rootId ?? null;
  // `sending`, pending attachments, and their upload pump live in the module-level
  // composerStore, keyed by conversation name (the same key drafts use). The
  // PAN-1591 Stage renders only the active pane, so switching conversations
  // unmounts ComposerFooter entirely — any component-local state would be wiped.
  // Sourcing them from the store makes the "Sending…" indicator and pending
  // attachments follow their conversation and survive a switch away and back.
  const sending = useConversationSending(conversation.name);
  const citationCount = useConversationCitations(conversation.name).length;
  // PAN-6041: attached notes (context chips) make an empty composer sendable, like citations.
  const chipCount = useContextChips(conversation.name).length;
  const setSendingFor = useComposerStore((s) => s.setSending);
  const consumeAttachmentsForConversation = useComposerStore((s) => s.consumeAttachments);
  const addCommandResult = useComposerStore((s) => s.addCommandResult);
  const holdSend = useComposerStore((s) => s.holdSend);
  const heldKickoff = useHeldKickoff(conversation.name);

  const [text, setText] = useState('');
  const [isVoiceWidgetOpen, setIsVoiceWidgetOpen] = useState(false);
  const [voiceAutoStartToken, setVoiceAutoStartToken] = useState(0);
  const [voiceState, setVoiceState] = useState<{ isListening: boolean; error: string | null }>({ isListening: false, error: null });
  const editorRef = useRef<LexicalEditor | null>(null);
  const previousConversationNameRef = useRef(conversation.name);
  // PAN-4493 D10: tracks which pending attachment (if any) owns the currently
  // open lightbox, so removing that attachment closes it — without closing a
  // lightbox some other composer or sent message opened.
  const lightboxOwnerRef = useRef<{ id: string; src: string } | null>(null);
  // Updated synchronously on every render so the in-flight-send guards below see
  // the currently-mounted conversation immediately (PAN-539 attribution race).
  const currentConversationNameRef = useRef(conversation.name);
  currentConversationNameRef.current = conversation.name;
  useSeedHeldKickoff(editorRef.current, conversation.name, heldKickoff.held, heldKickoff.text);
  useComposerRestoreTarget(editorRef, conversation.name);

  const piConversation = isPiConversation(conversation);
  const composerEffort = useComposerEffort({ conversation, agentId, harness, model, piConversation, observedEffort, effortResolution });
  // PAN-4292: the delivery selector follows the harness steer capability. Pi
  // steers over its control channel, which only the conversation route
  // carries; Claude Code steers with send-now keys on both routes.
  const steerKind = getHarnessBehavior(harness).steerKind;
  const showDeliverySelector = steerKind === 'send-now-keys' || (steerKind === 'control-channel' && !agentId);
  // PAN-7160: Send was pressed and waits for uploads; the text stays here, locked.
  const waitingForUploads = useWaitingForUploads(conversation.name);
  const isDisabled = !conversation.sessionAlive || sending || waitingForUploads;
  // PAN-5852: a rewind of this conversation is in flight.
  const rewinding = useConversationRewindStore((state) => !!state.rewinding[conversation.name]);
  // The phone app (PAN-4837): no model picker (admin reads) and no voice input (its own session mint).
  const native = isNativeShell();
  const canEditModelBeforeStart = !agentId && !conversation.sessionAlive && !conversation.claudeSessionId;
  const isEmpty = text.trim() === '';

  // Attachments are pasted/dropped into the active composer, so conversation.name is
  // the owning conversation. The store stamps it onto each attachment for async
  // upload attribution (PAN-6034: the handlers live in useComposerAttachments).
  const {
    pendingAttachments,
    fileInputRef,
    handleAttachClick,
    handleFileInputChange,
    removePendingAttachment,
    retryPendingAttachment,
    handlePaste,
    handleDrop,
    handleDragOver,
  } = useComposerAttachments({
    storeKey: conversation.name,
    model,
    pasteBlocked: sending || waitingForUploads,
    dropBlocked: isDisabled,
    editorRef,
  });

  // A failed attachment is not something to send; one that still uploads is.
  const nothingToSend = isEmpty && !pendingAttachments.some((attachment) => !attachment.error) && citationCount === 0 && chipCount === 0;

  // Existing sessions are model-locked. This handler is only reachable while
  // composing before a session exists, so it updates local draft defaults only.
  const handleHarnessChange = useCallback((newHarness: Harness) => {
    if (newHarness === harness) return;
    setHarness(newHarness);
    saveStoredHarness(newHarness);
  }, [harness]);

  const handleModelChange = useCallback((newModel: string, _effortLevels: readonly string[]) => {
    setModel(newModel);
    saveStoredModel(newModel);
  }, []);

  /**
   * Atomic model+harness swap. Used by the picker's auto-resolve flow before a
   * runtime session exists.
   */
  const handleComboChange = useCallback((newModel: string, _effortLevels: readonly string[], newHarness: Harness) => {
    setModel(newModel);
    saveStoredModel(newModel);
    setHarness(newHarness);
    saveStoredHarness(newHarness);
  }, []);

  const handleCompact = useCallback(() => {
    if (!piConversation || agentId || compactPending) return;
    setCompactPending(true);
    void (async () => {
      const res = await fetch(`/api/conversations/${encodeURIComponent(conversation.name)}/compact`, {
        method: 'POST',
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Failed to compact conversation (${res.status})${body ? `: ${body}` : ''}`);
      }
      toast.success('Compaction requested');
    })().catch((err: unknown) => {
      console.error('[ComposerFooter] Failed to compact:', err);
      toast.error(err instanceof Error ? err.message : 'Failed to compact conversation');
    }).finally(() => {
      setCompactPending(false);
    });
  }, [agentId, compactPending, conversation.name, piConversation]);

  const { schedule: scheduleMessage, supported: scheduleSupported, limit: usageLimit } = useScheduledMessages(conversation.name, !agentId);
  const handleSubmit = useCallback(async (directMessageText?: string, deliverAsOverride?: 'steer', schedule?: boolean) => {
    const editor = editorRef.current;
    if (!editor) {
      console.warn('[ComposerFooter] handleSubmit: editor ref not ready');
      return;
    }
    if (isDisabled) {
      console.warn('[ComposerFooter] handleSubmit: isDisabled=true, sessionAlive=%s sending=%s', conversation.sessionAlive, sending);
      return;
    }
    // PAN-5852 D-17: the server refuses sends while a rewind runs; do not queue one.
    if (useConversationRewindStore.getState().rewinding[conversation.name]) return;

    let messageText = directMessageText?.trim() ?? '';
    if (directMessageText === undefined) {
      editor.read(() => {
        messageText = $getRoot().getTextContent().trim();
      });
    }

    // Intercept slash-prefixed handoff invocations and open the fork modal
    // pre-set to handoff mode for the current conversation. Matches:
    //   /handoff
    //   /handoff <focus text…>
    //   /pan-handoff
    //   /pan-handoff <focus text…>
    //   /pan handoff
    //   /pan handoff <focus text…>
    // The leading slash is required — it's the convention that distinguishes
    // dashboard UI actions from messages bound for the agent. Unprefixed
    // `pan handoff …` falls through to the agent which runs the CLI directly
    // in its Bash tool. Any trailing text after the verb becomes the focus
    // and pre-fills the dialog's Focus textarea.
    // PAN-6057: /usage-limits opens the limits banner; nothing is sent to the agent.
    if (USAGE_LIMITS_COMMAND.test(messageText)) {
      showUsageLimitsBanner();
      editor.update(() => { $getRoot().clear(); });
      setText('');
      return;
    }
    // PAN-6057 D-16: Compact chosen on an idle large conversation — /compact first, then this message.
    if (compactBeforeSend && messageText && !schedule && !messageText.startsWith('/') && getConversationAttachments(conversation.name).length === 0 && getContextChips(conversation.name).length === 0) {
      const failure = await compactAndSend(messageText);
      if (failure) { toast.error(`Compact and send failed: ${failure}`); return; }
      editor.update(() => { $getRoot().clear(); });
      setText('');
      toast.success(`Compacting ${compactTokensLabel} tokens; your message is sent when it finishes`);
      return;
    }
    const handoffMatch = messageText.match(/^\/(?:pan[\s-])?handoff(?:\s+(.+))?$/i);
    if (handoffMatch) {
      const focus = handoffMatch[1]?.trim() || undefined;
      openComposerUi(conversation, 'handoff', focus);
      editor.update(() => {
        $getRoot().clear();
      });
      setText('');
      return;
    }

    // PAN-4499 D12: Send on a held conversation starts it through the kickoff
    // door instead of the message route — never both.
    if (heldKickoff.held) {
      const holdConversationName = conversation.name;
      setSendingFor(holdConversationName, true);
      try {
        await startHeldKickoff(holdConversationName, kickoffUnchanged(messageText, heldKickoff.text) ? undefined : messageText);
        if (holdConversationName === currentConversationNameRef.current) {
          editor.update(() => { $getRoot().clear(); });
          setText('');
        }
        heldKickoff.refresh();
      } catch (err) {
        if (err instanceof HeldKickoffConflictError) {
          toast.error('This conversation was already started');
          heldKickoff.refresh();
        } else {
          console.error('[ComposerFooter] Failed to start held conversation:', err);
          toast.error(err instanceof Error ? err.message : 'Failed to start conversation');
        }
      } finally {
        setSendingFor(holdConversationName, false);
        editor.focus();
      }
      return;
    }

    const submitConversationName = conversation.name;

    const isPortableCommand = isPortableComposerCommand(messageText);
    // PAN-7160: a prompt waits for its uploads; a /pan command never carries attachments.
    // With every upload finished there is no await: a plain send stays synchronous (PAN-5184).
    if (!isPortableCommand && getConversationAttachments(submitConversationName).some((attachment) => !attachment.serverPath)) {
      if (directMessageText !== undefined) messageText = keepUnsentText(submitConversationName, messageText);
      if ((await uploadsBeforeSend(submitConversationName)) === 'blocked') return;
      if (useConversationRewindStore.getState().rewinding[submitConversationName]) return;
      // Send what the box holds, also in a composer mounted since: clearSentText empties
      // that same box, and text can have joined it (voice) although typing was locked.
      messageText = textInBox(submitConversationName) || messageText;
    }
    const uploadedAttachments = getConversationAttachments(submitConversationName).filter((attachment) => attachment.serverPath);
    // After a wait this pane may show another conversation, or be gone.
    const clearSentText = () => {
      const mounted = submitConversationName === currentConversationNameRef.current ? editorRef.current : null;
      if (mounted) {
        mounted.update(() => { $getRoot().clear(); });
        setText('');
        return;
      }
      clearDraft(submitConversationName);
      getComposerRestoreTarget(submitConversationName)?.setText('');
    };
    // PAN-4642 D5: slash text (commands) never carries citations; they stay pending.
    const citations = messageText.startsWith('/') ? [] : getConversationCitations(submitConversationName);
    // PAN-6041: context chips follow the citation rule: slash text never carries them.
    const chips = messageText.startsWith('/') ? [] : getContextChips(submitConversationName);
    if (!messageText && uploadedAttachments.length === 0 && citations.length === 0 && chips.length === 0) return;

    const composedMessage = composeChipMessage(
      uploadedAttachments.map((attachment) => attachment.serverPath!),
      composePromptWithCitations(messageText, citations),
      chips,
    );
    if (chips.length > 0 && composedMessage.length > CHIP_MESSAGE_MAX_LENGTH) {
      toast.error(chipMessageTooLongText(composedMessage.length));
      return;
    }
    // Attachments belong to the prompt lane. Portable commands stay in the
    // control-plane lane and leave any uploaded attachments pending.
    const submissionMessage = isPortableCommand ? messageText : composedMessage;
    // PAN-4641: queue on the server until the usage limit resets, instead of sending now.
    if (schedule || (!deliverAsOverride && deliverAs === 'when_limit_resets')) {
      setSendingFor(submitConversationName, true);
      try {
        await scheduleMessage(submissionMessage);
        if (!isPortableCommand) consumeAttachmentsForConversation(submitConversationName);
        if (!isPortableCommand && chips.length > 0) void deliverContextChips(submitConversationName);
        clearSentText();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Failed to queue the message');
      } finally {
        setSendingFor(submitConversationName, false);
      }
      return;
    }
    const clientMessageId = crypto.randomUUID();
    // Follow-up exists only on the Pi control channel; "when limits reset" never reaches the send route.
    const selectedDeliverAs = deliverAs === 'when_limit_resets' || (deliverAs === 'follow_up' && steerKind !== 'control-channel') ? undefined : deliverAs;
    const sendDeliverAs = deliverAsOverride ?? (showDeliverySelector && selectedDeliverAs !== 'auto' ? selectedDeliverAs : undefined);
    // DISABLED 2026-06-16: a plain message-send must NEVER switch the model.
    // This auto-switch silently killed a running agent's live session (the Opus
    // planning takeover on PAN-1847): the picker showed a hardcoded gpt-5.5
    // default (ConversationPanel.tsx `|| getDefaultConversationModel()`) because
    // the agent's real model wasn't reflected, that mismatched the agent's actual
    // model, and submitting a message tore down its session. Model changes are now
    // an EXPLICIT picker action only. Do NOT re-enable a submit-time switch without
    // (a) the picker reflecting the agent's true model and (b) an explicit confirm.

    // PAN-4642 D6: the composed text now carries the citations into whichever
    // store takes it (bubble, hold, offline hold, or outbox), so the chips go.
    if (citations.length > 0) consumeCitations(submitConversationName);
    // PAN-6041 D-6: the message carrying the chips is handed off, so their notes leave the tray.
    if (chips.length > 0) void deliverContextChips(submitConversationName);

    // Degraded mode (PAN-4279): while the server is unreachable a prompt is
    // held and sent on reconnect; a command needs a live round trip, so it
    // keeps its draft instead.
    if (isServerWriteBlocked()) {
      if (isPortableCommand) {
        toast.error("Can't reach the Overdeck server — commands need a live connection");
        return;
      }
      holdSend(submitConversationName, composedMessage, {
        clientMessageId,
        deliverAs: sendDeliverAs,
      });
      consumeAttachmentsForConversation(submitConversationName);
      clearSentText();
      return;
    }

    // The `/pan` namespace is intercepted by the dashboard control plane and
    // returns a structured result. It must never appear as an optimistic user
    // prompt or reach the harness transcript.
    if (!isPortableCommand) {
      // PAN-5184: the prompt leaves the composer the moment it is sent. The
      // bubble shows it as "Sending…"; the POST waits its turn in this
      // conversation's send queue, so quick follow-ups land in order.
      onSend?.(composedMessage, clientMessageId);
      consumeAttachmentsForConversation(submitConversationName);
      clearDraft(submitConversationName);
      clearSentText();
      if (submitConversationName === currentConversationNameRef.current) editorRef.current?.focus();
      void enqueueConversationSend(submitConversationName, () => deliverQueuedPrompt({
        conversationName: submitConversationName,
        message: composedMessage,
        clientMessageId,
        agentId,
        deliverAs: sendDeliverAs,
        onAcknowledged: onSendAcknowledged,
        onFailed: onSendFailed,
        onOpenUi: (action, focus) => openComposerUi(conversation, action, focus),
      }));
      return;
    }
    // `/pan` commands keep their round-trip-first, blocking behavior (FR-6).
    setSendingFor(submitConversationName, true);
    try {
      const commandResult = await sendConversationMessage(
        submitConversationName,
        submissionMessage,
        agentId,
        sendDeliverAs,
        undefined,
        {
          clientMessageId,
          // PAN-4292 NFR-4: never let a steer degrade to a queued message silently.
          onSteerDegraded: (reason) => toast.warning(`Sent without interrupting: ${reason}`),
        },
      );
      if (commandResult?.kind === 'ui') {
        openComposerUi(
          conversation,
          commandResult.action,
          commandResult.args.focus || undefined,
        );
      } else if (commandResult) {
        addCommandResult(submitConversationName, submissionMessage, commandResult);
      } else {
        onSendAcknowledged?.(submissionMessage, clientMessageId);
      }

      // Only clear the editor if still on the same conversation, to avoid wiping
      // the new conversation's draft if the user switched while the send was in
      // flight.
      if (submitConversationName === currentConversationNameRef.current) {
        editor.update(() => {
          $getRoot().clear();
        });
        setText('');
      }
    } catch (err) {
      console.error('[ComposerFooter] Failed to send:', err);
      toast.error(err instanceof Error ? err.message : 'Failed to send message');
      onSendFailed?.(submissionMessage, 'command', {
        ...sendFailureDetails(err), clientMessageId,
        deliverAs: sendDeliverAs,
      });
    } finally {
      // Clear the originating conversation's sending state regardless of which
      // conversation is now mounted — the send belonged to submitConversationName.
      setSendingFor(submitConversationName, false);
      // Refocus editor
      editor.focus();
    }
  }, [addCommandResult, agentId, conversation, consumeAttachmentsForConversation, deliverAs, harness, heldKickoff, holdSend, isDisabled, model, onSend, onSendAcknowledged, onSendFailed, scheduleMessage, sending, setSendingFor, showDeliverySelector, steerKind, showUsageLimitsBanner, compactBeforeSend, compactAndSend, compactTokensLabel]);
  // PAN-6034 FR-2: a /pan command typed on Home waits in the draft until the session is alive.
  usePendingComposerCommand(conversation.name, conversation.sessionAlive, () => void handleSubmit());

  useEffect(() => {
    const previousConversationName = previousConversationNameRef.current;
    if (previousConversationName === conversation.name) {
      return;
    }

    previousConversationNameRef.current = conversation.name;
    // Do NOT touch pending attachments or sending here. Both live in the
    // composerStore keyed per-conversation, so an attachment pasted into one
    // conversation — or a send still in flight — survives navigating away and
    // back. In-flight uploads attach to their owning conversation; the send's
    // own finally clears its sending flag by submitConversationName.
    setModel(conversation.model ?? getDefaultConversationModel());
    setHarness(conversation.harness ?? 'claude-code');
    // PAN-4292: a delivery mode belongs to the conversation it was picked in.
    // A Steer or Follow-up choice must not carry over to the next conversation
    // this reused pane shows.
    setDeliverAs('auto');
    // Do NOT clear the editor here. The inner LexicalComposer is keyed by
    // conversation.name, so it already remounts on a conversation switch and
    // seeds the new conversation's saved draft via initialConfig. Calling
    // $getRoot().clear() would wipe that just-loaded draft AND the resulting
    // onChange('') would delete it from localStorage — losing the user's typed
    // text whenever they navigate away and back (the pane is reused across
    // switches, so this effect fires after the remount). Instead, sync our
    // local `text` mirror (used for the send-button enabled state) to the new
    // conversation's draft, since OnChangePlugin does not fire for the seeded
    // initial editor state.
    setText(loadDraft(conversation.name));
  }, [conversation.name, conversation.model]);

  const insertVoiceText = useCallback((voiceText: string) => {
    const trimmed = voiceText.trim();
    if (!trimmed) return;
    const editor = editorRef.current;
    if (!editor) return;
    editor.update(() => {
      const root = $getRoot();
      const existing = root.getTextContent().trim();
      root.clear();
      const paragraph = $createParagraphNode();
      paragraph.append($createTextNode([existing, trimmed].filter(Boolean).join(existing ? '\n' : '')));
      root.append(paragraph);
    });
    setText((existing) => [existing.trim(), trimmed].filter(Boolean).join(existing.trim() ? '\n' : ''));
    editor.focus();
  }, []);

  useEffect(() => {
    const handleVoiceShortcut = (event: KeyboardEvent) => {
      const isMac = navigator.platform.toLowerCase().includes('mac');
      const usesModifier = isMac ? event.metaKey : event.ctrlKey;
      if (!usesModifier || !event.shiftKey || event.altKey || event.key.toLowerCase() !== 'm') return;
      if (isDisabled || native) return;
      event.preventDefault();
      setIsVoiceWidgetOpen(true);
      setVoiceAutoStartToken((token) => token + 1);
    };

    window.addEventListener('keydown', handleVoiceShortcut);
    return () => window.removeEventListener('keydown', handleVoiceShortcut);
  }, [isDisabled, native]);

  // PAN-4493 D10: if the attachment that opened the lightbox is gone (removed
  // or finished uploading away its preview), close it — but never a lightbox
  // some other composer or sent message opened.
  useEffect(() => {
    const owner = lightboxOwnerRef.current;
    if (!owner) return;
    const stillPending = pendingAttachments.some((attachment) => attachment.id === owner.id);
    if (stillPending) return;
    if (useImageLightboxStore.getState().image?.src === owner.src) {
      useImageLightboxStore.getState().close();
    }
    lightboxOwnerRef.current = null;
  }, [pendingAttachments]);

  const handleCommandKey = useCallback(
    (key: 'Enter' | 'SteerEnter') => {
      // PAN-4292 D5: Ctrl/Cmd+Enter steers on a steer-capable harness, busy or
      // idle (an idle steer is a plain submit); elsewhere it is Enter.
      // PAN-5353 D7: on an empty composer it presses send-now instead (Claude Code).
      // Read the editor itself, as handleSubmit does: the `text` state can lag a
      // restored draft or a paste, and a stale "empty" would interrupt the turn
      // and drop the operator's text.
      let editorText = '';
      editorRef.current?.read(() => { editorText = $getRoot().getTextContent(); });
      if (key === 'SteerEnter' && steerKind === 'send-now-keys' && conversation.sessionAlive && editorRef.current
        && editorText.trim() === '' && pendingAttachments.length === 0 && citationCount === 0 && chipCount === 0) void sendNowQueued(conversation.name, agentId);
      else if (key === 'SteerEnter') void handleSubmit(undefined, showDeliverySelector ? 'steer' : undefined);
      else void handleSubmit();
    },
    [agentId, chipCount, citationCount, conversation.name, conversation.sessionAlive, handleSubmit, pendingAttachments.length, showDeliverySelector, steerKind],
  );

  return (
    <div className={styles.composerFooter}>
      {heldKickoff.held && <HeldKickoffNotice />}
      {usageLimitsBanner.node}
      {compactSend.offer && (
        <div className="mb-1 flex items-center gap-2 text-[12px] text-muted-foreground" data-testid="compact-send-toggle"
          title={`Summarize ${compactSend.tokensLabel} tokens of history, then send`}>
          <span>The prompt cache has expired.</span>
          {([false, true] as const).map((on) => (
            <button key={String(on)} type="button" aria-pressed={compactSend.compact === on} onClick={() => compactSend.setCompact(on)}
              className={`rounded-[var(--radius-sm)] border px-2 py-0.5 ${compactSend.compact === on ? 'border-foreground text-foreground' : 'border-border'}`}>
              {on ? `Compact ${compactSend.tokensLabel}` : `Keep ${compactSend.tokensLabel}`}
            </button>
          ))}
          {compactSend.compact && <span className="text-foreground" data-testid="compact-send-label">Compact and send</span>}
        </div>
      )}
      {!agentId && scheduleSupported && <LimitResetNotice limit={usageLimit} disabled={isDisabled} onSchedule={() => void handleSubmit(undefined, undefined, true)} />}
      {/* Single unified container — T3Chat style */}
      <div className={styles.composerBox} data-testid="conversation-composer-card" onDrop={handleDrop} onDragOver={handleDragOver}>
        <CitationChips conversationName={conversation.name} />
        <ContextChips conversationName={conversation.name} />
        <ComposerAttachmentStrip
          attachments={pendingAttachments}
          onOpenImage={(attachment) => {
            lightboxOwnerRef.current = { id: attachment.id, src: attachment.previewUrl! };
            openImageLightbox(attachment.previewUrl!, attachment.file.name);
          }}
          onRemove={removePendingAttachment}
          onRetry={retryPendingAttachment}
        />
        <ComposerUploadNotice
          attachments={pendingAttachments}
          waiting={waitingForUploads}
          canSendWithout={!nothingToSend}
          onCancelWait={() => cancelUploadWait(conversation.name)}
          onSendWithout={() => {
            for (const attachment of pendingAttachments) if (attachment.error) removePendingAttachment(attachment.id);
            void handleSubmit();
          }}
        />

        {subagentNotice && (
          <div
            role="status"
            className="badge-bg-warning badge-border-warning"
            style={{
              display: 'flex', alignItems: 'flex-start', gap: 8,
              padding: '6px 10px', marginBottom: 4, borderRadius: 6,
              borderWidth: 1, borderStyle: 'solid',
              color: 'var(--warning-foreground)', fontSize: 12,
            }}
          >
            <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: 1 }}>
              <span>
                {`Typed messages are going to subagent "${subagentNotice.description}", not the main agent.`}
              </span>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  onClick={() => void handleSubmit()}
                  disabled={nothingToSend || isDisabled}
                  title="Switches Claude Code back to the main agent, then sends your draft"
                >
                  Send to main
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Editor (no border of its own) */}
        <ComposerPromptEditor
          conversationName={conversation.name}
          harness={harness}
          skillContext={skillContextForConversation(conversation)}
          fileRootId={fileRootId}
          disabled={isDisabled}
          locked={waitingForUploads}
          onCommandKeyDown={handleCommandKey}
          editorRef={editorRef}
          onChange={setText}
          onPaste={handlePaste}
        />

        {/* Toolbar inside the box */}
        <ComposerToolbar
          conversation={conversation}
          agentId={agentId}
          native={native}
          isDisabled={isDisabled}
          canEditModelBeforeStart={canEditModelBeforeStart}
          model={model}
          harness={harness}
          onModelChange={handleModelChange}
          onComboChange={handleComboChange}
          onHarnessChange={handleHarnessChange}
          contextWindowUsage={contextWindowUsage}
          effort={composerEffort}
          showDeliverySelector={showDeliverySelector}
          deliverAs={deliverAs}
          setDeliverAs={setDeliverAs}
          steerKind={steerKind}
          scheduleSupported={scheduleSupported}
          piConversation={piConversation}
          compactPending={compactPending}
          onCompact={handleCompact}
          onAttach={handleAttachClick}
          isVoiceWidgetOpen={isVoiceWidgetOpen}
          setIsVoiceWidgetOpen={setIsVoiceWidgetOpen}
          voiceState={voiceState}
          sendDisabled={nothingToSend || isDisabled || rewinding}
          sendTitle={waitingForUploads ? 'Waiting for the upload to finish' : rewinding ? 'Rewinding conversation' : compactSend.compact ? 'Compact and send' : undefined}
          onSend={() => void handleSubmit()}
        />
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={getAttachmentAccept()}
          onChange={handleFileInputChange}
          style={{ display: 'none' }}
          aria-hidden="true"
          tabIndex={-1}
          data-testid="composer-attach-input"
        />
        {isVoiceWidgetOpen && (
          <VoiceWidget
            conversation={conversation}
            onInsert={insertVoiceText}
            // During a wait the spoken text joins the message that waits.
            onSendDirect={(voiceText) => waitingForUploads ? insertVoiceText(voiceText) : void handleSubmit(voiceText)}
            onStateChange={setVoiceState}
            autoStartToken={voiceAutoStartToken}
          />
        )}
      </div>
      <ComposerOutageLine effect="your message will wait" />
    </div>
  );
}

/** Select a conversation the way /conv/<name> deep links do (client-side route). */
function openConversationRoute(name: string): void {
  window.history.pushState(null, '', `/conv/${encodeURIComponent(name)}`);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/**
 * PAN-4436: a Session Vault browse copy is read-only — show how to continue it
 * instead of an input. PAN-4437: "Continue here" continues it from the dashboard.
 */
function VaultReadOnlyNotice({ conversation }: { conversation: Conversation }) {
  const [continuing, setContinuing] = useState(false);
  const label = conversation.vaultOwnerLabel ?? 'another machine';
  const vaultId = conversation.name.startsWith('vault-') ? conversation.name.slice('vault-'.length) : conversation.name;
  return (
    <div className={styles.composerFooter}>
      <div className={styles.composerBox} role="status" data-testid="vault-read-only-notice">
        <div className={`${styles.composerEditor} ${styles.composerEditable}`}>
          <p>{`Read-only copy from ${label}.`}</p>
          <p>To continue it here, run: <code>{`pan vault resume ${vaultId}`}</code></p>
          <button
            type="button"
            aria-label="Continue here"
            className="mt-2 rounded-[var(--radius-sm)] border border-border px-3 py-1 text-[12px] hover:bg-accent"
            onClick={() => setContinuing(true)}
          >
            Continue here
          </button>
        </div>
      </div>
      {continuing && (
        <VaultContinueDialog vaultId={vaultId} onClose={() => setContinuing(false)} onContinued={openConversationRoute} />
      )}
    </div>
  );
}

// PAN-4560: memoized so a streamed delta, which re-renders the conversation
// panel, does not re-render the composer toolbar while its props are stable.
export const ComposerFooter = memo(function ComposerFooter(props: ComposerFooterProps) {
  if (props.conversation.origin === 'vault') return <VaultReadOnlyNotice conversation={props.conversation} />;
  // PAN-4650: an offline owner's conversation or a released copy takes no input here.
  if (!isLiveMachineState(conversationMachineState(props.conversation))) return <MachineReadOnlyNotice conversation={props.conversation} />;
  const continuity = props.conversation.vaultContinuity;
  if (continuity) {
    return (
      <>
        <VaultContinuityNotice continuity={continuity} onOpenCopy={openConversationRoute} />
        <ComposerFooterInput {...props} />
      </>
    );
  }
  return <ComposerFooterWithHandoff {...props} />;
});

/** PAN-4455 D-15/D-16: the hand-off notice, only when PAN-4447's continuity notice does not apply. */
function ComposerFooterWithHandoff(props: ComposerFooterProps) {
  const handoff = useHandoffNotice(props.conversation);
  return (
    <>
      {handoff && <HandoffNotice conversation={props.conversation} at={handoff.at} />}
      <ComposerFooterInput {...props} />
    </>
  );
}
