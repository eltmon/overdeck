/**
 * PAN-6365 WI-4: Send a task and Tasks under one sign-in in the Bots page's Manage panel. The
 * row renders the buttons only for the task target of each client id and only for a viewer that
 * is not forbidden. After a send it closes the dialog, opens the list, refreshes it and announces
 * the send.
 *
 * The task target can move to another family of the same client between two sign-in polls, and
 * an approval request can replace the Manage panel. So the open dialog and the open lists belong
 * to the row, keyed by client id (`useBotTaskState`), and the dialog renders once for the row
 * (`BotTaskDialogHost`): either change keeps the operator's draft and the open list.
 */
import { useId, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { McpSignIn } from '../Settings/anywhere/anywhereApi';
import formStyles from '../shared/ModalForm.module.css';
import type { BotConnection } from './botAttribution';
import type { MachineFacts } from './botModel';
import { useBotsFlowStore } from './botsFlowStore';
import { BotTaskDialog } from './BotTaskDialog';
import { BotTaskList } from './BotTaskList';
import { GrokPickup } from './GrokPickup';
import { botDisplayName, taskTargetFamilies } from './botTaskModel';
import { botTasksQueryKey } from './botTasksApi';

export interface BotTaskState {
  /** The client id whose Send a task dialog is open, or null. */
  dialogClientId: string | null;
  openLists: ReadonlySet<string>;
  openDialog: (clientId: string) => void;
  closeDialog: () => void;
  toggleList: (clientId: string) => void;
  sent: (signIn: McpSignIn) => void;
}

/** The row's task state, keyed by client id so it outlives a change of task target or panel. */
export function useBotTaskState(): BotTaskState {
  const queryClient = useQueryClient();
  const announce = useBotsFlowStore((state) => state.announce);
  const [dialogClientId, setDialogClientId] = useState<string | null>(null);
  const [openLists, setOpenLists] = useState<ReadonlySet<string>>(() => new Set());

  function toggleList(clientId: string) {
    setOpenLists((current) => {
      const next = new Set(current);
      if (next.has(clientId)) next.delete(clientId);
      else next.add(clientId);
      return next;
    });
  }

  function sent(signIn: McpSignIn) {
    setDialogClientId(null);
    setOpenLists((current) => new Set(current).add(signIn.clientId));
    void queryClient.invalidateQueries({ queryKey: botTasksQueryKey(signIn.clientId) });
    announce(`Task sent to ${botDisplayName(signIn.clientName)}.`);
  }

  return {
    dialogClientId,
    openLists,
    openDialog: setDialogClientId,
    closeDialog: () => setDialogClientId(null),
    toggleList,
    sent,
  };
}

export function BotTaskControls({ signIn, state }: { signIn: McpSignIn; state: BotTaskState }) {
  const listId = useId();
  const name = botDisplayName(signIn.clientName);
  const listOpen = state.openLists.has(signIn.clientId);

  return (
    <div data-testid="bot-task-controls" className="mt-2">
      <div className="flex flex-wrap gap-2">
        <button type="button" className={formStyles.button} aria-label={`Send a task to ${name}`} onClick={() => state.openDialog(signIn.clientId)}>
          Send a task
        </button>
        <button
          type="button"
          className={formStyles.button}
          aria-expanded={listOpen}
          aria-controls={listId}
          onClick={() => state.toggleList(signIn.clientId)}
        >
          Tasks
        </button>
      </div>
      {name === 'Grok Bot' && signIn.scopes.includes('tell') && <GrokPickup key={signIn.clientId} clientId={signIn.clientId} />}
      {listOpen && <BotTaskList clientId={signIn.clientId} id={listId} />}
    </div>
  );
}

/** The open Send a task dialog of the row, for the current task target of its client id. */
export function BotTaskDialogHost({ connections, facts, state }: { connections: readonly BotConnection[]; facts: MachineFacts; state: BotTaskState }) {
  const targets = taskTargetFamilies(connections);
  const target = connections.find(
    (connection) => connection.kind === 'sign-in' && connection.row.clientId === state.dialogClientId && targets.has(connection.row.familyId),
  );
  if (!target || target.kind !== 'sign-in') return null;
  const signIn = target.row;
  return <BotTaskDialog key={signIn.clientId} signIn={signIn} facts={facts} onClose={state.closeDialog} onSent={() => state.sent(signIn)} />;
}
