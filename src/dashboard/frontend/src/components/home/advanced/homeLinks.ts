/**
 * PAN-6033 — Advanced Home's small shared helpers: the URL door (pushState
 * plus popstate, as navigateToDecisionSubject does) and the agent label.
 */
import type { AgentSnapshot } from '@overdeck/contracts';

/** Navigate inside the dashboard without a reload (the URL door). A page on GitHub opens in a new tab. */
export function openPath(path: string): void {
  if (path.startsWith('https://github.com/')) {
    window.open(path, '_blank', 'noopener,noreferrer');
    return;
  }
  window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export function openIssueTab(issueId: string, tab: 'terminal' | 'files', agentId?: string): void {
  const agent = tab === 'terminal' && agentId ? `&agent=${encodeURIComponent(agentId)}` : '';
  openPath(`/issues/${encodeURIComponent(issueId)}?tab=${tab}${agent}`);
}

/** "<role> · <runtime> · <model>", leaving out the missing parts. */
export function agentLabel(agent: Pick<AgentSnapshot, 'role' | 'runtime' | 'model'> | undefined): string {
  if (!agent) return '';
  return [agent.role, agent.runtime, agent.model].filter((part): part is string => !!part).join(' · ');
}
