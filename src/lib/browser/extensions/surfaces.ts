/**
 * Extension surfaces: action popups and side panels (PAN-6048 §5.10, D-13, D-14, D-15).
 *
 * Each surface is its own CDP target. It is attached only through the anchored tab's page session
 * (`resolveRawSession(tab.cdp)` → `Target.attachToTarget { flatten: true }` →
 * `createChildSession`), never through Playwright's root session or the browser session, which
 * crashed Node in probe P3. The browser session only finds (`Target.getTargets`) and closes
 * (`Target.closeTarget`) surfaces. Frames come from `Page.startScreencast`; a frame is acked to
 * Chromium after the client acks it, never closer than 33 ms to the last ack. The size comes from
 * the frame metadata, clamped to the popup and side-panel limits.
 *
 * One popup and one side panel per partition. A popup closes when the client sends `close`
 * (Escape, outside click, D-17), its tab's main frame navigates, the tab closes, another popup
 * opens in the partition, the popup closes itself (`window.close()`), or its extension unloads.
 * Orca's dismissal rules are Electron window-focus logic; Overdeck's pane sends `close` instead, so
 * the reasons below are Overdeck's own.
 */
import { randomUUID } from 'node:crypto';

import { BROWSER_EXTENSION_LIMITS } from '@overdeck/contracts';
import type { BrowserContext, CDPSession, Page } from 'playwright-core';

import { pushChromeOutput } from '../chrome-output.js';
import { resolveRawSession, type RawCdpSession, type RawCrSession } from '../devtools-relay.js';
import type { ServerTab } from '../host-types.js';
import type { BrowserExtensionSession } from './browser-session.js';
import type { PartitionExtensionRuntime } from './partition-runtime.js';
import { surfaceInputCommand, type SurfaceInput } from './surface-input.js';

/** Acks to Chromium are spaced at least this far apart. */
export const SCREENCAST_ACK_INTERVAL_MS = 33;
/** How long a toolbar click waits for its popup target. */
export const POPUP_WAIT_MS = 3_000;
/** How long after a toolbar click an extension's own `sidePanel.open` is looked for. */
export const SIDE_PANEL_WATCH_MS = 2_000;
const POLL_MS = 100;

export type SurfaceKind = 'popup' | 'sidePanel';
export type SurfaceCloseReason = 'dismissed' | 'navigated' | 'tab_closed' | 'replaced' | 'closed_by_extension' | 'socket_closed' | 'panel_closed';

export interface SurfaceSubscriber {
  readonly frame: (jpeg: Buffer) => void;
  readonly size: (width: number, height: number) => void;
  readonly closed: (reason: SurfaceCloseReason) => void;
}

export interface ExtensionSurface {
  readonly surfaceId: string;
  readonly kind: SurfaceKind;
  readonly extensionId: string;
  readonly name: string;
  readonly tabId: string;
  /** The viewer that opened it; its input applies only while that viewer controls the tab. */
  readonly viewerId: string;
  readonly targetId: string;
  readonly size: () => { readonly width: number; readonly height: number };
  readonly subscribe: (subscriber: SurfaceSubscriber) => () => void;
  /** The client rendered the last frame. */
  readonly ackFrame: () => void;
  /** Applies input when `viewerId` still controls the tab; false when dropped. */
  readonly input: (input: SurfaceInput) => Promise<boolean>;
  /** Side panels only: the dock's new size, clamped to 280–640 px wide. */
  readonly resize: (width: number, height: number) => Promise<{ readonly width: number; readonly height: number } | null>;
  readonly close: (reason: SurfaceCloseReason) => Promise<void>;
}

export interface SurfaceDeps {
  /** A new CDP session on the tab's page (`context.newCDPSession(page)`). */
  readonly newPageSession: (page: Page) => Promise<CDPSession>;
  readonly resolveRaw: (context: BrowserContext, session: CDPSession) => RawCdpSession | null;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

export const defaultSurfaceDeps: SurfaceDeps = {
  newPageSession: (page) => page.context().newCDPSession(page),
  resolveRaw: resolveRawSession,
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const surfaces = new Map<string, ExtensionSurface>();
const slots = new WeakMap<PartitionExtensionRuntime, { popup: ExtensionSurface | null; sidePanel: ExtensionSurface | null }>();

const slotOf = (runtime: PartitionExtensionRuntime) => {
  let slot = slots.get(runtime);
  if (!slot) {
    slot = { popup: null, sidePanel: null };
    slots.set(runtime, slot);
  }
  return slot;
};

export function findSurface(surfaceId: string): ExtensionSurface | null {
  return surfaces.get(surfaceId) ?? null;
}

/** The size a frame reports, clamped to the popup or side-panel limits (CSS px). */
export function clampSurfaceSize(kind: SurfaceKind, width: number, height: number): { width: number; height: number } {
  const L = BROWSER_EXTENSION_LIMITS;
  if (kind === 'sidePanel') {
    return { width: Math.round(Math.min(L.sidePanelMax, Math.max(L.sidePanelMin, width))), height: Math.round(Math.max(L.popupMin, height)) };
  }
  return {
    width: Math.round(Math.min(L.popupMaxWidth, Math.max(L.popupMin, width))),
    height: Math.round(Math.min(L.popupMaxHeight, Math.max(L.popupMin, height))),
  };
}

interface TargetInfo {
  readonly targetId: string;
  readonly type: string;
  readonly url: string;
}

async function extensionTargets(session: BrowserExtensionSession, extensionId: string): Promise<TargetInfo[]> {
  const answer = (await session.send('Target.getTargets')) as { targetInfos?: readonly TargetInfo[] };
  return (answer.targetInfos ?? []).filter((info) => info.url.startsWith(`chrome-extension://${extensionId}/`) && info.type !== 'service_worker');
}

/** A new target of the extension (not in `before`), optionally at `page`; polls until `waitMs`. */
async function waitForTarget(
  session: BrowserExtensionSession,
  extensionId: string,
  before: ReadonlySet<string>,
  waitMs: number,
  deps: SurfaceDeps,
  page?: string | null,
): Promise<TargetInfo | null> {
  const deadline = deps.now() + waitMs;
  const wanted = page ? `chrome-extension://${extensionId}/${page.replace(/^\/+/, '')}` : null;
  for (;;) {
    const found = (await extensionTargets(session, extensionId)).find(
      (info) => !before.has(info.targetId) && (wanted === null || info.url.split('#')[0]?.split('?')[0] === wanted),
    );
    if (found) return found;
    if (deps.now() >= deadline) return null;
    await deps.sleep(POLL_MS);
  }
}

interface AttachInput {
  readonly tab: ServerTab;
  readonly runtime: PartitionExtensionRuntime;
  readonly target: TargetInfo;
  readonly kind: SurfaceKind;
  readonly extensionId: string;
  readonly name: string;
  readonly viewerId: string;
}

/** D-14: attaches a surface through the tab's page session and starts its screencast. */
export async function attachSurface(input: AttachInput, deps: SurfaceDeps = defaultSurfaceDeps): Promise<ExtensionSurface> {
  const { tab, runtime, target, kind } = input;
  const pageSession = await deps.newPageSession(tab.page);
  const raw = deps.resolveRaw(tab.page.context(), pageSession);
  if (raw === null) {
    await pageSession.detach().catch(() => undefined);
    throw new Error("This Overdeck build's Playwright cannot attach extension popups.");
  }
  const attached = (await raw.session.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })) as { sessionId: string };
  const subscribers = new Set<SurfaceSubscriber>();
  let size = clampSurfaceSize(kind, kind === 'sidePanel' ? BROWSER_EXTENSION_LIMITS.sidePanelDefault : BROWSER_EXTENSION_LIMITS.popupMin, BROWSER_EXTENSION_LIMITS.popupMin);
  let pendingAck: number | null = null;
  let lastAckAt = Number.NEGATIVE_INFINITY;
  let closed = false;
  let surface: ExtensionSurface | null = null;
  let child: RawCrSession | null = null;

  const ackChromium = () => {
    if (pendingAck === null || child === null || closed) return;
    const frameId = pendingAck;
    pendingAck = null;
    const wait = Math.max(0, lastAckAt + SCREENCAST_ACK_INTERVAL_MS - deps.now());
    const send = () => {
      lastAckAt = deps.now();
      void child?.send('Page.screencastFrameAck', { sessionId: frameId }).catch(() => undefined);
    };
    if (wait === 0) send();
    else setTimeout(send, wait);
  };

  const onEvent = (method: string, params: unknown) => {
    if (method !== 'Page.screencastFrame' || closed) return;
    const frame = params as { data: string; sessionId: number; metadata?: { deviceWidth?: number; deviceHeight?: number } };
    const metadata = frame.metadata ?? {};
    if (typeof metadata.deviceWidth === 'number' && typeof metadata.deviceHeight === 'number') {
      const next = clampSurfaceSize(kind, metadata.deviceWidth, metadata.deviceHeight);
      if (next.width !== size.width || next.height !== size.height) {
        size = next;
        for (const subscriber of subscribers) subscriber.size(size.width, size.height);
      }
    }
    pendingAck = frame.sessionId;
    if (subscribers.size === 0) {
      ackChromium();
      return;
    }
    const jpeg = Buffer.from(frame.data, 'base64');
    for (const subscriber of subscribers) subscriber.frame(jpeg);
  };

  child = raw.session.createChildSession(attached.sessionId, onEvent);
  const offNavigation = (frame: { parentFrame(): unknown }) => {
    if (kind === 'popup' && frame.parentFrame() === null) void surface?.close('navigated');
  };
  const onTabClose = () => void surface?.close('tab_closed');

  const close = async (reason: SurfaceCloseReason) => {
    if (closed) return;
    closed = true;
    surfaces.delete(surfaceId);
    const slot = slotOf(runtime);
    if (slot.popup === surface) slot.popup = null;
    if (slot.sidePanel === surface) slot.sidePanel = null;
    tab.page.off('framenavigated', offNavigation);
    tab.page.off('close', onTabClose);
    if (reason !== 'closed_by_extension') await runtime.session()?.send('Target.closeTarget', { targetId: target.targetId }).catch(() => undefined);
    child?.dispose();
    await pageSession.detach().catch(() => undefined);
    for (const subscriber of subscribers) subscriber.closed(reason);
    subscribers.clear();
    pushChromeOutput(tab, { type: 'extensionSurface', surfaceId, closed: true, reason }, { controllerOnly: true });
  };

  raw.impl.on('event', ((event: { readonly method: string; readonly params: { readonly sessionId?: string } }) => {
    if (event.method === 'Target.detachedFromTarget' && event.params?.sessionId === attached.sessionId) void close('closed_by_extension');
  }) as never);

  const surfaceId = randomUUID();
  surface = {
    surfaceId,
    kind,
    extensionId: input.extensionId,
    name: input.name,
    tabId: tab.tabId,
    viewerId: input.viewerId,
    targetId: target.targetId,
    size: () => size,
    subscribe: (subscriber) => {
      subscribers.add(subscriber);
      subscriber.size(size.width, size.height);
      return () => void subscribers.delete(subscriber);
    },
    ackFrame: ackChromium,
    input: async (message) => {
      // Input only from the viewer that opened it, while it is still the tab's human controller.
      if (closed || tab.control.controller !== input.viewerId) return false;
      const { method, params } = surfaceInputCommand(message);
      await child?.send(method, params);
      return true;
    },
    resize: async (width, height) => {
      if (kind !== 'sidePanel' || closed) return null;
      size = clampSurfaceSize('sidePanel', width, height);
      await child?.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 2, mobile: false });
      for (const subscriber of subscribers) subscriber.size(size.width, size.height);
      return size;
    },
    close,
  };
  surfaces.set(surfaceId, surface);
  tab.page.on('framenavigated', offNavigation);
  tab.page.once('close', onTabClose);

  await child.send('Page.enable');
  if (kind === 'sidePanel') {
    await child.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: 600, deviceScaleFactor: 2, mobile: false });
  }
  await child.send('Page.startScreencast', { format: 'jpeg', quality: 80 });
  return surface;
}

/** Pushes the open surface to the controller. */
function announce(tab: ServerTab, surface: ExtensionSurface, anchor: string | null): void {
  const { width, height } = surface.size();
  pushChromeOutput(
    tab,
    { type: 'extensionSurface', surfaceId: surface.surfaceId, kind: surface.kind, extensionId: surface.extensionId, name: surface.name, anchorExtensionId: anchor, width, height },
    { controllerOnly: true },
  );
}

export interface OpenSurfaceInput {
  readonly tab: ServerTab;
  readonly runtime: PartitionExtensionRuntime;
  readonly extensionId: string;
  readonly name: string;
  readonly viewerId: string;
  /** The extension's side panel page, when it has one. */
  readonly sidePanelPage: string | null;
}

/** D-13: the toolbar click, then the popup it opens (null when the extension handled `onClicked`). */
export async function openPopup(
  input: OpenSurfaceInput,
  click: () => Promise<void>,
  deps: SurfaceDeps = defaultSurfaceDeps,
): Promise<ExtensionSurface | null> {
  const session = input.runtime.session();
  if (session === null) return null;
  const slot = slotOf(input.runtime);
  await slot.popup?.close('replaced');
  const before = new Set((await extensionTargets(session, input.extensionId)).map((info) => info.targetId));
  await click();
  const target = await waitForTarget(session, input.extensionId, before, POPUP_WAIT_MS, deps, null);
  if (target === null || (input.sidePanelPage && target.url.includes(input.sidePanelPage.replace(/^\/+/, '')))) {
    // No popup: the extension handled onClicked, and may have opened its side panel.
    if (target !== null || input.sidePanelPage) await attachOwnSidePanel(input, before, target, deps);
    return null;
  }
  const surface = await attachSurface({ ...input, target, kind: 'popup' }, deps);
  slot.popup = surface;
  announce(input.tab, surface, input.extensionId);
  return surface;
}

/** An extension's own `sidePanel.open` from `onClicked` (watched for 2 s after a toolbar click). */
async function attachOwnSidePanel(input: OpenSurfaceInput, before: ReadonlySet<string>, found: TargetInfo | null, deps: SurfaceDeps): Promise<void> {
  const session = input.runtime.session();
  if (session === null || !input.sidePanelPage) return;
  const target = found ?? (await waitForTarget(session, input.extensionId, before, SIDE_PANEL_WATCH_MS, deps, input.sidePanelPage));
  if (target === null) return;
  const slot = slotOf(input.runtime);
  if (slot.sidePanel?.targetId === target.targetId) return;
  await slot.sidePanel?.close('replaced');
  const surface = await attachSurface({ ...input, target, kind: 'sidePanel' }, deps);
  slot.sidePanel = surface;
  announce(input.tab, surface, null);
}

/** D-15: opens the side panel through a helper page with a user gesture, then attaches it. */
export async function openSidePanel(input: OpenSurfaceInput, deps: SurfaceDeps = defaultSurfaceDeps): Promise<ExtensionSurface | null> {
  const session = input.runtime.session();
  if (session === null || !input.sidePanelPage) return null;
  const slot = slotOf(input.runtime);
  await slot.sidePanel?.close('replaced');
  const identity = await input.runtime.tabIdentity.resolve(input.tab);
  const before = new Set((await extensionTargets(session, input.extensionId)).map((info) => info.targetId));
  const helper = await input.runtime.createInternalPage();
  try {
    await helper.goto(`chrome-extension://${input.extensionId}/manifest.json`, { waitUntil: 'commit' });
    const helperSession = await deps.newPageSession(helper);
    try {
      await helperSession.send('Runtime.evaluate', {
        expression: `chrome.sidePanel.open({ tabId: ${Number(identity.extensionTabId)} })`,
        userGesture: true,
        awaitPromise: true,
      });
    } finally {
      await helperSession.detach().catch(() => undefined);
    }
  } finally {
    await helper.close().catch(() => undefined);
  }
  const target = await waitForTarget(session, input.extensionId, before, POPUP_WAIT_MS, deps, input.sidePanelPage);
  if (target === null) return null;
  const surface = await attachSurface({ ...input, target, kind: 'sidePanel' }, deps);
  slot.sidePanel = surface;
  announce(input.tab, surface, null);
  return surface;
}

/** Closes the partition's side panel (the dock's close button, `extensionSidePanel { open: false }`). */
export async function closeSidePanel(runtime: PartitionExtensionRuntime): Promise<void> {
  await slotOf(runtime).sidePanel?.close('panel_closed');
}
