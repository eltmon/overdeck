/**
 * Dashboard hand-off (PAN-6219, FR-1, FR-3, FR-6, D-1 to D-8).
 *
 * The navigation policy blocks every dashboard URL in a tab, because the server Chromium is a
 * loopback peer the dashboard trusts as the operator. A viewer who clicks a link to an
 * allow-listed dashboard route (`/bots`, optional `connect=<BotPlatformId>`) is asked instead:
 * "This page links to Overdeck's Bots page", and Open loads the route in the viewer's own
 * dashboard (the client navigates itself, D-8). Nothing here adds an exception to any block.
 *
 * The page script (`dashboard-handoff-script.ts`) runs in the isolated world `overdeck-handoff`,
 * cancels a trusted same-tab click on such a link before any request exists, and reports the URL
 * through the world-scoped `__overdeckHandoff` binding. The host re-validates the URL (D-4) and
 * offers the prompt only to the viewer that controls the tab and activated something on it within
 * `HANDOFF_CLICK_WINDOW_MS` (D-6; `viewer-input.ts` stamps `activatedAt` before the input is sent).
 * A declined report is a no-op: the click stays cancelled and nothing loads (D-7). The agents
 * profile never gets the script, so clicks there are blocked as before.
 *
 * A pending prompt belongs to the viewer it was offered to and is never re-offered to another
 * controller. It closes when answered, when a newer hand-off on the tab replaces it, when the
 * tab's main frame navigates, when the page closes, and when its viewer detaches (a reconnect is
 * a new viewer, so the offer could never be answered; the pane drops it on disconnect too).
 */
import { randomUUID } from 'node:crypto';

import { AGENT_BROWSER_PROFILE_ID, type DashboardHandoffTarget } from '@overdeck/contracts';

import { dashboardHandoffConfig, matchDashboardHandoff, type DashboardHandoffConfig } from './dashboard-handoff-match.js';
import { DASHBOARD_HANDOFF_BINDING, DASHBOARD_HANDOFF_WORLD, dashboardHandoffScript } from './dashboard-handoff-script.js';
import type { ServerTab, ViewerHandle, ViewerState } from './host-types.js';
import type { NavigationPolicyInput } from './navigation-policy.js';
import { pageOrigin } from './page-dialogs.js';
import { controllingViewer } from './tab-control.js';

interface PendingHandoff {
  readonly id: string;
  readonly viewerId: string;
  readonly target: DashboardHandoffTarget;
}

const pending = new WeakMap<ServerTab, PendingHandoff>();

/** How recent the controller's own click or Enter must be for a report to become a prompt (D-6). */
export const HANDOFF_CLICK_WINDOW_MS = 2_000;

/** D-2/D-3: injects the hand-off script for the tab's documents; the agents profile gets none (D-7). */
export async function installDashboardHandoff(
  tab: ServerTab,
  input: NavigationPolicyInput,
  now: () => number = Date.now,
): Promise<void> {
  if (tab.profileId === AGENT_BROWSER_PROFILE_ID) return;
  const config = dashboardHandoffConfig(input);
  tab.cdp.on('Runtime.bindingCalled', (event) => {
    if (event.name !== DASHBOARD_HANDOFF_BINDING || typeof event.payload !== 'string') return;
    requestDashboardHandoff(tab, event.payload, config, now);
  });
  tab.page.on('framenavigated', (frame) => {
    if (frame === tab.page.mainFrame()) closeDashboardHandoff(tab);
  });
  tab.page.on('close', () => closeDashboardHandoff(tab));
  // Scripts for new documents run only while the session's Page domain is on.
  await tab.cdp.send('Page.enable');
  await tab.cdp.send('Runtime.enable');
  // World-scoped, so page script can neither see nor call it.
  await tab.cdp.send('Runtime.addBinding', { name: DASHBOARD_HANDOFF_BINDING, executionContextName: DASHBOARD_HANDOFF_WORLD });
  await tab.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: dashboardHandoffScript(config),
    worldName: DASHBOARD_HANDOFF_WORLD,
    runImmediately: true,
  });
}

/** A binding call from the page: re-validate (D-4), check eligibility (D-6), offer to the clicking viewer. */
export function requestDashboardHandoff(tab: ServerTab, href: string, config: DashboardHandoffConfig, now: () => number): void {
  const target = matchDashboardHandoff(href, config);
  if (target === null || tab.closing || tab.profileId === AGENT_BROWSER_PROFILE_ID) return;
  const controller = controllingViewer(tab);
  if (!controller?.canOperate) return;
  // An activation from before the last handoff is not this controller's click on this report.
  const { activatedAt = 0, activatedGeneration = -1 } = controller as Partial<ViewerState>;
  if (activatedGeneration !== tab.control.generation || now() - activatedAt > HANDOFF_CLICK_WINDOW_MS) return;
  closeDashboardHandoff(tab);
  const id = randomUUID();
  pending.set(tab, { id, viewerId: controller.id, target });
  controller.push({
    type: 'dashboardHandoff',
    id,
    route: target.route,
    connect: target.connect,
    origin: pageOrigin(tab.page.url()),
  });
}

/** The viewer answered prompt `id`; only the viewer it was offered to can close it (D-8: Open needs no server action). */
export function answerDashboardHandoff(tab: ServerTab, viewer: ViewerHandle, id: string): void {
  const open = pending.get(tab);
  if (open?.id === id && open.viewerId === viewer.id) pending.delete(tab);
}

/** The viewer `viewerId` detached: its pending prompt, if any, ends with it. */
export function forgetDashboardHandoff(tab: ServerTab, viewerId: string): void {
  if (pending.get(tab)?.viewerId === viewerId) pending.delete(tab);
}

/** Ends the pending prompt and tells the viewer it was offered to. */
export function closeDashboardHandoff(tab: ServerTab): void {
  const open = pending.get(tab);
  if (!open) return;
  pending.delete(tab);
  for (const viewer of tab.viewerSet) {
    if (viewer.id === open.viewerId) viewer.push({ type: 'dashboardHandoffClosed', id: open.id });
  }
}
