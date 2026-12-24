/**
 * PageStatusSync (PAN-7177) — keeps the small status answers current without
 * polling them: disk alert, sound control, pauses, sign-ins and the like.
 * Mounted once per page, beside the app. Renders nothing.
 *
 * `useWatchedAnswers` reads `GET /api/page-status` when something changed. The
 * server checks the answers, and names each new revision, only while a page holds
 * `pan.subscribePageStatus`. This holds it while the tab is visible, so a tab
 * left open in the background costs the server nothing, and it reads once when
 * the tab is shown.
 *
 * The server says how old each answer is, and an answer goes into its reader's cache
 * only when it was read later than what the page holds: right after a click on
 * Mute, an older shared answer must not turn the sound back on.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { WS_METHODS } from '@overdeck/contracts';
import type { Stream } from 'effect';
import { useConnectionState } from '../lib/connectionState';
import { DISK_ALERT_QUERY_KEY } from '../lib/diskAlert';
import { HARNESS_AUTO_UPDATE_QUERY_KEY } from '../lib/harnessAutoUpdate';
import { applyWatchedNotificationPause } from '../lib/notificationPause';
import { usePageStatusPush } from '../lib/pageStatusPush';
import { useWatchedAnswers, type WatchedBody } from '../lib/useWatchedAnswers';
import { getTransport, type PanRpcProtocolClient } from '../lib/wsTransport';
import { DEACON_PAUSE_QUERY_KEY } from './DeaconPauseToggle';
import { DEFT_ISSUES_QUERY_KEY } from './deft/queries';
import { TTS_CONTROL_QUERY_KEY } from './tts/ttsControlModel';

export const PAGE_STATUS_QUERY_KEY = ['page-status'] as const;

const QUERY_KEYS: Record<string, readonly string[]> = {
  diskAlert: DISK_ALERT_QUERY_KEY,
  ttsControl: TTS_CONTROL_QUERY_KEY,
  strandedSessions: ['claude-account-stranded'],
  deaconPause: DEACON_PAUSE_QUERY_KEY,
  linearMcpAuth: ['linear-mcp-auth'],
  codexAuth: ['codex-auth-status'],
  deftIssues: DEFT_ISSUES_QUERY_KEY,
  cliproxy: ['cliproxy-status'],
  syncStatus: ['sync-status'],
  trackerStatus: ['tracker-status'],
  harnessAutoUpdate: HARNESS_AUTO_UPDATE_QUERY_KEY,
  deployStaleness: ['deploy-staleness'],
  workspaceRegistry: ['workspace-registry'],
};

function applyStatus(client: QueryClient, { feeds, ages = {} }: WatchedBody, askedAt: number): void {
  for (const [name, age] of Object.entries(ages)) {
    // The server read it at this time or later.
    const readAt = askedAt - age;
    if (name === 'notificationPause') applyWatchedNotificationPause(feeds[name], readAt);
    const queryKey = QUERY_KEYS[name];
    const held = queryKey && client.getQueryState(queryKey);
    if (!queryKey || (held?.dataUpdatedAt ?? 0) >= readAt) continue;
    if (name in feeds) {
      // The page is reading this one itself, for example after a click: that answer is the newer one.
      if (held?.fetchStatus !== 'fetching') client.setQueryData(queryKey, feeds[name], { updatedAt: readAt });
    } else {
      // A large answer: only the time of its last change is here, and its own route has the rest.
      void client.invalidateQueries({ queryKey, exact: true });
    }
  }
}

function onVisibilityChange(changed: () => void): () => void {
  document.addEventListener('visibilitychange', changed);
  return () => document.removeEventListener('visibilitychange', changed);
}
const isVisible = (): boolean => document.visibilityState !== 'hidden';

export function PageStatusSync() {
  const client = useQueryClient();
  const visible = useSyncExternalStore(onVisibilityChange, isVisible);
  const streamLive = useConnectionState((state) => state.streamLive);
  const [revision, setRevision] = useState<number | null>(null);
  const answer = useWatchedAnswers({
    path: '/api/page-status',
    queryKey: PAGE_STATUS_QUERY_KEY,
    revision,
    apply: (body, askedAt) => applyStatus(client, body, askedAt),
    paused: !visible,
  });
  // The phone app can be newer than its server, and a server that does not know the method ends every
  // stream on the socket. One that has answered the route knows it.
  const watching = visible && streamLive && answer !== null;
  useEffect(() => {
    if (!watching) return;
    return getTransport().subscribe(
      (rpc) => (rpc as PanRpcProtocolClient)[WS_METHODS.subscribePageStatus]({}) as unknown as Stream.Stream<{ revision: number }, Error, never>,
      (change) => setRevision(change.revision),
    );
  }, [watching]);
  useEffect(() => {
    usePageStatusPush.setState({ pushed: new Set(Object.keys(answer?.ages ?? {})) });
    return () => usePageStatusPush.setState({ pushed: new Set() });
  }, [answer]);
  return null;
}
