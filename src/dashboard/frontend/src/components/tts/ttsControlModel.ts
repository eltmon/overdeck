/**
 * ttsControlModel.ts — data, state rules and the hook behind the top-bar TTS control (PAN-6650).
 *
 * Mute and volume are machine-wide server state (D1): the audio plays only on the host, so one
 * speaker has one mute. `GET /api/tts/control` reports mute, volume, speaking and daemon state;
 * `PUT /api/tts/control` changes mute (stopping current speech) or volume (applied to current
 * speech). `deriveTtsControlView` turns a snapshot into the one visual state the control shows,
 * in the D13 order: off → muted → paused → unavailable → speaking → idle.
 */
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { fetchWithTimeout } from '../../lib/apiFetch';
import { formatPausedUntil, useNotificationPauseView } from '../../lib/notificationPause';
import { isPageStatusPushed, usePageStatusPush } from '../../lib/pageStatusPush';
import { useDashboardStore } from '../../lib/store';

export const TTS_CONTROL_QUERY_KEY = ['tts-control'] as const;

/** Dispatched on `window` after the top bar changes the volume; detail `{ volume: number }`. */
export const TTS_CONTROL_CHANGED_EVENT = 'overdeck:tts-control-changed';

export type TtsDaemonPhase = 'stopped' | 'starting' | 'healthy' | 'unhealthy';

/** Mirrors the server's `TtsControlState` (src/dashboard/server/routes/tts.ts). */
export interface TtsControlSnapshot {
  enabled: boolean;
  muted: boolean;
  volume: number;
  speaking: boolean;
  mutedIssueCount: number;
  daemon: {
    phase: TtsDaemonPhase;
    error?: string;
    model?: string;
    queueDepth?: number;
    pid: number | null;
    gpuMemoryUsedMb?: number;
  };
}

export interface TtsControlUpdate {
  muted?: boolean;
  volume?: number;
}

/** A failed TTS control request, with its HTTP status (0 when the request never got an answer). */
export class TtsControlRequestError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'TtsControlRequestError';
    this.status = status;
  }
}

const DAEMON_PHASES: readonly string[] = ['stopped', 'starting', 'healthy', 'unhealthy'];

/** True when `value` has the fields the control reads; anything else must not reach the render. */
export function isTtsControlSnapshot(value: unknown): value is TtsControlSnapshot {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const daemon = record.daemon as Record<string, unknown> | null | undefined;
  return typeof record.enabled === 'boolean'
    && typeof record.muted === 'boolean'
    && typeof record.volume === 'number'
    && typeof record.speaking === 'boolean'
    && typeof record.mutedIssueCount === 'number'
    && typeof daemon === 'object' && daemon !== null
    && typeof daemon.phase === 'string' && DAEMON_PHASES.includes(daemon.phase)
    && (daemon.pid === null || typeof daemon.pid === 'number');
}

async function readControlResponse(response: Response): Promise<TtsControlSnapshot> {
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: unknown } | null;
    const message = typeof body?.error === 'string' ? body.error : response.statusText || `HTTP ${response.status}`;
    throw new TtsControlRequestError(message, response.status);
  }
  const body: unknown = await response.json().catch(() => null);
  // A server or proxy that answers 200 with another shape (an older build, a catch-all route)
  // counts as a failed read: the control shows its warning state instead of crashing the page.
  if (!isTtsControlSnapshot(body)) throw new TtsControlRequestError('unexpected TTS control response', response.status);
  return body;
}

export async function fetchTtsControl(): Promise<TtsControlSnapshot> {
  return readControlResponse(await fetchWithTimeout('/api/tts/control'));
}

export async function putTtsControl(update: TtsControlUpdate): Promise<TtsControlSnapshot> {
  return readControlResponse(await fetchWithTimeout('/api/tts/control', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(update),
  }));
}

/** A 401 or 403: this credential may not read TTS control, so the control hides instead of warning. */
function isForbidden(error: unknown): boolean {
  return error instanceof TtsControlRequestError && (error.status === 401 || error.status === 403);
}

export type TtsControlVisualState = 'off' | 'muted' | 'paused' | 'unavailable' | 'speaking' | 'idle';

export interface TtsControlView {
  state: TtsControlVisualState;
  glyph: 'off' | 'muted' | 'level-0' | 'level-1' | 'level-2';
  tone: 'muted' | 'foreground' | 'warning';
  pressed: boolean;
  animate: boolean;
  statusText: string;
  muteLabel: string;
}

export interface TtsControlViewInput {
  snapshot: TtsControlSnapshot | undefined;
  failed: boolean;
  pause: { paused: boolean; until: string | null };
  formatUntil: (until: string) => string;
}

function daemonSentence(daemon: TtsControlSnapshot['daemon']): string {
  if (daemon.phase === 'starting') return 'The TTS daemon is starting.';
  return `The TTS daemon is not running${daemon.error ? `: ${daemon.error}` : ''}.`;
}

function volumeGlyph(volume: number | undefined): TtsControlView['glyph'] {
  const level = volume ?? 1;
  if (level === 0) return 'level-0';
  return level < 0.5 ? 'level-1' : 'level-2';
}

function resolveState(input: TtsControlViewInput): TtsControlVisualState {
  const { snapshot, failed, pause } = input;
  if (failed || !snapshot) return 'unavailable';
  if (!snapshot.enabled) return 'off';
  if (snapshot.muted) return 'muted';
  if (pause.paused) return 'paused';
  if (snapshot.daemon.phase !== 'healthy') return 'unavailable';
  return snapshot.speaking ? 'speaking' : 'idle';
}

function resolveStatusText(state: TtsControlVisualState, input: TtsControlViewInput): string {
  const { snapshot, failed, pause, formatUntil } = input;
  if (failed) return 'Could not read the TTS status.';
  if (!snapshot) return 'Checking TTS…';
  switch (state) {
    case 'off':
      return 'TTS is off. Turn it on in TTS settings.';
    case 'muted': {
      const base = 'Muted. New announcements are dropped, not saved for later.';
      return snapshot.daemon.phase === 'healthy' ? base : `${base} ${daemonSentence(snapshot.daemon)}`;
    }
    case 'paused':
      return pause.until
        ? `Paused with notifications until ${formatUntil(pause.until)}.`
        : 'Paused with notifications until you resume them.';
    case 'unavailable':
      return `${daemonSentence(snapshot.daemon)} Announcements are not spoken.`;
    case 'speaking':
      return 'Speaking now.';
    case 'idle':
      return 'On. Waiting for the next announcement.';
  }
}

/** The one visual state the top-bar control shows for a snapshot (D13, D14, D16). */
export function deriveTtsControlView(input: TtsControlViewInput): TtsControlView {
  const { snapshot, failed } = input;
  const state = resolveState(input);
  const daemonDown = snapshot?.enabled === true
    && (snapshot.daemon.phase === 'stopped' || snapshot.daemon.phase === 'unhealthy');
  const glyph: TtsControlView['glyph'] = state === 'off'
    ? 'off'
    : state === 'muted' || state === 'paused'
      ? 'muted'
      : volumeGlyph(snapshot?.volume);
  const tone: TtsControlView['tone'] = failed || daemonDown
    ? 'warning'
    : state === 'speaking' || state === 'muted'
      ? 'foreground'
      : 'muted';
  return {
    state,
    glyph,
    tone,
    pressed: state === 'muted',
    animate: state === 'speaking',
    statusText: resolveStatusText(state, input),
    muteLabel: snapshot?.muted ? 'Unmute text-to-speech' : 'Mute text-to-speech',
  };
}

const IDLE_POLL_MS = 10_000;
const ACTIVE_POLL_MS = 1_000;
/** After a new announcement, poll fast for this long: one refetch can race the server's POST to the daemon. */
const ANNOUNCEMENT_BURST_MS = 5_000;
const VOLUME_DEBOUNCE_MS = 200;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface UseTtsControlResult {
  snapshot: TtsControlSnapshot | undefined;
  failed: boolean;
  /** True when this credential may not read TTS control (401/403): render nothing. */
  hidden: boolean;
  view: TtsControlView;
  /** The slider value while a volume change is waiting to be saved; null otherwise. */
  draftVolume: number | null;
  setMuted: (next: boolean) => void;
  setVolume: (volume: number) => void;
}

/**
 * `menuOpen`: the menu shows the daemon's queue and video memory, which the server does not push (PAN-7177).
 * While the control is pushed, `PageStatusSync` also writes the start and end of speech, so speech causes no
 * request (PAN-7355).
 */
export function useTtsControl(menuOpen = false): UseTtsControlResult {
  const queryClient = useQueryClient();
  const burstUntilRef = useRef(0);
  const pushed = usePageStatusPush((state) => state.pushed.has('ttsControl'));
  const query = useQuery({
    queryKey: TTS_CONTROL_QUERY_KEY,
    queryFn: fetchTtsControl,
    retry: false,
    refetchInterval: (current) => {
      if (isForbidden(current.state.error)) return false;
      if (pushed && !menuOpen) return false;
      return current.state.data?.speaking || Date.now() < burstUntilRef.current ? ACTIVE_POLL_MS : IDLE_POLL_MS;
    },
    refetchOnWindowFocus: !pushed,
  });

  // A new announcement reached the store: refetch now and poll fast for a few seconds (D7), unless the server pushes.
  // A partial store state (tests, an early snapshot) may lack ttsActivity, as ActivityPanel also allows.
  const latestTtsId = useDashboardStore((s) => ((s.ttsActivity as unknown[] | undefined)?.[0] as { id?: string } | undefined)?.id);
  const lastSeenTtsIdRef = useRef(latestTtsId);
  useEffect(() => {
    if (latestTtsId === undefined || latestTtsId === lastSeenTtsIdRef.current) return;
    lastSeenTtsIdRef.current = latestTtsId;
    if (isPageStatusPushed('ttsControl')) return;
    burstUntilRef.current = Date.now() + ANNOUNCEMENT_BURST_MS;
    void queryClient.invalidateQueries({ queryKey: TTS_CONTROL_QUERY_KEY });
  }, [latestTtsId, queryClient]);

  const pause = useNotificationPauseView();

  const muteMutation = useMutation({
    mutationFn: (next: boolean) => putTtsControl({ muted: next }),
    onMutate: async (next: boolean) => {
      await queryClient.cancelQueries({ queryKey: TTS_CONTROL_QUERY_KEY });
      const previous = queryClient.getQueryData<TtsControlSnapshot>(TTS_CONTROL_QUERY_KEY);
      if (previous) {
        queryClient.setQueryData<TtsControlSnapshot>(TTS_CONTROL_QUERY_KEY, {
          ...previous,
          muted: next,
          speaking: next ? false : previous.speaking,
        });
      }
      return { previous };
    },
    onError: (error, next, context) => {
      if (context?.previous) queryClient.setQueryData(TTS_CONTROL_QUERY_KEY, context.previous);
      toast.error(`Could not ${next ? 'mute' : 'unmute'} text-to-speech: ${errorMessage(error)}`);
    },
    onSuccess: (snapshot) => {
      queryClient.setQueryData(TTS_CONTROL_QUERY_KEY, snapshot);
    },
  });

  const [draftVolume, setDraftVolume] = useState<number | null>(null);
  const volumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const volumeMutation = useMutation({
    mutationFn: (volume: number) => putTtsControl({ volume }),
    onSuccess: (snapshot, volume) => {
      queryClient.setQueryData(TTS_CONTROL_QUERY_KEY, snapshot);
      // Keep a newer drag that started while this save was in flight.
      setDraftVolume((current) => (current === volume ? null : current));
      // A Settings page opened later seeds its form from this cache, so it must not hold the old volume.
      queryClient.setQueryData<{ tts?: Record<string, unknown> } | undefined>(['settings'], (prev) => (
        prev ? { ...prev, tts: { ...prev.tts, volume } } : prev
      ));
      window.dispatchEvent(new CustomEvent(TTS_CONTROL_CHANGED_EVENT, { detail: { volume } }));
    },
    onError: (error, volume) => {
      setDraftVolume((current) => (current === volume ? null : current));
      toast.error(`Could not change the TTS volume: ${errorMessage(error)}`);
    },
  });

  useEffect(() => () => {
    if (volumeTimerRef.current !== null) clearTimeout(volumeTimerRef.current);
  }, []);

  const snapshot = query.data;
  const hidden = isForbidden(query.error);
  const failed = query.isError && !hidden;
  const view = deriveTtsControlView({ snapshot, failed, pause, formatUntil: (until) => formatPausedUntil(until) });

  return {
    snapshot,
    failed,
    hidden,
    view,
    draftVolume,
    setMuted: (next) => muteMutation.mutate(next),
    setVolume: (volume) => {
      setDraftVolume(volume);
      if (volumeTimerRef.current !== null) clearTimeout(volumeTimerRef.current);
      volumeTimerRef.current = setTimeout(() => {
        volumeTimerRef.current = null;
        volumeMutation.mutate(volume);
      }, VOLUME_DEBOUNCE_MS);
    },
  };
}
