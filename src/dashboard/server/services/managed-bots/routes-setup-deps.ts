/** PAN-8194: what `routes-setup.ts` needs from the connected accounts of this Overdeck. */
import type { IntegrationInstallView, ManagedBotRouteConnection, ManagedBotRouteProvider } from '@overdeck/contracts';

import { readAccount } from '../../../../lib/account/store.js';
import { loadConfigNoMigration } from '../../../../lib/config-yaml.js';
import { resolveAppBotLogin } from '../../../../lib/github-app.js';
import { resolveRepoInstallationId } from '../../../../lib/github-app-installations.js';
import { readGitHubUser } from '../../../../lib/github-issue-comments.js';
import { parseGitHubRepos } from '../../../../lib/tracker-utils.js';
import { listManagedBotMessengerPeople, listManagedBotMessengerRoles, listManagedBotMessengers } from '../../../../lib/overdeck/managed-bot-messenger-records.js';
import { withDeliberateLane } from '../../../../lib/network/network-call.js';
import { ensureEnvironmentIdentity } from '../../../../lib/environment-identity.js';
import { currentChatTies } from '../chat-tie-runner.js';
import { currentIntegrationInstalls } from '../integration-installs.js';
import { currentIntegrationTokens } from '../integration-tokens.js';
import { slackUserKind } from '../slack-web-api.js';
import type { ManagedBotRouteSetupDeps } from './routes-setup.js';

const INSTALLED: readonly string[] = ['slack', 'google-chat', 'linear'] satisfies ManagedBotRouteProvider[];
const NAME_OF: Readonly<Record<string, string>> = { slack: 'Slack', 'google-chat': 'Google Chat', linear: 'Linear', telegram: 'Telegram', discord: 'Discord', feishu: 'Feishu', lark: 'Lark', imessage: 'Messages' };

/** A connection of this computer: another one of the same account gets its own messages. */
export function connectionOfInstall({ provider, workspaceId, workspaceName, installer, allowlist }: IntegrationInstallView): ManagedBotRouteConnection {
  const people = [installer, ...allowlist.filter(({ id }) => id !== installer.id)].map(({ id, name }) => ({ id, label: name || id }));
  return { provider: provider as ManagedBotRouteProvider, installationId: workspaceId, label: `${NAME_OF[provider] ?? provider}: ${workspaceName}`, postsAs: '@Overdeck', people };
}

/** The installations of the user's own GitHub App, by the repositories that Overdeck works with. GitHub decides who may write there. */
async function gitHubConnections(): Promise<ManagedBotRouteConnection[]> {
  const botLogin = await resolveAppBotLogin();
  if (botLogin === null) return [];
  const { repositories } = (await loadConfigNoMigration()).config.integrations.github;
  const known = [...new Set([...repositories, ...parseGitHubRepos().map(({ owner, repo }) => `${owner}/${repo}`.toLowerCase())])].map((name) => name.split('/') as [string, string]);
  const covered = await withDeliberateLane(() => Promise.all(known.map(async ([owner, repo]) => ({ owner, id: await resolveRepoInstallationId(owner, repo) }))));
  const owners = new Map(covered.flatMap(({ owner, id }) => (id === null ? [] : [[id, owner] as const])));
  return [...owners].map(([id, owner]) => ({ provider: 'github', installationId: id, label: `GitHub: ${owner}`, postsAs: `@${botLogin.replace(/\[bot\]$/, '')}`, people: null }));
}

/** Rejects when overdeck.ai does not say. Without a sign-in there are none. */
async function installedConnections(): Promise<ManagedBotRouteConnection[]> {
  if (await readAccount() === null) return [];
  const installs = currentIntegrationInstalls();
  if (!installs) throw new Error('overdeck.ai is not connected');
  const { environmentId } = await ensureEnvironmentIdentity();
  return (await installs.list()).filter((install) => INSTALLED.includes(install.provider) && install.status === 'active' && install.environmentId === environmentId).map(connectionOfInstall);
}

/** The bots of Telegram, Discord, Feishu, Lark and Messages that the operator connected here. Only people who linked their account are heard, and in Discord those with a role that a bot was given to. */
export const messengerConnections = (): ManagedBotRouteConnection[] => listManagedBotMessengers().map((messenger) => ({
  provider: messenger.provider, installationId: messenger.installationId, label: `${NAME_OF[messenger.provider]}: ${messenger.name}`, postsAs: messenger.username, people: [...listManagedBotMessengerPeople(messenger), ...listManagedBotMessengerRoles(messenger)],
}));

export function defaultManagedBotRouteSetupDeps(stopMessage: ManagedBotRouteSetupDeps['stopMessage']): ManagedBotRouteSetupDeps {
  return {
    now: () => Date.now(),
    async connections() {
      const [installed, gitHub] = await Promise.allSettled([installedConnections(), gitHubConnections()]);
      const reads = [installed, gitHub];
      return { known: [...messengerConnections(), ...reads.flatMap((read) => (read.status === 'fulfilled' ? read.value : []))], isComplete: reads.every(({ status }) => status === 'fulfilled') };
    },
    async personOf(provider, requester) {
      if (provider !== 'github') return requester;
      const user = await withDeliberateLane(() => readGitHubUser(requester.id.replace(/^@/, '')));
      return user && { id: String(user.id), label: user.login };
    },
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
