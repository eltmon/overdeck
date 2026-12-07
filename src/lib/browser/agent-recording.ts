// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowser.ts @ f778e0ee62
// upstream: apps/server/src/preview/ServerBrowserPage.ts @ f778e0ee62
//
// PAN-6043 (browser epic PAN-6035, pillar P7, PRD D-14, T3-26, T3-30): `browser_record start|stop`
// records a tab to a video file with the agent cursor drawn in. Ported: `startRecording`,
// `stopRecording` and the recording half of `pointerFor` (ServerBrowser.ts), plus
// `recordingEncoderScript` and `captureFinalRecordingFrame` (ServerBrowserPage.ts).
// Adaptations: the encoder runs in a helper page in the tab's own context, kept open for the
// recording (t3code's scratch page; P7 does not edit server-browser.ts), and the screencast runs
// on the recording's own CDP session; the state lives in a WeakMap keyed by the tab, so a crash
// replacement starts clean; 30 fps; the size limit is 50 MiB and an oversized recording keeps
// its prefix (`truncated: true`) where t3code refuses it; the bytes always move as base64 chunks
// (t3code's download path for large files is dropped); the file goes to the capture folder;
// `stop` is teardown (PRD D-17: no claim, works while a person controls the tab) capped at 50 s,
// and a timeout discards the recording; no capture lock or viewer pausing (Overdeck's viewers
// own their own screencast sessions).
import { writeFile } from 'node:fs/promises';

import { BROWSER_RECORDING_MAX_BYTES, type BrowserRecordInput, type BrowserRecordResult } from '@overdeck/contracts';
import type { CDPSession, Page } from 'playwright-core';

import type { BrowserCaller } from './agent-caller.js';
import { captureFilePath, type ObserveRuntime } from './agent-observe-runtime.js';
import { runningRecordings as recordings, type RunningRecording as Recording } from './agent-recording-state.js';
import { BrowserAgentError } from './agent-refs.js';
import { captureViewport } from './agent-snapshot.js';
import type { ServerTab } from './host-types.js';

export const RECORDING_SCREENCAST = { format: 'jpeg', quality: 90, everyNthFrame: 1 } as const;
export const RECORDING_FRAME_RATE = 30;
/** No agent call waits longer (PRD D-19). */
export const RECORDING_STOP_TIMEOUT_MS = 50_000;
/** How long the final-frame capture may take before the recording ends without it (t3code `FRAME_ANSWER_MS`). */
const FRAME_ANSWER_MS = 1_000;
/** The width the first frame is scaled from when the page reports none. */
const FALLBACK_VIEWPORT_WIDTH = 1280;

const noop = () => undefined;
const ownerOf = (caller: BrowserCaller) => (caller.kind === 'agent' ? caller.agentId : 'operator');

/** The encoder page script (t3code `recordingEncoderScript`); `stop` also reports whether it hit the limit. */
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
  const AGENT_CURSOR_PATH = new Path2D("M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z");
  let ringTimer = null;
  let idleTimer = null;
  let scale = 1;
  let offsetX = 0;
  let offsetY = 0;
  const paint = () => {
    if (!frame) return;
    const fit = Math.min(canvas.width / frame.width, canvas.height / frame.height);
    const width = frame.width * fit;
    const height = frame.height * fit;
    offsetX = (canvas.width - width) / 2;
    offsetY = (canvas.height - height) / 2;
    if (width < canvas.width || height < canvas.height) {
      context.fillStyle = "#000";
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    context.drawImage(frame, offsetX, offsetY, width, height);
    scale = (width / frame.width) * frame.cssScale;
    if (ring) {
      const age = (performance.now() - ring.at) / 400;
      if (age < 1) {
        context.beginPath();
        context.arc(offsetX + ring.x * scale, offsetY + ring.y * scale, (8 + 18 * age) * scale, 0, Math.PI * 2);
        context.strokeStyle = "rgba(59,130,246," + (0.9 * (1 - age)) + ")";
        context.lineWidth = 3 * scale;
        context.stroke();
      }
    }
    if (cursor) {
      const s = 20 / 24 * scale;
      context.save();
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
      context.restore();
    }
  };
  window.__overdeckRecorder = {
    async frame(base64, cssWidth) {
      if (tooLarge) return false;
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
            // Keep the chunks under the limit; a prefix of the stream still plays.
            tooLarge = true;
            clearInterval(ringTimer);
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
      bitmap.cssScale = bitmap.width / cssWidth;
      frame?.close();
      frame = bitmap;
      paint();
      await started;
      return true;
    },
    cursor(x, y, click) {
      if (tooLarge) return;
      cursor = { x, y };
      if (click) {
        ring = { x, y, at: performance.now() };
        clearInterval(ringTimer);
        ringTimer = setInterval(() => {
          paint();
          if (performance.now() - ring.at > 400) { ring = null; clearInterval(ringTimer); paint(); }
        }, 33);
      }
      paint();
    },
    async stop() {
      if (!recorder) return { mimeType: null, count: 0, bytes: 0, truncated: false };
      if (recorder.state !== "inactive") {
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
      await stopped;
      return { mimeType: recorder.mimeType, count: chunks.length, bytes: sizeBytes, truncated: tooLarge };
    },
    async chunk(index) {
      const bytes = new Uint8Array(await chunks[index].arrayBuffer());
      if (typeof bytes.toBase64 === "function") return bytes.toBase64();
      let binary = "";
      for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
      }
      return btoa(binary);
    },
  };
})()`;

/** The page after finite animations settle, so the last frame shows where they end (t3code `captureFinalRecordingFrame`). */
async function captureFinalFrame(cdp: CDPSession): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const capture = cdp
    .send('Runtime.evaluate', {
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

type EncoderWindow = {
  __overdeckRecorder: {
    frame: (data: string, cssWidth: number) => Promise<boolean>;
    cursor: (x: number, y: number, click: boolean) => void;
    stop: () => Promise<{ mimeType: string | null; count: number; bytes: number; truncated: boolean }>;
    chunk: (index: number) => Promise<string>;
  };
};

const sendFrame = (encoder: Page, frame: readonly [string, number]) =>
  encoder.evaluate(([data, width]) => (globalThis as unknown as EncoderWindow).__overdeckRecorder.frame(data, width), frame);

const cssWidthOf = (tab: ServerTab) => tab.page.viewportSize()?.width ?? FALLBACK_VIEWPORT_WIDTH;

async function begin(tab: ServerTab, owner: string, now: number): Promise<Recording> {
  const encoder = await tab.page.context().newPage();
  let session: CDPSession | null = null;
  try {
    await encoder.evaluate(recordingEncoderScript(RECORDING_FRAME_RATE, BROWSER_RECORDING_MAX_BYTES));
    // Seed idle pages before returning so an immediate stop has a frame to encode.
    const firstFrame = await captureViewport(tab.cdp, { format: 'jpeg', quality: RECORDING_SCREENCAST.quality });
    await sendFrame(encoder, [firstFrame, cssWidthOf(tab)]);
    const opened = await tab.page.context().newCDPSession(tab.page);
    session = opened;
    const framesInFlight = new Set<Promise<void>>();
    // Chrome withholds frames while acks are outstanding, so ack on arrival and let a slow
    // encoder skip to the newest frame instead of throttling the capture.
    let pendingFrame: readonly [string, number] | null = null;
    const deliverPending = async () => {
      while (pendingFrame) {
        const next = pendingFrame;
        pendingFrame = null;
        const accepted = await sendFrame(encoder, next).catch(() => true);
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
    return { owner, encoder, session: opened, startedAt: new Date(now).toISOString(), framesInFlight };
  } catch (cause) {
    await encoder.close().catch(noop);
    await session?.detach().catch(noop);
    throw cause;
  }
}

/** Closes the encoder page and the recording's session; never throws. */
async function discard(recording: Recording): Promise<void> {
  await recording.session.send('Page.stopScreencast').catch(noop);
  await recording.session.detach().catch(noop);
  await recording.encoder.close().catch(noop);
}

async function finish(tab: ServerTab, recording: Recording, file: (extension: string) => Promise<string>): Promise<BrowserRecordResult> {
  await recording.session.send('Page.stopScreencast').catch(noop);
  await Promise.all(recording.framesInFlight);
  // A screencast can miss the last paint when the page goes idle.
  if (!tab.closing && !tab.dialog) {
    const finalFrame = await captureFinalFrame(tab.cdp);
    if (finalFrame !== undefined) await sendFrame(recording.encoder, [finalFrame, cssWidthOf(tab)]).catch(noop);
  }
  const { mimeType, count, bytes, truncated } = await recording.encoder.evaluate(() => (globalThis as unknown as EncoderWindow).__overdeckRecorder.stop());
  if (!mimeType || bytes === 0) throw new BrowserAgentError('bad_request', 'The recording captured no frames.');
  const chunks: Buffer[] = [];
  for (let index = 0; index < count; index += 1) {
    const chunk = await recording.encoder.evaluate((chunkIndex) => (globalThis as unknown as EncoderWindow).__overdeckRecorder.chunk(chunkIndex), index);
    chunks.push(Buffer.from(chunk, 'base64'));
  }
  const data = Buffer.concat(chunks);
  if (data.byteLength !== bytes) throw new BrowserAgentError('bad_request', 'The recording transfer is incomplete.');
  const extension = mimeType.startsWith('video/mp4') ? 'mp4' : 'webm';
  const path = await file(extension);
  await writeFile(path, data, { mode: 0o600, flag: 'wx' });
  return {
    action: 'stop',
    startedAt: recording.startedAt,
    path,
    mimeType: extension === 'mp4' ? 'video/mp4' : 'video/webm',
    sizeBytes: bytes,
    truncated,
  };
}

/** `browser_record start|stop`. */
export async function record(
  rt: Pick<ObserveRuntime, 'browser' | 'overdeckHome' | 'now'>,
  caller: BrowserCaller,
  input: BrowserRecordInput,
): Promise<BrowserRecordResult> {
  const target = await rt.browser.resolveTarget(caller, input.tabId);
  const now = rt.now ?? Date.now;
  if (input.action === 'start') {
    return rt.browser.runMutation(caller, target, async (tab) => {
      if (recordings.has(tab)) throw new BrowserAgentError('browser_recording_active', 'This tab is already being recorded. Stop it with browser_record action=stop.');
      const recording = await begin(tab, ownerOf(caller), now());
      // A second start while this one began must not leave two encoders behind.
      if (recordings.has(tab)) {
        await discard(recording);
        throw new BrowserAgentError('browser_recording_active', 'This tab is already being recorded. Stop it with browser_record action=stop.');
      }
      recordings.set(tab, recording);
      // A closed tab or a crash-replaced page ends no claim, yet the encoder page must not outlive it.
      tab.page.once('close', () => {
        if (recordings.get(tab) !== recording) return;
        recordings.delete(tab);
        void discard(recording);
      });
      return { action: 'start', startedAt: recording.startedAt };
    });
  }
  return rt.browser.runTeardown(target, async (tab) => {
    const recording = recordings.get(tab);
    if (!recording) throw new BrowserAgentError('browser_recording_not_active', 'No recording is running on this tab. Start one with browser_record action=start.');
    if (caller.kind === 'agent' && recording.owner !== caller.agentId) {
      throw new BrowserAgentError('browser_agent_mismatch', 'Another agent started the recording on this tab.');
    }
    // Retire first, so a late pointer report or a second stop cannot reach it.
    recordings.delete(tab);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        finish(tab, recording, (extension) => captureFilePath(rt, caller, tab.tabId, extension)),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new BrowserAgentError('browser_timeout', 'The recording did not finish within 50 s and was discarded.')),
            RECORDING_STOP_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
      await discard(recording);
    }
  });
}

/** D-17: the claim ended; discard the recording without a file. */
export async function endRecording(tab: ServerTab): Promise<void> {
  const recording = recordings.get(tab);
  if (!recording) return;
  recordings.delete(tab);
  await discard(recording);
}
