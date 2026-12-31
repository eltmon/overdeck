/**
 * PAN-8349: above the composer while a running session lacks Overdeck tools that an update added or changed, because its
 * harness does not read the tool list again. Only a press of the button restarts the session, and only while it is idle.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Conversation } from '../CommandDeck/ConversationList';
import styles from '../CommandDeck/styles/command-deck.module.css';
import { runsHere } from './conversationMachineState';
import { restartConversation } from './conversationResumeApi';

const BUTTON = 'rounded-[var(--radius-sm)] border border-border px-2 py-0.5 text-[12px] hover:bg-accent disabled:opacity-50';

type OutdatedTools = NonNullable<Conversation['outdatedTools']>;

function toolsText({ added, changed }: OutdatedTools): string {
  const kind = changed.length === 0 ? 'new' : added.length === 0 ? 'changed' : 'new or changed';
  const names = [...added, ...changed];
  return names.length === 1 ? `the ${kind} tool ${names[0]}` : `${names.length} ${kind} tools`;
}

function RestartNotice({ name, tools, isWorking }: { name: string; tools: OutdatedTools; isWorking: boolean }) {
  const queryClient = useQueryClient();
  const restart = useMutation({
    mutationFn: () => restartConversation(name),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['conversations'] }); },
  });
  if (restart.isSuccess) return null;
  return (
    <div className={styles.composerBox} role="status" data-testid="outdated-tools-notice">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2 text-[13px]">
        <p className="text-muted-foreground" title={[...tools.added, ...tools.changed].join(', ')}>
          After an Overdeck update, this conversation needs a restart to get {toolsText(tools)}.
        </p>
        <span title={isWorking ? 'You can restart when the current turn ends.' : undefined}>
          <button type="button" className={BUTTON} onClick={() => restart.mutate()} disabled={isWorking || restart.isPending}>
            {restart.isPending ? 'Restarting…' : 'Restart'}
          </button>
        </span>
        {restart.error && <p className="w-full text-destructive">{restart.error.message}</p>}
      </div>
    </div>
  );
}

export function OutdatedToolsNotice({ conversation }: { conversation: Conversation }) {
  const tools = conversation.outdatedTools;
  if (!tools || !runsHere(conversation)) return null;
  // Another update is a new notice: the key drops the state of the last press.
  const key = [conversation.name, ...tools.added, '|', ...tools.changed].join(' ');
  return <RestartNotice key={key} name={conversation.name} tools={tools} isWorking={Boolean(conversation.isWorking)} />;
}
