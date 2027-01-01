/**
 * PAN-6218 WI-8: the Bots page at `/bots`. One row per bot platform, a status line that says
 * whether this machine is reachable from the internet, and one dialog for consent and gates.
 * PAN-8186: above them, the bots Overdeck keeps itself (`identity-create.tsx`).
 * PAN-8187: and who may ask them, with the steps that wait for the operator (`authority-review.tsx`).
 * PAN-8190: and what the bots promised to do (`items-board.tsx`), at `/bots?view=items`.
 * PAN-8192: and the rules that give them work by themselves (`automation-history.tsx`), at `/bots?view=rules`.
 * PAN-8194: and the accounts people can ask them from (`routes-connections.tsx`), at `/bots?view=accounts`.
 * PAN-8198: and the rooms in which several of them talk with people (`rooms-list.tsx`), at `/bots?view=rooms`.
 * PAN-8199: and the ready-made jobs, and taking over bots from other tools (`library-gallery.tsx`), at `/bots?view=library`.
 * PAN-8200: all of them stand beside the list of bots, rooms and folders (`surfaces-navigation.tsx`). `/bots?client=<id>` opens one that was connected.
 * PAN-8191: and the way to send them an issue or a pull request (`work-send.tsx`), at `/bots?send=<address>`.
 *
 * Every query uses the same key and query function Settings → Anywhere and Needs you use
 * (FR-11), so the page shares their cache and polls nothing extra. Rows are built by
 * `groupByRow`, so every connection and request appears in exactly one row (FR-13).
 *
 * `/bots?connect=<platform>` (FR-10, D-19): the link is captured when this module loads, before
 * App rewrites the URL, and consumed once. The page strips `connect` from the address bar, and
 * for a known platform runs the same `startConnect` a click runs, once the machine's queries have
 * loaded: unloaded facts must never read as "off" (a signed-in machine would get the sign-in
 * dialog, and a turn-on would claim a Public MCP that was already on). An unknown id shows a
 * notice and starts nothing (D-12).
 */
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNeedsYouPolling } from '../../lib/needsYouPush';
import { isPhonePage } from '../../lib/phonePage';

import { SignInArea } from '../Settings/anywhere/AccountCard';
import { ACCOUNT_QUERY_KEY, loadAccount, plansUrl } from '../Settings/anywhere/accountApi';
import {
  ANYWHERE_ENVIRONMENT_QUERY_KEY,
  ANYWHERE_MCP_RELAY_QUERY_KEY,
  ANYWHERE_PUBLIC_MCP_QUERY_KEY,
  ANYWHERE_STATUS_QUERY_KEY,
  fetchMcpSignInApprovals,
  loadAnywhereStatus,
  loadEnvironment,
  loadMcpRelay,
  loadMcpSignIns,
  loadPublicMcp,
  MCP_OAUTH_APPROVALS_QUERY_KEY,
  MCP_SIGN_INS_QUERY_KEY,
  type McpRelayStatus,
} from '../Settings/anywhere/anywhereApi';
import { BOT_PLATFORMS, type BotPlatform } from '../Settings/anywhere/botSnippets';
import {
  BOTS_ACCESS_REQUESTS_QUERY_KEY,
  BOTS_CONNECTORS_QUERY_KEY,
  BotsForbiddenError,
  fetchConnectorAccessRequests,
  loadConnectors,
} from '../Settings/anywhere/botsApi';
import { writeClipboard } from '../Settings/anywhere/connectMessage';
import { SharedAddressRow, showsSharedAddressRow } from '../Settings/anywhere/SharedAddressRow';
import formStyles from '../shared/ModalForm.module.css';
import { groupByRow } from './botAttribution';
import { BotConnectDialog } from './BotConnectDialog';
import { BOT_ROW_KIND, machineFacts, parseBotsLink, statusItems, type BotsLink, type StatusItem } from './botModel';
import { BotRow } from './BotRow';
import { markBotsHintSeen } from './botsHint';
import { otherRowActive, useBotsFlowStore } from './botsFlowStore';
import { HistoryManagedBotAutomation, ManagedBotRulesEntry } from './automation-history';
import { ReviewManagedBotAuthority } from './authority-review';
import { InboxManagedBotChats } from './chats-inbox';
import { SaveConversationAsBot } from './chats-save';
import { CreateManagedBotIdentity } from './identity-create';
import { BoardManagedBotItems, ManagedBotItemsEntry } from './items-board';
import { CardsManagedBotApps } from './apps-cards';
import { GalleryManagedBotLibrary } from './library-gallery';
import { useBotsAddress, useAskedAgain } from './managedBotChatsApi';
import { EditorManagedBotMemory } from './memory-editor';
import { ConnectionsManagedBotRoutes, ManagedBotRoutesEntry } from './routes-connections';
import { ListManagedBotRooms, ManagedBotRoomsEntry } from './rooms-list';
import { PeopleManagedBotRooms } from './rooms-people';
import { RoomManagedBotRooms } from './rooms-room';
import { ManagedBotUpkeepPage } from './upkeep-page';
import { ActivityManagedBotSurfaces } from './surfaces-activity';
import { DetailManagedBotSurfaces } from './surfaces-detail';
import { HomeManagedBotSurfaces } from './surfaces-home';
import { NavigationManagedBotSurfaces } from './surfaces-navigation';
import { WorkManagedBotSurfaces } from './surfaces-work';
import { SendManagedBotWork, SendManagedBotWorkEntry } from './work-send';

export const UNKNOWN_LINK_NOTICE = 'The link asked for a bot Overdeck does not know. Pick one below.';
export const FORBIDDEN_NOTICE = 'Only a browser on this machine can connect or manage bots.';
export const BOTS_TOGETHER_URL = 'https://botstogether.overdeck.ai';

const NO_LINK: BotsLink = { kind: 'none' };

// D-19: captured when the bundle loads, before any React effect can rewrite the URL.
let bootBotsLink: BotsLink =
  typeof window !== 'undefined' && window.location.pathname === '/bots' ? parseBotsLink(window.location.search) : NO_LINK;
let bootBotsLinkConsumed = false;

export function _setBootBotsLinkForTests(link: BotsLink): void {
  bootBotsLink = link;
  bootBotsLinkConsumed = false;
}

/** Removes `connect` from the address bar, keeping other parameters, the hash and history state. */
function stripConnectParam(): void {
  const params = new URLSearchParams(window.location.search);
  if (!params.has('connect')) return;
  params.delete('connect');
  const query = params.toString();
  window.history.replaceState(window.history.state, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`);
}

/** Refetch the relay every 3 s while it is turning on (the PublicMcpRelayPanel rule). */
const relayPolling = (data: McpRelayStatus | undefined): number | false =>
  data?.enabled && (data.state === 'connecting' || data.state === 'certificate') ? 3000 : false;

const DOT_CLASS: Record<StatusItem['tone'], string> = {
  neutral: 'bg-border',
  need: 'bg-warning',
  ok: 'bg-success',
};

/** `/bots?bot=<id>` are the chats with that bot, inside its page (`surfaces-detail.tsx`) with `&view=home`, `work`, `activity` and `automations`, `&view=memory` is what the bot knows and can use (PAN-8189), `&view=apps` the accounts connected for it (PAN-8197), `&view=upkeep` what it may spend (PAN-8193), `&view=job` where it comes from (PAN-8199), and `/bots?save=<conversation>` makes a bot of a conversation (PAN-8188). */
export function BotsPage() {
  return <NavigationManagedBotSurfaces><BotsPageOfAddress /></NavigationManagedBotSurfaces>;
}

function BotsPageOfAddress() {
  const { bot, chat, host, room, save, send, step, view } = useBotsAddress();
  if (save !== null) return <SaveConversationAsBot key={save} name={save} />;
  if (send !== null) return <SendManagedBotWork key={send} target={send} />;
  if (view === 'items') return <BoardManagedBotItems />;
  if (view === 'new-room') return <ListManagedBotRooms key="new" isNew />;
  if (view === 'rooms') return room === null ? <ListManagedBotRooms /> : <RoomManagedBotRooms key={room} room={{ id: room, host }} />;
  if (view === 'rules') return <HistoryManagedBotAutomation />;
  if (view === 'accounts') return <ConnectionsManagedBotRoutes />;
  // The desktop has the steps below the bots. A phone that opens a step shows the steps.
  if (view === 'approvals' && isPhonePage()) return <main className="px-4 pb-6"><ReviewManagedBotAuthority takeFocus step={step} /></main>;
  if (view === 'library' || view === 'import') return <GalleryManagedBotLibrary />;
  return bot === null ? <ManageBots view={view} /> : <DetailManagedBotSurfaces botId={bot}>{pageOfBot(bot, view, chat)}</DetailManagedBotSurfaces>;
}

function pageOfBot(bot: string, view: string | null, chat: string | null): ReactNode {
  switch (view) {
    case 'home': return <HomeManagedBotSurfaces key={bot} botId={bot} />;
    case 'work': return <WorkManagedBotSurfaces key={bot} botId={bot} />;
    case 'activity': return <ActivityManagedBotSurfaces key={bot} botId={bot} />;
    case 'automations': return <HistoryManagedBotAutomation key={bot} botId={bot} />;
    case 'job': return <GalleryManagedBotLibrary key={bot} />;
    case 'memory': return <EditorManagedBotMemory key={bot} botId={bot} />;
    case 'apps': return <CardsManagedBotApps key={bot} botId={bot} chatId={chat} />;
    case 'people': return <PeopleManagedBotRooms key={bot} botId={bot} />;
    case 'upkeep': return <ManagedBotUpkeepPage key={bot} botId={bot} />;
    default: return <InboxManagedBotChats />;
  }
}

function showHeading(heading: HTMLElement | null): void {
  heading?.scrollIntoView?.({ block: 'start' });
  heading?.focus({ preventScroll: true });
}

function ManageBots({ view }: { view: string | null }) {
  const queryClient = useQueryClient();
  const { client, step } = useBotsAddress();
  const askedAgain = useAskedAgain(({ times }) => times);
  const connectHeadingRef = useRef<HTMLHeadingElement>(null);
  // Every 2 s while an overdeck.ai sign-in is pending, as the account card polls.
  const account = useQuery({
    queryKey: ACCOUNT_QUERY_KEY,
    queryFn: loadAccount,
    refetchInterval: (query) => (query.state.data?.signIn.state === 'pending' ? 2000 : false),
  });
  const status = useQuery({ queryKey: ANYWHERE_STATUS_QUERY_KEY, queryFn: loadAnywhereStatus });
  const publicMcp = useQuery({ queryKey: ANYWHERE_PUBLIC_MCP_QUERY_KEY, queryFn: loadPublicMcp });
  const relay = useQuery({ queryKey: ANYWHERE_MCP_RELAY_QUERY_KEY, queryFn: loadMcpRelay, refetchInterval: (query) => relayPolling(query.state.data) });
  const environment = useQuery({ queryKey: ANYWHERE_ENVIRONMENT_QUERY_KEY, queryFn: loadEnvironment });
  const connectors = useQuery({ queryKey: BOTS_CONNECTORS_QUERY_KEY, queryFn: loadConnectors, refetchInterval: 5000, retry: false });
  const signIns = useQuery({ queryKey: MCP_SIGN_INS_QUERY_KEY, queryFn: loadMcpSignIns, refetchInterval: 5000, retry: false });
  const polling = useNeedsYouPolling();
  const approvals = useQuery({ queryKey: MCP_OAUTH_APPROVALS_QUERY_KEY, queryFn: ({ signal }) => fetchMcpSignInApprovals(signal), ...polling });
  const accessRequests = useQuery({
    queryKey: BOTS_ACCESS_REQUESTS_QUERY_KEY,
    queryFn: ({ signal }) => fetchConnectorAccessRequests(signal),
    ...polling,
  });

  const flows = useBotsFlowStore((state) => state.flows);
  const announcement = useBotsFlowStore((state) => state.announcement);
  const announceId = useBotsFlowStore((state) => state.announceId);
  const addonRefused = useBotsFlowStore((state) => state.addonRefused);
  const linkNotice = useBotsFlowStore((state) => state.linkNotice);
  const turnOffError = useBotsFlowStore((state) => state.turnOffError);
  const machineChanges = useBotsFlowStore((state) => state.machineChanges);
  const startConnect = useBotsFlowStore((state) => state.startConnect);
  const retry = useBotsFlowStore((state) => state.retry);
  const cancel = useBotsFlowStore((state) => state.cancel);
  const turnOffAddress = useBotsFlowStore((state) => state.turnOffAddress);
  const finishIfConnected = useBotsFlowStore((state) => state.finishIfConnected);
  const setLinkNotice = useBotsFlowStore((state) => state.setLinkNotice);

  const facts = machineFacts({ account: account.data, status: status.data, publicMcp: publicMcp.data, relay: relay.data, addonRefused });
  // Settled: loaded, or failed for good. Connect and a link wait for this.
  const ready = account.isFetched && status.isFetched && publicMcp.isFetched && relay.isFetched && environment.isFetched;
  const forbidden = connectors.error instanceof BotsForbiddenError;
  const env = environment.data ? { label: environment.data.label, serverVersion: environment.data.serverVersion, npmVersion: environment.data.npmVersion } : null;

  const addressPhaseHostedRows = (Object.keys(flows) as BotPlatform[]).filter(
    (platform) => flows[platform]?.phase === 'address' && BOT_ROW_KIND[platform] === 'hosted',
  );
  const groups = groupByRow({
    connectors: connectors.data?.connectors ?? [],
    signIns: signIns.data ?? [],
    accessRequests: accessRequests.data ?? [],
    approvals: approvals.data ?? [],
    addressPhaseHostedRows,
  });
  const allConnections = BOT_PLATFORMS.flatMap(({ id }) => groups[id].connections);

  // D-17: opening the page ends the footer icon's hint.
  useEffect(() => {
    markBotsHintSeen();
  }, []);

  // The store changed Public MCP or the relay: refresh what the status line reads.
  useEffect(() => {
    if (machineChanges === 0) return;
    for (const queryKey of [ANYWHERE_PUBLIC_MCP_QUERY_KEY, ANYWHERE_MCP_RELAY_QUERY_KEY, ANYWHERE_STATUS_QUERY_KEY]) {
      void queryClient.invalidateQueries({ queryKey });
    }
  }, [machineChanges, queryClient]);

  // D-15, D-15a: a connection that a waiting flow expects finishes it. Idempotent: a flow it
  // finishes is gone on the next run.
  useEffect(() => {
    for (const platform of Object.keys(flows) as BotPlatform[]) finishIfConnected(platform, allConnections);
  }, [flows, allConnections, finishIfConnected]);

  // FR-10, D-19: the link this page load arrived with, consumed once.
  const [link] = useState<BotsLink>(() => (bootBotsLinkConsumed ? NO_LINK : bootBotsLink));
  useEffect(() => {
    if (link.kind !== 'none') stripConnectParam();
  }, [link]);
  useEffect(() => {
    if (bootBotsLinkConsumed || link.kind === 'none') return;
    if (link.kind === 'unknown') {
      bootBotsLinkConsumed = true;
      setLinkNotice(UNKNOWN_LINK_NOTICE);
      return;
    }
    // A viewer the page calls forbidden (D-16) gets no Connect, so a link starts nothing either.
    if (!ready || !connectors.isFetched) return;
    bootBotsLinkConsumed = true;
    if (forbidden) return;
    void startConnect(link.platform, facts, env);
    document.querySelector(`[data-testid="bot-row-${link.platform}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [link, ready, connectors.isFetched, forbidden, facts, env, startConnect, setLinkNotice]);

  useEffect(() => { if (view === 'connect') showHeading(connectHeadingRef.current); }, [view, askedAgain]);

  const isClientGone = client !== null && signIns.data !== undefined && !signIns.data.some(({ clientId }) => clientId === client);
  const items = statusItems(facts);
  const onCancel = (platform: BotPlatform) =>
    void cancel(platform, { otherActive: otherRowActive(flows, platform), signInsActive: (signIns.data?.length ?? 0) > 0 });

  return (
    <main className="mx-auto w-full max-w-3xl px-6 py-8" data-testid="bots-page">
      <h1 className="text-xl font-medium text-foreground">Bots</h1>
      <CreateManagedBotIdentity key={view === 'create' ? 'create' : 'list'} startOpen={view === 'create'} onConnect={forbidden ? null : () => showHeading(connectHeadingRef.current)} />
      <SendManagedBotWorkEntry />
      <ManagedBotItemsEntry />
      <ManagedBotRoomsEntry />
      <ManagedBotRulesEntry />
      <ManagedBotRoutesEntry />
      <ReviewManagedBotAuthority takeFocus={view === 'approvals'} step={step} />

      <h2 ref={connectHeadingRef} tabIndex={-1} className="mt-8 text-base font-medium text-foreground">Connect a bot to this machine</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Pick a bot. Overdeck turns on what that bot needs, after you say yes, and puts the one thing you paste on your clipboard.
      </p>

      <section aria-label="This machine" className="mt-5 flex flex-wrap items-center gap-x-5 gap-y-2 rounded-lg border border-border bg-card px-4 py-3 text-sm">
        <span className="font-medium text-foreground">This machine</span>
        {items.map((item) => (
          <span key={item.id} data-testid={`bots-status-${item.id}`} className="flex flex-wrap items-center gap-2 text-foreground">
            <span aria-hidden="true" data-testid="bots-status-dot" data-tone={item.tone} className={`h-2 w-2 shrink-0 rounded-full ${DOT_CLASS[item.tone]}`} />
            <span>{item.text}</span>
            {item.id === 'signin' && item.tone !== 'ok' && !facts.signedIn && account.data && <SignInArea account={account.data} />}
            {item.id === 'addon' && !forbidden && facts.relayAddon === 'no' && facts.manageUrl && (
              <a href={plansUrl(facts.manageUrl)} target="_blank" rel="noreferrer" className="text-sm text-primary underline-offset-2 hover:underline">
                See the add-on
              </a>
            )}
            {item.id === 'address' && item.host && item.url && (
              <>
                <code className="font-mono text-xs text-foreground">{item.host}</code>
                {!forbidden && (
                  <>
                    <button type="button" className={formStyles.button} onClick={() => void writeClipboard(item.url ?? '')}>
                      Copy
                    </button>
                    <button type="button" className={formStyles.button} onClick={() => void turnOffAddress()}>
                      Turn off
                    </button>
                  </>
                )}
              </>
            )}
          </span>
        ))}
      </section>

      {facts.relay && !forbidden && showsSharedAddressRow(facts.relay) && (
        <section aria-label="Shared address" className="mt-3 rounded-lg border border-border px-4 pb-3">
          <SharedAddressRow data={facts.relay} onChanged={() => queryClient.invalidateQueries({ queryKey: ANYWHERE_STATUS_QUERY_KEY })} />
        </section>
      )}

      {turnOffError && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          Could not turn the public address off: {turnOffError}
        </p>
      )}
      {linkNotice && (
        <p role="status" className="mt-4 text-sm text-foreground">
          {linkNotice}
        </p>
      )}
      {isClientGone && <p role="status" className="mt-4 text-sm text-foreground">That bot is not connected any more.</p>}
      {forbidden && <p className="mt-4 text-sm text-foreground">{FORBIDDEN_NOTICE}</p>}

      <ul aria-label="Bots" className="mt-5 rounded-lg border border-border">
        {BOT_PLATFORMS.map(({ id }) => (
          <BotRow
            key={id}
            platform={id}
            facts={facts}
            group={groups[id]}
            flow={flows[id]}
            forbidden={forbidden}
            ready={ready}
            client={client}
            onConnect={(platform) => void startConnect(platform, facts, env)}
            onCancel={onCancel}
            onRetry={(platform) => void retry(platform, facts)}
          />
        ))}
      </ul>

      <section className="mt-6 rounded-lg border border-border px-4 py-3">
        <h2 className="text-sm font-medium text-foreground">More recipes on Bots Together</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Guides for more bots and what to ask them, at{' '}
          <a href={BOTS_TOGETHER_URL} target="_blank" rel="noreferrer" className="text-primary underline-offset-2 hover:underline">
            botstogether.overdeck.ai
          </a>
          .
        </p>
      </section>

      <div aria-live="polite" className="sr-only" data-testid="bots-live" data-announce-id={announceId}>
        {announcement}
      </div>

      <BotConnectDialog facts={facts} account={account.data ?? null} ready={ready && facts.publicMcp !== null && facts.relay !== null} />
    </main>
  );
}
