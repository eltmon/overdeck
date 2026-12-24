import { useQuery } from '@tanstack/react-query';
import { usePageStatusPolling } from '../lib/pageStatusPush';

export interface LinearMcpAuthBlockedAgent {
  agentId: string;
  issueId: string | null;
  declaredAt: string;
  expiresAt: string;
  notifiedAt: string | null;
  /** Canonical tracker URL projected by the server (Linear web URL, GitHub
   * html_url); null when the issue cannot be resolved. */
  issueUrl?: string | null;
  /** Canonical /conv/<rowid> dashboard URL projected by the server from the
   * conversations read door; null for non-conversation agents or when the
   * conversation cannot be resolved. */
  conversationUrl?: string | null;
  /** Conversation title projected by the server alongside conversationUrl;
   * null for non-conversation agents or untitled/unresolved conversations. */
  conversationTitle?: string | null;
}

export interface LinearMcpAuthStatus {
  status: 'none' | 'active' | 'expired';
  authUrl: string | null;
  authUrlAgentId: string | null;
  authUrlExpiresAt: string | null;
  declaredAt: string | null;
  blockedAgents: LinearMcpAuthBlockedAgent[];
}

export async function fetchLinearMcpAuthStatus(): Promise<LinearMcpAuthStatus> {
  const res = await fetch('/api/linear-mcp-auth');
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Failed to fetch Linear MCP auth status (${res.status}): ${body}`);
  }
  return res.json();
}

export function useLinearMcpAuthStatus(options: { fast?: boolean } = {}) {
  const polling = usePageStatusPolling('linearMcpAuth', 30_000);
  return useQuery<LinearMcpAuthStatus>({
    queryKey: ['linear-mcp-auth'],
    queryFn: fetchLinearMcpAuthStatus,
    ...polling,
    // The server pushes the first change (PAN-7177). Poll fast while an
    // intervention is on screen so state changes (expired link, new blocked
    // agent, cleared banner) show up promptly. A Connect Linear flow in
    // progress polls every second so a fresh link or the cleared lifecycle
    // lands at once (PAN-4464).
    refetchInterval: (query) => {
      if (options.fast) return 1_000;
      const status = query.state.data?.status;
      return status === 'active' || status === 'expired' ? 5_000 : polling.refetchInterval;
    },
  });
}
