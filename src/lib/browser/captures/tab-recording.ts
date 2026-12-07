// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowserPage.ts @ a86e3007ef
// upstream: apps/server/src/preview/ServerBrowser.ts @ a86e3007ef
// upstream: apps/desktop/src/preview/RecordingInput.ts @ a86e3007ef
// upstream: apps/web/src/browser/recordingCompositor.ts @ a86e3007ef
//
// PAN-6052 (browser epic PAN-6035, pillar P16, PRD D-5, D-6, D-7): the one recording core of a
// tab, shared by user recordings (`user-recording.ts`) and agent recordings (P7
// `agent-recording.ts`). Ported: `recordingEncoderScript` and `captureFinalRecordingFrame`
// (ServerBrowserPage.ts), `startRecording`/`stopRecording` (ServerBrowser.ts, by way of P7's
// adaptation), `recordingKeyLabel` and `recordingKeysAreSensitive` (RecordingInput.ts; the latter
// as a script run in the chrome isolated world), and the ring and key badge geometry of
// `RecordingDecorations.draw` (recordingCompositor.ts).
// Adaptations: the encoder page is a helper page in the tab's own context (P7's CP-7D), and the
// screencast runs on the recording's own CDP session; `drain()` hands finished chunks to the host,
// which appends them to a `.part` file and counts bytes, so the encoder never holds more than a
// few seconds of video (D-6); the encoder draws a person's arrow as well as the agent cursor, and a
// person's click ring and key badge (D-7); one key/mouse toggle (`showInput`); key labels are
// never drawn in sensitive focus, when the check fails, or after 250 ms (fail closed); mac key
// labels put ⌘ first (PRD WI-A5); state lives
// in a WeakMap keyed by the tab, so a crash replacement starts clean. t3code's download path and
// capture lock are dropped (Overdeck's viewers own their screencast sessions).
import { appendFile, unlink } from 'node:fs/promises';

import { BROWSER_USER_RECORDING_MAX_MS, type BrowserStreamInput, type BrowserViewerOutput } from '@overdeck/contracts';
import type { CDPSession, Page } from 'playwright-core';

import { captureViewport } from '../agent-snapshot.js';
import { evaluateInChromeWorld } from '../chrome-probe.js';
import type { ServerTab } from '../host-types.js';
import { BrowserCaptureError } from './capture-store.js';
import { helperPageFor } from '../desktop/native-unsupported.js';

export const RECORDING_SCREENCAST = { format: 'jpeg', quality: 90, everyNthFrame: 1 } as const;
/** How long the sensitivity check of a key label may take; slower → no label (D-7). */
export const RECORDING_KEY_CHECK_MS = 250;
/** How long the final-frame capture may take before the recording ends without it (t3code `FRAME_ANSWER_MS`). */
const FRAME_ANSWER_MS = 1_000;
/** Most encoder chunks (about one second each) one drain call moves. */
const DRAIN_BATCH = 8;
/** The width the first frame is scaled from when the page reports none. */
const FALLBACK_VIEWPORT_WIDTH = 1280;

const noop = () => undefined;

// ── The encoder page ──────────────────────────────────────────────────────

/**
 * The encoder page script (t3code `recordingEncoderScript`). `maxBytes` caps the bytes it
 * accepts from `MediaRecorder` in total; past it the recorder stops and the prefix plays.
 */
export const recordingEncoderScript = (frameRate: number, maxBytes: number) => `(() => {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  const chunks = [];
  let recorder = null;
  let started = null;
  let stopped = null;
  let sizeBytes = 0;
  let tooLarge = false;
  let frame = null;
  let cursor = null;
  let ring = null;
  let press = null;
  let badge = null;
  const AGENT_CURSOR_PATH = new Path2D("M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z");
  const HUMAN_CURSOR_PATH = new Path2D("M3 3l7.07 16.97 2.51-7.39 7.39-2.51L3 3z");
  let decorTimer = null;
  let idleTimer = null;
  let scale = 1;
  let offsetX = 0;
  let offsetY = 0;
  let drawnWidth = 0;
  let drawnHeight = 0;
  const decorating = (now) =>
    (ring && now - ring.at < 400) ||
    (press && (press.held || now - press.releasedAt < 600)) ||
    (badge && now < badge.expiresAt);
  const paint = () => {
    if (!frame) return;
    const now = performance.now();
    const fit = Math.min(canvas.width / frame.width, canvas.height / frame.height);
    drawnWidth = frame.width * fit;
    drawnHeight = frame.height * fit;
    offsetX = (canvas.width - drawnWidth) / 2;
    offsetY = (canvas.height - drawnHeight) / 2;
    if (drawnWidth < canvas.width || drawnHeight < canvas.height) {
      context.fillStyle = "#000";
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    context.drawImage(frame, offsetX, offsetY, drawnWidth, drawnHeight);
    scale = (drawnWidth / frame.width) * frame.cssScale;
    if (ring) {
      const age = (now - ring.at) / 400;
      if (age < 1) {
        context.beginPath();
        context.arc(offsetX + ring.x * scale, offsetY + ring.y * scale, (8 + 18 * age) * scale, 0, Math.PI * 2);
        context.strokeStyle = "rgba(59,130,246," + (0.9 * (1 - age)) + ")";
        context.lineWidth = 3 * scale;
        context.stroke();
      }
    }
    if (press && (press.held || now - press.releasedAt < 600)) {
      // A person's press (t3code RecordingDecorations.draw): a ring that grows and fades on release.
      const progress = press.held ? 0 : Math.min(1, (now - press.releasedAt) / 600);
      const opacity = 0.9 * (1 - progress);
      context.save();
      context.strokeStyle = "rgb(59,130,246)";
      context.fillStyle = "rgb(59,130,246)";
      context.lineWidth = 2 * scale;
      context.beginPath();
      context.arc(offsetX + press.x * scale, offsetY + press.y * scale, 20 * scale * (1 + progress * 0.5), 0, Math.PI * 2);
      context.globalAlpha = opacity * 0.15;
      context.fill();
      context.globalAlpha = opacity;
      context.stroke();
      context.restore();
    }
    if (cursor) {
      context.save();
      if (cursor.kind === "agent") {
        // The agent cursor (lucide MousePointer2, as in the live panel).
        const s = 20 / 24 * scale;
        context.translate(offsetX + cursor.x * scale - 2 * scale, offsetY + cursor.y * scale - 2 * scale);
        context.scale(s, s);
        context.lineWidth = 2;
        context.lineJoin = "round";
        context.lineCap = "round";
        context.fillStyle = "#fff";
        context.strokeStyle = "#2563eb";
        context.shadowColor = "rgba(0,0,0,0.25)";
        context.shadowBlur = 2;
        context.fill(AGENT_CURSOR_PATH);
        context.shadowColor = "transparent";
        context.stroke(AGENT_CURSOR_PATH);
      } else {
        // A person's arrow: the screencast has no cursor of its own.
        const s = 20 / 24 * scale;
        context.translate(offsetX + cursor.x * scale - 3 * s, offsetY + cursor.y * scale - 3 * s);
        context.scale(s, s);
        context.lineWidth = 1.5;
        context.lineJoin = "round";
        context.fillStyle = "#fff";
        context.strokeStyle = "#000";
        context.fill(HUMAN_CURSOR_PATH);
        context.stroke(HUMAN_CURSOR_PATH);
      }
      context.restore();
    }
    if (badge && now < badge.expiresAt) {
      // The key badge (t3code RecordingDecorations.draw), centred at the bottom of the page.
      context.save();
      context.font = "500 " + (26 * scale) + "px system-ui, sans-serif";
      const badgeWidth = Math.min(drawnWidth - 32 * scale, context.measureText(badge.label).width + 36 * scale);
      const badgeHeight = 54 * scale;
      const left = offsetX + (drawnWidth - badgeWidth) / 2;
      const top = offsetY + drawnHeight - 24 * scale - badgeHeight;
      context.fillStyle = "rgba(32,32,34,.86)";
      context.beginPath();
      context.roundRect(left, top, badgeWidth, badgeHeight, 14 * scale);
      context.fill();
      context.fillStyle = "white";
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(badge.label, offsetX + drawnWidth / 2, top + badgeHeight / 2, badgeWidth - 24 * scale);
      context.restore();
    }
  };
  const animate = () => {
    if (decorTimer !== null) return;
    decorTimer = setInterval(() => {
      paint();
      if (!decorating(performance.now())) { clearInterval(decorTimer); decorTimer = null; paint(); }
    }, 33);
  };
  window.__overdeckRecorder = {
    async frame(base64, cssWidth) {
      if (tooLarge) return false;
      // A per-character atob copy costs ~30 ms on a 3200x1800 frame and throttles recordings.
      const bytes = Uint8Array.fromBase64(base64);
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
      if (tooLarge) { bitmap.close(); return false; }
      if (!recorder) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const mimeType = ["video/mp4;codecs=avc1.640033", "video/webm;codecs=vp9", "video/webm"].find((type) => MediaRecorder.isTypeSupported(type));
        const bitsPerSecond = Math.min(50e6, Math.max(2.5e6, bitmap.width * bitmap.height * ${frameRate} * 0.05));
        recorder = new MediaRecorder(canvas.captureStream(${frameRate}), { mimeType, videoBitsPerSecond: bitsPerSecond });
        started = new Promise((resolve, reject) => {
          recorder.onstart = resolve;
          recorder.onerror = (event) => reject(event.error);
        });
        stopped = new Promise((resolve) => { recorder.onstop = resolve; });
        recorder.ondataavailable = (event) => {
          if (tooLarge || event.data.size === 0) return;
          if (sizeBytes + event.data.size > ${maxBytes}) {
            // Keep the bytes under the limit; a prefix of the stream still plays.
            tooLarge = true;
            clearInterval(decorTimer);
            clearInterval(idleTimer);
            frame?.close();
            frame = null;
            if (recorder.state !== "inactive") recorder.stop();
            for (const track of recorder.stream.getTracks()) track.stop();
            return;
          }
          sizeBytes += event.data.size;
          chunks.push(event.data);
        };
        recorder.start(1000);
        // captureStream only emits on a paint; repainting an idle frame lets the encoder sharpen it.
        idleTimer = setInterval(paint, 1000 / ${frameRate});
      }
      // Frame px per page CSS px, before fitting into the canvas.
      bitmap.cssScale = bitmap.width / cssWidth;
      frame?.close();
      frame = bitmap;
      paint();
      await started;
      return true;
    },
    cursor(kind, x, y, phase) {
      if (tooLarge) return;
      cursor = { kind, x, y };
      if (kind === "agent" && phase === "click") { ring = { x, y, at: performance.now() }; animate(); }
      paint();
    },
    ring(x, y, phase) {
      if (tooLarge) return;
      if (phase === "down") press = { x, y, held: true, releasedAt: 0 };
      else if (press?.held) press = { x, y, held: false, releasedAt: performance.now() };
      animate();
      paint();
    },
    key(label) {
      if (tooLarge) return;
      badge = label ? { label, expiresAt: performance.now() + 900 } : null;
      animate();
      paint();
    },
    async drain(max) {
      const taken = chunks.splice(0, max);
      const out = [];
      for (const blob of taken) {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (typeof bytes.toBase64 === "function") { out.push(bytes.toBase64()); continue; }
        let binary = "";
        for (let offset = 0; offset < bytes.length; offset += 0x8000) {
          binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
        }
        out.push(btoa(binary));
      }
      return { chunks: out, mimeType: recorder ? recorder.mimeType : null, tooLarge, more: chunks.length > 0 };
    },
    async stop() {
      if (!recorder) return { mimeType: null, tooLarge };
      if (recorder.state !== "inactive") {
        // Consume the cached frame, then wait for the final paint to reach the
        // capture stream. Animation ticks alone can stop before it is delivered.
        const video = document.createElement("video");
        video.muted = true;
        video.srcObject = recorder.stream;
        const nextFrame = () => Promise.race([
          new Promise(resolve => video.requestVideoFrameCallback(resolve)),
          stopped,
        ]);
        const initial = nextFrame();
        void video.play().catch(() => {});
        await initial;
        if (recorder.state !== "inactive") {
          const delivered = nextFrame();
          recorder.stream.getVideoTracks()[0].requestFrame();
          paint();
          await delivered;
        }
        video.pause();
        video.srcObject = null;
        if (recorder.state !== "inactive") recorder.stop();
      }
      clearInterval(idleTimer);
      clearInterval(decorTimer);
      await stopped;
      return { mimeType: recorder.mimeType, tooLarge };
    },
  };
})()`;

type EncoderDrain = { chunks: string[]; mimeType: string | null; tooLarge: boolean; more?: boolean };
type EncoderWindow = {
  __overdeckRecorder: {
    frame: (data: string, cssWidth: number) => Promise<boolean>;
    cursor: (kind: RecordingCursorKind, x: number, y: number, phase: RecordingCursorPhase) => void;
    ring: (x: number, y: number, phase: 'down' | 'up') => void;
    key: (label: string | null) => void;
    drain: (max: number) => Promise<EncoderDrain>;
    stop: () => Promise<{ mimeType: string | null; tooLarge: boolean }>;
  };
};

/** The page after finite animations settle, so the last frame shows where they end (t3code `captureFinalRecordingFrame`). */
async function captureFinalRecordingFrame(cdp: CDPSession): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const capture = cdp
    .send('Runtime.evaluate', {
      // Capture the destination of finite transitions, not their initially transparent frame.
      expression: `(async () => {
          const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          await paint();
          await Promise.allSettled(document.getAnimations()
            .filter(animation => animation.playState === "running" && animation.effect?.getComputedTiming().iterations !== Infinity)
            .map(animation => animation.finished));
          await paint();
        })()`,
      awaitPromise: true,
    })
    .then(() => captureViewport(cdp, { format: 'jpeg', quality: RECORDING_SCREENCAST.quality }));
  try {
    return await Promise.race([
      capture.catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), FRAME_ANSWER_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// ── Key labels (t3code RecordingInput.ts) ────────────────────────────────

export interface RecordingKeyPress {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}

/**
 * The label of a key press: `⌘⇧K` (mac) or `Ctrl + Shift + K` (pc); null for keys with no label.
 * PAN-6052 adaptation: mac labels put ⌘ first, as PRD WI-A5 specifies (t3code and macOS menus
 * order ⌃⌥⇧⌘, which would give `⇧⌘K`).
 */
export function recordingKeyLabel(input: RecordingKeyPress, isMac: boolean): string | null {
  if (['Dead', 'Process', 'Unidentified', ''].includes(input.key)) return null;
  const meta = input.metaKey || input.key === 'Meta' ? (isMac ? '⌘' : 'Win') : null;
  const modifiers = [
    isMac ? meta : null,
    input.ctrlKey || input.key === 'Control' ? (isMac ? '⌃' : 'Ctrl') : null,
    input.altKey || input.key === 'Alt' ? (isMac ? '⌥' : 'Alt') : null,
    input.shiftKey || input.key === 'Shift' ? (isMac ? '⇧' : 'Shift') : null,
    isMac ? null : meta,
  ].filter((value) => value !== null);
  const labels: Record<string, string> = {
    Enter: '↵',
    Tab: '⇥',
    Backspace: '⌫',
    Delete: '⌦',
    Escape: 'Esc',
    ArrowUp: '↑',
    ArrowDown: '↓',
    ArrowLeft: '←',
    ArrowRight: '→',
    ' ': 'Space',
    Space: 'Space',
  };
  if (!['Control', 'Alt', 'Shift', 'Meta'].includes(input.key)) {
    modifiers.push(labels[input.key] ?? (input.key.length === 1 ? input.key.toUpperCase() : input.key));
  }
  return modifiers.join(isMac ? '' : ' + ');
}

/**
 * t3code `recordingKeysAreSensitive` as a chrome-world script: true when focus is in a password
 * field, an iframe or a custom element. Unknown iframe or closed-shadow focus counts as sensitive
 * because its field type cannot be checked.
 */
export const RECORDING_KEYS_SENSITIVE_SCRIPT = `(() => {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  return (
    element?.tagName === "IFRAME" ||
    element?.tagName.includes("-") === true ||
    element?.getAttribute("type")?.toLowerCase() === "password"
  );
})()`;

/** Modifier bits of a stream `key` input (CDP `Input` modifiers). */
const MODIFIER = { alt: 1, ctrl: 2, meta: 4, shift: 8 } as const;

/** Whether keys may not be labelled now: sensitive focus, an error, or no answer in 250 ms. */
async function keysAreSensitive(tab: Pick<ServerTab, 'cdp'>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      evaluateInChromeWorld(tab, RECORDING_KEYS_SENSITIVE_SCRIPT).catch(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), RECORDING_KEY_CHECK_MS);
      }),
    ]);
    return answer !== false;
  } finally {
    clearTimeout(timer);
  }
}

// ── The host side ─────────────────────────────────────────────────────────

export type RecordingBy = 'user' | 'agent';
export type RecordingCursorKind = 'human' | 'agent';
export type RecordingCursorPhase = 'move' | 'down' | 'up' | 'click';

export interface BeginRecordingOptions {
  readonly by: RecordingBy;
  /** The agent that started it, or `operator` for a person. */
  readonly owner: string;
  readonly frameRate: number;
  /** Draw click rings and key labels (the person's cursor is always drawn). */
  readonly showInput: boolean;
  readonly keyStyle: 'mac' | 'pc';
  /** Where drained chunks are appended; created empty at start. */
  readonly partPath: string;
  readonly maxBytes: number;
  readonly now: number;
  /** Appends to the part file; defaults to `appendFile` with mode 0600. */
  readonly append?: (path: string, data: Uint8Array) => Promise<void>;
}

interface TabRecording {
  readonly by: RecordingBy;
  readonly owner: string;
  readonly encoder: Page;
  readonly session: CDPSession;
  readonly startedAt: string;
  readonly frameRate: number;
  readonly showInput: boolean;
  readonly keyStyle: 'mac' | 'pc';
  readonly partPath: string;
  readonly maxBytes: number;
  readonly framesInFlight: Set<Promise<void>>;
  readonly append: (path: string, data: Uint8Array) => Promise<void>;
  bytes: number;
  truncated: boolean;
  mimeType: string | null;
  /** Serializes drains, so chunks are appended in order. */
  draining: Promise<unknown>;
}

/** What a drain left in the part file. */
export interface RecordingDrain {
  readonly bytes: number;
  /** The size limit was reached; nothing more is appended and the screencast is stopped. */
  readonly truncated: boolean;
}

/** A finished recording: its part file holds `bytes` bytes of `mimeType`. */
export interface FinishedRecording extends RecordingDrain {
  readonly by: RecordingBy;
  readonly owner: string;
  readonly startedAt: string;
  readonly partPath: string;
  readonly mimeType: 'video/webm' | 'video/mp4';
  readonly extension: 'webm' | 'mp4';
}

/** Keyed by the tab object, so a crash replacement starts clean. */
const recordings = new WeakMap<object, TabRecording>();
/** Tabs whose recording is being set up, so two starts cannot both open an encoder. */
const starting = new WeakSet<object>();

const defaultAppend = (path: string, data: Uint8Array) => appendFile(path, data, { mode: 0o600 });

/** Runs `fn(arg)` in the encoder page (Playwright's `Unboxed` argument typing is not needed here). */
const encoderCall = <A, R>(recording: TabRecording, fn: (arg: A) => R | Promise<R>, arg: A): Promise<R> => {
  const evaluate = recording.encoder.evaluate as unknown as (this: Page, fn: (arg: A) => R | Promise<R>, arg: A) => Promise<R>;
  return evaluate.call(recording.encoder, fn, arg);
};

const sendFrame = (encoder: Page, frame: readonly [string, number]) =>
  encoder.evaluate(([data, width]) => (globalThis as unknown as EncoderWindow).__overdeckRecorder.frame(data, width), frame);

const cssWidthOf = (tab: Pick<ServerTab, 'page'>) => tab.page.viewportSize()?.width ?? FALLBACK_VIEWPORT_WIDTH;

/** The tab's running recording, or null. */
export function recordingOf(tab: object): {
  readonly by: RecordingBy;
  readonly owner: string;
  readonly startedAt: string;
  readonly frameRate: number;
  readonly showInput: boolean;
  readonly bytes: number;
  readonly truncated: boolean;
} | null {
  const recording = recordings.get(tab);
  if (!recording) return null;
  const { by, owner, startedAt, frameRate, showInput, bytes, truncated } = recording;
  return { by, owner, startedAt, frameRate, showInput, bytes, truncated };
}

/** The tab's `recordingState` output; `ended` describes a recording that just ended. */
export function recordingStateOf(
  tab: object,
  ended: Extract<BrowserViewerOutput, { type: 'recordingState' }>['ended'] = null,
): Extract<BrowserViewerOutput, { type: 'recordingState' }> {
  const recording = recordingOf(tab);
  if (!recording) return { type: 'recordingState', recording: null, ended };
  const startedAt = Date.parse(recording.startedAt);
  return {
    type: 'recordingState',
    recording: {
      startedAt: recording.startedAt,
      endsAt: new Date(startedAt + BROWSER_USER_RECORDING_MAX_MS).toISOString(),
      by: recording.by,
      frameRate: recording.frameRate === 60 ? 60 : 30,
      showInput: recording.showInput,
    },
    ended,
  };
}

/**
 * Starts recording the tab: opens the encoder page, seeds it with the current frame, and starts a
 * quality-90 screencast on the recording's own CDP session. Throws `recording_active` when the tab
 * is already recorded (by a person or an agent).
 */
export async function beginRecording(
  tab: Pick<ServerTab, 'page' | 'cdp' | 'closing'> & Partial<Pick<ServerTab, 'render'>>,
  options: BeginRecordingOptions,
): Promise<{ readonly startedAt: string }> {
  if (recordings.has(tab) || starting.has(tab)) throw BrowserCaptureError.of('recording_active');
  starting.add(tab);
  const append = options.append ?? defaultAppend;
  let encoder: Page | null = null;
  let session: CDPSession | null = null;
  try {
    await append(options.partPath, new Uint8Array(0));
    // PAN-6050 D-8: a native desktop tab's encoder runs on the engine's scratch page.
    encoder = await helperPageFor(tab);
    await encoder.evaluate(recordingEncoderScript(options.frameRate, options.maxBytes));
    // Seed idle pages before returning so an immediate stop has a frame to encode.
    const firstFrame = await captureViewport(tab.cdp, { format: 'jpeg', quality: RECORDING_SCREENCAST.quality });
    await sendFrame(encoder, [firstFrame, cssWidthOf(tab)]);
    const opened = await tab.page.context().newCDPSession(tab.page);
    session = opened;
    const framesInFlight = new Set<Promise<void>>();
    const encoderPage = encoder;
    // Chrome withholds frames while acks are outstanding, so ack on arrival and let a slow
    // encoder skip to the newest frame instead of throttling the capture.
    let pendingFrame: readonly [string, number] | null = null;
    const deliverPending = async () => {
      while (pendingFrame) {
        const next = pendingFrame;
        pendingFrame = null;
        const accepted = await sendFrame(encoderPage, next).catch(() => true);
        if (!accepted) {
          pendingFrame = null;
          await opened.send('Page.stopScreencast').catch(noop);
        }
      }
    };
    opened.on('Page.screencastFrame', (frame) => {
      void opened.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(noop);
      const cssWidth = tab.page.viewportSize()?.width ?? frame.metadata.deviceWidth;
      const delivering = framesInFlight.size > 0;
      pendingFrame = [frame.data, cssWidth];
      if (delivering) return;
      const delivered: Promise<void> = deliverPending().finally(() => framesInFlight.delete(delivered));
      framesInFlight.add(delivered);
    });
    await opened.send('Page.startScreencast', RECORDING_SCREENCAST);
    if (tab.closing) throw new Error('The tab closed while the recording started.');
    const startedAt = new Date(options.now).toISOString();
    recordings.set(tab, {
      by: options.by,
      owner: options.owner,
      encoder,
      session: opened,
      startedAt,
      frameRate: options.frameRate,
      showInput: options.showInput,
      keyStyle: options.keyStyle,
      partPath: options.partPath,
      maxBytes: options.maxBytes,
      framesInFlight,
      append,
      bytes: 0,
      truncated: false,
      mimeType: null,
      draining: Promise.resolve(),
    });
    return { startedAt };
  } catch (cause) {
    await encoder?.close().catch(noop);
    await session?.detach().catch(noop);
    await unlink(options.partPath).catch(noop);
    throw cause;
  } finally {
    starting.delete(tab);
  }
}

/** Moves the encoder's finished chunks into the part file; stops the screencast at the size limit. */
function drain(recording: TabRecording): Promise<RecordingDrain> {
  const run = recording.draining.then(async (): Promise<RecordingDrain> => {
    // At most DRAIN_BATCH chunks cross CDP per call (an agent recording drains only at stop).
    let more = true;
    while (more) {
      const out = await encoderCall(recording, (max) => (globalThis as unknown as EncoderWindow).__overdeckRecorder.drain(max), DRAIN_BATCH);
      more = out.more === true && out.chunks.length > 0;
      if (out.mimeType) recording.mimeType = out.mimeType;
      for (const chunk of out.chunks) {
        // Once a chunk is dropped, later chunks would not play after the prefix: append nothing more.
        if (recording.truncated) break;
        const data = Buffer.from(chunk, 'base64');
        if (recording.bytes + data.byteLength > recording.maxBytes) {
          recording.truncated = true;
          break;
        }
        await recording.append(recording.partPath, data);
        recording.bytes += data.byteLength;
      }
      if (out.tooLarge) recording.truncated = true;
    }
    if (recording.truncated) await recording.session.send('Page.stopScreencast').catch(noop);
    return { bytes: recording.bytes, truncated: recording.truncated };
  });
  recording.draining = run.catch(noop);
  return run;
}

/** Drains the tab's recording (D-6); null when the tab records nothing. */
export function drainRecording(tab: object): Promise<RecordingDrain> | null {
  const recording = recordings.get(tab);
  return recording ? drain(recording) : null;
}

/** Stops the screencast, detaches the recording's session and closes the encoder page; never throws. */
async function release(recording: TabRecording): Promise<void> {
  await recording.session.send('Page.stopScreencast').catch(noop);
  await recording.session.detach().catch(noop);
  await recording.encoder.close().catch(noop);
}

async function finish(tab: Pick<ServerTab, 'page' | 'cdp' | 'closing' | 'dialog'>, recording: TabRecording): Promise<void> {
  await recording.session.send('Page.stopScreencast').catch(noop);
  await Promise.all(recording.framesInFlight);
  // A screencast can miss the last paint when the page goes idle.
  if (!recording.truncated && !tab.closing && !tab.dialog) {
    const finalFrame = await captureFinalRecordingFrame(tab.cdp);
    if (finalFrame !== undefined) await sendFrame(recording.encoder, [finalFrame, cssWidthOf(tab)]).catch(noop);
  }
  const stopped = await encoderCall(recording, () => (globalThis as unknown as EncoderWindow).__overdeckRecorder.stop(), undefined);
  if (stopped.mimeType) recording.mimeType = stopped.mimeType;
  if (stopped.tooLarge) recording.truncated = true;
  await drain(recording);
}

/**
 * Ends the tab's recording and returns what its part file holds. The final frame, the encoder's
 * stop and the last drain get `deadlineMs`; at the deadline the drained prefix is returned with
 * `truncated: true`. Throws `recording_not_active`, `capture_timeout` when the deadline passed with
 * nothing drained, or `recording_failed` when nothing was recorded.
 * The caller renames or deletes the part file.
 */
export async function finishRecording(
  tab: Pick<ServerTab, 'page' | 'cdp' | 'closing' | 'dialog'>,
  options: { readonly deadlineMs: number },
): Promise<FinishedRecording> {
  const recording = recordings.get(tab);
  if (!recording) throw BrowserCaptureError.of('recording_not_active');
  // Retire first, so late input or a second stop cannot reach it.
  recordings.delete(tab);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const finished = await Promise.race([
      // A failed finish keeps the drained prefix, like a deadline.
      finish(tab, recording).then(
        () => true,
        () => false,
      ),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), options.deadlineMs);
      }),
    ]);
    if (!finished) {
      recording.truncated = true;
      timedOut = true;
    }
  } finally {
    clearTimeout(timer);
    await release(recording);
  }
  // A drain still running at the deadline may append one more chunk; let it land first.
  await recording.draining;
  if (!recording.mimeType || recording.bytes === 0) {
    await unlink(recording.partPath).catch(noop);
    // Nothing was drained before the deadline: the recording is lost, not empty.
    if (timedOut) throw new BrowserCaptureError({ code: 'capture_timeout', detail: 'The recording did not finish in time and was discarded.' });
    throw BrowserCaptureError.of('recording_failed', { reason: 'the recording captured no frames' });
  }
  return {
    by: recording.by,
    owner: recording.owner,
    startedAt: recording.startedAt,
    partPath: recording.partPath,
    bytes: recording.bytes,
    truncated: recording.truncated,
    mimeType: recording.mimeType.startsWith('video/mp4') ? 'video/mp4' : 'video/webm',
    extension: recording.mimeType.startsWith('video/mp4') ? 'mp4' : 'webm',
  };
}

/** Ends the tab's recording without a file: releases the encoder and deletes the part file. */
export async function discardRecording(tab: object): Promise<void> {
  const recording = recordings.get(tab);
  if (!recording) return;
  recordings.delete(tab);
  await release(recording);
  await recording.draining;
  await unlink(recording.partPath).catch(noop);
}

/**
 * Test seam: registers a running recording on `tab` with a fake encoder page (null removes it),
 * for tests of modules that only read the recording or draw into it.
 */
export function setRecordingForTests(
  tab: object,
  recording: { readonly by: RecordingBy; readonly owner: string; readonly startedAt: string; readonly encoder: Pick<Page, 'evaluate'> } | null,
): void {
  if (recording === null) {
    recordings.delete(tab);
    return;
  }
  recordings.set(tab, {
    ...recording,
    encoder: recording.encoder as Page,
    session: { send: async () => ({}), detach: async () => undefined } as unknown as CDPSession,
    frameRate: 30,
    showInput: false,
    keyStyle: 'pc',
    partPath: '',
    maxBytes: 0,
    framesInFlight: new Set(),
    append: async () => undefined,
    bytes: 0,
    truncated: false,
    mimeType: null,
    draining: Promise.resolve(),
  });
}

/** Draws an agent's pointer (and a click ring) into the tab's recording, if one runs. */
export function recordAgentPointer(tab: object, phase: 'move' | 'click', x: number, y: number): void {
  const recording = recordings.get(tab);
  if (!recording) return;
  void encoderCall(
    recording,
    ([px, py, click]) => (globalThis as unknown as EncoderWindow).__overdeckRecorder.cursor('agent', px, py, click ? 'click' : 'move'),
    [x, y, phase === 'click'] as const,
  ).catch(noop);
}

/**
 * Draws a person's input into the tab's recording (D-7): the cursor always, the press ring and the
 * key label when `showInput` is on. Returns at once and is never awaited; a key label is drawn
 * only after the sensitivity check answers "not sensitive" within 250 ms.
 */
export function recordViewerInput(tab: Pick<ServerTab, 'cdp'>, message: BrowserStreamInput): void {
  const recording = recordings.get(tab);
  if (!recording) return;
  if (message.type === 'mouse') {
    const phase: RecordingCursorPhase = message.action === 'down' ? 'down' : message.action === 'up' ? 'up' : 'move';
    void encoderCall(
      recording,
      ([x, y, p]) => (globalThis as unknown as EncoderWindow).__overdeckRecorder.cursor('human', x, y, p),
      [message.x, message.y, phase] as const,
    ).catch(noop);
    if (recording.showInput && message.button === 'left' && phase !== 'move') {
      void encoderCall(
        recording,
        ([x, y, p]) => (globalThis as unknown as EncoderWindow).__overdeckRecorder.ring(x, y, p),
        [message.x, message.y, phase] as const,
      ).catch(noop);
    }
    return;
  }
  if (message.type !== 'key' || message.action !== 'down' || !recording.showInput) return;
  const label = recordingKeyLabel(
    {
      key: message.key,
      altKey: (message.modifiers & MODIFIER.alt) !== 0,
      ctrlKey: (message.modifiers & MODIFIER.ctrl) !== 0,
      metaKey: (message.modifiers & MODIFIER.meta) !== 0,
      shiftKey: (message.modifiers & MODIFIER.shift) !== 0,
    },
    recording.keyStyle === 'mac',
  );
  if (label === null) return;
  void keysAreSensitive(tab).then((sensitive) => {
    if (sensitive || recordings.get(tab) !== recording) return;
    return encoderCall(recording, (text) => (globalThis as unknown as EncoderWindow).__overdeckRecorder.key(text), label);
  }).catch(noop);
}
