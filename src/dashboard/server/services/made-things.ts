/** The list of Home on the next day (PAN-8320): what `simpleThings` knows, and what the folders and sessions say now. */
import { thingKind, type MadeThing, type MadeThings } from '@overdeck/contracts';

import { withConcurrencyLimit } from '../../../lib/concurrency.js';
import { listLiveConversationSessions } from '../../../lib/overdeck/conversation-liveness.js';
import { conversationNeedsTerminal, resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';
import { simpleThings, type SimpleThing } from '../../../lib/overdeck/made-things.js';
import { realFolderOf } from '../../../lib/overdeck/thing-folder.js';
import { readThingPage } from '../../../lib/overdeck/thing-result.js';
import { sessionAliveIn, turnRuns } from './thing-turn.js';

const FOLDERS_AT_ONCE = 8;

async function needsTerminal({ conv }: SimpleThing, live: ReadonlySet<string> | null): Promise<boolean> {
  return await sessionAliveIn(conv, live) && conversationNeedsTerminal(conv, true, await resolveSessionFile(conv));
}

/** Null when the folder is gone. */
async function readThing(thing: SimpleThing, live: ReadonlySet<string> | null): Promise<MadeThing | null> {
  if (!await realFolderOf(thing.folder)) return null;
  const [page, working, terminal] = await Promise.all([
    readThingPage(thing.folder, thing.name), turnRuns(thing.conv, live), needsTerminal(thing, live),
  ]);
  return {
    conversation: thing.conv.name,
    name: page?.title ?? thing.name,
    kind: thingKind(thing.name, page?.title),
    startedAt: thing.startedAt,
    hasPage: page !== null,
    working,
    needsTerminal: terminal,
    picture: null,
    pictureComes: false,
  };
}

export async function readMadeThings({ here }: { readonly here: boolean }): Promise<MadeThings> {
  const all = simpleThings();
  const live = all.length > 0 ? await listLiveConversationSessions() : null;
  const things = await withConcurrencyLimit(all.map((thing) => () => readThing(thing, live).catch((error: unknown) => {
    console.warn(`[made-things] ${thing.conv.name} could not be read:`, error);
    return null;
  })), FOLDERS_AT_ONCE);
  return { things: things.filter((thing) => thing !== null), here };
}
