/**
 * What the "To approve" list shows beside a message (PAN-7881): where it goes, which model and plan
 * answer, and whether anybody but the owner can write at all. Read again for every list, from this
 * process and its files only: never over the network.
 */
import type { DelegationProvider, MessageTarget, ToApproveTarget } from '@overdeck/contracts';

import { getAgentState } from '../../../lib/agents/agent-state-read.js';
import { normalizeAgentId } from '../../../lib/agents/identity.js';
import { loadConfigSync } from '../../../lib/config-yaml.js';
import { resolveModel } from '../../../lib/config-yaml/roles.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { usageProviderOf } from '../../../lib/plan-usage/provider-order.js';
import { getProjectSync } from '../../../lib/projects.js';
import { getProviderForModel } from '../../../lib/providers.js';
import { getDefaultConversationModelApi } from '../../../lib/settings-api.js';
import { cachedIssueTitle } from './cached-issue-title.js';
import { currentIntegrationInstalls } from './integration-installs.js';
import { getSharedIssueService } from './issue-service-singleton.js';
import { getPlanUsageSnapshot } from './plan-usage-service.js';

/** The model that will read the message: the running one, else the default of what starts. */
function modelOf(target: MessageTarget): string | null {
  try {
    if (target.issueId !== null) {
      return getAgentState(normalizeAgentId(target.issueId))?.model ?? resolveModel('work', undefined, loadConfigSync().config);
    }
    const running = target.conversation === null ? null : getConversationByName(target.conversation)?.model;
    return running ?? getDefaultConversationModelApi() ?? null;
  } catch {
    // No model is configured: the card shows none.
    return null;
  }
}

function planOf(model: string | null): string | null {
  if (model === null) return null;
  const id = usageProviderOf(model);
  const provider = getPlanUsageSnapshot()?.providers.find((candidate) => candidate.id === id);
  const plan = provider?.planLong ?? provider?.plan;
  if (provider && plan) return plan.startsWith(provider.name) ? plan : `${provider.name} ${plan}`;
  try {
    return getProviderForModel(model).displayName;
  } catch {
    return null;
  }
}

function issueUrl(issueId: string): string | null {
  const row = getSharedIssueService().getIssues({ cycle: 'all', includeCompleted: true })
    .find((issue) => String(issue?.identifier ?? '').toUpperCase() === issueId) as { url?: unknown } | undefined;
  return typeof row?.url === 'string' ? row.url : null;
}

export function describeTarget(target: MessageTarget): ToApproveTarget {
  const { issueId, conversation, projectKey } = target;
  const running = conversation === null ? null : getConversationByName(conversation);
  const model = modelOf(target);
  return {
    ...target,
    issueTitle: issueId === null ? null : cachedIssueTitle(issueId) ?? null,
    issueUrl: issueId === null ? null : issueUrl(issueId),
    conversationTitle: running?.title ?? null,
    projectName: projectKey === null ? null : getProjectSync(projectKey)?.name ?? null,
    ended: issueId === null
      ? conversation !== null && running?.status !== 'active'
      : getSharedIssueService().getDerivedState(issueId)?.state === 'closed',
    model,
    plan: planOf(model),
  };
}

/**
 * PAN-7892: what other people write in these services still runs at once. GitHub, Jira and Rally do not ask
 * the gate at all yet; Linear does, and it lets everything through.
 */
export const NOT_WAITING_YET: ReadonlySet<DelegationProvider> = new Set(['linear', 'github', 'jira', 'rally']);

/** Somebody else is on the list of a connected service whose messages wait. */
export function othersCanWrite(): boolean {
  return (currentIntegrationInstalls()?.peek() ?? [])
    .some(({ provider, installer, allowlist }) => !NOT_WAITING_YET.has(provider) && allowlist.some(({ id }) => id !== installer.id));
}
