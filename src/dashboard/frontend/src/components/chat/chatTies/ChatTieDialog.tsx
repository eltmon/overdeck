/**
 * "Connect to a chat space" (PAN-7880 FR-1): picks the Slack channel or Google Chat space a conversation
 * answers in, or, opened from Settings for one place, the conversation that answers there. The person
 * reads who can see the answers before they connect. A place that is connected already names its
 * conversation, and taking it over needs a button that says so (D-14). After a connect it stays open
 * with the text to post there (PAN-8019 FR-2).
 *
 * `openChatTieDialog(target)` opens it; one host is mounted at the app root. Place names are third-party
 * text and render as React text only.
 */
import { useState, type FormEvent, type ReactNode } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { MessagesSquare } from 'lucide-react';
import { create } from 'zustand';

import { fetchConversations } from '../../../lib/conversationListFetch';
import { formatRelativeTime } from '../../../lib/formatRelativeTime';
import { isNativeShell } from '../../../lib/nativeShell';
import type { Conversation } from '../../CommandDeck/ConversationList';
import { INTEGRATIONS_QUERY_KEY, loadIntegrations } from '../../Settings/anywhere/integrationsApi';
import { SettingsPath } from '../../settings-path/SettingsPath';
import { MenuItemButton } from '../../shared/ContextMenu';
import { Modal } from '../../shared/Modal';
import formStyles from '../../shared/ModalForm.module.css';
import { canLinkConversationToIssue } from '../LinkIssueDialog';
import { CHAT_PROVIDERS, CHAT_TIES_QUERY_KEY, type ChatPlace, type ChatTieProvider, type ChatTieRow, connectChatPlace, isAtPlace, isChatInstall, loadChatPlaces, useChatTies } from './chatTiesApi';

import { HowToAsk } from './HowToAsk';

const ROWS_SHOWN = 50;

export type ChatTieTarget =
  | { readonly kind: 'conversation'; readonly name: string; readonly title: string }
  | { readonly kind: 'place'; readonly place: ChatPlace };

interface ChatTieDialogStore {
  target: ChatTieTarget | null;
  open: (target: ChatTieTarget) => void;
  close: () => void;
}

export const useChatTieDialogStore = create<ChatTieDialogStore>((set) => ({
  target: null,
  open: (target) => set({ target }),
  close: () => set({ target: null }),
}));

export function openChatTieDialog(target: ChatTieTarget): void {
  useChatTieDialogStore.getState().open(target);
}

export function ChatTieMenuItem({ conversation, onClose }: { conversation: Conversation; onClose: () => void }) {
  if (isNativeShell() || !canLinkConversationToIssue(conversation)) return null;
  return (
    <MenuItemButton
      data-testid="conversation-menu-chat-tie"
      onClick={() => {
        openChatTieDialog({ kind: 'conversation', name: conversation.name, title: conversation.title ?? conversation.name });
        onClose();
      }}
    >
      <MessagesSquare size={14} />
      Connect to a chat space…
    </MenuItemButton>
  );
}

export function ChatTieDialogHost() {
  const target = useChatTieDialogStore((state) => state.target);
  const close = useChatTieDialogStore((state) => state.close);
  if (target === null) return null;
  return target.kind === 'conversation'
    ? <PlacePicker conversation={target} onClose={close} />
    : <ConversationPicker place={target.place} onClose={close} />;
}

const answeredBy = (tie: ChatTieRow): string => tie.conversation?.title ?? 'a conversation that is archived or gone';

interface Choice {
  readonly key: string;
  readonly label: string;
  readonly note: string;
  /** The conversation answers in the place already. */
  readonly connected: boolean;
}

function Choices({ filterLabel, choices, empty, selected, onSelect }: {
  filterLabel: string;
  choices: readonly Choice[];
  /** Shown instead of the list when there is nothing to choose. */
  empty: ReactNode;
  selected: string | null;
  onSelect: (key: string) => void;
}) {
  const [filter, setFilter] = useState('');
  if (choices.length === 0) return <div className={formStyles.hint}>{empty}</div>;
  const needle = filter.trim().toLowerCase();
  const matching = choices.filter(({ label, note }) => `${label} ${note}`.toLowerCase().includes(needle));
  const shown = matching.slice(0, ROWS_SHOWN);
  return (
    <div className={formStyles.field}>
      <input type="text" className={formStyles.input} placeholder={filterLabel} aria-label={filterLabel} value={filter} onChange={(event) => setFilter(event.target.value)} />
      <div role="radiogroup" aria-label={filterLabel.replace('Filter ', 'Choose from ')} className="max-h-64 overflow-y-auto rounded-md border border-border">
        {shown.map(({ key, label, note, connected }) => (
          <label key={key} className="flex cursor-pointer items-start gap-2.5 px-3 py-2 text-[13px] hover:bg-accent">
            <input type="radio" name="chat-tie-choice" className="mt-0.5 shrink-0 accent-primary" checked={selected === key} disabled={connected} onChange={() => onSelect(key)} />
            <span className="min-w-0 flex-1">
              <span className="block break-words text-foreground">{label}</span>
              <span className="block break-words text-[12px] text-muted-foreground">{note}</span>
            </span>
          </label>
        ))}
        {shown.length === 0 ? <p className="px-3 py-2 text-[13px] text-muted-foreground">Nothing matches.</p> : null}
      </div>
      {matching.length > shown.length ? <p className={formStyles.hint}>These are the first {ROWS_SHOWN}. Use the filter to find others.</p> : null}
    </div>
  );
}

function TieDialog({ place, conversation, takesOver, onClose, children }: {
  place: ChatPlace | null;
  conversation: { readonly name: string } | null;
  /** The place is connected to another conversation. */
  takesOver: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ readonly line: string; readonly provider: ChatTieProvider } | null>(null);
  const room = place === null ? 'channel or space' : CHAT_PROVIDERS[place.provider].room;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (place === null || conversation === null || busy || done !== null) return;
    setBusy(true);
    setError(null);
    const failure = await connectChatPlace(client, place, conversation.name, takesOver).then(
      (tie) => {
        setDone({ line: `${tie.placeLabel} now answers from "${tie.conversation?.title ?? conversation.name}".`, provider: tie.provider });
        return null;
      },
      (reason: unknown) => reason as Error,
    );
    setBusy(false);
    if (failure === null) return;
    setError(failure.message);
    // The place may have been connected meanwhile; the list then names its conversation.
    void client.invalidateQueries({ queryKey: CHAT_TIES_QUERY_KEY });
  };

  return (
    <Modal
      title="Connect to a chat space"
      onClose={onClose}
      onSubmit={(event) => void submit(event)}
      pinned={error === null ? undefined : <div role="alert" className={formStyles.error}>{error}</div>}
      footer={done !== null ? <button type="button" className={formStyles.primaryButton} onClick={onClose}>Done</button> : (
        <>
          <button type="button" className={formStyles.button} onClick={onClose}>Cancel</button>
          <button type="submit" className={formStyles.primaryButton} disabled={busy || place === null || conversation === null}>
            {takesOver ? 'Connect here instead' : 'Connect'}
          </button>
        </>
      )}
    >
      <div className={formStyles.form}>
        {done !== null ? (
          <>
            <p role="status" className={formStyles.text}>{done.line}</p>
            <HowToAsk provider={done.provider} />
          </>
        ) : (
          <>
            {children}
            <p data-testid="chat-tie-consequence" className={formStyles.text}>
              Everyone in the {room} can read the answers. Messages of other people wait in To approve until you
              let each one through. For those you can ask to see the answer first.
            </p>
          </>
        )}
      </div>
    </Modal>
  );
}

/** From a conversation: the channels and spaces of the installations whose messages come to this machine. */
function PlacePicker({ conversation, onClose }: { conversation: { readonly name: string; readonly title: string }; onClose: () => void }) {
  const [selected, setSelected] = useState<string | null>(null);
  const ties = useChatTies();
  const integrations = useQuery({ queryKey: INTEGRATIONS_QUERY_KEY, queryFn: loadIntegrations });
  const chats = (integrations.data?.installs ?? []).filter(isChatInstall);
  const here = chats.filter((install) => install.target.thisMachine);
  const lists = useQueries({
    queries: here.map(({ provider, workspaceId }) => ({
      queryKey: ['chat-tie-places', provider, workspaceId],
      queryFn: () => loadChatPlaces(provider, workspaceId),
      staleTime: 0,
    })),
  });

  const keyOf = ({ provider, installationId, place }: ChatPlace): string => `${provider}/${installationId}/${place}`;
  const tieAt = (place: ChatPlace) => ties.find((tie) => isAtPlace(tie, place)) ?? null;
  const places = lists.flatMap((list) => list.data?.places ?? []);
  const choices = places.map((place): Choice => {
    const tie = tieAt(place);
    const connected = tie?.conversation?.name === conversation.name;
    const workspace = here.find(({ provider, workspaceId }) => provider === place.provider && workspaceId === place.installationId)?.workspaceName ?? '';
    const where = `${CHAT_PROVIDERS[place.provider].name} · ${workspace}`;
    const state = tie === null ? '' : connected ? ' · Connected to this conversation' : ` · Connected to ${answeredBy(tie)}`;
    return { key: keyOf(place), label: place.placeLabel, note: `${where}${state}`, connected };
  });
  const place = places.find((candidate) => keyOf(candidate) === selected) ?? null;
  const loading = integrations.isLoading || lists.some((list) => list.isLoading);
  const problem = integrations.error?.message ?? integrations.data?.installsError?.message ?? null;
  const elsewhere = chats.length > 0 && here.length === 0 ? (chats[0]!.target.label ?? 'another machine') : null;

  return (
    <TieDialog place={place} conversation={conversation} takesOver={place !== null && tieAt(place) !== null} onClose={onClose}>
      <p className={formStyles.hint}>
        Choose where people can read what <span className="text-foreground">{conversation.title}</span> answers.
      </p>
      <Choices
        filterLabel="Filter channels and spaces"
        choices={choices}
        selected={selected}
        onSelect={setSelected}
        empty={
          loading ? 'Loading channels and spaces…'
          : problem !== null ? `The installations could not be read. ${problem}`
          : elsewhere !== null ? `The messages of Slack and Google Chat go to ${elsewhere}. Connect a conversation there.`
          : here.length === 0 ? <>Connect Slack or Google Chat first: <SettingsPath to="anywhere-integrations" onNavigate={onClose} />.</>
          : lists.some((list) => list.isError) ? null
          : 'Overdeck is in no channel or space yet. Add it to one and mention it there, then open this again.'
        }
      />
      {lists.map((list, index) => (list.error === null ? null : (
        <p key={`${here[index]!.provider}/${here[index]!.workspaceId}`} className={formStyles.error}>
          Could not load the {CHAT_PROVIDERS[here[index]!.provider].room}s of {here[index]!.workspaceName}: {list.error.message}
        </p>
      )))}
      {lists.some((list) => list.data?.truncated) ? <p className={formStyles.hint}>Showing only some of the channels and spaces.</p> : null}
    </TieDialog>
  );
}

const lastUse = (row: Conversation): string => row.lastActivityAt ?? row.createdAt;

/** From a place in Settings: the conversations of this machine, newest first. */
function ConversationPicker({ place, onClose }: { place: ChatPlace; onClose: () => void }) {
  const [selected, setSelected] = useState<string | null>(null);
  const tie = useChatTies().find((candidate) => isAtPlace(candidate, place)) ?? null;
  const { data, isLoading, error } = useQuery({ queryKey: ['conversations'], queryFn: fetchConversations });
  const now = new Date();
  const choices = (Array.isArray(data) ? data : [])
    // The row before a /clear is not offered: the one after it is the same conversation.
    .filter((row) => canLinkConversationToIssue(row) && !row.clearedToConvId)
    .sort((a, b) => lastUse(b).localeCompare(lastUse(a)))
    .map((row): Choice => {
      const connected = tie?.conversation?.name === row.name;
      return { key: row.name, label: row.title ?? row.name, note: `${formatRelativeTime(lastUse(row), now)}${connected ? ' · Connected' : ''}`, connected };
    });

  return (
    <TieDialog place={place} conversation={selected === null ? null : { name: selected }} takesOver={tie !== null} onClose={onClose}>
      <p className={formStyles.hint}>
        Choose the conversation that answers in <span className="text-foreground">{place.placeLabel}</span> in {CHAT_PROVIDERS[place.provider].name}.
        {tie === null ? null : ` Connected to ${answeredBy(tie)}.`}
      </p>
      <Choices
        filterLabel="Filter conversations"
        choices={choices}
        selected={selected}
        onSelect={setSelected}
        empty={isLoading ? 'Loading conversations…' : error ? error.message : 'This machine has no conversation to connect.'}
      />
    </TieDialog>
  );
}
