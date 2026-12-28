// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowser.ts @ c60c07ab2a1
/**
 * Who controls a tab (PAN-6038, T3-32, PRD D-5, D-6, D-7): one controller per tab — a viewer,
 * an agent, or nobody — and the `control` message each viewer receives about it. Ports
 * t3code's `broadcastControl` (lines 866–883), `dialogStatus` (847–855), `pushFileChooser`
 * (1828–1838) and the take/release handling of `attachViewer`, against session-control.ts.
 *
 * Overdeck changes: the message carries the agent's id and label and the dialog's origin; any
 * viewer may take control from another viewer (D-6); the first operating viewer of an
 * unclaimed tab takes it on attach; `claimForAgent` is the seam P6 uses to make an agent the
 * controller; REST and CLI mutations run on the `system` lane (`runOnSystemLane`, FR-14); the
 * sole operating viewer left after an involuntary disconnect gets control back after a delay
 * (`restoreControlLater`, PAN-6951).
 */
import type { BrowserStreamController, BrowserStreamDialog, BrowserViewerOutput } from '@overdeck/contracts';
import { BROWSER_STREAM_DIALOG_TEXT_LIMIT } from '@overdeck/contracts';
import { randomUUID } from 'node:crypto';
import { Schema } from 'effect';

import { designAgentClaimed, designControllerLeft, designControlTaken, endDesign } from './design/design-session.js';
import type { ServerTab, ViewerHandle } from './host-types.js';

/** `claimForAgent` refused: a viewer controls the tab. */
export class BrowserControlBusyError extends Schema.TaggedErrorClass<BrowserControlBusyError>()(
  'BrowserControlBusyError',
  { tabId: Schema.String },
) {
  override get message() {
    return 'Someone is using this browser tab. If the page needs a sign-in, call request_sign_in. Else ask them to release control first.';
  }
}

export interface BrowserAgentClaim {
  readonly agentId: string;
  /** What the viewer strip shows: "<label> is using this tab". */
  readonly label: string;
}

const noop = () => undefined;

/** Cuts to the dialog text limit without splitting a surrogate pair. */
const cutDialogText = (text: string) => text.slice(0, BROWSER_STREAM_DIALOG_TEXT_LIMIT).replace(/[\uD800-\uDBFF]$/u, '');

const dialogStatus = (tab: ServerTab): BrowserStreamDialog | null =>
  tab.dialog
    ? {
        type: tab.dialog.type,
        message: cutDialogText(tab.dialog.message),
        defaultValue: cutDialogText(tab.dialog.defaultValue),
        origin: tab.dialog.origin,
        ...(tab.dialog.authChallengeId ? { authChallengeId: tab.dialog.authChallengeId } : {}),
      }
    : null;

const controllerFor = (tab: ServerTab, viewer: ViewerHandle): BrowserStreamController =>
  tab.control.controller === viewer.id
    ? 'you'
    : tab.control.controller !== null
      ? 'another-viewer'
      : tab.control.agentId !== null
        ? 'agent'
        : 'unclaimed';

/** The `control` message one viewer of the tab receives. */
export const controlMessage = (tab: ServerTab, viewer: ViewerHandle): BrowserViewerOutput => ({
  type: 'control',
  canOperate: viewer.canOperate,
  controller: controllerFor(tab, viewer),
  agent:
    tab.control.agentId === null ? null : { id: tab.control.agentId, label: tab.control.agentLabel ?? tab.control.agentId },
  generation: tab.control.generation,
  dialog: dialogStatus(tab),
});

/** Sends every viewer its own view of who controls the tab and the pending dialog. */
export const broadcastControl = (tab: ServerTab) => {
  for (const viewer of tab.viewerSet) viewer.push(controlMessage(tab, viewer));
  noticeAgentLead(tab);
};

const agentLeadListeners = new Set<(tab: ServerTab, lead: boolean) => void>();
const lastAgentLead = new WeakMap<ServerTab, boolean>();

/** PAN-6046 (D-13): an agent leads the tab when one is assigned and no viewer controls it. */
export const agentLeads = (tab: ServerTab): boolean => tab.control.agentId !== null && tab.control.controller === null;

/**
 * PAN-6046 (D-13): `listener` runs when the tab's agent lead starts or ends (the passkey watch holds
 * requests meanwhile). Every path that changes the controller or the agent calls `broadcastControl`,
 * which compares the lead with the last one seen for the tab, so a lead that starts when a viewer
 * releases or disconnects while an agent is assigned is caught too. Returns the unsubscribe.
 */
export const onAgentLeadChanged = (listener: (tab: ServerTab, lead: boolean) => void): (() => void) => {
  agentLeadListeners.add(listener);
  return () => {
    agentLeadListeners.delete(listener);
  };
};

function noticeAgentLead(tab: ServerTab): void {
  let lead: boolean;
  try {
    lead = agentLeads(tab);
  } catch {
    return;
  }
  if ((lastAgentLead.get(tab) ?? false) === lead) return;
  lastAgentLead.set(tab, lead);
  for (const listener of agentLeadListeners) {
    try {
      listener(tab, lead);
    } catch {
      // One listener's failure must not stop the others or the broadcast.
    }
  }
}

/** The viewer that controls the tab, if it is attached. */
export const controllingViewer = (tab: ServerTab): ViewerHandle | undefined =>
  [...tab.viewerSet].find((viewer) => viewer.id === tab.control.controller);

/** Ends the `<select>` menu offered to a viewer: tells it and releases the remote handle. */
export const withdrawSelectMenu = (viewer: ViewerHandle) => {
  const offered = viewer.selectMenu;
  if (!offered) return;
  viewer.selectMenu = null;
  viewer.push({ type: 'selectMenuClosed', id: offered.id });
  void offered.session.send('Runtime.releaseObject', { objectId: offered.objectId }).catch(noop);
};

/**
 * Offers the pending file chooser and external-app prompt to the current controller. A prompt
 * offered to someone else gets a new id, so the previous controller's answer no longer applies.
 */
export const offerPendingPrompts = (tab: ServerTab) => {
  const controller = controllingViewer(tab);
  if (!controller) return;
  const chooser = tab.fileChooser;
  if (chooser) {
    if (chooser.offeredTo !== controller.id) {
      tab.fileChooser = { ...chooser, id: randomUUID(), offeredTo: controller.id };
      if (chooser.offeredTo !== null) for (const viewer of tab.viewerSet) viewer.push({ type: 'fileChooserClosed', id: chooser.id });
    }
    const offered = tab.fileChooser!;
    controller.push({ type: 'fileChooser', id: offered.id, multiple: offered.multiple, accept: offered.accept });
  }
  const external = tab.externalApp;
  if (external) {
    if (external.offeredTo !== controller.id) {
      tab.externalApp = { ...external, id: randomUUID(), offeredTo: controller.id };
      if (external.offeredTo !== null) for (const viewer of tab.viewerSet) viewer.push({ type: 'externalAppClosed', id: external.id });
    }
    const offered = tab.externalApp!;
    controller.push({ type: 'externalApp', id: offered.id, url: offered.url, scheme: offered.scheme, origin: offered.origin });
  }
};

const controlTakenListeners = new Set<(tab: ServerTab) => void>();

/**
 * PAN-6043 D-17: `listener` runs when a viewer takes control of a tab that has an assigned
 * agent (the observe routes end the agent's environment and request rules there). A registry,
 * not an import, so this module depends on no P7 module. Returns the unsubscribe.
 */
export const onControlTaken = (listener: (tab: ServerTab) => void): (() => void) => {
  controlTakenListeners.add(listener);
  return () => {
    controlTakenListeners.delete(listener);
  };
};

/**
 * Makes the viewer the controller (from nobody, an agent or another viewer). The owner changes at
 * once; the returned promise settles when running work drains. Viewers are told, and pending
 * prompts offered, before that: running work may be a click waiting on the very dialog the new
 * controller must answer.
 */
export const takeControl = async (tab: ServerTab, viewer: ViewerHandle) => {
  if (!viewer.canOperate) return;
  const previous = controllingViewer(tab);
  const taking = tab.control.take(viewer.id);
  if (tab.control.agentId !== null) {
    for (const listener of controlTakenListeners) {
      try {
        listener(tab);
      } catch {
        // A listener's failure must not stop the person taking control.
      }
    }
  }
  if (previous && previous !== viewer) withdrawSelectMenu(previous);
  broadcastControl(tab);
  offerPendingPrompts(tab);
  // PAN-6040 (FR-14): Design Mode ends, or resumes for a viewer taking over during the grace.
  designControlTaken(tab, viewer, previous);
  await taking;
};

/** Gives up control; `afterDrain` runs once the viewer's queued work has finished (WI-6 lifts held keys). */
export const releaseControl = async (tab: ServerTab, viewer: ViewerHandle, afterDrain?: () => Promise<void>) => {
  if (tab.control.controller === viewer.id) void endDesign(tab, 'released');
  const releasing = tab.control.release(viewer.id, afterDrain);
  withdrawSelectMenu(viewer);
  broadcastControl(tab);
  await releasing;
};

/**
 * PAN-6951: how long a tab waits for its disconnected controller before a remaining viewer gets
 * control. A pane that reloads or is enlarged reconnects in this time and takes control on attach.
 */
export const CONTROL_RESTORE_DELAY_MS = 5_000;

/** Tabs whose controller disconnected, with the generation that left them unclaimed. */
const vacatedTabs = new WeakMap<ServerTab, { readonly generation: number; timer: ReturnType<typeof setTimeout> | null }>();

/**
 * PAN-6951: gives control to the sole operating viewer of a tab its controller disconnected from.
 * Any take, release or agent claim since then changes the generation, so it cancels the restore.
 */
const restoreControlLater = (tab: ServerTab) => {
  const vacated = vacatedTabs.get(tab);
  if (!vacated) return;
  const stillVacated = () =>
    tab.control.controller === null && tab.control.agentId === null && tab.control.generation === vacated.generation;
  if (vacated.timer !== null) clearTimeout(vacated.timer);
  vacated.timer = null;
  if (!stillVacated()) return;
  vacated.timer = setTimeout(() => {
    vacated.timer = null;
    if (tab.closing || !stillVacated()) return;
    const operating = [...tab.viewerSet].filter((viewer) => viewer.canOperate);
    if (operating.length === 1) void takeControl(tab, operating[0]!).catch(noop);
  }, CONTROL_RESTORE_DELAY_MS);
  vacated.timer.unref?.();
};

/**
 * A viewer left. If it controlled the tab, control becomes unclaimed, the others are told, and
 * the sole operating viewer left gets control after CONTROL_RESTORE_DELAY_MS (PAN-6951).
 */
export const disconnectViewer = async (tab: ServerTab, viewer: ViewerHandle, afterDrain?: () => Promise<void>) => {
  const wasController = tab.control.controller === viewer.id;
  tab.viewerSet.delete(viewer);
  viewer.selectMenu = null;
  if (wasController) designControllerLeft(tab);
  // Control is released at once; draining may wait on a dialog, so the others are told first.
  const disconnecting = tab.control.disconnect(viewer.id, afterDrain).catch(noop);
  broadcastControl(tab);
  if (wasController) vacatedTabs.set(tab, { generation: tab.control.generation, timer: null });
  restoreControlLater(tab);
  await disconnecting;
};

/**
 * D-6: the first operating viewer of an unclaimed tab takes control; others watch. The attach
 * never waits for running work: a click waiting on a dialog would otherwise hold the viewer
 * that has to answer it.
 */
export const autoTakeOnAttach = (tab: ServerTab, viewer: ViewerHandle) => {
  const taking = viewer.canOperate && tab.control.agentId === null && tab.control.controller === null;
  if (taking) void tab.control.take(viewer.id).catch(noop);
  broadcastControl(tab);
  offerPendingPrompts(tab);
  if (taking) designControlTaken(tab, viewer, undefined);
};

/**
 * D-7 (the P6 seam): makes an agent the tab's controller and tells every viewer its id and
 * label. Refused while a viewer controls the tab. The returned release clears the agent if it
 * still holds the tab.
 */
export const claimForAgent = (tab: ServerTab, claim: BrowserAgentClaim): (() => void) => {
  if (tab.control.controller !== null) throw new BrowserControlBusyError({ tabId: tab.tabId });
  tab.control.setAgent({ id: claim.agentId, label: claim.label });
  broadcastControl(tab);
  designAgentClaimed(tab);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (tab.control.agentId !== claim.agentId) return;
    try {
      tab.control.setAgent(null);
    } catch {
      return; // The tab closed; nobody is left to tell.
    }
    broadcastControl(tab);
  };
};

/** FR-14: a REST or CLI page mutation waits behind earlier viewer input instead of overtaking it. */
export const runOnSystemLane = <A>(tab: ServerTab, work: (tab: ServerTab) => Promise<A>): Promise<A> =>
  tab.control.system(() => work(tab));
