/**
 * The Google Chat settings door (PAN-7720): the only writer of `integrations.google_chat.delegation` and
 * `integrations.google_chat.space_projects` in ~/.overdeck/config.yaml. settings-door.ts does the edit.
 *
 * A space id such as `123456` or `1e5` is a number to YAML when it stands bare. So an entry is found by
 * the text of its key, never by path, and a key is written in double quotes.
 */
import { isMap, isScalar, type Document, type Pair } from 'yaml';

import type { NormalizedIntegrationsConfig } from '../config-yaml/integrations.js';
import { editIntegrationSettings, ensureMap, quoted } from './settings-door.js';

const SPACE_PROJECTS = ['integrations', 'google_chat', 'space_projects'];

const googleChat = (configPath: string | undefined) => ({ block: 'google_chat', read: (config: NormalizedIntegrationsConfig) => config.googleChat, configPath });

/** Turns on Google Chat requests on this machine; a value that is already true causes no write. */
export async function turnOnGoogleChatDelegation(deps?: { configPath?: string }): Promise<void> {
  await editIntegrationSettings(
    googleChat(deps?.configPath),
    (current) => current.delegation,
    (doc) => doc.setIn(['integrations', 'google_chat', 'delegation'], true),
  );
}

/** The entries of the space map as they stand in the file. */
function spaceEntries(doc: Document): Pair[] {
  const map = doc.getIn(SPACE_PROJECTS, true);
  return isMap(map) ? (map.items as Pair[]) : [];
}

/** Sets a space's default project, or clears it with null. Answers the whole map after the write. */
export async function saveGoogleChatSpaceProject(
  spaceId: string,
  projectKey: string | null,
  deps?: { configPath?: string },
): Promise<Readonly<Record<string, string>>> {
  const saved = await editIntegrationSettings(
    googleChat(deps?.configPath),
    (current) => (Object.hasOwn(current.spaceProjects, spaceId) ? current.spaceProjects[spaceId] : null) === projectKey,
    (doc) => {
      if (projectKey !== null) ensureMap(doc, SPACE_PROJECTS);
      const entries = spaceEntries(doc);
      const at = entries.findIndex(({ key }) => isScalar(key) && String(key.value) === spaceId);
      if (projectKey === null) {
        if (at >= 0) entries.splice(at, 1);
        return;
      }
      const entry = entries[at];
      if (entry === undefined) {
        entries.push(doc.createPair(quoted(spaceId), quoted(projectKey)));
        return;
      }
      // The comments of the line stay with its key and value.
      entry.key = Object.assign(quoted(spaceId), commentsOf(entry.key));
      entry.value = Object.assign(quoted(projectKey), commentsOf(entry.value));
    },
  );
  return saved.spaceProjects;
}

function commentsOf(node: unknown): { comment?: string | null; commentBefore?: string | null; spaceBefore?: boolean } {
  return isScalar(node) ? { comment: node.comment, commentBefore: node.commentBefore, spaceBefore: node.spaceBefore } : {};
}
