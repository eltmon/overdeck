/**
 * `integrations.outgoing.show_first` in ~/.overdeck/config.yaml (PAN-8465): whether messages of Overdeck to a chat wait
 * in "To approve" before they go out. Off by default. This is its only writer, and `settings-door.ts` does the edit.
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
