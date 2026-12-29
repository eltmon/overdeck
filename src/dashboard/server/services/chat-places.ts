/**
 * The notices "People to allow" (PAN-7895): the Slack channels and Google Chat spaces where the owner
 * used Overdeck for the first time and has not seen the people yet. `chat-place-records.ts` keeps them.
 */
import type { ChatPlaceNoticeRow } from '@overdeck/contracts';

import { openPlaces } from '../../../lib/overdeck/chat-place-records.js';
import { currentIntegrationInstalls } from './integration-installs.js';

/** The open notices. One whose connection is gone is left out; while the connections are not known, all stay. */
export function chatPlaceNotices(): ChatPlaceNoticeRow[] {
  const installs = currentIntegrationInstalls()?.peek() ?? null;
  return openPlaces()
    .filter(({ provider, installationId }) => installs === null || installs.some((install) => install.provider === provider && install.workspaceId === installationId))
    .map(({ provider, installationId, place, label, offeredAtMs }) => ({ provider, workspaceId: installationId, place, label, offeredAt: new Date(offeredAtMs).toISOString() }));
}
