/**
 * The notices "People to allow" (PAN-7895): the Slack channels and Google Chat spaces where the owner
 * used Overdeck for the first time and has not seen the people yet. `chat-place-records.ts` keeps them;
 * `firstMention` in `chat-delegation.ts` adds them, and an open page shows a new one at its next check.
 *
 * A notice also ends when everybody in its place is allowed (PAN-8220). The read that finds this out runs
 * behind the feed, once for each place and set of allowed people, so the regular checks ask neither Slack
 * nor Google; the feed's next read leaves the place out.
 */
import type { ChatPlaceNoticeRow, IntegrationInstallView } from '@overdeck/contracts';

import { type ChatPlaceRef, endPlace, openPlaces } from '../../../lib/overdeck/chat-place-records.js';
import { everybodyAllowed } from './chat-place-people.js';
import { currentIntegrationInstalls } from './integration-installs.js';

/** By place: the allowed people that the last check compared with. A restart checks again. */
const checkedWith = new Map<string, string>();

/** Ends the notice behind the caller when everybody is allowed. A check that failed is not repeated for the same people. */
function settle({ provider, installationId, place }: ChatPlaceRef, install: IntegrationInstallView): void {
  const key = JSON.stringify([provider, installationId, place]);
  const allowed = JSON.stringify([install.installer.id, ...install.allowlist.map(({ id }) => id)].sort());
  if (checkedWith.get(key) === allowed) return;
  checkedWith.set(key, allowed);
  const ref = { provider, installationId, place };
  void everybodyAllowed(ref)
    .then((all) => { if (all) endPlace(ref, Date.now()); })
    .catch((error: unknown) => console.warn('[chat-places] could not end a notice:', error instanceof Error ? error.message : error));
}

/** The open notices. One whose connection is gone is left out; while the connections are not known, all stay. */
export function chatPlaceNotices(): ChatPlaceNoticeRow[] {
  const installs = currentIntegrationInstalls()?.peek() ?? null;
  return openPlaces().flatMap((open) => {
    const { provider, installationId, place, label, offeredAtMs } = open;
    const install = installs?.find((each) => each.provider === provider && each.workspaceId === installationId);
    if (installs !== null && !install) return [];
    if (install) settle(open, install);
    return [{ provider, workspaceId: installationId, place, label, offeredAt: new Date(offeredAtMs).toISOString() }];
  });
}
