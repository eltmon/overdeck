/**
 * The things that a person has made in the simple view (PAN-8320): one for each folder, because the successor or a
 * copy of a conversation has the same one. Not in `home-view.ts`: `kept-start.ts` imports that, which makes a cycle.
 */
import { basename } from 'node:path';

import { isSupersededConversation } from './conversation-clear-chain.js';
import { LEGACY_CONVERSATION_SELECT, type LegacyConversationRow } from './conversation-select.js';
import { rowToLegacyConversation, type LegacyConversation } from './conversations.js';
import { getOverdeckDatabase } from './infra.js';
import { thingFolderOf } from './thing-folder.js';

export interface SimpleThing {
  /** The conversation that opens: the newest one of the folder that is not archived, superseded or still to start. */
  readonly conv: LegacyConversation;
  readonly folder: string;
  /** The name of the folder. */
  readonly name: string;
  /** When the person first asked for it (ISO time), also when that conversation is archived. Files move with a copy. */
  readonly startedAt: string;
}

const opens = (conv: LegacyConversation) => !conv.archivedAt && !conv.awaitingStart && !isSupersededConversation(conv);

/** Every thing of the simple view, newest first. Whether its folder is still there is for the caller to ask. */
export function simpleThings(): SimpleThing[] {
  const rows = getOverdeckDatabase(undefined, { readOnly: true })
    .prepare(`${LEGACY_CONVERSATION_SELECT} WHERE c.began_in_simple_view = 1 ORDER BY c.created_at DESC, c.rowid DESC`)
    .all<LegacyConversationRow>();
  const byFolder = new Map<string, LegacyConversation[]>();
  for (const conv of rows.map(rowToLegacyConversation)) {
    const folder = thingFolderOf(conv);
    if (folder) byFolder.set(folder, [...byFolder.get(folder) ?? [], conv]);
  }
  return [...byFolder].flatMap(([folder, convs]) => {
    const conv = convs.find(opens);
    return conv ? [{ conv, folder, name: basename(folder), startedAt: convs.at(-1)!.createdAt }] : [];
  }).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}
