/**
 * PAN-6365 WI-4: Send a task and Tasks under one sign-in in the Bots page's Manage panel. The
 * row renders these only for the task target of each client id and only for a viewer that is not
 * forbidden. After a send it closes the dialog, opens the list, refreshes it and announces the send.
 */
import { useId, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { McpSignIn } from '../Settings/anywhere/anywhereApi';
import formStyles from '../shared/ModalForm.module.css';
import type { MachineFacts } from './botModel';
import { useBotsFlowStore } from './botsFlowStore';
import { BotTaskDialog } from './BotTaskDialog';
import { BotTaskList } from './BotTaskList';
import { botDisplayName } from './botTaskModel';
import { botTasksQueryKey } from './botTasksApi';

export function BotTaskControls({ signIn, facts }: { signIn: McpSignIn; facts: MachineFacts }) {
  const queryClient = useQueryClient();
  const announce = useBotsFlowStore((state) => state.announce);
  const listId = useId();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const name = botDisplayName(signIn.clientName);

  function onSent() {
    setDialogOpen(false);
    setListOpen(true);
    void queryClient.invalidateQueries({ queryKey: botTasksQueryKey(signIn.clientId) });
    announce(`Task sent to ${name}.`);
  }

  return (
    <div data-testid="bot-task-controls" className="mt-2">
      <div className="flex flex-wrap gap-2">
        <button type="button" className={formStyles.button} aria-label={`Send a task to ${name}`} onClick={() => setDialogOpen(true)}>
          Send a task
        </button>
        <button
          type="button"
          className={formStyles.button}
          aria-expanded={listOpen}
          aria-controls={listId}
          onClick={() => setListOpen((open) => !open)}
        >
          Tasks
        </button>
      </div>
      {listOpen && <BotTaskList clientId={signIn.clientId} id={listId} />}
      {dialogOpen && <BotTaskDialog signIn={signIn} facts={facts} onClose={() => setDialogOpen(false)} onSent={onSent} />}
    </div>
  );
}
