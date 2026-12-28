/** The default project of each channel of one Slack install (PAN-6603 WI-3, FR-4). */
import { isOk } from './anywhereApi';
import { fetchSlackChannels, setSlackChannelProject, type IntegrationInstallRow } from './integrationsApi';
import { type PlaceKind, ProjectDefaults } from './ProjectDefaults';

const SLACK_CHANNELS: PlaceKind = {
  queryKey: 'anywhere-slack-channels',
  async load(workspaceId) {
    const result = await fetchSlackChannels(workspaceId);
    if (!isOk(result)) return result;
    const { channels, truncated, channelProjects: stored, projects } = result.body;
    const places = channels.map((channel) => ({ id: channel.id, label: `#${channel.name}`, note: channel.isPrivate ? 'private' : null }));
    return { status: result.status, body: { places, truncated, stored, projects } };
  },
  async save(workspaceId, id, projectKey) {
    const result = await setSlackChannelProject(workspaceId, id, projectKey);
    return isOk(result) ? { status: result.status, body: { stored: result.body.channelProjects } } : result;
  },
  testIds: { root: 'slack-channel-defaults', editor: 'slack-channel-editor', elsewhere: 'slack-channels-elsewhere' },
  rowAttribute: 'data-channel-id',
  text: {
    button: 'Channel defaults',
    intro: "A request that names no issue and no project goes to the channel's default project. Without one, Overdeck asks in the thread.",
    filter: 'Filter channels',
    loading: 'Loading channels…',
    failed: 'Could not load channels:',
    empty: 'Overdeck is in no channel yet. In Slack, write /invite @Overdeck in a channel, then open this again.',
    truncated: 'Showing only some of the channels.',
    noMatch: 'No channel matches.',
    unlisted: '(a channel Overdeck is not in, or one of another workspace)',
    elsewhere: (where) => `Channel defaults are kept on ${where}. Open Settings there to change them.`,
  },
};

/** The **Channel defaults** button of a Slack row and the editor it opens. */
export function SlackChannelDefaults({ install }: { install: IntegrationInstallRow }) {
  return <ProjectDefaults install={install} kind={SLACK_CHANNELS} />;
}
