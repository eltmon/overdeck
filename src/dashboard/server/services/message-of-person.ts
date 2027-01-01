/**
 * A message that a person sent ends the offer of the simple view (PAN-8326). The doors of conversations and of
 * agents both report here. It is a module of its own, so that the agent route does not load the conversation door.
 */
import { noteNewMessage } from '../../../lib/overdeck/long-absence.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';
import { wakePageStatus } from './page-status-wake.js';

/** The internal token does not count: the Deacon and agents send with it. */
export function noteMessageOfPerson(credential: DashboardCredential | null, status: number): void {
  const isPerson = credential === null || credential.kind === 'root-session' || credential.kind === 'device' || credential.kind === 'phone';
  if (!isPerson || status >= 300) return;
  noteNewMessage();
  wakePageStatus('homeView');
}
