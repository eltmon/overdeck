/** Which screen the waiting message needs (PAN-8316). The words of the server name programs, so none of them shows. */
import type { ConversationStartWait } from '@overdeck/contracts';

export type WaitingScreen = 'account' | 'parts' | 'get-parts' | 'sign-in' | 'failed' | 'stuck' | 'on-its-way';

export function waitingScreen({ state, action }: ConversationStartWait): WaitingScreen {
  if (state === 'failed' || action?.kind === 'retry') return 'failed';
  if (state === 'working') return 'parts';
  if (state === 'starting') return 'on-its-way';
  switch (action?.kind) {
    case 'account': return 'account';
    case 'sign-in': return 'sign-in';
    case 'tool': return 'get-parts';
    default: return 'stuck';
  }
}
