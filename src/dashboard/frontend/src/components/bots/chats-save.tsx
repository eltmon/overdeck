/**
 * PAN-8188 WI-3: `/bots?save=<conversation>`: makes a bot of a conversation. The form is the one that creates a bot,
 * filled in from the conversation. Then the person sees what taking the conversation over means, and only a yes makes
 * it the Home of the new bot. Without the yes, or when it cannot be taken over, the bot stays, with an empty Home.
 */
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { MANAGED_BOT_NAME_MAX, type ManagedBotEntry } from '@overdeck/contracts';

import { fetchConversations } from '../../lib/conversationListFetch';
import { useConfirm } from '../DialogProvider';
import formStyles from '../shared/ModalForm.module.css';
import { adoptConversation, goToBots, MANAGED_BOT_CHATS_QUERY_KEY, previewManagedBotAdoption } from './managedBotChatsApi';
import { ManagedBotForm } from './ManagedBotForm';
import { MANAGED_BOTS_QUERY_KEY } from './managedBotsApi';

export function SaveConversationAsBot({ name }: { name: string }) {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const [saved, setSaved] = useState<{ bot: ManagedBotEntry; problem: string | null } | null>(null);
  const conversations = useQuery({ queryKey: ['conversations'], queryFn: fetchConversations, networkMode: 'always' });
  const conversation = conversations.data?.find((row) => row.name === name);
  const title = conversation?.title ?? 'this conversation';

  async function takeOver(bot: ManagedBotEntry) {
    setSaved({ bot, problem: null });
    void queryClient.invalidateQueries({ queryKey: MANAGED_BOTS_QUERY_KEY });
    const preview = await previewManagedBotAdoption(bot.id, name);
    if (!preview.ok) return setSaved({ bot, problem: preview.failure.error });
    const { folder, projectKey, running } = preview.value;
    const yes = await confirm({
      title: `Make this conversation the Home of ${bot.name}?`,
      message: `${bot.name} goes on with “${title}” and can read all of it. It works in ${folder} (${projectKey}).${running ? ' The conversation stops now and starts again as the bot when you write to it.' : ''} Its transcript stays where it is. Only you see this Home.`,
      confirmLabel: 'Make it the Home',
      // The yes stops a conversation that runs, and the question comes right after "Create bot".
      focusCancel: true,
    });
    if (yes) {
      const adopted = await adoptConversation(bot.id, preview.value);
      if (!adopted.ok) return setSaved({ bot, problem: adopted.failure.error });
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
      await queryClient.invalidateQueries({ queryKey: MANAGED_BOT_CHATS_QUERY_KEY });
    }
    goToBots({ bot: bot.id, chat: 'home' });
  }

  return (
    <main className="mx-auto w-full max-w-3xl px-6 py-8" data-testid="save-as-bot">
      <h1 className="text-xl font-medium text-foreground">Save as bot</h1>
      {conversations.isPending && <p className="mt-2 text-sm text-muted-foreground">Loading the conversation…</p>}
      {conversations.isError && <p role="alert" className="mt-2 text-sm text-destructive">Could not load the conversation. {conversations.error.message}</p>}
      {conversations.data && !conversation && !saved && <p role="alert" className="mt-2 text-sm text-destructive">This conversation is not here any more.</p>}
      {conversation && !saved && (
        <>
          <p className="mt-1 text-sm text-muted-foreground">The bot starts from “{title}”. After you save it, Overdeck shows what taking the conversation over means and asks you.</p>
          <ManagedBotForm
            bot={null}
            start={{
              name: (conversation.title ?? '').slice(0, MANAGED_BOT_NAME_MAX).trim(), projects: conversation.projectKey ? [conversation.projectKey] : [],
              ...(conversation.model ? { model: conversation.model, harness: conversation.harness ?? 'claude-code' } : {}),
            }}
            onClose={() => window.history.back()}
            onSaved={(bot) => void takeOver(bot)}
            onReload={() => undefined}
          />
        </>
      )}
      {saved && (
        <>
          {saved.problem === null
            ? <p role="status" className="mt-2 text-sm text-foreground">{saved.bot.name} is saved.</p>
            : <p role="alert" className="mt-2 text-sm text-destructive">{saved.bot.name} is saved, but it cannot go on with this conversation. {saved.problem}</p>}
          <button type="button" className={`${formStyles.button} mt-3`} onClick={() => goToBots({ bot: saved.bot.id, chat: 'home' })}>Open {saved.bot.name}</button>
        </>
      )}
    </main>
  );
}
