/**
 * PAN-8026 (WI-4) — the message box under every tab of an issue. It writes to
 * the session that the Conversation tab shows. Without a live one, a message
 * starts a new conversation about the issue. A tab with its own input has none
 * (`dockMode`), so one conversation never has two message boxes.
 *
 * It renders its parts side by side. `IssueDetail` wraps them in
 * `[data-message-dock]`, which only in a narrow window is a box of its own, at
 * the bottom of the shell (PAN-8083). The resize divider takes its limit from
 * the parent of that wrapper, which is the whole issue view.
 */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { SendHorizontal } from 'lucide-react';
import { getHarnessBehavior } from '@overdeck/contracts';

import { useComposerStore } from '../../lib/composerStore';
import { forgetFirstMessageDraft } from '../../lib/firstMessageDraft';
import { heldToChatMessages } from '../../lib/heldMessages';
import { inputTargetNotice } from '../../lib/subagentRouting';
import { ComposerBody } from '../chat/ComposerBody';
import { ComposerFooter } from '../chat/ComposerFooter';
import { ComposerAttachButton, ComposerVoiceButton } from '../chat/ComposerInputButtons';
import { ComposerResizeFrame } from '../chat/ComposerResizeFrame';
import { composerPromptHint } from '../chat/composerTriggers';
import { ConversationChangesScope } from '../chat/conversationChanges/ConversationChangesScope';
import { acceptsInput } from '../chat/conversationMachineState';
import { FailedMessages } from '../chat/FailedMessages';
import { UserMessageRow } from '../chat/messagesTimeline/messageRows';
import { isWithinSpawnWindow } from '../chat/sessionStartSignal';
import { useComposerDeliveryState } from '../chat/useComposerDeliveryState';
import { useComposerEchoes } from '../chat/useComposerEchoes';
import { useFirstMessageComposer, type FirstMessageRequest } from '../chat/useFirstMessageComposer';
import { useSessionMessages } from '../chat/useSessionMessages';
import { useStableComposerProps } from '../chat/useStableComposerProps';
import type { ChatMessage, SubagentSummary } from '../chat/chat-types';
import type { Conversation } from '../CommandDeck/ConversationList';
import styles from '../CommandDeck/styles/command-deck.module.css';
import { workspaceQueryOptions } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { useNewConversationDefaults } from '../frame/deck/newConversationDefaults';
import { postNewConversation } from '../frame/deck/postNewConversation';
import { NewConversationControl } from '../frame/NewConversationButton';
import type { IssueTabEntryId, IssueTabView } from '../issue-detail/issueTabs';
import { dockMode } from './dockMode';
import type { ShownSession } from './shownSession';

/** A new conversation takes a message as soon as its session is up. */
function isStarting(conversation: Conversation): boolean {
  if (conversation.startWait) return true;
  return !conversation.sessionAlive && !conversation.endedAt && !conversation.spawnError && isWithinSpawnWindow(conversation.createdAt);
}

export interface IssueMessageDockProps {
  issueId: string;
  entry: IssueTabEntryId | null;
  view: IssueTabView | null;
  /** The session the Conversation tab shows. */
  session: ShownSession | null;
  /** The list of folders could not be read, so Folder has no terminal (PAN-8079). */
  folderFailed?: boolean;
  /** False until the issue's sessions are known: until then "no agent works on it" would be a guess. */
  listsLoaded: boolean;
  projectKey: string | null;
  /** Shows a session on the Conversation tab. */
  onOpenConversation: (id: string) => void;
}

export function IssueMessageDock({ issueId, entry, view, session, folderFailed, listsLoaded, projectKey, onOpenConversation }: IssueMessageDockProps) {
  const mode = dockMode(entry, view, session && {
    live: session.conversation.sessionAlive || isStarting(session.conversation),
    elsewhere: session.conversation.origin === 'linked',
  }, folderFailed);
  if (mode === 'none') return null;
  if (session && mode === 'elsewhere') {
    return <DockLine text="It runs on another machine." action="Open" onAction={() => onOpenConversation(session.conversation.name)} />;
  }
  if (session && mode === 'session') {
    return <SessionBox key={session.conversation.name} issueId={issueId} session={session} onOpen={() => onOpenConversation(session.conversation.name)} />;
  }
  if (!listsLoaded) return null;
  return <FirstMessageBox key={issueId} issueId={issueId} endedName={session?.name ?? null} projectKey={projectKey} onCreated={onOpenConversation} />;
}

/** The one line above a message box: whom it writes to, or what a message does. */
function DockLine({ text, status, action, onAction }: { text: string; status?: boolean; action?: string; onAction?: () => void }) {
  return (
    <div data-testid="issue-message-dock" className="shrink-0 border-t border-border px-[16px] pt-[8px] text-[12px] text-muted-foreground last:pb-[8px]">
      <div className="mx-auto flex max-w-[760px] flex-wrap items-baseline gap-x-[8px]">
        <span role={status ? 'status' : undefined} className="line-clamp-2 min-w-0 break-words">{text}</span>
        {action ? (
          <button type="button" className="shrink-0 font-medium text-body-foreground underline-offset-2 hover:underline" onClick={onAction}>{action}</button>
        ) : null}
      </div>
    </div>
  );
}

const NO_MESSAGES: ChatMessage[] = [];
const NO_SUBAGENTS: SubagentSummary[] = [];

function SessionBox({ issueId, session, onOpen }: { issueId: string; session: ShownSession; onOpen: () => void }) {
  const { conversation, agentId } = session;
  const queryClient = useQueryClient();
  const [sent, setSent] = useState(false);
  const [kept, setKept] = useState(false);
  // PAN-8169: a message to a conversation that has not started yet is kept.
  const waitLine = conversation.startWait ? `${kept ? 'Kept. ' : ''}${conversation.startWait.line}` : null;
  const { data, source } = useSessionMessages(conversation, agentId);
  const serverMessages = data?.messages ?? NO_MESSAGES;
  const addOptimistic = useComposerStore((state) => state.addOptimistic);
  const acknowledgeOptimistic = useComposerStore((state) => state.acknowledgeOptimistic);
  const { failedMessages, handleSendFailed, handleRetryFailed, handleDiscardFailed } = useComposerDeliveryState({
    conversation,
    agentId,
    serverBaseCount: serverMessages.length,
    serverMessageIds: serverMessages.map((message) => message.id),
    onSendFailed: () => setSent(false),
  });
  const { onSend, contextWindowUsage } = useStableComposerProps({ conversation, data, serverMessages, addOptimistic });
  // It also finds a message that the session accepted and never read.
  useComposerEchoes(conversation.name, serverMessages, data?.subagents ?? NO_SUBAGENTS, data?.streaming ?? false, source);
  // PAN-8450: a message that waits for the server has the look it has in a conversation.
  const held = heldToChatMessages(failedMessages);

  return (
    <>
      <DockLine
        text={waitLine ?? (sent ? 'Sent.' : `To ${session.name}`)}
        status
        action={sent ? 'See the conversation' : 'Open conversation'}
        onAction={onOpen}
      />
      {held.length > 0 && (
        <div className={styles.failedOutbox} data-failed-messages="">
          {held.map((message) => <UserMessageRow key={message.id} message={message} cwd={conversation.cwd} issueId={issueId} />)}
        </div>
      )}
      <FailedMessages messages={failedMessages.filter((entry) => !entry.heldOffline)} cwd={conversation.cwd} issueId={issueId} onRetry={handleRetryFailed} onDiscard={handleDiscardFailed} />
      <ConversationChangesScope conversation={conversation}>
        <ComposerResizeFrame resizable={acceptsInput(conversation)}>
          <ComposerFooter
            conversation={conversation}
            agentId={agentId}
            onSend={(text, clientMessageId) => {
              setSent(false);
              onSend(text, clientMessageId);
            }}
            onSendAcknowledged={(text, clientMessageId) => {
              acknowledgeOptimistic(conversation.name, text, clientMessageId);
              setSent(true);
              void queryClient.invalidateQueries({ queryKey: ['conversations'] });
            }}
            onSendFailed={handleSendFailed}
            onKept={() => setKept(true)}
            contextWindowUsage={contextWindowUsage}
            subagentNotice={agentId ? null : inputTargetNotice(conversation.inputTarget)}
            observedEffort={contextWindowUsage?.lastEffort ?? data?.observedEffort ?? null}
            effortResolution={data?.effortResolution ?? null}
          />
        </ComposerResizeFrame>
      </ConversationChangesScope>
    </>
  );
}

function FirstMessageBox({ issueId, endedName, projectKey, onCreated }: {
  issueId: string;
  /** The shown session, when there is one: it has ended. */
  endedName: string | null;
  projectKey: string | null;
  onCreated: (name: string) => void;
}) {
  const queryClient = useQueryClient();
  const { model, harness } = useNewConversationDefaults();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const draftKey = `issue:${issueId.toUpperCase()}`;

  const create = async ({ message, ...files }: FirstMessageRequest) => {
    // Enter in an empty box starts nothing.
    if (!message && !files.attachments && !files.command) return;
    if (!projectKey) {
      setError(`Overdeck does not know the project of ${issueId}.`);
      return;
    }
    setBusy(true);
    setError(null);
    const created = await createConversation(queryClient, { issueId, projectKey, message, files });
    setBusy(false);
    if (typeof created === 'string') {
      setError(created);
      return;
    }
    forgetFirstMessageDraft(draftKey);
    onCreated(created.name);
  };

  const composer = useFirstMessageComposer({ draftKey, model, harness, projectKey: projectKey ?? undefined, busy, onSubmit: (request) => void create(request) });
  const { body, sendDisabled, nothingToSend } = composer;
  const shownError = composer.error ?? error;
  return (
    <>
      <DockLine text={endedName ? `${endedName} has ended. A message starts a new conversation about ${issueId}.` : `No agent works on it. A message starts a conversation about ${issueId}.`} />
      <div className={styles.composerFooter}>
        <ComposerBody
          body={body}
          className={`${styles.composerBox} field-frame`}
          testId="issue-first-message"
          attachInputTestId="issue-first-message-attach-input"
          editor={{
            ...composer.editor,
            placeholder: composerPromptHint(
              { files: projectKey !== null, skills: getHarnessBehavior(harness).capabilities.skillMention !== null, commands: true },
              `Write about ${issueId}`,
            ),
            aria: { label: `Message about ${issueId}` },
          }}
          canSendWithout={!nothingToSend}
          onSendWithout={composer.submit}
          voice={composer.voice}
          toolbar={(
            <>
              {shownError !== null && <p role="alert" className="px-[12px] pb-[8px] text-[12.5px] text-destructive-foreground [overflow-wrap:anywhere]">{shownError}</p>}
              <div className={styles.composerToolbar}>
                <ComposerAttachButton body={body} disabled={sendDisabled} />
                <NewConversationControl variant="options" projectKey={projectKey ?? undefined} />
                <span className="flex-1" />
                <ComposerVoiceButton body={body} disabled={sendDisabled} />
                <button type="button" className={styles.sendButton} title="Start conversation (Enter)" aria-label="Start conversation" disabled={sendDisabled || nothingToSend} onClick={composer.submit}>
                  <SendHorizontal size={16} />
                </button>
              </div>
            </>
          )}
        />
      </div>
    </>
  );
}

/** Creates the conversation in the issue's workspace, or in the project folder when it has none. Returns the reason as text when that fails. */
async function createConversation(queryClient: ReturnType<typeof useQueryClient>, { issueId, projectKey, message, files }: {
  issueId: string;
  projectKey: string;
  message: string | undefined;
  files: Omit<FirstMessageRequest, 'message'>;
}): Promise<Conversation | string> {
  try {
    const workspace = await queryClient.fetchQuery(workspaceQueryOptions(issueId));
    const cwd = workspace.exists && workspace.location !== 'remote' ? workspace.path : undefined;
    const conversation = await postNewConversation(queryClient, { projectKey, message, extras: { ...files, issueId, cwd } });
    // The list's next read can take seconds; the Conversation tab opens on the new row now.
    queryClient.setQueryData<Conversation[]>(['conversations'], (rows) => [conversation, ...(rows ?? []).filter((row) => row.name !== conversation.name)]);
    void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    return conversation;
  } catch (cause) {
    return cause instanceof Error ? cause.message : 'The conversation could not be started.';
  }
}
