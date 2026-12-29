/**
 * Renders the agent-request dialog a Needs-you item opens (PAN-5541 WI-4,
 * D1, D8). Mounted once in main.tsx, next to `AnywhereDialogHost`.
 *
 * `usePendingAgentRequestDecisions` shares the `['agent-requests']`
 * react-query key with `useDecisions`, so opening this dialog adds no new
 * polling (NFR-2). The dialog closes itself once the first fetch has landed
 * (`isFetched`) and the open request id is no longer in the pending list —
 * answered here, answered elsewhere, declined, expired, or the dashboard
 * restarted — never before the first fetch, so a request already pending at
 * mount is not mistaken for "gone" (D12). Link a machine… closes this dialog
 * before opening the Link a machine dialog, so the two never stack (D-11).
 *
 * A sign-in in the person's own browser (PAN-7838) is a normal dialog. One in
 * Overdeck's browser (PAN-7797) is not: its page fills the window. That screen reads
 * the list itself and closes itself, so the rule above does not apply to it. It
 * stays at `z-50`, the layer of the tab viewer's own sheets, which mount later.
 */
import { lazy, Suspense, useEffect } from 'react';
import { toast } from 'sonner';

import { useAgentRequestDialogStore } from '../lib/agentRequestDialogStore';
import { isSignInGroupId } from '@overdeck/contracts';
import { usePendingAgentRequestDecisions } from '../lib/useDecisions';
import { AgentRequestAnswer } from './AgentRequestCard';
import { Modal } from './shared/Modal';

const TITLES = { secret: 'Secret requested', 'machine-link': 'Machine link requested', 'sign-in': 'Sign-in requested' } as const;

const SignInScreen = lazy(() => import('./signIn/SignInScreen'));

export function AgentRequestDialogHost() {
  const requestId = useAgentRequestDialogStore((s) => s.requestId);
  const close = useAgentRequestDialogStore((s) => s.close);
  const { decisions, isFetched } = usePendingAgentRequestDecisions();
  const decision = decisions.find((d) => d.id === requestId);
  const signInId = isSignInGroupId(requestId) ? requestId : null;

  useEffect(() => {
    if (requestId && !signInId && isFetched && !decision) close();
  }, [requestId, signInId, isFetched, decision, close]);

  if (signInId) {
    return (
      <div className="fixed inset-0 z-50 bg-background">
        <Suspense fallback={<p role="status" className="px-4 py-3 text-sm text-muted-foreground">Loading the sign-in…</p>}>
          <SignInScreen key={signInId} groupId={signInId} onClose={close} />
        </Suspense>
      </div>
    );
  }
  if (!requestId || !decision?.agentRequest) return null;
  const { agentRequest } = decision;

  return (
    <Modal
      title={TITLES[agentRequest.kind]}
      description={decision.label}
      onClose={close}
    >
      <AgentRequestAnswer
        decision={decision}
        onAnswered={(outcome) => {
          if (outcome === 'sent') toast.success(`Sent ${agentRequest.kind === 'secret' ? agentRequest.name : ''} to ${decision.label}`);
          else toast(`Declined ${decision.label}'s request`);
          close();
        }}
        onLinkOpened={close}
      />
    </Modal>
  );
}
