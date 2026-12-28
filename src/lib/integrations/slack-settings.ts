/**
 * The Slack settings door (PAN-6603): the only writer of `integrations.slack.delegation` and
 * `integrations.slack.channel_projects` in ~/.overdeck/config.yaml. settings-door.ts does the edit.
 */
import type { NormalizedIntegrationsConfig } from '../config-yaml/integrations.js';
import { editIntegrationSettings, ensureMap, quoted } from './settings-door.js';

export { IntegrationsConfigError } from './settings-door.js';

const slack = (configPath: string | undefined) => ({ block: 'slack', read: (config: NormalizedIntegrationsConfig) => config.slack, configPath });

/** Turns on Slack requests on this machine; a value that is already true causes no write. */
export async function turnOnSlackDelegation(deps?: { configPath?: string }): Promise<void> {
  await editIntegrationSettings(
    slack(deps?.configPath),
    (current) => current.delegation,
    (doc) => doc.setIn(['integrations', 'slack', 'delegation'], true),
  );
}

/** Sets a channel's default project, or clears it with null. Answers the whole map after the write. */
export async function saveSlackChannelProject(
  channelId: string,
  projectKey: string | null,
  deps?: { configPath?: string },
): Promise<Readonly<Record<string, string>>> {
  const map = ['integrations', 'slack', 'channel_projects'];
  const saved = await editIntegrationSettings(
    slack(deps?.configPath),
    (current) => (Object.hasOwn(current.channelProjects, channelId) ? current.channelProjects[channelId] : null) === projectKey,
    (doc) => {
      if (projectKey === null) {
        doc.deleteIn([...map, channelId]);
        return;
      }
      ensureMap(doc, map);
      doc.setIn([...map, channelId], quoted(projectKey));
    },
  );
  return saved.channelProjects;
}
