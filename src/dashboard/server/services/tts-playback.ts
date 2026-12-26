import { isNotificationsPaused } from '../../../lib/notifications/pause.js';
import { isTtsMuted } from '../../../lib/tts-control.js';
import { resolveAndSpeak } from '../../../lib/tts-speak.js';
import { initEventStore, type StoredEvent } from '../event-store.js';
import { wakePageStatus } from './page-status-wake.js';
import { getTtsRuntimeConfig } from './tts-runtime-config.js';

const MAX_TTS_QUEUE_LENGTH = 20;

interface TtsPlaybackState {
  unsubscribe: (() => void) | null;
  startPromise: Promise<void> | null;
  queue: StoredEvent[];
  processing: boolean;
}

interface ActivityTtsPayload {
  utterance?: unknown;
  priority?: unknown;
  issueId?: unknown;
  source?: unknown;
  eventType?: unknown;
}

const state: TtsPlaybackState = {
  unsubscribe: null,
  startPromise: null,
  queue: [],
  processing: false,
};

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function eventPriority(event: StoredEvent): number | undefined {
  const payload = event.payload as ActivityTtsPayload;
  return typeof payload.priority === 'number' ? payload.priority : undefined;
}

function dropIndexForFullQueue(queue: StoredEvent[], incomingPriority: number): number | undefined {
  const infoIndex = queue.findIndex((event) => (eventPriority(event) ?? 1) >= 2);
  if (infoIndex >= 0) return infoIndex;

  let candidateIndex = 0;
  let candidatePriority = eventPriority(queue[0]!) ?? 1;
  for (let index = 1; index < queue.length; index += 1) {
    const priority = eventPriority(queue[index]!) ?? 1;
    if (priority > candidatePriority) {
      candidateIndex = index;
      candidatePriority = priority;
    }
  }

  return incomingPriority < candidatePriority ? candidateIndex : undefined;
}

async function speakActivityTts(event: StoredEvent): Promise<void> {
  const config = getTtsRuntimeConfig();
  if (!config.enabled) return;

  const payload = event.payload as ActivityTtsPayload;
  if (typeof payload.utterance !== 'string' || payload.utterance.trim().length === 0) return;

  try {
    const result = await resolveAndSpeak({
      text: payload.utterance,
      source: optionalString(payload.source),
      eventType: optionalString(payload.eventType),
      issueId: optionalString(payload.issueId),
      priority: typeof payload.priority === 'number' ? payload.priority : undefined,
    }, { config });

    if (result === 'spoken') {
      wakePageStatus('ttsControl');
    } else if (result === 'daemon-unavailable') {
      console.warn('[tts-playback] TTS daemon unavailable');
    }
  } catch (error) {
    console.warn('[tts-playback] Playback failed', error);
  }
}

async function drainQueue(): Promise<void> {
  if (state.processing) return;
  state.processing = true;

  try {
    while (state.queue.length > 0 && getTtsRuntimeConfig().enabled) {
      // PAN-6264 / PAN-6650: a notification pause or a global TTS mute that starts mid-queue
      // drops the rest of the queue.
      if (isNotificationsPaused() || isTtsMuted()) {
        state.queue = [];
        break;
      }
      const event = state.queue.shift();
      if (event) await speakActivityTts(event);
    }

    if (!getTtsRuntimeConfig().enabled) {
      state.queue = [];
    }
  } finally {
    state.processing = false;
  }
}

// Lifecycle event types that the announce-lifecycle toggle controls. These are
// the planning/work agent start+finish announcements added so the operator
// hears the substrate breathe without watching the dashboard. Toggle off via
// `tts.lifecycle = false` in overdeck.yaml when the announcements are noisy.
const LIFECYCLE_EVENT_TYPES = new Set([
  'planning.started',
  'planning.finalized',
  'workAgent.started',
  'workAgent.finished',
]);

function enqueueActivityTts(event: StoredEvent): void {
  const config = getTtsRuntimeConfig();
  if (!config.enabled) return;
  // PAN-6264: paused announcements are dropped, never queued for later.
  if (isNotificationsPaused()) return;
  // PAN-6650: muted announcements are dropped, never queued.
  if (isTtsMuted()) return;

  if (event.type === 'activity.tts') {
    const eventType = (event.payload as { eventType?: string } | undefined)?.eventType;
    if (eventType && LIFECYCLE_EVENT_TYPES.has(eventType) && config.lifecycle === false) {
      return;
    }
  }

  if (state.queue.length >= MAX_TTS_QUEUE_LENGTH) {
    const priority = eventPriority(event) ?? 1;
    if (config.dropInfoWhenFull && priority >= 2) return;
    const dropIndex = config.dropInfoWhenFull ? dropIndexForFullQueue(state.queue, priority) : 0;
    if (dropIndex === undefined) return;
    state.queue.splice(dropIndex, 1);
  }

  state.queue.push(event);
  void drainQueue();
}

/** PAN-6650: drop every queued announcement (muting stops what is queued, not only what is playing). */
export function clearTtsPlaybackQueue(): void {
  state.queue = [];
}

function onEvent(event: StoredEvent): void {
  if (event.type !== 'activity.tts') return;
  enqueueActivityTts(event);
}

export async function startTtsPlayback(): Promise<void> {
  if (state.unsubscribe) return;
  if (state.startPromise) return state.startPromise;

  if (!getTtsRuntimeConfig().enabled) {
    console.log('[tts-playback] Disabled (tts.enabled=false)');
    return;
  }

  state.startPromise = (async () => {
    const store = await initEventStore();
    if (state.unsubscribe) return;
    state.unsubscribe = store.subscribe(onEvent);
    console.log('[tts-playback] Started');
  })();

  try {
    await state.startPromise;
  } finally {
    state.startPromise = null;
  }
}

export function stopTtsPlayback(): void {
  state.queue = [];
  if (state.unsubscribe) {
    state.unsubscribe();
    state.unsubscribe = null;
  }
}

/**
 * True when the in-process TTS playback subscriber is active.
 * Used by the health endpoint so the dashboard can report TTS status
 * based on the in-process service that actually drives playback now,
 * rather than the legacy external daemon at port 8787 (which most
 * installs don't run).
 */
export function isTtsPlaybackRunning(): boolean {
  return state.unsubscribe !== null;
}

export async function syncTtsPlaybackWithConfig(): Promise<void> {
  if (getTtsRuntimeConfig().enabled) {
    await startTtsPlayback();
  } else {
    stopTtsPlayback();
  }
}
