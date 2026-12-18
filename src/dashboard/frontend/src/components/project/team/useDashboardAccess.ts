/**
 * Data for a shared project's Dashboard access panel and Access log (PAN-630 D-14, D-15).
 *
 * - `['project-team-access', projectKey]`: the live member credentials of the project's org
 *   (`GET …/team/dashboard-access`).
 * - `['project-team-audit', projectKey]`: this host's team access log (`GET …/team/audit`), newest first.
 *
 * Grant posts `{ userId }` and answers a one-time pairing code; the code is never put in the query cache, only in
 * the grant mutation's own result. Grant and revoke send the dashboard mutation headers and refresh both keys.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { teamGet, teamSend } from './useProjectTeam';

export interface DashboardAccessCredential {
  tokenId: string;
  userId: string;
  login: string;
  createdAt: string;
  lastUsedAt: string | null;
  activeWork: Array<{ issueId: string; agentId: string }>;
}

export interface TeamAuditLine {
  v: 1;
  seq: number;
  at: string;
  requestId?: string;
  actor: { kind: 'member'; userId: string; login: string } | { kind: 'operator' } | { kind: 'system' };
  action: string;
  method?: string;
  path?: string;
  projectKey: string | null;
  issueId?: string;
  agentId?: string;
  tokenId?: string;
  outcome: 'pending' | 'allowed' | 'denied' | 'failed';
  status?: number;
  reason?: string;
}

export interface GrantedCode {
  code: string;
  expiresAt: string;
}

export function dashboardAccessQueryKey(projectKey: string) {
  return ['project-team-access', projectKey] as const;
}

export function teamAuditQueryKey(projectKey: string) {
  return ['project-team-audit', projectKey] as const;
}

export function useDashboardAccess(projectKey: string) {
  return useQuery({
    queryKey: dashboardAccessQueryKey(projectKey),
    queryFn: () => teamGet<{ credentials: DashboardAccessCredential[] }>(projectKey, '/dashboard-access'),
    retry: false,
  });
}

export function useTeamAudit(projectKey: string, enabled: boolean) {
  return useQuery({
    queryKey: teamAuditQueryKey(projectKey),
    queryFn: () => teamGet<{ entries: TeamAuditLine[] }>(projectKey, '/audit'),
    enabled,
    retry: false,
  });
}

/** Refresh the access list and the access log after a grant or a revoke; resolves once the list has refetched. */
function useRefreshAccess(projectKey: string) {
  const queryClient = useQueryClient();
  return () => Promise.all([
    queryClient.invalidateQueries({ queryKey: dashboardAccessQueryKey(projectKey) }),
    queryClient.invalidateQueries({ queryKey: teamAuditQueryKey(projectKey) }),
  ]);
}

export function useGrantDashboardAccess(projectKey: string) {
  const refresh = useRefreshAccess(projectKey);
  return useMutation({
    mutationFn: (userId: string) => teamSend<GrantedCode>(projectKey, 'POST', '/dashboard-access', { userId }),
    onSuccess: refresh,
  });
}

export function useRevokeDashboardAccess(projectKey: string) {
  const refresh = useRefreshAccess(projectKey);
  return useMutation({
    mutationFn: (tokenId: string) => teamSend(projectKey, 'DELETE', `/dashboard-access/${encodeURIComponent(tokenId)}`),
    onSuccess: refresh,
  });
}
