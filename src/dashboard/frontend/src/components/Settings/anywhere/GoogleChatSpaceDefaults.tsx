/** The default project of each space of one Google Chat connection (PAN-7720 WI-4, FR-4). */
import { fetchGoogleChatSpaces, setGoogleChatSpaceProject, type IntegrationInstallRow } from './integrationsApi';
import { bodyOf, type PlaceKind, ProjectDefaults } from './ProjectDefaults';

const GOOGLE_CHAT_SPACES: PlaceKind = {
  provider: 'google-chat',
  queryKey: 'anywhere-google-chat-spaces',
  async load(workspaceId) {
    const { spaces, truncated, spaceProjects: stored, projects } = bodyOf(await fetchGoogleChatSpaces(workspaceId));
    const places = spaces.map(({ id, name }) => ({ id, label: name ?? `Space without a name (${id})`, note: null }));
    return { places, truncated, stored, projects };
  },
  async save(workspaceId, id, projectKey) {
    return bodyOf(await setGoogleChatSpaceProject(workspaceId, id, projectKey)).spaceProjects;
  },
  testIds: { root: 'google-chat-space-defaults', editor: 'google-chat-space-editor', elsewhere: 'google-chat-spaces-elsewhere' },
  rowAttribute: 'data-space-id',
  text: {
    button: 'Space defaults',
    intro: "A request that names no issue and no project goes to the space's default project. Without one, Overdeck asks in the thread.",
    filter: 'Filter spaces',
    loading: 'Loading spaces…',
    failed: 'Could not load spaces:',
    empty: 'Overdeck knows no space yet. Add Overdeck to a Google Chat space and mention it there, then open this again.',
    truncated: 'Showing only some of the spaces.',
    noMatch: 'No space matches.',
    unlisted: '(a direct message, a space Overdeck has left, or one of another connection)',
    elsewhere: (where) => `Space defaults are kept on ${where}. Open Settings there to change them.`,
  },
};

/** The **Space defaults** button of a Google Chat row and the editor it opens. */
export function GoogleChatSpaceDefaults({ install }: { install: IntegrationInstallRow }) {
  return <ProjectDefaults install={install} kind={GOOGLE_CHAT_SPACES} />;
}
