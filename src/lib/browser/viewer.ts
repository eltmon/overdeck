// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowser.ts @ c60c07ab2a1
/**
 * One `/ws/browser` viewer of a tab (PAN-6038, FR-1, FR-2, ORCA-40, PRD §6.4): its own CDP
 * session, a JPEG `Page.startScreencast` whose Chromium acks are spaced at least 33 ms apart,
 * lower quality while the viewer scrolls, a still frame on attach and after a burst that may
 * have dropped frames, and a bounded output queue that keeps the latest state when the viewer
 * falls behind. Tab events reach the viewer as `tab`, `gone` and `popup` outputs.
 *
 * Ported from t3code's `ServerBrowser.attachViewer` (lines 3649–3922) without the desktop view,
 * recording (`capturing`, `captureLock`), `pointer`, `clipboard`, `download` and `probe`
 * branches. The first operating viewer of an unclaimed tab takes control on attach and a
 * leaving controller hands it back (tab-control.ts), and the sole remaining operating viewer
 * then gets it after a delay (PAN-6951); input goes to viewer-input.ts.
 * server-browser.ts keeps P1's viewer count around this and wires it into the service.
 *
 * PAN-6039 (P3): after the attach outputs the chrome features' `onAttach` hooks run
 * (tab-chrome.ts), a `chrome` tab event re-sends the tab's snapshot, and the owner's tabs follow
 * as `tabs` outputs (owner-tabs.ts).
 */
import { randomUUID } from 'node:crypto';

import type { BrowserStreamInput, BrowserTabEvent, BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect, PubSub, Queue, Schema } from 'effect';

import type { ServerTab, ViewerOutput, ViewerState } from './host-types.js';
import { watchOwnerTabs } from './owner-tabs.js';
import { attachTabChrome } from './tab-chrome.js';
import { autoTakeOnAttach, broadcastControl, disconnectViewer } from './tab-control.js';
import { handleViewerInput, releaseViewerInput, type ViewerInputDeps } from './viewer-input.js';

export const SCREENCAST_ACK_INTERVAL_MS = 33;
export const SCREENCAST_SETTLE_MS = 200;
export const SCREENCAST_MOTION_FRAMES = 4;
export const SCREENCAST_MOTION_WINDOW_MS = 300;
export const SCREENCAST_MOTION_QUALITY = 50;
export const VIEWER_STILL_TIMEOUT_MS = 2_000;
export const VIEWER_OUTPUT_LIMIT = 64;

export interface BrowserViewerInput {
  readonly tabId: string;
  readonly canOperate: boolean;
  readonly maxWidth: number;
  readonly maxHeight: number;
  /** JPEG quality 1..100. */
  readonly quality: number;
  /** PAN-6046 (D-8): a person's dashboard session; only these get password outputs. Default false. */
  readonly person?: boolean;
  /** PAN-6050 (WI-10): false sends every output but no frames, for a native desktop tab's pane. Default true. */
  readonly frames?: boolean;
}

export interface BrowserViewer {
  readonly output: Queue.Dequeue<ViewerOutput>;
  readonly input: (message: BrowserStreamInput) => Effect.Effect<void>;
}

export type ViewerDeps = ViewerInputDeps;

/** Outputs a stalled viewer must not miss: a full queue compacts its backlog for them. */
const COMPACTING: ReadonlySet<ViewerOutput['type']> = new Set([
  'gone',
  'reconnect',
  'control',
  'viewport',
  'tab',
  'fileChooser',
  'fileChooserClosed',
  'selectMenu',
  'selectMenuClosed',
  'externalApp',
  'externalAppClosed',
  'dashboardHandoff',
  'dashboardHandoffClosed',
  'popup',
  'unavailable',
  // PAN-6039 chrome outputs; a lost `linkHover` is replaced by the next one.
  'tabs',
  'shortcut',
  'contextMenu',
  'clipboard',
  'findResult',
  'downloads',
  'dropTicket',
  // PAN-6040: the latest Design Mode state always survives a full queue.
  'designState',
  // PAN-6052: the tab's recording and local document are latest-only state too.
  'recordingState',
  'documentPage',
  // PAN-6046: the save prompt, focused field and passkey request are latest-only; a fill answer is one-time.
  'passwordSavePrompt',
  'passwordField',
  'passwordFillResult',
  'passkeyRequest',
]);
/**
 * Without its latest size, control and tab the viewer cannot draw or map input at all; the
 * owner's tabs, downloads, hovered link, Design Mode state, recording state and document page
 * (PAN-6052) are also latest-only.
 */
const STATE: ReadonlyArray<ViewerOutput['type']> = [
  'control',
  'viewport',
  'tab',
  'tabs',
  'downloads',
  'linkHover',
  'designState',
  'recordingState',
  'documentPage',
  'passwordSavePrompt',
  'passwordField',
  'passkeyRequest',
];

/** The viewer's own CDP session could not be opened; the host reports it as an operation error. */
export class BrowserViewerSessionError extends Schema.TaggedErrorClass<BrowserViewerSessionError>()(
  'BrowserViewerSessionError',
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

const noop = () => undefined;

const sleepUntil = (deadline: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, Math.max(0, deadline - Date.now()));
  });

/**
 * The snapshot a tab event describes. The tab manager publishes an event before it commits the new
 * state, so a read right after the event can still return the previous snapshot; the event itself
 * is exact. Null for events that do not change the tab's snapshot.
 */
export const snapshotAfterEvent = (previous: BrowserTabSnapshot, event: BrowserTabEvent): BrowserTabSnapshot | null => {
  switch (event.type) {
    case 'navigated':
      return event.snapshot;
    case 'failed':
      return {
        ...previous,
        navStatus: { _tag: 'LoadFailed', url: event.url, title: event.title, code: event.code, description: event.description },
        updatedAt: event.createdAt,
      };
    case 'lifecycle':
      return { ...previous, lifecycle: event.lifecycle, updatedAt: event.createdAt };
    case 'agent':
      return event.snapshot;
    default:
      return null;
  }
};

/** The tab's page went away: its viewers close (`gone`) or reconnect to the replacement. */
export const notifyViewersPageGone = (tab: ServerTab, closedTab: boolean) => {
  for (const viewer of tab.viewerSet) viewer.push(closedTab ? { type: 'gone' } : { type: 'reconnect' });
};

export const createViewer = (tab: ServerTab, input: BrowserViewerInput, deps: ViewerDeps) =>
  Effect.gen(function* () {
    const output = yield* Queue.dropping<ViewerOutput>(VIEWER_OUTPUT_LIMIT);
    const session = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => tab.page.context().newCDPSession(tab.page),
        catch: (cause) =>
          new BrowserViewerSessionError({
            detail: `Could not stream the tab: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      }),
      (session) =>
        Effect.promise(() =>
          session
            .send('Page.stopScreencast')
            .catch(noop)
            .then(() => session.detach())
            .catch(noop),
        ),
    );
    const quality = Math.min(100, Math.max(1, Math.round(input.quality)));
    // Chromium may drop the final frame during a burst; send a still when it settles.
    let framesInFlight = 0;
    let nextAckAt = 0;
    const ackTurn = () => {
      const ackAt = Math.max(Date.now(), nextAckAt);
      nextAckAt = ackAt + SCREENCAST_ACK_INTERVAL_MS;
      return sleepUntil(ackAt);
    };
    let mayHaveDropped = false;
    let motion = false;
    const recentFrames: number[] = [];
    let screencastParams = Promise.resolve();
    let screencastScale = 1;
    const startScreencast = (scale: number) => {
      screencastScale = scale;
      screencastParams = screencastParams.then(async () => {
        await session.send('Page.stopScreencast').catch(noop);
        await session
          .send('Page.startScreencast', {
            format: 'jpeg',
            quality: screencastScale < 1 ? Math.min(quality, SCREENCAST_MOTION_QUALITY) : quality,
            maxWidth: Math.max(1, Math.round(input.maxWidth * screencastScale)),
            maxHeight: Math.max(1, Math.round(input.maxHeight * screencastScale)),
          })
          .catch(noop);
      });
      return screencastParams;
    };

    // The first `gone` or `reconnect` ends the viewer; nothing after it is worth sending.
    let ended = false;
    const viewer: ViewerState = {
      id: randomUUID(),
      canOperate: input.canOperate,
      person: input.person ?? false,
      framesOff: input.frames === false,
      session,
      scrolledAt: 0,
      activatedAt: 0,
      selectMenu: null,
      contextPoint: null,
      pressedKeys: new Map(),
      pressedButtons: new Map(),
      selectPress: null,
      push: (next) => {
        if (ended) {
          if (next.type === 'frame') Effect.runFork(next.ack);
          return;
        }
        if (next.type === 'gone' || next.type === 'reconnect') ended = true;
        // Dropped frames must still release Chromium.
        if (Queue.offerUnsafe(output, next)) return;
        if (next.type === 'frame') {
          Effect.runFork(next.ack);
          return;
        }
        if (!COMPACTING.has(next.type)) return;
        // Runs synchronously so an older compaction can never land after a newer one.
        const dropped = Effect.runSyncExit(Queue.clear(output));
        if (dropped._tag === 'Failure') return;
        const items = [...dropped.value, next];
        const state = STATE.flatMap((type) => items.findLast((item) => item.type === type) ?? []);
        // Everything else is one-time; if it no longer fits, the oldest goes first.
        const rest = items.filter((item) => item.type !== 'frame' && !STATE.includes(item.type));
        for (const item of [...rest.slice(state.length - VIEWER_OUTPUT_LIMIT), ...state]) Queue.offerUnsafe(output, item);
        for (const item of dropped.value) if (item.type === 'frame') Effect.runFork(item.ack);
      },
    };

    yield* Effect.acquireRelease(
      Effect.sync(() => void tab.viewerSet.add(viewer)),
      () => Effect.promise(() => disconnectViewer(tab, viewer, () => releaseViewerInput(viewer))),
    );

    // Subscribe before forking, so no event published while the viewer starts is missed.
    const manager = deps.internals.manager;
    const subscription = yield* manager.subscribeEvents;
    // The latest snapshot this viewer was sent; tab events apply to it (`snapshotAfterEvent`).
    let latest: BrowserTabSnapshot | null = null;
    const pushSnapshot = (snapshot: BrowserTabSnapshot) => {
      latest = snapshot;
      viewer.push({ type: 'tab', snapshot });
    };
    const onEvent = (event: BrowserTabEvent): Effect.Effect<void> => {
      if (event.type === 'opened') {
        if (event.snapshot.openerTabId === input.tabId) viewer.push({ type: 'popup', tabId: event.snapshot.tabId });
        return Effect.void;
      }
      if (event.tabId !== input.tabId) return Effect.void;
      if (event.type === 'closed') return Effect.sync(() => viewer.push({ type: 'gone' }));
      // PAN-6039: a chrome event carries no snapshot; read the committed one.
      if (event.type === 'chrome') {
        return manager.getCommitted(input.tabId).pipe(Effect.tap((snapshot) => Effect.sync(() => pushSnapshot(snapshot))), Effect.ignore);
      }
      if (event.type !== 'navigated' && latest === null) {
        // Before the first snapshot: read it (a `navigated` event carries its own).
        return manager.get(input.tabId).pipe(Effect.tap((snapshot) => Effect.sync(() => pushSnapshot(snapshot))), Effect.ignore);
      }
      const next = snapshotAfterEvent(latest!, event);
      return next ? Effect.sync(() => pushSnapshot(next)) : Effect.void;
    };
    yield* PubSub.take(subscription).pipe(Effect.flatMap(onEvent), Effect.forever, Effect.forkScoped);

    const snapshot = latest ?? (yield* manager.get(input.tabId));
    pushSnapshot(snapshot);
    viewer.push({ type: 'viewport', width: snapshot.viewport.width, height: snapshot.viewport.height });
    autoTakeOnAttach(tab, viewer);
    // PAN-6039 D-3: the owner's tabs for the strip, now and after the owner's tab events.
    yield* watchOwnerTabs(manager, input.tabId, (output) => viewer.push(output));
    // PAN-6039: the chrome features send their own attach outputs without delaying the stream.
    yield* Effect.forkScoped(Effect.promise(() => attachTabChrome(tab, viewer, deps.internals)));

    const pushStill = async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const still = await Promise.race([
          session.send('Page.captureScreenshot', { format: 'jpeg', quality }).catch(() => null),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), VIEWER_STILL_TIMEOUT_MS);
          }),
        ]);
        if (still?.data) viewer.push({ type: 'frame', data: Buffer.from(still.data, 'base64'), ack: Effect.void });
      } finally {
        clearTimeout(timer);
      }
    };
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (settleTimer !== null) clearTimeout(settleTimer);
      }),
    );
    let screencastStarted = false;
    session.on('Page.screencastFrame', (frame) => {
      screencastStarted = true;
      if (framesInFlight > 0) mayHaveDropped = true;
      framesInFlight += 1;
      const arrivedAt = Date.now();
      recentFrames.push(arrivedAt);
      while (recentFrames[0]! < arrivedAt - SCREENCAST_MOTION_WINDOW_MS) recentFrames.shift();
      if (
        !motion &&
        recentFrames.length >= SCREENCAST_MOTION_FRAMES &&
        arrivedAt - viewer.scrolledAt < SCREENCAST_MOTION_WINDOW_MS
      ) {
        motion = true;
        void startScreencast(0.5);
      } else if (motion && arrivedAt - viewer.scrolledAt > SCREENCAST_SETTLE_MS) {
        motion = false;
        recentFrames.length = 0;
        void startScreencast(1);
      }
      if (settleTimer !== null) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        settleTimer = null;
        if (!motion && !mayHaveDropped) return;
        mayHaveDropped = false;
        if (motion) {
          motion = false;
          recentFrames.length = 0;
          void startScreencast(1);
        }
        void pushStill();
      }, SCREENCAST_SETTLE_MS);
      viewer.push({
        type: 'frame',
        data: Buffer.from(frame.data, 'base64'),
        ack: Effect.promise(() =>
          ackTurn().then(() => {
            framesInFlight -= 1;
            return session.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).then(noop, noop);
          }),
        ),
      });
    });
    // PAN-6050: an outputs-only viewer (a native tab's own pane) starts no screencast and gets no stills.
    if (input.frames !== false) {
      yield* Effect.promise(() => startScreencast(1));
      // An idle page does not repaint for a new screencast, so the viewer starts from a still
      // unless a live frame beat it.
      if (!screencastStarted) yield* Effect.forkScoped(Effect.promise(pushStill));
    }

    return {
      output,
      input: (message: BrowserStreamInput) =>
        Effect.promise(async () => {
          try {
            await handleViewerInput(tab, viewer, message, deps);
          } catch {
            // Control moved or the tab closed while this ran: the viewer re-reads `control`.
            broadcastControl(tab);
          }
        }),
    } satisfies BrowserViewer;
  });
