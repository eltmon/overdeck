/**
 * Files dropped on the stream (PAN-6039 WI-16, D-19, FR-17). A plain POST carries no viewer, so
 * a drop starts on the stream: the controller sends `dropStart{x, y, count}` and gets
 * `dropTicket{id, expiresAt}`, valid 60 s for that viewer while the tab's control generation is
 * unchanged. The client then posts the files to `/api/browser/tabs/:tabId/drop/:dropId`
 * (routes/browser-drop.ts), which saves them under `~/.overdeck/browser/staging/` and calls
 * `dropFiles`: CDP `Input.dispatchDragEvent` `dragEnter`, `dragOver` and `drop` at the ticket's
 * point with the saved paths, on the controller's lane. The saved files are removed 60 s later.
 *
 * Checkpoint CP-D: dispatchDragEvent with `data.files` delivers `File`s to the page's drop
 * listener (tab-drop.slow.test.ts).
 */
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';

import { Effect } from 'effect';

import type { ServerTab, TabChromeFeature } from './host-types.js';

export const DROP_TICKET_MS = 60_000;
/** How long dropped files stay on disk after the drop. */
export const DROP_FILES_KEEP_MS = 60_000;

export interface DropTicket {
  readonly id: string;
  readonly tabId: string;
  readonly viewerId: string;
  readonly generation: number;
  readonly x: number;
  readonly y: number;
  readonly count: number;
  readonly expiresAt: number;
}

const tabs = new Map<string, ServerTab>();
const tickets = new Map<string, DropTicket>();

/** Why a drop cannot go ahead. */
export type DropRefusal = 'tab_not_found' | 'drop_gone';

/**
 * Takes a ticket for its POST: the tab must be live, the ticket known and unexpired, and its
 * viewer still the controller under the same control generation. A ticket is used once.
 */
export function takeDropTicket(tabId: string, dropId: string, now: number = Date.now()): { ticket: DropTicket; tab: ServerTab } | DropRefusal {
  const tab = tabs.get(tabId);
  if (!tab) return 'tab_not_found';
  const ticket = tickets.get(dropId);
  tickets.delete(dropId);
  if (!ticket || ticket.tabId !== tabId || now > ticket.expiresAt) return 'drop_gone';
  if (tab.control.controller !== ticket.viewerId || tab.control.generation !== ticket.generation) return 'drop_gone';
  return { ticket, tab };
}

/** Drops the saved files on the page at the ticket's point, on the controller's lane; removes `dir` after 60 s. */
export async function dropFiles(tab: ServerTab, ticket: DropTicket, paths: readonly string[], dir: string): Promise<void> {
  const removeLater = setTimeout(() => void rm(dir, { recursive: true, force: true }).catch(() => undefined), DROP_FILES_KEEP_MS);
  removeLater.unref?.();
  await tab.control.human(ticket.viewerId, async () => {
    const data = { items: [], files: [...paths], dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
      await tab.cdp.send('Input.dispatchDragEvent', { type, x: ticket.x, y: ticket.y, data });
    }
  });
}

export const feature: TabChromeFeature = {
  install: async (tab) => void tabs.set(tab.tabId, tab),
  input: (tab, viewer, message, internals) =>
    Effect.sync(() => {
      if (message.type !== 'dropStart') return false;
      // Chrome inputs other than adjust arrive only from the controller (viewer-input.ts).
      const ticket: DropTicket = {
        id: randomUUID(),
        tabId: tab.tabId,
        viewerId: viewer.id,
        generation: tab.control.generation,
        x: message.x,
        y: message.y,
        count: message.count,
        expiresAt: internals.now() + DROP_TICKET_MS,
      };
      tickets.set(ticket.id, ticket);
      viewer.push({ type: 'dropTicket', id: ticket.id, expiresAt: new Date(ticket.expiresAt).toISOString() });
      return true;
    }),
  dispose: (tab) => {
    if (tabs.get(tab.tabId) === tab) tabs.delete(tab.tabId);
    for (const [id, ticket] of tickets) if (ticket.tabId === tab.tabId) tickets.delete(id);
  },
};
