/** PAN-8194: what `routes-setup.ts` needs from the connected accounts of this Overdeck. */
import type { IntegrationInstallView, ManagedBotRouteConnection, ManagedBotRouteProvider } from '@overdeck/contracts';

import { ensureEnvironmentIdentity } from '../../../../lib/environment-identity.js';
import { currentChatTies } from '../chat-tie-runner.js';
import { currentIntegrationInstalls } from '../integration-installs.js';
import { currentIntegrationTokens } from '../integration-tokens.js';
import { slackUserKind } from '../slack-web-api.js';
import type { ManagedBotRouteSetupDeps } from './routes-setup.js';

const CHATS: readonly string[] = ['slack', 'google-chat'] satisfies ManagedBotRouteProvider[];
const NAME_OF: Readonly<Record<string, string>> = { slack: 'Slack', 'google-chat': 'Google Chat' };

/** A connection of this computer: another one of the same account gets its own messages. */
export function connectionOfInstall({ provider, workspaceId, workspaceName, installer, allowlist }: IntegrationInstallView): ManagedBotRouteConnection {
  const people = [installer, ...allowlist.filter(({ id }) => id !== installer.id)].map(({ id, name }) => ({ id, label: name || id }));
  return { provider: provider as ManagedBotRouteProvider, installationId: workspaceId, label: `${NAME_OF[provider] ?? provider}: ${workspaceName}`, postsAs: '@Overdeck', people };
}

async function chatConnections(): Promise<ManagedBotRouteConnection[]> {
  const installs = currentIntegrationInstalls();
  if (!installs) throw new Error('overdeck.ai is not connected');
  const { environmentId } = await ensureEnvironmentIdentity();
  return (await installs.list()).filter((install) => CHATS.includes(install.provider) && install.status === 'active' && install.environmentId === environmentId).map(connectionOfInstall);
}

export function defaultManagedBotRouteSetupDeps(stopMessage: ManagedBotRouteSetupDeps['stopMessage']): ManagedBotRouteSetupDeps {
  return {
    now: () => Date.now(),
    connections: chatConnections,
    async identityKind(installationId, id) {
      const tokens = currentIntegrationTokens();
      if (!tokens) throw new Error('Slack is not connected');
      return slackUserKind({ tokens }, installationId, id);
    },
    async isTied(provider, installationId, place) {
      if (provider !== 'slack' && provider !== 'google-chat') return false;
      return (await currentChatTies()?.ties.at({ provider, installationId, place }) ?? null) !== null;
    },
    stopMessage,
  };
}
