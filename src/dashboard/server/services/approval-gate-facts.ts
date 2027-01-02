/**
 * What the "To approve" list shows beside a message (PAN-7881): where it goes, which model and plan
 * answer, and whether anybody but the owner can write at all. Read again for every list, from this
 * process and its files only: never over the network.
 */
import type { MessageTarget, ToApproveTarget } from '@overdeck/contracts';

import { listActiveRecordsOfKind } from '../../../lib/access-tokens.js';
import { getAgentState } from '../../../lib/agents/agent-state-read.js';
import { normalizeAgentId } from '../../../lib/agents/identity.js';
import { loadConfigSync } from '../../../lib/config-yaml.js';
import { resolveModel } from '../../../lib/config-yaml/roles.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { usageProviderOf } from '../../../lib/plan-usage/provider-order.js';
import { getProjectSync } from '../../../lib/projects.js';
import { getProviderForModel } from '../../../lib/providers.js';
import { getDefaultConversationModelApi } from '../../../lib/settings-api.js';
import { readShareRecords } from '../../../lib/sharing/share-record.js';
import { type JiraTriggerTarget, listTriggers } from '../../../lib/triggers/store.js';
import { cachedIssueTitle } from './cached-issue-title.js';
import { lastKnownOwnerId } from './gate-owners.js';
import { getManagedBotChat } from '../../../lib/overdeck/managed-bot-chat-records.js';
import { listManagedBotMessengerPeople, listManagedBotMessengers } from '../../../lib/overdeck/managed-bot-messenger-records.js';
import { getManagedBot } from '../../../lib/overdeck/managed-bot-records.js';
import { currentIntegrationInstalls } from './integration-installs.js';
import { getSharedIssueService } from './issue-service-singleton.js';
import { hasForeignPeer } from './peer-owners.js';
import { getPlanUsageSnapshot } from './plan-usage-service.js';

/** The model that will read the message: the running one, else the default of what starts. */
function modelOf(target: MessageTarget): string | null {
  try {
    // A chat keeps the model it began with.
    if (target.bot) return ((target.bot.chat ? getManagedBotChat(target.bot.chat) : null) ?? getManagedBot(target.bot.id))?.runtime.model ?? null;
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

/** Somebody on the list is not the owner. An owner who is not known yet counts as another person. */
const hasOther = (ids: readonly string[], ownerId: string | null): boolean => ids.some((id) => id !== ownerId);

/** The site is the one of the trigger's project, from this machine's settings. */
async function jiraOwnerId({ projectKey }: JiraTriggerTarget): Promise<string | null> {
  const project = getProjectSync(projectKey);
  if (project === null) return null;
  try {
    const { createJiraTrackerForProject } = await import('../../../lib/tracker/factory.js');
    return lastKnownOwnerId(`jira:${createJiraTrackerForProject(projectKey, project).site}`);
  } catch {
    // Its Jira site is not connected.
    return null;
  }
}

/** A guest can write in a shared conversation. Nobody writes in a shared timelapse. */
async function guestsCanWrite(): Promise<boolean> {
  try {
    return Object.values(await readShareRecords()).some(({ scopeKind }) => scopeKind !== 'timelapse');
  } catch {
    // A file that cannot be read must not hide the messages that wait.
    return true;
  }
}

/**
 * Somebody else is on the list of a connected service (PAN-7892 D-8), a conversation is shared, a teammate has a
 * credential (PAN-7885), or a linked machine or a connected app is somebody else's (PAN-7886). GitHub has no list: whoever can write in the repository can ask, so there the first request
 * that waits shows it.
 */
export async function othersCanWrite(): Promise<boolean> {
  if (listActiveRecordsOfKind('member').length > 0 || hasForeignPeer()) return true;
  const installs = currentIntegrationInstalls()?.peek() ?? [];
  if (installs.some(({ installer, allowlist }) => hasOther(allowlist.map(({ id }) => id), installer.id))) return true;
  if (listManagedBotMessengers().some((messenger) => hasOther(listManagedBotMessengerPeople(messenger).map(({ id }) => id), messenger.owner?.id ?? null))) return true;
  if (await guestsCanWrite()) return true;
  const { rally } = loadConfigSync().config.integrations;
  if (rally.delegation && hasOther(rally.allowedUsers, lastKnownOwnerId('rally'))) return true;
  // A trigger file that cannot be read must not hide the messages that wait.
  for (const { target } of await listTriggers().catch(() => [])) {
    if (target.kind === 'jira' && hasOther(target.allowedActors.map(({ id }) => id), await jiraOwnerId(target))) return true;
  }
  return false;
}
