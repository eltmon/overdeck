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
 * The stream names what changed (PAN-7355). For a large answer the page reads only
 * that answer's own route, and only when the page shows it. A small answer, a name
 * this page does not know, and a message without names (an older server, or an
 * answer that came or went) cause a read of `GET /api/page-status`. Whether
 * Overdeck speaks comes as a value, so speech causes no request.
 *
 * The server says how old each answer is, and an answer goes into its reader's cache
 * only when it was read later than what the page holds: right after a click on
 * Mute, an older shared answer must not turn the sound back on.
 */
import { useEffect, useRef, useState } from 'react';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { WS_METHODS } from '@overdeck/contracts';
import type { Stream } from 'effect';
import { useConnectionState } from '../lib/connectionState';
import { DISK_ALERT_QUERY_KEY } from '../lib/diskAlert';
import { FLYWHEEL_STATUS_QUERY_KEY } from '../lib/flywheelApi';
import { HARNESS_AUTO_UPDATE_QUERY_KEY } from '../lib/harnessAutoUpdate';
import { applyWatchedNotificationPause } from '../lib/notificationPause';
import { NETWORK_STATUS_QUERY_KEY } from '../lib/networkStatus';
import { usePageStatusPush } from '../lib/pageStatusPush';
import { refetchWhenShown } from '../lib/refetchWhenShown';
import { useTabVisible } from '../lib/tabVisible';
import { useWatchedAnswers, type WatchedBody } from '../lib/useWatchedAnswers';
import { getTransport, type PanRpcProtocolClient } from '../lib/wsTransport';
import { applyScheduledStamps } from './chat/scheduledMessages';
import { DEACON_PAUSE_QUERY_KEY } from './DeaconPauseToggle';
import { DEFT_ISSUES_QUERY_KEY } from './deft/queries';
import { MACHINES_QUERY_KEY } from './Settings/anywhere/machinesApi';
import { GITHUB_APP_QUERY_KEY } from './Settings/sections/githubAppApi';
import { TTS_CONTROL_QUERY_KEY, type TtsControlSnapshot } from './tts/ttsControlModel';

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
  network: NETWORK_STATUS_QUERY_KEY,
};

/** The large answers: each is read from its own route. A key can be the prefix of several queries. */
const OWN_ROUTE_KEYS: Record<string, readonly string[]> = {
  workspaceRegistry: ['workspace-registry'],
  conversations: ['conversations'],
  systemHealth: ['system-health'],
  machines: MACHINES_QUERY_KEY,
  githubApp: GITHUB_APP_QUERY_KEY,
  conversationSearch: ['conversation-search-status'],
  mergeTrain: ['uat-generations'],
  deckProjects: ['command-deck-projects'],
  sessionTrees: ['session-trees'],
  flywheelStatus: FLYWHEEL_STATUS_QUERY_KEY,
};

interface StatusChange {
  revision: number;
  changed?: readonly string[];
  speaking?: boolean;
}

function applyStatus(client: QueryClient, { feeds, ages = {} }: WatchedBody, askedAt: number): void {
  for (const [name, age] of Object.entries(ages)) {
    // The server read it at this time or later.
    const readAt = askedAt - age;
    if (name === 'notificationPause') applyWatchedNotificationPause(feeds[name], readAt);
    if (name === 'scheduledMessages' && name in feeds) applyScheduledStamps(feeds[name] as Record<string, string>);
    const ownRouteKey = OWN_ROUTE_KEYS[name];
    if (ownRouteKey) {
      // Only the time of its last change is here. Read again what the page read before that.
      void client.invalidateQueries({ queryKey: ownRouteKey, predicate: ({ state }) => state.dataUpdatedAt < readAt });
      continue;
    }
    const queryKey = QUERY_KEYS[name];
    const held = queryKey && client.getQueryState(queryKey);
    if (!queryKey || !(name in feeds) || (held?.dataUpdatedAt ?? 0) >= readAt) continue;
    // The page is reading this one itself, for example after a click: that answer is the newer one.
    if (held?.fetchStatus !== 'fetching') client.setQueryData(queryKey, feeds[name], { updatedAt: readAt });
  }
}

/** Read the own route of each large answer that changed. Returns whether the shared answers must be read too. */
function readChanged(client: QueryClient, { changed }: StatusChange): boolean {
  if (!changed) return true;
  const { pushed } = usePageStatusPush.getState();
  for (const name of changed) {
    const queryKey = OWN_ROUTE_KEYS[name];
    // The page polls an answer that is not pushed, or may not read it.
    if (queryKey && pushed.has(name)) void client.invalidateQueries({ queryKey });
  }
  return changed.some((name) => !(name in OWN_ROUTE_KEYS));
}

function applySpeaking(client: QueryClient, speaking: boolean): void {
  const held = client.getQueryState<TtsControlSnapshot>(TTS_CONTROL_QUERY_KEY);
  if (!held?.data || held.data.speaking === speaking) return;
  // Only this field is new. With a new time, a shared answer read just before, such as a mute from another tab, would be dropped.
  client.setQueryData(TTS_CONTROL_QUERY_KEY, { ...held.data, speaking }, { updatedAt: held.dataUpdatedAt });
}

/** The server's workspace route keeps a probe of the app this long, so a read right after a change can still show the old one. */
const STACK_PROBE_KEPT_MS = 35_000;

/** Reads the workspace of each issue whose stack changed, now and once more after the server's probe is new. */
function useStackChanges(client: QueryClient): (stacks: Readonly<Record<string, string>>) => void {
  const last = useRef<Readonly<Record<string, string>> | null>(null);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const running = timers.current;
    return () => { for (const timer of running) clearTimeout(timer); };
  }, []);
  return (stacks) => {
    const before = last.current;
    last.current = stacks;
    if (!before) return;
    const changed = Object.keys({ ...before, ...stacks }).filter((issueId) => before[issueId] !== stacks[issueId]);
    if (changed.length === 0) return;
    const read = () => { for (const issueId of changed) refetchWhenShown(client, { queryKey: ['workspace', issueId] }); };
    read();
    const timer = setTimeout(() => { timers.current.delete(timer); read(); }, STACK_PROBE_KEPT_MS);
    timers.current.add(timer);
  };
}

export function PageStatusSync() {
  const client = useQueryClient();
  const applyStacks = useStackChanges(client);
  const visible = useTabVisible();
  const streamLive = useConnectionState((state) => state.streamLive);
  const [revision, setRevision] = useState<number | null>(null);
  const answer = useWatchedAnswers({
    path: '/api/page-status',
    queryKey: PAGE_STATUS_QUERY_KEY,
    revision,
    apply: (body, askedAt) => {
      applyStatus(client, body, askedAt);
      if ('workspaceStacks' in body.feeds) applyStacks(body.feeds.workspaceStacks as Record<string, string>);
    },
    paused: !visible,
  });
  // The phone app can be newer than its server, and a server that does not know the method ends every
  // stream on the socket. One that has answered the route knows it.
  const watching = visible && streamLive && answer !== null;
  useEffect(() => {
    if (!watching) return;
    return getTransport().subscribe(
      (rpc) => (rpc as PanRpcProtocolClient)[WS_METHODS.subscribePageStatus]({}) as unknown as Stream.Stream<StatusChange, Error, never>,
      (change) => {
        if (change.speaking !== undefined) applySpeaking(client, change.speaking);
        if (readChanged(client, change)) setRevision(change.revision);
      },
    );
  }, [client, watching]);
  useEffect(() => {
    usePageStatusPush.setState({ pushed: new Set(Object.keys(answer?.ages ?? {})) });
    return () => usePageStatusPush.setState({ pushed: new Set() });
  }, [answer]);
  return null;
}
