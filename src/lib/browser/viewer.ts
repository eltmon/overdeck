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
 * leaving controller hands it back (tab-control.ts); input dispatch (WI-6) builds on the
 * `ViewerState` made here.
 * server-browser.ts keeps P1's viewer count around this and wires it into the service.
 */
import { randomUUID } from 'node:crypto';

import type { BrowserStreamInput, BrowserTabEvent } from '@overdeck/contracts';
import { Effect, PubSub, Queue, Schema } from 'effect';
import type { CDPSession } from 'playwright-core';

import type { ServerTab, ViewerHandle, ViewerOutput } from './host-types.js';
import { autoTakeOnAttach, broadcastControl, disconnectViewer, releaseControl, takeControl } from './tab-control.js';
import type { BrowserTabManager } from './tab-manager.js';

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
}

export interface BrowserViewer {
  readonly output: Queue.Dequeue<ViewerOutput>;
  readonly input: (message: BrowserStreamInput) => Effect.Effect<void>;
}

/** A viewer as the control and input modules see it. */
export interface ViewerState extends ViewerHandle {
  /** The viewer's own CDP session (input goes through it). */
  readonly session: CDPSession;
  /** When the viewer last scrolled; frames soon after it switch the screencast to motion quality. */
  scrolledAt: number;
}

export interface ViewerDeps {
  readonly manager: BrowserTabManager['Service'];
}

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
  'popup',
  'unavailable',
]);
/** Without its latest size, control and tab the viewer cannot draw or map input at all. */
const STATE: ReadonlyArray<ViewerOutput['type']> = ['control', 'viewport', 'tab'];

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
      session,
      scrolledAt: 0,
      selectMenu: null,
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
      () => Effect.promise(() => disconnectViewer(tab, viewer)),
    );

    // Subscribe before forking, so no event published while the viewer starts is missed.
    const subscription = yield* deps.manager.subscribeEvents;
    const pushTab = deps.manager.get(input.tabId).pipe(
      Effect.tap((snapshot) => Effect.sync(() => viewer.push({ type: 'tab', snapshot }))),
      Effect.ignore,
    );
    const onEvent = (event: BrowserTabEvent): Effect.Effect<void> => {
      if (event.type === 'opened') {
        if (event.snapshot.openerTabId === input.tabId) viewer.push({ type: 'popup', tabId: event.snapshot.tabId });
        return Effect.void;
      }
      if (event.tabId !== input.tabId) return Effect.void;
      if (event.type === 'closed') return Effect.sync(() => viewer.push({ type: 'gone' }));
      if (event.type === 'navigated' || event.type === 'failed' || event.type === 'lifecycle') return pushTab;
      return Effect.void;
    };
    yield* PubSub.take(subscription).pipe(Effect.flatMap(onEvent), Effect.forever, Effect.forkScoped);

    const snapshot = yield* deps.manager.get(input.tabId);
    viewer.push({ type: 'tab', snapshot });
    viewer.push({ type: 'viewport', width: snapshot.viewport.width, height: snapshot.viewport.height });
    yield* Effect.promise(() => autoTakeOnAttach(tab, viewer));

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
    yield* Effect.promise(() => startScreencast(1));
    // An idle page does not repaint for a new screencast, so the viewer starts from a still
    // unless a live frame beat it.
    if (!screencastStarted) yield* Effect.forkScoped(Effect.promise(pushStill));

    return {
      output,
      input: (message: BrowserStreamInput) =>
        Effect.promise(async () => {
          if (!viewer.canOperate) return;
          try {
            if (message.type === 'takeControl') await takeControl(tab, viewer);
            else if (message.type === 'releaseControl') await releaseControl(tab, viewer);
            // Motion quality follows the viewer's own scrolling (t3 sets it in the wheel dispatch).
            else if (message.type === 'wheel') viewer.scrolledAt = Date.now();
          } catch {
            // Control moved or the tab closed while this ran: the viewer re-reads `control`.
            broadcastControl(tab);
          }
        }),
    } satisfies BrowserViewer;
  });
