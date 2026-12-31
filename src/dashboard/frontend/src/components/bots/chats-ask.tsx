/**
 * PAN-8188 WI-3: the two actions with bots in the menu of a conversation.
 *
 * "Ask a bot" is the one way to bring a bot into a conversation: a person picks the bot and writes what it gets. An
 * @name in a message is only text; it asks nobody and lets nobody in. The bot gets the text of this dialog and
 * nothing of the conversation, in a side chat of its own for this conversation.
 */
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot as BotIcon, MessageCircleQuestion } from 'lucide-react';
import { toast } from 'sonner';
import { create } from 'zustand';
import { MANAGED_BOT_CHAT_TITLE_MAX, MANAGED_BOT_REQUEST_MAX, type ManagedBotEntry } from '@overdeck/contracts';

import type { Conversation } from '../CommandDeck/conversation-types';
import { MenuItemButton } from '../shared/ContextMenu';
import { Modal } from '../shared/Modal';
import formStyles from '../shared/ModalForm.module.css';
import { computerOf, goToBots, MANAGED_BOT_CHATS_QUERY_KEY, openManagedBotChat, sendManagedBotChatMessage } from './managedBotChatsApi';
import { loadBotDirectory, MANAGED_BOTS_QUERY_KEY } from './managedBotsApi';

type AskTarget = Pick<Conversation, 'name' | 'title' | 'projectKey'>;

export const useAskBotDialog = create<{ target: AskTarget | null; show: (target: AskTarget | null) => void }>((set) => ({
  target: null,
  show: (target) => set({ target }),
}));

/** Whether to offer it. The server decides what a bot can go on with. */
const maySaveAsBot = (conversation: Conversation): boolean =>
  Boolean((conversation.origin ?? 'local') === 'local' && (conversation.harness ?? 'claude-code') === 'claude-code' && conversation.claudeSessionId && conversation.projectKey && conversation.model && !conversation.clearedToConvId && !conversation.forkStatus);

export function BotMenuItems({ conversation, onDone }: { conversation: Conversation; onDone: () => void }) {
  return (
    <>
      <MenuItemButton data-testid="conversation-menu-ask-bot" onClick={() => { onDone(); useAskBotDialog.getState().show(conversation); }}>
        <MessageCircleQuestion size={14} />
        Ask a bot…
      </MenuItemButton>
      {maySaveAsBot(conversation) && (
        <MenuItemButton data-testid="conversation-menu-save-as-bot" onClick={() => { onDone(); goToBots({ save: conversation.name }); }}>
          <BotIcon size={14} />
          Save as bot…
        </MenuItemButton>
      )}
    </>
  );
}

/** Mounted once at the root, so the dialog outlives the menu. */
export function AskBotDialogHost() {
  const { target, show } = useAskBotDialog();
  return target && <AskBotDialog key={target.name} target={target} onClose={() => show(null)} />;
}

function AskBotDialog({ target, onClose }: { target: AskTarget; onClose: () => void }) {
  const queryClient = useQueryClient();
  const directory = useQuery({ queryKey: MANAGED_BOTS_QUERY_KEY, queryFn: loadBotDirectory, retry: false, networkMode: 'always' });
  const bots = (directory.data?.bots ?? []).filter((bot): bot is ManagedBotEntry => bot.kind === 'managed' && bot.status === 'active');
  const [chosen, setChosen] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bot = bots.find(({ id }) => id === chosen) ?? bots[0];
  const project = target.projectKey && bot?.projects.includes(target.projectKey) ? target.projectKey : null;

  async function ask() {
    if (!bot || busy) return;
    if (text.trim() === '') return setError('Write what the bot should do.');
    setBusy(true);
    setError(null);
    const chat = await openManagedBotChat(bot.id, {
      kind: 'side', thread: `mention:${target.name}`, ...(project ? { project } : {}),
      ...(target.title ? { title: target.title.slice(0, MANAGED_BOT_CHAT_TITLE_MAX) } : {}),
    });
    const answer = chat.ok ? await sendManagedBotChatMessage(chat.value.id, text) : chat;
    setBusy(false);
    if (!chat.ok || !answer.ok) return setError(answer.ok ? null : answer.failure.error);
    void queryClient.invalidateQueries({ queryKey: MANAGED_BOT_CHATS_QUERY_KEY });
    // Overdeck has it in any case; the bot only when its computer is there.
    const told = bot.availability === 'available' ? `${bot.name} has your message.` : `Your message to ${bot.name} is saved. It goes out when ${bot.hostLabel} is back.`;
    toast.success(told, { action: { label: 'Open the chat', onClick: () => goToBots({ bot: bot.id, chat: chat.value.id }) } });
    onClose();
  }

  return (
    <Modal
      title="Ask a bot"
      description="The bot gets only what you write here. It does not see this conversation."
      size="narrow"
      onClose={onClose}
      onSubmit={(event) => { event.preventDefault(); void ask(); }}
      footer={(
        <>
          <button type="button" className={formStyles.button} onClick={onClose}>Cancel</button>
          <button type="submit" className={formStyles.primaryButton} disabled={busy || !bot}>{busy ? 'Sending…' : 'Ask'}</button>
        </>
      )}
    >
      <div className={formStyles.form}>
        {directory.isError && <p role="alert" className={formStyles.error}>Could not load your bots. {directory.error.message}</p>}
        {directory.data && bots.length === 0 && (
          <div>
            <p className={formStyles.text}>No bot can take work now. Create or resume one on the Bots page.</p>
            <button type="button" className={`${formStyles.button} mt-3`} onClick={() => { onClose(); goToBots({}); }}>Open the Bots page</button>
          </div>
        )}
        {bot && (
          <>
            <label className={formStyles.field}>
              <span className={formStyles.label}>Bot</span>
              <select className={formStyles.select} value={bot.id} disabled={busy} onChange={(event) => setChosen(event.target.value)}>
                {bots.map((entry) => <option key={entry.id} value={entry.id}>{entry.name} · {computerOf(entry)}</option>)}
              </select>
            </label>
            <label className={formStyles.field}>
              <span className={formStyles.label}>Message</span>
              <textarea className={formStyles.textarea} rows={5} maxLength={MANAGED_BOT_REQUEST_MAX} value={text} disabled={busy} onChange={(event) => setText(event.target.value)} />
            </label>
            <p className={formStyles.hint}>{project ? `It works on ${project}.` : 'It works without a project: it is not allowed on the project of this conversation, or there is none.'}</p>
          </>
        )}
        {error && <p role="alert" className={formStyles.error}>{error}</p>}
      </div>
    </Modal>
  );
}
