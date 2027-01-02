/**
 * `integrations.outgoing` in ~/.overdeck/config.yaml, and its only writer; `settings-door.ts` does the edit. Both are off
 * by default.
 *
 * - `show_first` (PAN-8465): messages of Overdeck to a chat wait in "To approve" before they go out.
 * - `questions_in_shared_places` (PAN-8481): questions for the operator also show in the chat or the issue that their work
 *   came from. A permission request never does.
 */
import { loadConfigSync } from '../config-yaml/load.js';
import { editIntegrationSettings } from './settings-door.js';

export function showsOutgoingFirst(): boolean {
  return loadConfigSync().config.integrations.outgoing.showFirst;
}

export async function saveShowOutgoingFirst(showFirst: boolean, deps?: { configPath?: string }): Promise<void> {
  await editIntegrationSettings(
    { block: 'outgoing', read: (config) => config.outgoing, configPath: deps?.configPath },
    (current) => current.showFirst === showFirst,
    (doc) => doc.setIn(['integrations', 'outgoing', 'show_first'], showFirst),
  );
}

/** A file that cannot be read shows nothing: others could read what it shows. */
export function showsQuestionsInSharedPlaces(): boolean {
  try {
    return loadConfigSync().config.integrations.outgoing.questionsInSharedPlaces;
  } catch {
    return false;
  }
}

export async function saveQuestionsInSharedPlaces(inSharedPlaces: boolean, deps?: { configPath?: string }): Promise<void> {
  await editIntegrationSettings(
    { block: 'outgoing', read: (config) => config.outgoing, configPath: deps?.configPath },
    (current) => current.questionsInSharedPlaces === inSharedPlaces,
    (doc) => doc.setIn(['integrations', 'outgoing', 'questions_in_shared_places'], inSharedPlaces),
  );
}
