import type { QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { agentDisplayName, isEndedAgent, sortIssueAgents } from '../../../lib/agentConversation';
import { useDashboardStore } from '../../../lib/store';
import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport';
import type { WorkspaceData } from '../ZoneCOverviewTabs/queries';
import type { UatAction } from '../uat-actions';

interface UatActionHandlerOptions {
  issueId: string;
  workspace?: WorkspaceData;
  queryClient: QueryClient;
}

function inferUatStackName(issueId: string, containers?: Record<string, unknown> | null): string {
  const firstContainerName = Object.keys(containers ?? {})[0];
  const match = firstContainerName?.match(/^(.+)-[a-z0-9_]+-\d+$/i);
  return match?.[1] ?? `overdeck-feature-${issueId.toLowerCase()}`;
}

function headersToRecord(headers?: HeadersInit): Record<string, string> {
  if (!headers) return {};
  if (headers instanceof Headers) return Object.fromEntries(headers.entries());
  if (Array.isArray(headers)) return Object.fromEntries(headers);
  return headers;
}

async function fetchUatAction(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const method = init?.method?.toUpperCase();
  const isMutation = !!method && method !== 'GET' && method !== 'HEAD';
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(isMutation ? await dashboardMutationJsonHeaders() : {}),
      ...headersToRecord(init?.headers),
    },
  });
  const data = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : `Request failed: ${response.status}`);
  }
  return data;
}

async function requireUatHttpsPrerequisites(): Promise<void> {
  const status = await fetchUatAction('/api/prereqs/enableHttps');
  if (status.ready === true) return;
  const missing = Array.isArray(status.missing)
    ? status.missing.filter((tool): tool is string => typeof tool === 'string')
    : [];
  const detail = missing.length > 0 ? missing.join(', ') : 'Docker, Traefik, or HTTPS certificates';
  throw new Error(
    `UAT HTTPS setup is incomplete (${detail}). Run pan install in a terminal; if Docker is missing, install/start Docker first, then run pan install again.`,
  );
}

/**
 * What `POST /api/workspaces/:id/reap` does, in plain words. The server looks for
 * unsaved work before it ends anything and refuses when it finds some. It looks
 * once more after the agents ended (`teardownWorkspace`), and a folder they wrote
 * to in that moment stays.
 */
export function removeWorkspaceQuestion(issueId: string, path: string | undefined): string {
  const folder = path ? `The folder ${path}` : 'The folder of the workspace';
  const agents = sortIssueAgents(
    Object.values(useDashboardStore.getState().agentsById)
      .filter((agent) => agent.issueId?.toLowerCase() === issueId.toLowerCase() && !isEndedAgent(agent)),
  ).map(agentDisplayName);
  return [
    `Remove workspace for ${issueId}?`,
    `${folder} and its containers are deleted, and everything that runs in it stops.`,
    agents.length > 0
      ? `Running now: ${agents.join(', ')}. They stop.`
      : 'An agent that runs on this issue stops.',
    'Overdeck looks for unsaved work first: changes that are not committed or not pushed. If there is any, nothing stops and nothing is deleted, and you see which files it is.',
    'It looks once more after the agents stopped. If one of them wrote something in that moment, the folder stays, and Activity says why.',
    'The issue, its branch, its pull request and its conversations stay.',
  ].join('\n\n');
}

export function createUatActionHandler({
  issueId,
  workspace,
  queryClient,
}: UatActionHandlerOptions): (action: UatAction) => Promise<void> {
  return async (action) => {
    try {
      switch (action.id) {
        case 'open-uat':
          if (!workspace?.frontendUrl) throw new Error('UAT frontend URL is not available');
          await requireUatHttpsPrerequisites();
          window.open(workspace.frontendUrl, '_blank', 'noopener,noreferrer');
          return;
        case 'open-api':
          if (!workspace?.apiUrl) throw new Error('UAT API URL is not available');
          await requireUatHttpsPrerequisites();
          window.open(workspace.apiUrl, '_blank', 'noopener,noreferrer');
          return;
        case 'copy-stack-name': {
          const stackName = inferUatStackName(issueId, workspace?.containers);
          await navigator.clipboard?.writeText(stackName);
          toast.success('Stack name copied');
          return;
        }
        case 'logs': {
          const data = await fetchUatAction(`/api/workspaces/${encodeURIComponent(issueId)}/stack-logs`);
          const logs = typeof data.logs === 'string' ? data.logs : '';
          await navigator.clipboard?.writeText(logs);
          toast.success('UAT logs copied');
          return;
        }
        case 'open-state-dir': {
          const data = await fetchUatAction(`/api/workspaces/${encodeURIComponent(issueId)}/state-dir`);
          const path = typeof data.path === 'string' ? data.path : '';
          if (!path) throw new Error('Workspace state directory is not available');
          await navigator.clipboard?.writeText(path);
          toast.success('State dir path copied');
          return;
        }
        case 'rebuild':
          await fetchUatAction(`/api/workspaces/${encodeURIComponent(issueId)}/rebuild-stack`, { method: 'POST' });
          toast.success(`Rebuilding UAT stack for ${issueId}`);
          break;
        case 'restart':
          await fetchUatAction(`/api/workspaces/${encodeURIComponent(issueId)}/stack/restart`, { method: 'POST' });
          toast.success(`Restarting UAT stack for ${issueId}`);
          break;
        case 'start':
          await fetchUatAction(`/api/workspaces/${encodeURIComponent(issueId)}/stack/start`, { method: 'POST' });
          toast.success(`Starting UAT stack for ${issueId}`);
          break;
        case 'stop':
          await fetchUatAction(`/api/workspaces/${encodeURIComponent(issueId)}/stack/stop`, { method: 'POST' });
          toast.success(`Stopping UAT stack for ${issueId}`);
          break;
        case 'reap': {
          const confirmed = window.confirm(removeWorkspaceQuestion(issueId, workspace?.path));
          if (!confirmed) {
            toast.info('Workspace not removed');
            return;
          }
          try {
            await fetchUatAction(`/api/workspaces/${encodeURIComponent(issueId)}/reap`, { method: 'POST' });
          } catch (err) {
            // `fetch` rejects with a TypeError when nothing answers.
            if (err instanceof TypeError) throw err;
            // The server's reason names files and the next steps, so it stays until the person closes it.
            toast.error(`The workspace of ${issueId} was not removed`, {
              description: (err as Error).message, duration: Infinity, closeButton: true,
            });
            return;
          }
          toast.success(`Removing workspace for ${issueId}`);
          break;
        }
      }
      await queryClient.invalidateQueries({ queryKey: ['workspace', issueId] });
      await queryClient.invalidateQueries({ queryKey: ['workspace-stack-health'] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Failed to run ${action.label}`);
    }
  };
}
