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
// PAN-6052 (P16, WI-A11): the encoder, begin, finish, discard and pointer forwarding moved to the
// shared core `captures/tab-recording.ts` (ported again there at a86e3007ef), so one recording runs
// per tab across people and agents; this module keeps the agent tool's rules and errors. An agent
// recording's chunks go to a `.part` file next to the capture and are renamed when it stops.
import { rename, unlink } from 'node:fs/promises';

import { BROWSER_RECORDING_MAX_BYTES, type BrowserRecordInput, type BrowserRecordResult } from '@overdeck/contracts';

import type { BrowserCaller } from './agent-caller.js';
import { captureFilePath, type ObserveRuntime } from './agent-observe-runtime.js';
import { BrowserAgentError } from './agent-refs.js';
import { BrowserCaptureError } from './captures/capture-store.js';
import { beginRecording, discardRecording, finishRecording, recordingOf, recordingStateOf } from './captures/tab-recording.js';
import { pushChromeOutput } from './chrome-output.js';
import type { ServerTab } from './host-types.js';

export const RECORDING_FRAME_RATE = 30;
/** No agent call waits longer (PRD D-19). */
export const RECORDING_STOP_TIMEOUT_MS = 50_000;

const noop = () => undefined;
const ownerOf = (caller: BrowserCaller) => (caller.kind === 'agent' ? caller.agentId : 'operator');

const activeError = (tab: object) =>
  new BrowserAgentError(
    'browser_recording_active',
    recordingOf(tab)?.by === 'user'
      ? 'A person is recording this tab. Wait until they stop, or record another tab.'
      : 'This tab is already being recorded. Stop it with browser_record action=stop.',
  );

async function start(tab: ServerTab, caller: BrowserCaller, rt: Pick<ObserveRuntime, 'overdeckHome' | 'now'>, now: number): Promise<BrowserRecordResult> {
  if (recordingOf(tab)) throw activeError(tab);
  const partPath = await captureFilePath(rt, caller, tab.tabId, 'part');
  try {
    const { startedAt } = await beginRecording(tab, {
      by: 'agent',
      owner: ownerOf(caller),
      frameRate: RECORDING_FRAME_RATE,
      // Agents draw their own pointer; there is no person's input to show.
      showInput: false,
      keyStyle: 'pc',
      partPath,
      maxBytes: BROWSER_RECORDING_MAX_BYTES,
      now,
    });
    // A closed tab or a crash-replaced page ends no claim, yet the encoder page must not outlive it.
    tab.page.once('close', () => {
      const running = recordingOf(tab);
      if (running?.by === 'agent' && running.startedAt === startedAt) void discardRecording(tab);
    });
    pushChromeOutput(tab, recordingStateOf(tab));
    return { action: 'start', startedAt };
  } catch (cause) {
    if (cause instanceof BrowserCaptureError && cause.code === 'recording_active') throw activeError(tab);
    throw cause;
  }
}

async function stop(tab: ServerTab, caller: BrowserCaller, rt: Pick<ObserveRuntime, 'overdeckHome' | 'now'>): Promise<BrowserRecordResult> {
  const recording = recordingOf(tab);
  if (!recording || recording.by !== 'agent') {
    throw new BrowserAgentError('browser_recording_not_active', 'No recording is running on this tab. Start one with browser_record action=start.');
  }
  if (caller.kind === 'agent' && recording.owner !== caller.agentId) {
    throw new BrowserAgentError('browser_agent_mismatch', 'Another agent started the recording on this tab.');
  }
  let finished;
  try {
    finished = await finishRecording(tab, { deadlineMs: RECORDING_STOP_TIMEOUT_MS });
  } catch (cause) {
    // An agent recording drains only at the end, so a stop past the deadline has no prefix to keep.
    if (cause instanceof BrowserCaptureError && cause.code === 'capture_timeout') {
      throw new BrowserAgentError('browser_timeout', 'The recording did not finish within 50 s and was discarded.');
    }
    if (cause instanceof BrowserCaptureError && cause.code === 'recording_failed') {
      throw new BrowserAgentError('bad_request', 'The recording captured no frames.');
    }
    throw cause;
  } finally {
    pushChromeOutput(tab, recordingStateOf(tab));
  }
  const path = await captureFilePath(rt, caller, tab.tabId, finished.extension);
  try {
    await rename(finished.partPath, path);
  } catch (cause) {
    await unlink(finished.partPath).catch(noop);
    throw cause;
  }
  return {
    action: 'stop',
    startedAt: recording.startedAt,
    path,
    mimeType: finished.mimeType,
    sizeBytes: finished.bytes,
    truncated: finished.truncated,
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
  if (input.action === 'start') return rt.browser.runMutation(caller, target, (tab) => start(tab, caller, rt, now()));
  return rt.browser.runTeardown(target, (tab) => stop(tab, caller, rt));
}

/** D-17: the claim ended; discard an agent's recording without a file. A person's recording keeps running. */
export async function endRecording(tab: ServerTab): Promise<void> {
  if (recordingOf(tab)?.by !== 'agent') return;
  await discardRecording(tab);
  pushChromeOutput(tab, recordingStateOf(tab));
}
