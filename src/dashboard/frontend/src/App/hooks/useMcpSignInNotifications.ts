/**
 * PAN-6236 FR-7 (b): announce a waiting MCP sign-in with the pending-input toast and desktop
 * notification, once per approval, so an operator who is not looking at the dashboard learns
 * that an app waits for approval. Clicking it opens `/bots`, where every waiting sign-in has a
 * row with Approve. The notification is dismissed when the sign-in leaves the waiting list
 * (approved, denied or expired).
 *
 * The shared approvals query answers `[]` on any failure (PAN-4946), so a failed poll looks like an
 * empty list. An approval id is therefore announced at most once per page load: a blip can close
 * its notification early, but the next successful poll never raises it a second time.
 *
 * Only a root viewer can decide a sign-in, so only a root viewer polls and is notified, the same
 * rule `useDecisions` applies. The approvals query shares its cache with `useDecisions`; this
 * observer also polls while the tab is hidden, which is when the desktop notification matters.
 */
import { useEffect, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNeedsYouPolling } from '../../lib/needsYouPush';
import { mcpClientLabel } from '@overdeck/contracts';
import {
  ANYWHERE_STATUS_QUERY_KEY,
  MCP_OAUTH_APPROVALS_QUERY_KEY,
  fetchMcpSignInApprovals,
  loadAnywhereStatus,
  type McpSignInApproval,
} from '../../components/Settings/anywhere/anywhereApi';
import { dismissPendingInputNotification, showPendingInputNotification } from './usePermissionNotifications';

const NO_APPROVALS: McpSignInApproval[] = [];

/** The notification tag for one waiting sign-in. */
export function mcpSignInNotificationTag(approvalId: string): string {
  return `mcp-sign-in::${approvalId}`;
}

function openBots(): void {
  if (window.location.pathname !== '/bots') window.history.pushState({}, '', '/bots');
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export function useMcpSignInNotifications(): void {
  const { data: anywhereStatus } = useQuery({
    queryKey: ANYWHERE_STATUS_QUERY_KEY,
    queryFn: loadAnywhereStatus,
    staleTime: 60_000,
    retry: false,
  });
  const canSee = anywhereStatus?.viewer?.kind === 'root-session' || anywhereStatus?.viewer?.kind === 'internal-token';
  const polling = useNeedsYouPolling();
  const { data: approvals = NO_APPROVALS } = useQuery({
    queryKey: MCP_OAUTH_APPROVALS_QUERY_KEY,
    queryFn: ({ signal }) => fetchMcpSignInApprovals(signal),
    ...polling,
    refetchIntervalInBackground: true,
    enabled: canSee,
  });
  /** Every tag ever announced; approval ids are unique, so a returning id is never new. */
  const announcedRef = useRef<Set<string>>(new Set());
  /** Tags whose notification may still be open. */
  const shownRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const announced = announcedRef.current;
    const shown = shownRef.current;
    const live = new Set<string>();
    if (canSee) {
      for (const row of approvals) {
        const tag = mcpSignInNotificationTag(row.id);
        live.add(tag);
        if (announced.has(tag)) continue;
        announced.add(tag);
        shown.add(tag);
        showPendingInputNotification(
          tag,
          `${mcpClientLabel(row.clientName)} wants to sign in`,
          // PAN-6231: the notification never carries the code; the operator reads it off the client's own page.
          'Open Overdeck and type the code shown on the sign-in page you opened.',
          openBots,
        );
      }
    }
    for (const tag of [...shown]) {
      if (live.has(tag)) continue;
      dismissPendingInputNotification(tag);
      shown.delete(tag);
    }
  }, [approvals, canSee]);
}
