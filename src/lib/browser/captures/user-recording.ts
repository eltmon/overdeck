/**
 * A person's recording of a tab (PAN-6052, browser epic PAN-6035 pillar P16, PRD D-5 to D-8a,
 * T3-26 user part).
 *
 * Built on the shared recording core (`tab-recording.ts`). At most one user recording runs on the
 * server (`recording_busy`), and one recording of any kind per tab (`recording_active`). The host
 * drains the encoder every 2 s into a `.part` file in the captures folder; the recording stops and
 * is saved at 500 MiB (`size_limit`, truncated), at 30 minutes (`duration_limit`), when its page
 * closes (`tab_closed`) or crashes (`page_replaced`), or on stop. Viewer changes and control
 * changes do not stop it; Memory Saver never frees the tab (a `recording` protection). A
 * dashboard shutdown loses it: retention deletes the stale `.part` file.
 *
 * The `recordingState` chrome feature tells every viewer about the tab's recording on attach and
 * on each change.
 */
import {
  BROWSER_USER_RECORDING_MAX_BYTES,
  BROWSER_USER_RECORDING_MAX_MS,
  type BrowserCapture,
  type BrowserRecordingEndReason,
  type BrowserRecordingFrameRate,
  type BrowserViewerOutput,
} from '@overdeck/contracts';

import { pushChromeOutput } from '../chrome-output.js';
import { documentAddressOf, isDocumentUrl } from '../documents/document-grants.js';
import type { ServerTab, TabChromeFeature } from '../host-types.js';
import { BrowserCaptureError, captureName, commitCapturePartFile, newCapturePartFile, pruneCaptures } from './capture-store.js';
import { beginRecording, drainRecording, finishRecording, recordingOf } from './tab-recording.js';
import { screenshotLabel } from './user-screenshot.js';

/** How often the host drains the encoder (D-6). */
export const RECORDING_DRAIN_MS = 2_000;
/** How long a stop may take before the drained prefix is saved as truncated (D-6). */
export const RECORDING_STOP_DEADLINE_MS = 30_000;

export interface UserRecordingSettings {
  readonly frameRate: BrowserRecordingFrameRate;
  readonly showInput: boolean;
  readonly retentionDays: number;
}

export interface UserRecordingDeps {
  readonly home: string;
  readonly now: () => number;
  readonly settings: () => UserRecordingSettings;
  /** Takes the tab's Memory Saver protection (`ServerBrowser.protect(tabId, 'recording')`); returns its release. */
  readonly protect: (tabId: string) => Promise<() => void>;
  /** Injectable for tests; default the captures folder store. */
  readonly store?: {
    readonly prune: (input: { home: string; now: number; retentionDays: number }) => Promise<unknown>;
    readonly newPart: (home: string) => Promise<string>;
    readonly commit: typeof commitCapturePartFile;
  };
  /** Injectable for tests; default the core's `appendFile`. */
  readonly append?: (path: string, data: Uint8Array) => Promise<void>;
}

const defaultStore = { prune: pruneCaptures, newPart: newCapturePartFile, commit: commitCapturePartFile };

interface ActiveRecording {
  readonly tab: ServerTab;
  readonly deps: UserRecordingDeps;
  readonly pageUrl: string | null;
  readonly label: string;
  started: boolean;
  release: () => void;
  drainTimer: ReturnType<typeof setInterval> | undefined;
  limitTimer: ReturnType<typeof setTimeout> | undefined;
  ending: Promise<{ capture: BrowserCapture; truncated: boolean }> | null;
}

/** The one user recording on the server (D-8a). */
let active: ActiveRecording | null = null;

const END_MESSAGES: Record<BrowserRecordingEndReason, string> = {
  stopped: 'Recording saved.',
  size_limit: 'The recording reached 500 MiB and was saved.',
  duration_limit: 'The recording reached 30 minutes and was saved.',
  tab_closed: 'The tab closed, so the recording was saved.',
  page_replaced: 'The page crashed, so the recording was saved.',
  failed: 'The recording could not be saved.',
};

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

async function tabTitle(tab: ServerTab): Promise<string> {
  const title = await tab.page.title().catch(() => '');
  return title.trim() === '' ? tab.page.url() : title;
}

/** Ends the active recording and saves it; idempotent while it ends. */
function end(recording: ActiveRecording, reason: BrowserRecordingEndReason): Promise<{ capture: BrowserCapture; truncated: boolean }> {
  if (recording.ending) return recording.ending;
  clearInterval(recording.drainTimer);
  clearTimeout(recording.limitTimer);
  const { tab, deps } = recording;
  recording.ending = (async () => {
    try {
      const finished = await finishRecording(tab, { deadlineMs: RECORDING_STOP_DEADLINE_MS });
      const name = captureName('recording', recording.label, deps.now(), finished.extension);
      const truncated = finished.truncated;
      const capture = await (deps.store ?? defaultStore).commit(deps.home, finished.partPath, name, { pageUrl: recording.pageUrl, truncated });
      pushChromeOutput(tab, recordingStateOf(tab, reason === 'stopped' ? null : { reason, capture, message: END_MESSAGES[reason] }));
      return { capture, truncated };
    } catch (error) {
      const message = error instanceof BrowserCaptureError ? error.message : END_MESSAGES.failed;
      pushChromeOutput(tab, recordingStateOf(tab, { reason: 'failed', capture: null, message }));
      throw error;
    } finally {
      recording.release();
      if (active === recording) active = null;
    }
  })();
  return recording.ending;
}

/**
 * Starts a person's recording of the tab (D-5). Throws `tab_not_live`, `recording_active` (the tab
 * already records) or `recording_busy` (another tab has the user recording; the message names it).
 */
export async function startUserRecording(
  tab: ServerTab,
  input: { readonly keyStyle: 'mac' | 'pc' },
  deps: UserRecordingDeps,
): Promise<{ startedAt: string; endsAt: string; frameRate: BrowserRecordingFrameRate; showInput: boolean }> {
  if (tab.closing || tab.page.isClosed()) throw BrowserCaptureError.of('tab_not_live');
  if (recordingOf(tab) || active?.tab === tab) throw BrowserCaptureError.of('recording_active');
  if (active) throw BrowserCaptureError.of('recording_busy', { title: await tabTitle(active.tab) });
  const url = tab.page.url();
  const recording: ActiveRecording = {
    tab,
    deps,
    pageUrl: isDocumentUrl(url) ? documentAddressOf(url) : url,
    label: screenshotLabel(url),
    started: false,
    release: () => undefined,
    drainTimer: undefined,
    limitTimer: undefined,
    ending: null,
  };
  // Reserved before the first await, so a second start cannot slip in (D-8a).
  active = recording;
  const settings = deps.settings();
  const store = deps.store ?? defaultStore;
  const now = deps.now();
  try {
    await store.prune({ home: deps.home, now, retentionDays: settings.retentionDays }).catch(() => undefined);
    recording.release = await deps.protect(tab.tabId);
    const { startedAt } = await beginRecording(tab, {
      by: 'user',
      owner: 'operator',
      frameRate: settings.frameRate,
      showInput: settings.showInput,
      keyStyle: input.keyStyle,
      partPath: await store.newPart(deps.home),
      maxBytes: BROWSER_USER_RECORDING_MAX_BYTES,
      now,
      ...(deps.append ? { append: deps.append } : {}),
    });
    recording.started = true;
    recording.drainTimer = setInterval(() => {
      void drainRecording(tab)
        ?.then((drained) => {
          if (drained.truncated) void end(recording, 'size_limit').catch(() => undefined);
        })
        .catch(() => undefined);
    }, RECORDING_DRAIN_MS);
    recording.limitTimer = setTimeout(() => void end(recording, 'duration_limit').catch(() => undefined), BROWSER_USER_RECORDING_MAX_MS);
    // A closed tab, a freed page or a crash replacement closes this page.
    tab.page.once('close', () => void end(recording, tab.crash ? 'page_replaced' : 'tab_closed').catch(() => undefined));
    pushChromeOutput(tab, recordingStateOf(tab));
    return {
      startedAt,
      endsAt: new Date(Date.parse(startedAt) + BROWSER_USER_RECORDING_MAX_MS).toISOString(),
      frameRate: settings.frameRate,
      showInput: settings.showInput,
    };
  } catch (error) {
    recording.release();
    if (active === recording) active = null;
    throw error;
  }
}

/** Stops the tab's user recording and saves it; `recording_not_active` when it has none. */
export function stopUserRecording(tab: ServerTab): Promise<{ capture: BrowserCapture; truncated: boolean }> {
  if (!active || active.tab !== tab || !active.started) return Promise.reject(BrowserCaptureError.of('recording_not_active'));
  return end(active, 'stopped');
}

/** Test seam: the tab of the running user recording. */
export function activeUserRecordingTab(): ServerTab | null {
  return active?.tab ?? null;
}

/** Tells each viewer about the tab's recording when it attaches. */
export const feature: TabChromeFeature = {
  onAttach: async (tab, viewer) => {
    viewer.push(recordingStateOf(tab));
  },
};
