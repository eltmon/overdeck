// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/DesktopBrowserHost.ts @ 1773b175cbc
//
// PAN-6050 WI-4 (P14 D-3, D-4, D-9): the desktop end of the desktop channel. It owns
// each native tab's single debugger attachment, serves the server's CDP through the
// relay (cdp-relay.ts), keeps hidden guests painting and focused while the server
// waits on them, and turns guest activity into channel events.
//
// Adaptations: plain timers and callbacks instead of Effect (the desktop app has no
// Effect dependency); tabs keyed by `tabId`; t3code's annotation, favicon and
// download-copy paths are not ported (downloads are WI-13). Overdeck additions:
// `hello`/`hostReady`, createTab/closeTab through the renderer port, the control lock
// and throttled `humanInput` (D-9), the permission round trip (D-10) and the cookie
// commands (D-6, guest-cookies.ts). Agent turns are keyed by agent id; a tab the agent
// drove stays focused while any agent turn runs. WI-12 (D-12): `zoom` and `audio` act on the
// guest (a zoom of the dashboard window overwrites a tab's, so the zoom is applied again
// after each navigation), and the guest's `audio-state-changed` goes out as `audible`.
import {
  decodeDesktopBrowserCommandLine,
  desktopLoadFailedEvent,
  type DesktopBrowserCommand,
  type DesktopBrowserDetachReason,
  type DesktopBrowserEvent,
  type DesktopBrowserPartition,
} from "@overdeck/contracts";
import * as Path from "node:path";

import type { Debugger, DownloadItem, Event as ElectronEvent, WebContents } from "electron";

import { createCdpRelayConnection, type CdpRelayConnection } from "./cdp-relay.js";
import type { GuestCookies } from "./guest-cookies.js";
import { routeKeysToFrame, routeMouseToFrame, sendPageCommand, type FrameDetachWatch, type PointerRoute } from "./guest-input.js";
import { installGuestWindows } from "./guest-windows.js";

const AGENT_INPUT_COMMAND = /"method":"(?:Input\.|Page\.navigate"|Runtime\.(?:evaluate|callFunctionOn)")/;
/** The same commands as above, by method, for the relay's sends. */
const AGENT_INPUT_METHOD = /^(?:Input\.|Page\.navigate$|Runtime\.(?:evaluate|callFunctionOn)$)/;
export const AGENT_INPUT_WINDOW_MS = 5_000;
/** A viewer's pointer travelling over the stream activates nothing on the page. */
const POINTER_TRAVEL = new Set<unknown>(["mouseMoved", "mouseWheel"]);
export const FOCUS_IDLE_MS = 5_000;
/** How long a screenshot waits for the client to draw its guest at full detail. */
const CAPTURE_DRAW_WAIT_MS = 1_000;
/** Most waits settle within a frame or two of this, so a quick one is never prodded. */
export const PAINT_NUDGE_FIRST_MS = 250;
/** A long wait, such as a page awaiting a timer, is prodded less often as it goes on. */
export const PAINT_NUDGE_LONGEST_MS = 2_000;
/** Electron's capture has no deadline and a cold guest can stall one, so a second may follow. */
const PAINT_NUDGE_IN_FLIGHT = 2;
/** Well inside the server's 10 s attach wait, for a first page that never reports it is up. */
export const FIRST_PAGE_TIMEOUT_MS = 5_000;
/** D-9: at most one `humanInput` per tab in this window. */
export const HUMAN_INPUT_THROTTLE_MS = 250;
/** Guest input this soon after an agent command is the agent's own, not a person's. */
const AGENT_ECHO_MS = 500;
const ERR_ABORTED = -3;

export interface DesktopGuest {
  readonly webContents: WebContents;
  readonly debugger: Debugger;
}

type CreateTab = Extract<DesktopBrowserCommand, { type: "createTab" }>;

/** What the host asks of the dashboard renderer (the webview host layer, WI-9). */
export interface DesktopRendererPort {
  readonly createTab: (command: CreateTab & { readonly partitionName: string }) => void;
  readonly closeTab: (tabId: string) => void;
  readonly pointer: (tabId: string, phase: "move" | "click", x: number, y: number) => void;
  /** The size the server asks for while no desktop window shows the guest; null fills the slot. */
  readonly viewerSize: (tabId: string, size: { readonly width: number; readonly height: number } | null) => void;
  /** Whether the guest needs its frames painted while the pane hides it. */
  readonly painting: (tabId: string, active: boolean) => void;
}

export interface DesktopBrowserHostDeps {
  readonly renderer: DesktopRendererPort;
  /** Mints and configures the tab's partition (browser-sessions.ts); returns its name. */
  readonly preparePartition: (partition: DesktopBrowserPartition, options: Pick<CreateTab["partition"], "proxy" | "blockedUrls">) => string;
  /** The relay's `Browser.grantPermissions` / `resetPermissions` for the tab's partition. */
  readonly permissions: (partitionName: string, action: "grant" | "reset", params: Record<string, unknown>) => void;
  readonly cookies: GuestCookies;
  readonly now?: () => number;
  /** D-15: whether Touch ID passkeys are configured for native tabs (sent in `hello`). */
  readonly touchIdPasskeys?: () => boolean;
}

export interface DesktopBrowserHost {
  /** A new server child: send `hello`, the host layer state and every announced tab. */
  readonly connect: (write: (event: DesktopBrowserEvent) => void) => void;
  readonly disconnect: () => void;
  /** Sends one event to the connected server; dropped while no server is connected. */
  readonly emit: (event: DesktopBrowserEvent) => void;
  /** The server child exited (D-4): every native guest closes. */
  readonly closeAll: (reason: DesktopBrowserDetachReason) => void;
  readonly handleCommandLine: (line: string) => void;
  readonly attach: (tabId: string, guest: DesktopGuest) => void;
  readonly detach: (tabId: string, reason: DesktopBrowserDetachReason) => void;
  readonly setShown: (tabId: string, shown: boolean | undefined) => void;
  /** Whether the client draws the guest at full detail while it is captured. */
  readonly setCaptureDrawn: (tabId: string, drawn: boolean | undefined) => void;
  readonly setHostReady: (ready: boolean) => void;
  readonly loadFailed: (tabId: string, url: string, code: number, description: string) => void;
  /** D-10: asks the server about a guest's permission request; false for an unknown guest. */
  readonly askPermission: (requester: WebContents, origin: string, permission: string) => Promise<boolean>;
  /** Whether a download the guest started came from a person rather than the agent. */
  readonly humanStartedDownload: (source: WebContents) => boolean;
  /** Whether what the page does now follows the agent's input, not a viewer's. */
  readonly agentLedPage: (source: WebContents) => boolean;
  readonly tabIdOf: (source: WebContents) => string | undefined;
  /** D-11: places a download in Playwright's folder under its guid; false when Playwright set none. */
  readonly placeForPlaywright: (source: WebContents, item: DownloadItem) => boolean;
  /** The downloads folder the server named in the tab's createTab. */
  readonly downloadsDirOf: (tabId: string) => string | undefined;
  /** The attached guest of a tab (spelling, PiP). */
  readonly guestOf: (tabId: string) => WebContents | undefined;
}

interface AttachedTab {
  readonly tabId: string;
  readonly guest: DesktopGuest;
  readonly partitionName: string | null;
  relay: CdpRelayConnection | null;
  screenshotTurn: object | null;
  readonly waitingScreenshots: Array<{ readonly start: () => void; readonly live: () => boolean; held: boolean }>;
  downloadDirectory: string | null;
  /** The guid of the download Chromium just announced (`Page.downloadWillBegin`). */
  pendingDownloadGuid: string | null;
  agentInputAt: number;
  agentLedAt: number;
  focusEmulated: boolean;
  focusChange: Promise<void> | null;
  viewerSize: { readonly width: number; readonly height: number } | null;
  focusUses: number;
  readonly focusPending: Map<object, string | undefined>;
  readonly capturing: Set<object>;
  readonly frameWaits: Set<() => boolean>;
  readonly frameSessions: Map<string, string>;
  readonly frameDetachListeners: Map<string, Set<() => void>>;
  nudging: ReturnType<typeof setTimeout> | null;
  frameStalled: boolean;
  painting: boolean;
  agentUsed: boolean;
  focusReleasing: boolean;
  readonly screencasts: Map<string | undefined, { started: boolean; pending: number }>;
  humanInputAt: number;
  readonly cleanup: Array<() => void>;
  /** Stops waiting for the first page; set until the tab is announced. */
  stopWaiting: (() => void) | null;
}

const trackFrameSession = (tab: AttachedTab, method: string, params: unknown) => {
  if (method === "Target.attachedToTarget") {
    const { sessionId, targetInfo } = params as {
      readonly sessionId?: string;
      readonly targetInfo?: { readonly targetId?: string; readonly type?: string };
    };
    if (targetInfo?.type === "iframe" && targetInfo.targetId && sessionId) {
      tab.frameSessions.set(targetInfo.targetId, sessionId);
    }
  } else if (method === "Target.detachedFromTarget") {
    const { sessionId } = params as { readonly sessionId?: string };
    for (const [frameId, frameSession] of tab.frameSessions) {
      if (frameSession === sessionId) tab.frameSessions.delete(frameId);
    }
    if (sessionId === undefined) return;
    const listeners = tab.frameDetachListeners.get(sessionId);
    tab.frameDetachListeners.delete(sessionId);
    for (const listener of listeners ?? []) listener();
  }
};

const watchFrameDetach =
  (tab: AttachedTab): FrameDetachWatch =>
  (sessionId, listener) => {
    if (![...tab.frameSessions.values()].includes(sessionId)) {
      listener();
      return () => {};
    }
    const listeners = tab.frameDetachListeners.get(sessionId) ?? new Set();
    tab.frameDetachListeners.set(sessionId, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && tab.frameDetachListeners.get(sessionId) === listeners) {
        tab.frameDetachListeners.delete(sessionId);
      }
    };
  };

export function createDesktopBrowserHost(deps: DesktopBrowserHostDeps): DesktopBrowserHost {
  const now = deps.now ?? (() => performance.now());
  let write: ((event: DesktopBrowserEvent) => void) | null = null;
  const emit = (event: DesktopBrowserEvent) => write?.(event);
  const tabs = new Map<string, AttachedTab>();
  /** createTab commands by tab, kept so a reattach finds the partition. */
  const created = new Map<string, { readonly partitionName: string; readonly partition: DesktopBrowserPartition; readonly downloadsDir: string }>();
  /** D-12: each tab's zoom factor and mute, applied when its guest attaches and kept current. */
  const display = new Map<string, { zoomFactor: number; audioMuted: boolean }>();
  const applyDisplay = (tab: AttachedTab) => {
    const wanted = display.get(tab.tabId);
    if (!wanted || tab.guest.webContents.isDestroyed()) return;
    tab.guest.webContents.setZoomFactor(wanted.zoomFactor);
    tab.guest.webContents.setAudioMuted(wanted.audioMuted);
  };
  const agentTurns = new Set<string>();
  // Kept apart from attachment: the renderer can show a webview before its debugger attaches.
  const shownTabs = new Map<string, boolean>();
  const drawnTabs = new Set<string>();
  const drawWaiters = new Map<string, Set<() => void>>();
  const controlLocks = new Map<string, boolean>();
  const permissionAnswers = new Map<string, (allow: boolean) => void>();
  let permissionSequence = 0;
  let hostReady = false;
  /** By guest rather than attachment, since reopening DevTools reattaches the same guest. */
  const nativeCaptures = new WeakMap<WebContents, number>();

  const current = (tab: AttachedTab) => tabs.get(tab.tabId) === tab;

  const nextScreenshot = (tab: AttachedTab) => {
    tab.screenshotTurn = null;
    tab.waitingScreenshots.shift()?.start();
    releaseFocusWhenIdle(tab);
    syncPainting(tab);
  };

  /**
   * Chromium below 157 crashes the whole app when a guest's renderer exits with a
   * screenshot copy in flight (crbug.com/567321049). Overlapping screenshots make that
   * far likelier, so each guest gets one at a time. One whose relay or session has
   * since gone is dropped unsent.
   */
  const takeScreenshot = (
    tab: AttachedTab,
    relay: CdpRelayConnection,
    ownerLive: () => boolean,
    capture: (current: () => boolean, held: boolean) => Promise<unknown>,
  ) =>
    new Promise<unknown>((resolve, reject) => {
      const live = () => tab.relay === relay && ownerLive();
      const waiting = {
        start: () => {
          if (!live()) {
            reject(new Error("The connection that asked for this screenshot closed."));
            nextScreenshot(tab);
            return;
          }
          const turn = {};
          tab.screenshotTurn = turn;
          capture(() => tab.screenshotTurn === turn && live(), waiting.held)
            .finally(() => {
              if (tab.screenshotTurn === turn) nextScreenshot(tab);
            })
            .then(resolve, reject);
        },
        live,
        held: true,
      };
      if (tab.screenshotTurn === null) waiting.start();
      else {
        // The one ahead may be abandoned mid-capture; it needs frames to finish and free its turn.
        tab.waitingScreenshots.push(waiting);
        setFocusEmulation(tab, true);
        syncPainting(tab);
      }
    });

  /**
   * Chromium counts a focus-emulated guest as captured, so a guest the pane hides would
   * never throttle. Without it a hidden guest paints no frames and focus() fires no focus
   * events, so the guest is emulated focused while the server drives or streams it.
   */
  const setFocusEmulation = (tab: AttachedTab, enabled: boolean) => {
    if (tab.focusEmulated === enabled) return;
    tab.focusEmulated = enabled;
    const change: Promise<void> = tab.guest.debugger
      .sendCommand("Emulation.setFocusEmulationEnabled", { enabled })
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (tab.focusChange === change) tab.focusChange = null;
      });
    tab.focusChange = change;
  };

  // Emulating the size through the debugger lays the page out but leaves the guest's surface at
  // the webview's own box. The renderer has to resize that box.
  const setViewerSize = (tab: AttachedTab, size: { readonly width: number; readonly height: number } | null) => {
    if (size?.width === tab.viewerSize?.width && size?.height === tab.viewerSize?.height) return;
    tab.viewerSize = size;
    deps.renderer.viewerSize(tab.tabId, size);
  };

  const waitingHolds = (tab: AttachedTab) => tab.waitingScreenshots.some((waiting) => waiting.held && waiting.live());

  const releaseFocusWhenIdle = (tab: AttachedTab) => {
    if (tab.focusReleasing) return;
    tab.focusReleasing = true;
    let uses = tab.focusUses;
    const check = () => {
      if (uses !== tab.focusUses) {
        uses = tab.focusUses;
        setTimeout(check, FOCUS_IDLE_MS);
        return;
      }
      tab.focusReleasing = false;
      // The last pending command to settle starts another idle wait.
      if (tab.focusPending.size > 0 || tab.screencasts.size > 0 || waitingHolds(tab)) return;
      // The agent pauses to think between steps; its tab stays focused until the turn ends.
      if (tab.agentUsed && agentTurns.size > 0) return;
      tab.agentUsed = false;
      if (current(tab)) setFocusEmulation(tab, false);
    };
    setTimeout(check, FOCUS_IDLE_MS);
  };

  /**
   * Electron composites no offscreen guest, so a screenshot, screencast or stalled command
   * waits for a frame that never comes. The renderer paints the guest while one is pending.
   */
  const syncPainting = (tab: AttachedTab) => {
    const active =
      current(tab) &&
      (tab.screencasts.size > 0 || tab.capturing.size > 0 || tab.frameStalled || tab.waitingScreenshots.some((waiting) => waiting.live()));
    if (tab.painting === active) return;
    tab.painting = active;
    deps.renderer.painting(tab.tabId, active);
  };

  const endNudging = (tab: AttachedTab) => {
    if (tab.nudging !== null) clearTimeout(tab.nudging);
    tab.nudging = null;
    if (!tab.frameStalled) return;
    tab.frameStalled = false;
    syncPainting(tab);
  };

  /**
   * A hidden, minimized or covered window stops drawing its guest, so a wait on its next
   * frame never ends. Electron's own capture still draws one: prod at 250 ms, doubling to 2 s.
   */
  const nudgePaint = (tab: AttachedTab, delayMs: number) => {
    tab.nudging = setTimeout(() => {
      const { webContents } = tab.guest;
      for (const waits of tab.frameWaits) if (!waits()) tab.frameWaits.delete(waits);
      if (tab.frameWaits.size === 0 || !current(tab) || webContents.isDestroyed()) {
        endNudging(tab);
        return;
      }
      if (!tab.frameStalled) {
        tab.frameStalled = true;
        syncPainting(tab);
      }
      const inFlight = nativeCaptures.get(webContents) ?? 0;
      if (inFlight < PAINT_NUDGE_IN_FLIGHT) {
        nativeCaptures.set(webContents, inFlight + 1);
        const settled = () => {
          nativeCaptures.set(webContents, (nativeCaptures.get(webContents) ?? 1) - 1);
        };
        webContents.capturePage().then(settled, settled);
      }
      nudgePaint(tab, Math.min(delayMs * 2, PAINT_NUDGE_LONGEST_MS));
    }, delayMs);
  };

  /** Prods the guest while `work` is pending and `waits` holds; one loop serves all of a tab's waits. */
  const nudgedUntilSettled = <A>(tab: AttachedTab, waits: () => boolean, work: () => Promise<A>) => {
    tab.frameWaits.add(waits);
    if (tab.nudging === null) nudgePaint(tab, PAINT_NUDGE_FIRST_MS);
    return work().finally(() => {
      tab.frameWaits.delete(waits);
      if (tab.frameWaits.size > 0 || tab.nudging === null) return;
      endNudging(tab);
    });
  };

  /** A command may wait on the page's next frame, so the guest stays focused until it settles. */
  const holdFocus = <A>(tab: AttachedTab, owner: string | undefined, work: () => Promise<A>) => {
    const pending = {};
    tab.focusPending.set(pending, owner);
    tab.focusUses += 1;
    setFocusEmulation(tab, true);
    releaseFocusWhenIdle(tab);
    return nudgedUntilSettled(tab, () => tab.focusPending.has(pending), work).finally(() => {
      if (!tab.focusPending.delete(pending)) return;
      tab.focusUses += 1;
      releaseFocusWhenIdle(tab);
    });
  };

  /** A scaled guest rasters at its on-screen size until the client draws it at full detail. */
  const whenDrawn = (tab: AttachedTab) =>
    new Promise<void>((resolve) => {
      const waiters = drawWaiters.get(tab.tabId) ?? new Set();
      drawWaiters.set(tab.tabId, waiters);
      const done = () => {
        waiters.delete(done);
        if (waiters.size === 0 && drawWaiters.get(tab.tabId) === waiters) drawWaiters.delete(tab.tabId);
        resolve();
      };
      waiters.add(done);
      setTimeout(done, CAPTURE_DRAW_WAIT_MS);
    });

  /** Chromium answers a capture only once the guest paints a frame. */
  const paintUntilAnswered = <A>(tab: AttachedTab, send: () => Promise<A>) => {
    const sent = {};
    tab.capturing.add(sent);
    syncPainting(tab);
    const sendNudged = () => nudgedUntilSettled(tab, () => tab.capturing.has(sent), send);
    return (drawnTabs.has(tab.tabId) ? sendNudged() : whenDrawn(tab).then(sendNudged)).finally(() => {
      tab.capturing.delete(sent);
      syncPainting(tab);
    });
  };

  const dropFocusHolds = (tab: AttachedTab) => {
    tab.focusPending.clear();
    releaseFocusWhenIdle(tab);
    syncPainting(tab);
  };

  const dropRelay = (tab: AttachedTab) => {
    tab.relay = null;
    tab.screencasts.clear();
    tab.agentUsed = false;
    setViewerSize(tab, null);
    dropFocusHolds(tab);
  };

  /** An owner that leaves without stopping would otherwise keep the screencast running unseen. */
  const leaveScreencast = (tab: AttachedTab, owner: string | undefined) => {
    if (!tab.screencasts.delete(owner) || tab.screencasts.size > 0) return;
    void tab.guest.debugger.sendCommand("Page.stopScreencast").catch(() => {});
  };

  const dropSessionHolds = (tab: AttachedTab, owner: string) => {
    leaveScreencast(tab, owner);
    for (const [pending, holder] of tab.focusPending) {
      if (holder === owner) tab.focusPending.delete(pending);
    }
    releaseFocusWhenIdle(tab);
    syncPainting(tab);
  };

  const endAgentTurn = (agentId: string) => {
    agentTurns.delete(agentId);
    if (agentTurns.size > 0) return;
    for (const tab of tabs.values()) {
      tab.agentUsed = false;
      for (const waiting of tab.waitingScreenshots) waiting.held = false;
      dropFocusHolds(tab);
    }
  };

  const relayFor = (tab: AttachedTab) => {
    if (tab.relay) return tab.relay;
    const { webContents, debugger: debuggee } = tab.guest;
    const routeHidden = routeMouseToFrame(debuggee, tab.frameSessions, watchFrameDetach(tab));
    const routeKeys = routeKeysToFrame(debuggee, tab.frameSessions, watchFrameDetach(tab));
    // A guest the window shows routes its own input.
    const routeMouse: PointerRoute = (params) => (isShown(tab.tabId) ? Promise.resolve(null) : routeHidden(params));
    const send = (method: string, params: Record<string, unknown>, sessionId?: string, received?: () => void) =>
      method === "Page.getFrameTree" && received !== undefined
        ? debuggee.sendCommand(method, params, sessionId).then((result: unknown) => {
            received();
            return result;
          })
        : sendPageCommand(webContents, debuggee, method, params, sessionId, routeMouse, undefined, routeKeys);
    const detachedOwners = new Set<string>();
    /** Viewers and recordings stream; the agent's own sessions never do. */
    const streamingOwners = new Set<string>();
    const relay: CdpRelayConnection = createCdpRelayConnection(
      {
        send: (method, params, sessionId, owner, received) => {
          const stream =
            sessionId === undefined && method === "Page.startScreencast"
              ? (tab.screencasts.get(owner) ?? { started: false, pending: 0 })
              : undefined;
          if (stream) {
            stream.pending += 1;
            tab.screencasts.set(owner, stream);
            if (owner !== undefined) streamingOwners.add(owner);
            syncPainting(tab);
          } else if (sessionId === undefined && method === "Page.stopScreencast") {
            tab.screencasts.delete(owner);
            syncPainting(tab);
            if (tab.screencasts.size > 0) return Promise.resolve({});
          }
          // A person's input through a viewer, or Playwright's own housekeeping, is not the agent's.
          if (AGENT_INPUT_METHOD.test(method)) {
            if (owner === undefined || !streamingOwners.has(owner)) {
              tab.agentUsed = true;
              tab.agentLedAt = now();
            } else if (method.startsWith("Input.") && !POINTER_TRAVEL.has(params["type"])) {
              tab.agentLedAt = Number.NEGATIVE_INFINITY;
            }
          }
          // Waits for focus emulation; insertText and other non-CDP input would not queue behind it.
          const forward = (currentTurn?: () => boolean) => {
            const change = tab.focusChange;
            const stale = () => tab.relay !== relay || (currentTurn !== undefined && !currentTurn());
            const sendUnlessStale = () =>
              stale() ? Promise.reject(new Error("The page this screenshot was for has moved on.")) : send(method, params, sessionId, received);
            const run = () => (currentTurn === undefined || stale() ? sendUnlessStale() : paintUntilAnswered(tab, sendUnlessStale));
            return change === null ? run() : change.then(run);
          };
          return method === "Page.captureScreenshot"
            ? takeScreenshot(
                tab,
                relay,
                () => owner === undefined || !detachedOwners.has(owner),
                (currentTurn, held) => (held ? holdFocus(tab, owner, () => forward(currentTurn)) : forward(currentTurn)),
              )
            : method === "Page.startScreencast"
              ? holdFocus(tab, owner, forward).then(
                  (result) => {
                    if (stream) {
                      stream.pending -= 1;
                      stream.started = true;
                      // A detach's stop can overtake a start still waiting on focus; nobody owns it now.
                      if (tab.screencasts.get(owner) !== stream && tab.screencasts.size === 0) {
                        void debuggee.sendCommand("Page.stopScreencast").catch(() => {});
                      }
                    }
                    return result;
                  },
                  (cause: unknown) => {
                    if (stream) stream.pending -= 1;
                    if (stream && !stream.started && stream.pending === 0 && tab.relay === relay && tab.screencasts.get(owner) === stream) {
                      leaveScreencast(tab, owner);
                    }
                    releaseFocusWhenIdle(tab);
                    syncPainting(tab);
                    throw cause;
                  },
                )
              : holdFocus(tab, owner, forward);
        },
        sessionDetached: (owner) => {
          detachedOwners.add(owner);
          dropSessionHolds(tab, owner);
        },
        receivesScreencast: (owner) => tab.screencasts.has(owner),
        ackScreencastFrame: (frameId) => void debuggee.sendCommand("Page.screencastFrameAck", { sessionId: frameId }).catch(() => {}),
        targetId: () =>
          debuggee.sendCommand("Target.getTargetInfo").then((result: { targetInfo: { targetId: string } }) => result.targetInfo.targetId),
        url: () => webContents.getURL(),
        title: () => webContents.getTitle(),
        userAgent: () => webContents.getUserAgent(),
        setDownloadDirectory: (directory) => {
          tab.downloadDirectory = directory;
        },
        permissions: (action, params) => {
          if (tab.partitionName !== null) deps.permissions(tab.partitionName, action, params);
        },
      },
      (message) => {
        if (tab.relay === relay && current(tab)) emit({ type: "cdp", tabId: tab.tabId, message });
      },
      // Announcing the tab again would reconnect Playwright, and the page could replay the same
      // oversized event, so the tab stays detached.
      () => {
        if (tab.relay !== relay || !current(tab)) return;
        void debuggee.sendCommand("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
        if (tab.screencasts.size > 0) void debuggee.sendCommand("Page.stopScreencast").catch(() => {});
        setFocusEmulation(tab, false);
        detach(tab.tabId, "oversize");
      },
    );
    tab.relay = relay;
    return relay;
  };

  const isShown = (tabId: string) => shownTabs.get(tabId) === true;

  const detach = (tabId: string, reason: DesktopBrowserDetachReason) => {
    const tab = tabs.get(tabId);
    if (!tab) return;
    tabs.delete(tabId);
    const announced = tab.stopWaiting === null;
    tab.stopWaiting?.();
    tab.relay = null;
    for (const stop of tab.cleanup.splice(0)) stop();
    const listeners = [...tab.frameDetachListeners.values()].flatMap((set) => [...set]);
    tab.frameDetachListeners.clear();
    tab.frameSessions.clear();
    for (const listener of listeners) listener();
    endNudging(tab);
    syncPainting(tab);
    setViewerSize(tab, null);
    if (announced) emit({ type: "detached", tabId, reason });
  };

  const noteHumanInput = (tab: AttachedTab, event: Pick<ElectronEvent, "preventDefault">) => {
    // Input the agent just sent comes back through these events too; it is not a person's.
    if (now() - tab.agentInputAt < AGENT_ECHO_MS) return;
    if (controlLocks.get(tab.tabId) === true) {
      event.preventDefault();
      return;
    }
    if (now() - tab.humanInputAt < HUMAN_INPUT_THROTTLE_MS) return;
    tab.humanInputAt = now();
    emit({ type: "humanInput", tabId: tab.tabId });
  };

  const attach = (tabId: string, guest: DesktopGuest) => {
    if (tabs.get(tabId)?.guest.webContents === guest.webContents) return;
    detach(tabId, "closed");
    const tab: AttachedTab = {
      tabId,
      guest,
      partitionName: created.get(tabId)?.partitionName ?? null,
      relay: null,
      screenshotTurn: null,
      waitingScreenshots: [],
      downloadDirectory: null,
      pendingDownloadGuid: null,
      agentInputAt: Number.NEGATIVE_INFINITY,
      agentLedAt: Number.NEGATIVE_INFINITY,
      focusEmulated: false,
      focusChange: null,
      viewerSize: null,
      focusUses: 0,
      focusPending: new Map(),
      capturing: new Set(),
      frameWaits: new Set(),
      frameSessions: new Map(),
      frameDetachListeners: new Map(),
      nudging: null,
      frameStalled: false,
      painting: false,
      agentUsed: false,
      focusReleasing: false,
      screencasts: new Map(),
      humanInputAt: Number.NEGATIVE_INFINITY,
      cleanup: [],
      stopWaiting: null,
    };
    tabs.set(tabId, tab);
    const { webContents } = guest;
    const listen = (name: string, listener: (...args: never[]) => void) => {
      (webContents.on as (name: string, listener: (...args: never[]) => void) => void)(name, listener);
      tab.cleanup.push(() => (webContents.off as (name: string, listener: (...args: never[]) => void) => void)(name, listener));
    };
    const onMessage = (_event: unknown, method: string, params: unknown, sessionId: string) => {
      if (method === "Page.downloadWillBegin") {
        const guid = (params as { guid?: unknown } | undefined)?.guid;
        tab.pendingDownloadGuid = typeof guid === "string" ? guid : null;
      }
      trackFrameSession(tab, method, params);
      tab.relay?.event(method, params, sessionId);
    };
    guest.debugger.on("message", onMessage);
    tab.cleanup.push(() => guest.debugger.off("message", onMessage));
    // A screenshot pending when the page loads a new document can stay unanswered.
    listen("did-navigate", () => {
      tab.capturing.clear();
      dropFocusHolds(tab);
      if (tab.screenshotTurn !== null) nextScreenshot(tab);
    });
    listen("before-input-event", (event: ElectronEvent) => noteHumanInput(tab, event));
    listen("before-mouse-event", (event: ElectronEvent, mouse: { type?: string }) => {
      if (mouse.type === "mouseMove" || mouse.type === "mouseEnter" || mouse.type === "mouseLeave") return;
      noteHumanInput(tab, event);
    });
    listen("render-process-gone", () => detach(tabId, "crashed"));
    // D-12: a zoom of the dashboard window overwrites the tab's; a navigation brings the tab's own back.
    listen("did-navigate", () => applyDisplay(tab));
    listen("audio-state-changed", (event: { audible?: boolean }) => {
      if (typeof event.audible === "boolean") emit({ type: "audible", tabId, audible: event.audible });
    });
    applyDisplay(tab);
    listen("destroyed", () => detach(tabId, "closed"));
    listen("devtools-opened", () => detach(tabId, "devtools"));
    // D-11: popups, new tabs and the schemes a guest may not open.
    installGuestWindows(webContents, {
      tabId,
      openTab: (url, background) => emit({ type: "openTab", openerTabId: tabId, url: url.slice(0, 2048), background }),
      agentLedPage: () => now() - tab.agentLedAt <= AGENT_INPUT_WINDOW_MS,
    });

    const announce = () => {
      emit({ type: "attached", tabId });
      const shown = shownTabs.get(tabId);
      if (shown !== undefined) emit({ type: "shown", tabId, shown });
    };
    if (!webContents.isLoadingMainFrame()) {
      announce();
      return;
    }
    // Electron does not pause a guest for the debugger, so Playwright connecting during its first
    // commit builds its utility world in the discarded document and every wait on it hangs.
    const onFailLoad = (_event: unknown, code: number, _description: string, _url: string, isMainFrame: boolean) => {
      if (isMainFrame && code !== ERR_ABORTED) ready();
    };
    const ready = () => {
      if (tab.stopWaiting === null) return;
      if (webContents.isDestroyed()) {
        detach(tabId, "closed");
        return;
      }
      tab.stopWaiting();
      announce();
    };
    const timeout = setTimeout(ready, FIRST_PAGE_TIMEOUT_MS);
    tab.stopWaiting = () => {
      tab.stopWaiting = null;
      webContents.off("dom-ready", ready);
      webContents.off("did-stop-loading", ready);
      webContents.off("did-fail-load", onFailLoad);
      clearTimeout(timeout);
    };
    webContents.on("dom-ready", ready);
    webContents.on("did-stop-loading", ready);
    webContents.on("did-fail-load", onFailLoad);
  };

  const announceAll = () => {
    // A new server: the old one's turns ended without telling us.
    agentTurns.clear();
    for (const tab of tabs.values()) {
      dropRelay(tab);
      if (tab.stopWaiting !== null) continue;
      emit({ type: "attached", tabId: tab.tabId });
      const shown = shownTabs.get(tab.tabId);
      if (shown !== undefined) emit({ type: "shown", tabId: tab.tabId, shown });
    }
  };

  const handle = (command: DesktopBrowserCommand) => {
    switch (command.type) {
      case "createTab": {
        const partitionName = deps.preparePartition(
          { profileId: command.partition.profileId, environmentId: command.partition.environmentId, incognito: command.partition.incognito },
          { proxy: command.partition.proxy, ...(command.partition.blockedUrls ? { blockedUrls: command.partition.blockedUrls } : {}) },
        );
        if (!display.has(command.tabId)) display.set(command.tabId, { zoomFactor: command.zoomFactor, audioMuted: command.audioMuted });
        created.set(command.tabId, {
          downloadsDir: command.downloadsDir,
          partitionName,
          partition: { profileId: command.partition.profileId, environmentId: command.partition.environmentId, incognito: command.partition.incognito },
        });
        deps.cookies.watch(created.get(command.tabId)!.partition);
        // Re-announced every second until attached; the renderer ignores a tab it already has.
        deps.renderer.createTab({ ...command, partitionName });
        return;
      }
      case "closeTab":
        created.delete(command.tabId);
        display.delete(command.tabId);
        controlLocks.delete(command.tabId);
        deps.renderer.closeTab(command.tabId);
        return;
      case "turn":
        if (command.active) agentTurns.add(command.agentId);
        else endAgentTurn(command.agentId);
        return;
      case "permissionDecision": {
        const answer = permissionAnswers.get(command.requestId);
        permissionAnswers.delete(command.requestId);
        answer?.(command.allow);
        return;
      }
      case "controlLock":
        controlLocks.set(command.tabId, command.agentHolds);
        return;
      // Kept for a guest not attached yet, and applied now to one that is.
      case "zoom":
      case "audio": {
        const current = display.get(command.tabId) ?? { zoomFactor: 1, audioMuted: false };
        display.set(command.tabId, command.type === "zoom" ? { ...current, zoomFactor: command.factor } : { ...current, audioMuted: command.muted });
        const attachedTab = tabs.get(command.tabId);
        if (attachedTab) applyDisplay(attachedTab);
        return;
      }
      case "listCookies":
        void deps.cookies.list(command.partition).then(
          (cookies) => emit({ type: "cookieList", requestId: command.requestId, cookies }),
          // A failed read is not an empty jar: the cookie mirror would sign the person out of both engines.
          (error: unknown) => emit({ type: "cookieList", requestId: command.requestId, cookies: [], error: error instanceof Error ? error.message : String(error) }),
        );
        return;
      case "replaceCookies":
        void deps.cookies.replace(command.partition, command.cookies).catch(() => undefined);
        return;
      case "applyCookies":
        void deps.cookies.apply(command.partition, command.set, command.removed).catch(() => undefined);
        return;
      default:
        break;
    }
    const tab = tabs.get(command.tabId);
    if (!tab) return;
    switch (command.type) {
      case "pointer":
        deps.renderer.pointer(command.tabId, command.phase, command.x, command.y);
        return;
      case "release":
        dropRelay(tab);
        return;
      case "viewerSize":
        setViewerSize(tab, command.size);
        return;
      case "cdp":
        if (AGENT_INPUT_COMMAND.test(command.message)) tab.agentInputAt = now();
        relayFor(tab).receive(command.message);
        return;
      default:
        return;
    }
  };

  return {
    connect: (next) => {
      write = next;
      emit({ type: "hello", version: 1, ...(deps.touchIdPasskeys?.() ? { touchIdPasskeys: true } : {}) });
      emit({ type: "hostReady", ready: hostReady });
      announceAll();
    },
    emit,
    disconnect: () => {
      write = null;
      for (const answer of permissionAnswers.values()) answer(false);
      permissionAnswers.clear();
    },
    closeAll: (reason) => {
      for (const tabId of [...tabs.keys()]) detach(tabId, reason);
      for (const tabId of [...created.keys()]) deps.renderer.closeTab(tabId);
      created.clear();
      controlLocks.clear();
    },
    handleCommandLine: (line) => {
      const command = decodeDesktopBrowserCommandLine(line);
      if (command !== null) handle(command);
    },
    attach,
    detach,
    setShown: (tabId, shown) => {
      if (shown === undefined) {
        shownTabs.delete(tabId);
        return;
      }
      if (shownTabs.get(tabId) === shown) return;
      shownTabs.set(tabId, shown);
      if (tabs.get(tabId)?.stopWaiting === null) emit({ type: "shown", tabId, shown });
    },
    setCaptureDrawn: (tabId, drawn) => {
      if (!drawn) {
        drawnTabs.delete(tabId);
        return;
      }
      drawnTabs.add(tabId);
      for (const done of drawWaiters.get(tabId) ?? []) done();
      drawWaiters.delete(tabId);
    },
    setHostReady: (ready) => {
      if (hostReady === ready) return;
      hostReady = ready;
      emit({ type: "hostReady", ready });
    },
    loadFailed: (tabId, url, code, description) => {
      if (tabs.has(tabId)) emit(desktopLoadFailedEvent(tabId, url, code, description));
    },
    askPermission: (requester, origin, permission) => {
      const tab = [...tabs.values()].find((candidate) => candidate.guest.webContents === requester);
      if (!tab || write === null) return Promise.resolve(false);
      const requestId = `permission-${++permissionSequence}`;
      return new Promise<boolean>((resolve) => {
        permissionAnswers.set(requestId, resolve);
        emit({ type: "permissionRequest", tabId: tab.tabId, requestId, origin, permission });
      });
    },
    humanStartedDownload: (source) => {
      const tab = [...tabs.values()].find((candidate) => candidate.guest.webContents === source);
      return tab !== undefined && now() - tab.agentInputAt > AGENT_INPUT_WINDOW_MS;
    },
    agentLedPage: (source) => {
      const tab = [...tabs.values()].find((candidate) => candidate.guest.webContents === source);
      return tab !== undefined && now() - tab.agentLedAt <= AGENT_INPUT_WINDOW_MS;
    },
    tabIdOf: (source) => [...tabs.values()].find((candidate) => candidate.guest.webContents === source)?.tabId,
    placeForPlaywright: (source, item) => {
      const tab = [...tabs.values()].find((candidate) => candidate.guest.webContents === source && candidate.downloadDirectory);
      const guid = tab?.pendingDownloadGuid;
      if (!tab?.downloadDirectory || !guid) return false;
      item.setSavePath(Path.join(tab.downloadDirectory, guid));
      tab.pendingDownloadGuid = null;
      return true;
    },
    downloadsDirOf: (tabId) => created.get(tabId)?.downloadsDir,
    guestOf: (tabId) => tabs.get(tabId)?.guest.webContents,
  };
}
