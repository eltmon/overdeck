/**
 * Design Mode on the host (PAN-6040, browser P4, PRD §5.4, D-1, D-2, FR-1, FR-15).
 *
 * `startDesign` checks the page can take the overlay, adds the CDP binding `__overdeckDesign`
 * (once per tab CDP session, scoped to the isolated world `overdeck-design`), creates that world
 * for the main frame and evaluates OVERLAY_SOURCE in it. The overlay reports one JSON batch per
 * animation frame through the binding: the latest state snapshot plus ordered Grab events. Each
 * batch is validated against the contract here and pushed to the controlling viewer as
 * `designState`, `designPicked` and `designMenu`; anything that fails validation is dropped,
 * because the page shares the overlay's DOM.
 *
 * Pointer input stays ordinary `mouse` input on the `human` lane (D-1); the Design Mode commands
 * (`designTool` … `designGrab`) join the same lane through `handleDesignInput`, so a command never
 * overtakes an earlier click (NFR-2). Every unsupported case answers `designState.unsupported`
 * with a message (FR-15). The session lives on the tab's own CDP session, not a viewer's, so a
 * viewer reconnect does not end it.
 */
import {
  BrowserDesignMenuOutput,
  BrowserDesignPickedOutput,
  BrowserDesignStateOutput,
  type BrowserDesignEndReason,
  type BrowserDesignTheme,
  type BrowserDesignTool,
  type BrowserDesignUnsupportedReason,
  type BrowserStreamInput,
} from '@overdeck/contracts';
import { Option, Schema } from 'effect';
import type { CDPSession } from 'playwright-core';

import type { ServerTab, ViewerHandle } from '../host-types.js';
import { grabElements } from './element-capture.js';
import { OVERLAY_SOURCE } from './overlay.generated.js';
import { PAGE_WORLD_INSTALL } from './page-world.generated.js';

/** The overlay's isolated world. */
export const DESIGN_WORLD = 'overdeck-design';
/** The CDP binding the overlay reports through. */
export const DESIGN_BINDING = '__overdeckDesign';
const OVERLAY = 'globalThis.__overdeckDesignOverlay';

/** FR-15: what the palette shows in place of the tools. `injection-failed` appends the error. */
export const DESIGN_UNSUPPORTED_MESSAGES: Readonly<Record<BrowserDesignUnsupportedReason, string>> = {
  'no-control': 'Take control of this tab to use Design Mode.',
  'not-live': 'Design Mode needs a loaded page.',
  blank: 'Open a page first.',
  pdf: "Design Mode doesn't work on PDFs.",
  'error-page': "This page didn't load, so there is nothing to select.",
  'injection-failed': "Design Mode couldn't start on this page",
};

/** FR-14: the toast when Design Mode ends; empty when the viewer ended it itself. */
export const DESIGN_END_MESSAGES: Readonly<Record<BrowserDesignEndReason, string>> = {
  stopped: '',
  released: 'Design Mode ended: you released control of this tab.',
  'control-lost-viewer': 'Design Mode ended: another viewer took control of this tab.',
  'control-lost-agent': 'Design Mode ended: an agent took control of this tab.',
  disconnected: 'Design Mode ended: no viewer controlled this tab for 30 seconds.',
  'page-replaced': 'Design Mode ended: the page was replaced.',
};

export type DesignInput = Extract<BrowserStreamInput, { readonly type: `design${string}` }>;

export const isDesignInput = (message: BrowserStreamInput): message is DesignInput =>
  message.type.startsWith('design');

// ── The overlay's batches ──────────────────────────────────────────────────

const { type: _type, active: _active, unsupported: _unsupported, ended: _ended, ...snapshotFields } =
  BrowserDesignStateOutput.fields;

const OverlayEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('picked'),
    id: BrowserDesignPickedOutput.fields.id,
    label: BrowserDesignPickedOutput.fields.label,
  }),
  Schema.Struct({
    kind: Schema.Literal('menu'),
    id: BrowserDesignMenuOutput.fields.id,
    label: BrowserDesignMenuOutput.fields.label,
    x: BrowserDesignMenuOutput.fields.x,
    y: BrowserDesignMenuOutput.fields.y,
  }),
]);

/** One `__overdeckDesign` payload: the overlay's `OverlayOutbox` (browser-page/overlay/index.ts). */
const OverlayBatch = Schema.Struct({
  state: Schema.NullOr(Schema.Struct(snapshotFields)),
  events: Schema.Array(OverlayEvent),
});

const decodeBatch = Schema.decodeUnknownOption(Schema.fromJsonString(OverlayBatch));

/** A `designState` with no overlay behind it: a refusal, an end, or the first answer to a start. */
export function inactiveDesignState(
  extra: Partial<Pick<BrowserDesignStateOutput, 'active' | 'tool' | 'unsupported' | 'ended'>> = {},
): BrowserDesignStateOutput {
  return {
    type: 'designState',
    active: false,
    tool: 'select',
    documentId: '',
    hover: null,
    selection: [],
    region: null,
    regions: [],
    held: null,
    anchors: [],
    styleChanges: [],
    styleSeed: null,
    unsupported: null,
    ended: null,
    ...extra,
  };
}

const controllerOf = (tab: ServerTab): ViewerHandle | null => {
  for (const viewer of tab.viewerSet) if (viewer.id === tab.control.controller) return viewer;
  return null;
};

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Runs an expression in one execution context; a thrown page exception becomes an Error. */
async function evaluateIn(cdp: CDPSession, contextId: number | undefined, expression: string): Promise<unknown> {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    ...(contextId === undefined ? {} : { contextId }),
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  }
  return result.result?.value;
}

/** Calls one overlay method with JSON-encoded (contract-validated) arguments. */
export function callOverlay(tab: ServerTab, method: string, ...args: ReadonlyArray<unknown>): Promise<unknown> {
  const session = tab.design;
  if (!session) return Promise.resolve(undefined);
  return evaluateIn(tab.cdp, session.contextId, `${OVERLAY}.${method}(${args.map((arg) => JSON.stringify(arg)).join(',')})`);
}

// ── Binding ───────────────────────────────────────────────────────────────

const bindingSessions = new WeakSet<CDPSession>();

/** Forwards one overlay batch to the controller; a payload that fails the contract is dropped. */
export function onBindingCalled(
  tab: ServerTab,
  event: { readonly name: string; readonly payload: string; readonly executionContextId: number },
): void {
  const session = tab.design;
  if (event.name !== DESIGN_BINDING || !session?.active || event.executionContextId !== session.contextId) return;
  const batch = decodeBatch(event.payload);
  if (Option.isNone(batch)) return;
  const controller = controllerOf(tab);
  if (batch.value.state) {
    session.state = { type: 'designState', active: true, unsupported: null, ended: null, ...batch.value.state };
    session.tool = session.state.tool;
    controller?.push(session.state);
  }
  for (const item of batch.value.events) {
    if (item.kind === 'picked') controller?.push({ type: 'designPicked', id: item.id, label: item.label });
    else controller?.push({ type: 'designMenu', id: item.id, label: item.label, x: item.x, y: item.y });
  }
}

/**
 * Once per tab CDP session: the overlay's binding, and the page-world script for every new
 * document. CP-3: react-grab (bippy) learns React's renderers only through the devtools hook it
 * installs, so it must load before React; a page already loaded keeps the fiber-walk names.
 */
async function addBinding(tab: ServerTab): Promise<void> {
  if (bindingSessions.has(tab.cdp)) return;
  await tab.cdp.send('Runtime.addBinding', { name: DESIGN_BINDING, executionContextName: DESIGN_WORLD });
  tab.cdp.on('Runtime.bindingCalled', (event) => onBindingCalled(tab, event));
  bindingSessions.add(tab.cdp);
  await tab.cdp.send('Page.enable');
  await tab.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_WORLD_INSTALL });
}

// ── Start, refuse, end ────────────────────────────────────────────────────

/** Why this page cannot take Design Mode, or null when it can (FR-15). */
async function unsupportedReason(tab: ServerTab): Promise<BrowserDesignUnsupportedReason | null> {
  if (tab.closing || tab.page.isClosed()) return 'not-live';
  const url = tab.page.url();
  if (!url || url === 'about:blank') return 'blank';
  if (url.startsWith('chrome-error://') || tab.loadError) return 'error-page';
  try {
    if ((await evaluateIn(tab.cdp, undefined, 'document.contentType')) === 'application/pdf') return 'pdf';
  } catch {
    return 'not-live';
  }
  return null;
}

/** A `designStart` from a viewer that does not control the tab. */
export function refuseDesignStart(viewer: ViewerHandle): void {
  viewer.push(
    inactiveDesignState({ unsupported: { reason: 'no-control', message: DESIGN_UNSUPPORTED_MESSAGES['no-control'] } }),
  );
}

/** Starts Design Mode, or, when it is on, resumes it for this viewer with the selection intact. */
export async function startDesign(
  tab: ServerTab,
  viewer: ViewerHandle,
  options: { readonly tool: BrowserDesignTool; readonly theme: BrowserDesignTheme },
): Promise<void> {
  const current = tab.design;
  if (current?.active) {
    current.tool = options.tool;
    current.theme = options.theme;
    viewer.push({ ...current.state, tool: options.tool });
    // The overlay re-sends its full state on a repeated start.
    await callOverlay(tab, 'start', { tool: options.tool, theme: options.theme });
    return;
  }
  const reason = await unsupportedReason(tab);
  if (reason) {
    viewer.push(inactiveDesignState({ tool: options.tool, unsupported: { reason, message: DESIGN_UNSUPPORTED_MESSAGES[reason] } }));
    return;
  }
  try {
    await tab.cdp.send('Runtime.enable');
    await addBinding(tab);
    const { frameTree } = await tab.cdp.send('Page.getFrameTree');
    const { executionContextId } = await tab.cdp.send('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id,
      worldName: DESIGN_WORLD,
    });
    await evaluateIn(tab.cdp, executionContextId, OVERLAY_SOURCE);
    tab.design = {
      active: true,
      tool: options.tool,
      theme: options.theme,
      contextId: executionContextId,
      state: inactiveDesignState({ active: true, tool: options.tool }),
      graceTimer: null,
    };
    await callOverlay(tab, 'start', { tool: options.tool, theme: options.theme });
    viewer.push(tab.design.state);
  } catch (error) {
    tab.design = null;
    viewer.push(
      inactiveDesignState({
        tool: options.tool,
        unsupported: {
          reason: 'injection-failed',
          message: `${DESIGN_UNSUPPORTED_MESSAGES['injection-failed']}: ${errorText(error)}.`,
        },
      }),
    );
  }
}

/** Ends Design Mode: the overlay tears down (restoring styles) and every viewer learns why. */
export async function endDesign(tab: ServerTab, reason: BrowserDesignEndReason): Promise<void> {
  const session = tab.design;
  if (!session) return;
  if (session.graceTimer) clearTimeout(session.graceTimer);
  session.graceTimer = null;
  try {
    await callOverlay(tab, 'stop');
  } catch {
    // The page may be gone; its overlay went with it.
  }
  session.active = false;
  tab.design = null;
  const ended = inactiveDesignState({ tool: session.tool, ended: { reason, message: DESIGN_END_MESSAGES[reason] } });
  for (const viewer of tab.viewerSet) viewer.push(ended);
}

// ── Lifecycle (WI-12, FR-14) ──────────────────────────────────────────────

/** How long Design Mode outlives its controller's disconnect (a reload, a resize reconnect). */
export const DESIGN_DISCONNECT_GRACE_MS = 30_000;

const PAGE_CHANGED_REASON = 'page-replaced' satisfies BrowserDesignEndReason;

/** The controller disconnected: Design Mode waits DESIGN_DISCONNECT_GRACE_MS for a controller. */
export function designControllerLeft(tab: ServerTab): void {
  const session = tab.design;
  if (!session?.active) return;
  if (session.graceTimer) clearTimeout(session.graceTimer);
  session.graceTimer = setTimeout(() => {
    session.graceTimer = null;
    if (tab.design === session) void endDesign(tab, 'disconnected');
  }, DESIGN_DISCONNECT_GRACE_MS);
}

/**
 * Control changed hands. Taken from a connected controller, Design Mode ends; taken while nobody
 * controlled the tab (the grace after a disconnect), the new controller resumes it with the
 * selection intact and receives the current state, which the pane adopts.
 */
export function designControlTaken(tab: ServerTab, viewer: ViewerHandle, previous: ViewerHandle | undefined): void {
  const session = tab.design;
  if (!session?.active || previous === viewer) return;
  if (previous) {
    void endDesign(tab, 'control-lost-viewer');
    return;
  }
  if (session.graceTimer) clearTimeout(session.graceTimer);
  session.graceTimer = null;
  viewer.push(session.state);
}

/** An agent claimed the tab (`claimForAgent`): Design Mode ends. */
export function designAgentClaimed(tab: ServerTab): void {
  if (tab.design?.active) void endDesign(tab, 'control-lost-agent');
}

/**
 * A main-frame navigation. A same-document one (pushState, hash) keeps the overlay and its
 * selection. When the overlay's context is gone (a new document) it is injected again with the same
 * tool and an empty selection; its first state carries a new `documentId`.
 */
export async function designOnNavigated(tab: ServerTab): Promise<void> {
  const session = tab.design;
  if (!session?.active) return;
  try {
    if ((await evaluateIn(tab.cdp, session.contextId, `${OVERLAY}?.active === true`)) === true) return;
  } catch {
    // The context went with the old document.
  }
  try {
    const { frameTree } = await tab.cdp.send('Page.getFrameTree');
    const { executionContextId } = await tab.cdp.send('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id,
      worldName: DESIGN_WORLD,
    });
    await evaluateIn(tab.cdp, executionContextId, OVERLAY_SOURCE);
    if (tab.design !== session) return;
    session.contextId = executionContextId;
    await callOverlay(tab, 'start', { tool: session.tool, theme: session.theme });
  } catch {
    if (tab.design === session) await endDesign(tab, PAGE_CHANGED_REASON);
  }
}

/**
 * The tab's page went away (crash replacement or close): the session goes with it. A replaced page's
 * viewers learn that Design Mode ended (FR-14); the overlay went with the old page.
 */
export function dropDesign(tab: ServerTab, options: { readonly replaced: boolean }): void {
  const session = tab.design;
  if (!session) return;
  if (session.graceTimer) clearTimeout(session.graceTimer);
  session.active = false;
  tab.design = null;
  if (!options.replaced) return;
  const ended = inactiveDesignState({ tool: session.tool, ended: { reason: PAGE_CHANGED_REASON, message: DESIGN_END_MESSAGES[PAGE_CHANGED_REASON] } });
  for (const viewer of tab.viewerSet) viewer.push(ended);
}

// ── Commands ──────────────────────────────────────────────────────────────

/** Runs one Design Mode command. The caller holds the tab's `human` lane. */
export async function handleDesignInput(
  tab: ServerTab,
  viewer: ViewerHandle,
  message: DesignInput,
  warn: (message: string, error?: unknown) => void,
): Promise<void> {
  try {
    if (message.type === 'designStart') return await startDesign(tab, viewer, message);
    if (message.type === 'designStop') return await endDesign(tab, 'stopped');
    const session = tab.design;
    if (!session?.active) return;
    switch (message.type) {
      case 'designTool':
        session.tool = message.tool;
        await callOverlay(tab, 'setTool', message.tool);
        return;
      case 'designTheme':
        session.theme = message.theme;
        await callOverlay(tab, 'setTheme', message.theme);
        return;
      case 'designNav':
        await callOverlay(tab, 'nav', message.direction);
        return;
      case 'designClear':
        await callOverlay(tab, 'clear');
        return;
      case 'designDeselect':
        await callOverlay(tab, 'deselect', message.id);
        return;
      case 'designStyle':
        await callOverlay(tab, 'setStyle', message.property, message.value);
        return;
      case 'designStyleReset':
        await callOverlay(tab, 'resetStyles');
        return;
      case 'designGrab':
        await grabElements(tab, viewer, message.ids);
        return;
      default:
        return;
    }
  } catch (error) {
    warn(`[browser] Design Mode ${message.type} failed:`, error);
  }
}
