/**
 * Home of the phone (PAN-7945), where a cold start opens: what waits for the person, the newest chats and
 * a new conversation, all of the one machine on screen.
 *
 * Capability boundary: Home shows what the machine answers to this phone and gives it no right. "To
 * approve" is there only when the machine showed messages to its owner; for everybody else, and on a
 * machine that does not have it, there is no row and no number. The way to another machine exists only in
 * the phone app, because a browser page belongs to one machine.
 *
 * A number is only shown when it is known. Reading, nothing, not reachable and failed say so in their own
 * words, and what was read before the connection ended stays with its time.
 */
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { countNeedsYou, isOnOtherMachine } from '@overdeck/contracts';
import { Inbox, MailCheck, SquarePen } from 'lucide-react';

import { isWriteBlockedPhase, useConnectionPhase, useConnectionState } from '../../lib/connectionState';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { needsYouCount, needsYouGapLine, useNeedsYouGaps } from '../../lib/needsYouPush';
import { useNeedsYouItems } from '../../lib/selectors/needsYou';
import { showsToApprove, useToApprove } from '../../lib/toApprove';
import { useDecisionsFreshness } from '../../lib/useDecisions';
import { mobileConversationsQuery } from './mobileConversationList';
import { navigateMobilePath, tabRootPath } from './mobileNavigation';
import { fetchMobileProjects, MOBILE_PROJECTS_QUERY_KEY } from './mobileProjects';
import { usePhoneBots } from './phoneBots';
import { machineLabelOf, usePhoneCapabilities } from './phoneCapabilities';
import { PhoneLinkList, type PhoneLink } from './PhoneNavigation';
import { phoneListPhase, PhoneListState, PhoneRetryButton } from './PhonePrimitives';
import { NewConversationSheet } from './phoneStart';
import { newestThreads, PhoneThreads } from './PhoneThreads';

/** With the queues and the button, about one screen of a phone. */
const RECENT_CHATS = 4;
const SECOND_BUTTON = 'min-h-touch rounded-sm border border-border px-4 text-sm font-medium text-foreground active:bg-muted';

const openChat = (id: string) => navigateMobilePath(`/m?${new URLSearchParams({ conversation: id }).toString()}`);

/** The machine does not answer. The rest of Home stays, as it was read last. */
function MachineUnavailable({ machine, restarting }: { machine: string; restarting: boolean }) {
  const lastLiveAt = useConnectionState((s) => s.lastLiveAt);
  const openMachines = usePhoneCapabilities()?.openMachines;
  const client = useQueryClient();
  const [trying, setTrying] = useState(false);
  const connect = async () => {
    setTrying(true);
    useConnectionState.getState().requestReconnect();
    await client.refetchQueries({ type: 'active' });
    setTrying(false);
  };
  return (
    <section role="alert" aria-label="Connection" className="border-b border-border px-4 py-4">
      <h2 className="break-words text-base font-medium text-foreground">{restarting ? `${machine} is restarting` : `Can’t reach ${machine}`}</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {lastLiveAt === null ? 'Nothing was read from it yet.' : `What you see is from ${formatRelativeTime(new Date(lastLiveAt), new Date())}.`}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <PhoneRetryButton label="Connect again" busy={trying} onRetry={() => void connect()} />
        {openMachines && <button type="button" onClick={openMachines} className={SECOND_BUTTON}>Switch machine</button>}
      </div>
    </section>
  );
}

function useQueues(reachable: boolean): PhoneLink[] {
  const items = useNeedsYouItems();
  const gaps = useNeedsYouGaps();
  const { loaded } = useDecisionsFreshness();
  const { feed } = useToApprove();
  const bots = usePhoneBots(items.filter((item) => !isOnOtherMachine(item)));
  const here = countNeedsYou(items.filter((item) => !isOnOtherMachine(item)));
  const elsewhere = countNeedsYou(items.filter(isOnOtherMachine));
  const known = loaded || items.length > 0;
  const needsYou = !known ? (reachable ? 'Reading what waits for you…' : 'Not known')
    : needsYouGapLine(gaps) ?? (here > 0 ? 'Questions and approvals of your agents' : 'Nothing waits for you');
  return [
    {
      label: 'Needs you', icon: Inbox, count: known ? needsYouCount(here, gaps) : '–',
      detail: elsewhere > 0 ? `${needsYou} · ${elsewhere} more on other machines` : needsYou,
      onOpen: () => navigateMobilePath('/m'),
    },
    ...(showsToApprove(feed) ? [{
      label: 'To approve', icon: MailCheck, count: feed.entries.length,
      detail: feed.entries.length > 0 ? 'Messages that wait for you' : 'No message waits for you',
      onOpen: () => navigateMobilePath('/m?tab=to-approve'),
    }] : []),
    ...bots,
  ];
}

export function PhoneHome() {
  const capabilities = usePhoneCapabilities();
  const machine = machineLabelOf(capabilities);
  const connection = useConnectionPhase();
  const reachable = !isWriteBlockedPhase(connection);
  const queues = useQueues(reachable);
  const conversations = useQuery(mobileConversationsQuery);
  const projects = useQuery({ queryKey: MOBILE_PROJECTS_QUERY_KEY, queryFn: fetchMobileProjects, staleTime: 60_000 });
  const [starting, setStarting] = useState(false);
  const threads = newestThreads(conversations.data ?? [], RECENT_CHATS);
  const phase = phoneListPhase(conversations, threads.length);
  const startButton = (
    <button
      type="button"
      disabled={!reachable}
      onClick={() => setStarting(true)}
      className="flex min-h-touch w-full items-center justify-center gap-2 rounded-sm bg-primary px-4 text-sm font-medium text-primary-foreground disabled:opacity-50"
    >
      <SquarePen className="h-5 w-5 shrink-0" aria-hidden />
      New conversation
    </button>
  );

  return (
    <div data-component="phone-home">
      {!reachable && <MachineUnavailable machine={machine} restarting={connection === 'restarting'} />}
      <div className="px-4 pb-2 pt-4">
        <h1 className="text-xl font-medium text-foreground">Your work</h1>
        {/* The header of the phone app names the machine, on the button that changes it. */}
        {!capabilities && <p className="break-words text-xs text-muted-foreground">{machine}</p>}
      </div>
      <PhoneLinkList label="Your work" links={queues} />
      <div className="flex flex-wrap items-center justify-between gap-x-3 px-4 pt-3">
        <h2 className="text-base font-medium text-foreground">Recent chats</h2>
        <button type="button" onClick={() => navigateMobilePath(tabRootPath('chats'))} className="-mr-2 min-h-touch min-w-touch px-2 text-sm font-medium text-foreground underline">
          See all
        </button>
      </div>
      {phase === 'ready' ? (
        <PhoneThreads label="Recent chats" threads={threads} projects={projects.data ?? []} machine={machine} onOpen={openChat} />
      ) : phase === 'empty' ? (
        <div className="px-4 pt-2">
          <p className="text-sm text-foreground">No conversations yet.</p>
          <p className="text-xs text-muted-foreground">Start the first one here, or on {machine}.</p>
        </div>
      ) : reachable ? (
        <PhoneListState
          phase={phase}
          loading="Loading conversations…"
          error={{ title: 'Couldn’t load conversations.' }}
          retry="Load the conversations again"
          retrying={conversations.isFetching}
          onRetry={() => void conversations.refetch()}
        />
      ) : (
        <p className="px-4 text-sm text-muted-foreground">Not known until {machine} answers.</p>
      )}
      <div className="flex flex-col gap-3 px-4 py-4">
        {startButton}
        {phase === 'empty' && reachable && capabilities?.openMachines && (
          <button type="button" onClick={capabilities.openMachines} className={SECOND_BUTTON}>Switch machine</button>
        )}
      </div>
      {starting && <NewConversationSheet onClose={() => setStarting(false)} onOpen={openChat} />}
    </div>
  );
}
