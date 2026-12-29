/**
 * Starts a conversation in a project from the phone (PAN-7945), for Home, Chats and a project's page.
 *
 * One start for each project at a time, also when its screen was left meanwhile. When the machine does
 * not answer, the conversation may exist all the same. So the list of the machine is read before another
 * start is possible: a new row is offered to open, and while the list cannot be read there is only
 * "Check again". What is remembered here belongs to the machine on screen: changing it loads the page.
 */
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { create } from 'zustand';

import { fetchWithTimeout } from '../../lib/apiFetch';
import { isServerWriteBlocked } from '../../lib/connectionState';
import { conversationRouteKey } from '../../lib/linkedConversation';
import type { Conversation } from '../CommandDeck/ConversationList';
import { MOBILE_ROW_META_CLASS, MOBILE_ROW_TITLE_CLASS } from './brand';
import { groupMobileConversations, recencyAt } from './conversationGroups';
import { mobileConversationsQuery, type ConversationRow } from './mobileConversationList';
import { fetchMobileProjects, MOBILE_PROJECTS_QUERY_KEY } from './mobileProjects';
import { machineLabelOf, usePhoneCapabilities } from './phoneCapabilities';
import { phoneListPhase, PhoneListState, PhoneSheet } from './PhonePrimitives';

type Start =
  | { readonly phase: 'starting' }
  /** Nothing was started. */
  | { readonly phase: 'failed'; readonly message: string }
  /** The machine did not say whether it started; `before` are the conversations it had. */
  | { readonly phase: 'unknown'; readonly before: ReadonlySet<string> }
  /** No answer came, but the list has a new conversation. */
  | { readonly phase: 'found'; readonly routeKey: string };

const useStarts = create<Record<string, Start>>(() => ({}));

function setStart(projectKey: string, start: Start | null): void {
  const { [projectKey]: _before, ...rest } = useStarts.getState();
  useStarts.setState(start ? { ...rest, [projectKey]: start } : rest, true);
}

/** For tests: a page load starts with none. */
export const resetPhoneStarts = (): void => useStarts.setState({}, true);

/** The machine answered that it did not start one. */
class StartRefused extends Error {}

/** Starts a conversation in `projectKey` with the machine's default model and harness. */
async function createProjectConversation(projectKey: string): Promise<Conversation> {
  const res = await fetchWithTimeout('/api/conversations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectKey }),
  });
  if (res.ok) return (await res.json()) as Conversation;
  const body = await res.json().catch(() => null) as { error?: string } | null;
  // Words of its own come from the machine; a page of a proxy says nothing about the machine.
  if (body?.error) throw new StartRefused(body.error);
  throw new Error(`HTTP ${res.status}`);
}

/** The list as the machine has it now. A read that already runs may be older than the start, so it does not count. */
async function readConversationsNow(client: QueryClient): Promise<ConversationRow[]> {
  await client.cancelQueries({ queryKey: mobileConversationsQuery.queryKey });
  return client.fetchQuery({ ...mobileConversationsQuery, staleTime: 0, retry: false });
}

/** Looks in the machine's own list whether the conversation exists. */
async function lookForStarted(client: QueryClient, projectKey: string, before: ReadonlySet<string>): Promise<void> {
  setStart(projectKey, { phase: 'starting' });
  try {
    const rows = await readConversationsNow(client);
    const started = rows.find((row) => row.projectKey === projectKey && row.origin !== 'linked' && !before.has(row.name));
    setStart(projectKey, started
      ? { phase: 'found', routeKey: conversationRouteKey(started) }
      : { phase: 'failed', message: 'the machine did not answer, and its list has no new conversation. Try again.' });
  } catch {
    setStart(projectKey, { phase: 'unknown', before });
  }
}

/** The new conversation's address, or null: then the start of this project says what happened. */
async function startConversation(client: QueryClient, projectKey: string): Promise<string | null> {
  const running = useStarts.getState()[projectKey]?.phase;
  if (running === 'starting' || running === 'unknown') return null;
  if (isServerWriteBlocked()) {
    setStart(projectKey, { phase: 'failed', message: 'the machine cannot be reached. Nothing was sent.' });
    return null;
  }
  setStart(projectKey, { phase: 'starting' });
  let before: ReadonlySet<string>;
  try {
    before = new Set((await readConversationsNow(client)).map(({ name }) => name));
  } catch {
    setStart(projectKey, { phase: 'failed', message: 'the conversations of the machine could not be read. Nothing was sent.' });
    return null;
  }
  try {
    const created = await createProjectConversation(projectKey);
    setStart(projectKey, null);
    void client.invalidateQueries({ queryKey: mobileConversationsQuery.queryKey });
    return conversationRouteKey(created);
  } catch (error) {
    if (error instanceof StartRefused) setStart(projectKey, { phase: 'failed', message: error.message });
    else await lookForStarted(client, projectKey, before);
    return null;
  }
}

/** `start` opens the new conversation, unless its screen was left while the machine started it. */
export function usePhoneStart(onOpen: (routeKey: string) => void) {
  const client = useQueryClient();
  const starts = useStarts();
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const start = async (projectKey: string) => {
    const routeKey = await startConversation(client, projectKey);
    if (routeKey !== null && shown.current) onOpen(routeKey);
  };
  /** Running, or not known to have ended: a second start would make a second conversation. */
  const isHeld = (projectKey: string) => starts[projectKey]?.phase === 'starting' || starts[projectKey]?.phase === 'unknown';
  return { start, isHeld };
}

const NOTICE_BUTTON = 'min-h-touch rounded-sm border border-border px-4 text-sm font-medium text-foreground active:bg-muted';

/** What became of a start that did not open its conversation, with the one step that is safe now. */
export function PhoneStartNotice({ projectKey, onOpen }: { projectKey: string; onOpen: (routeKey: string) => void }) {
  const client = useQueryClient();
  const start = useStarts((starts) => starts[projectKey]);
  if (!start || start.phase === 'starting') return null;
  if (start.phase === 'failed') return <p role="alert" className="px-4 pb-2 text-xs text-phone-danger">Couldn’t start a conversation: {start.message}</p>;
  return (
    <div role="alert" className="flex flex-col items-start gap-2 px-4 pb-3 text-sm text-foreground">
      {start.phase === 'found' ? (
        <>
          <p>The machine did not answer, but this project has a new conversation.</p>
          <button
            type="button"
            onClick={() => {
              setStart(projectKey, null);
              onOpen(start.routeKey);
            }}
            className={NOTICE_BUTTON}
          >
            Open the new conversation
          </button>
        </>
      ) : (
        <>
          <p>The machine did not answer, so it is not known whether a conversation started.</p>
          <button type="button" onClick={() => void lookForStarted(client, projectKey, start.before)} className={NOTICE_BUTTON}>
            Check again
          </button>
        </>
      )}
    </div>
  );
}

/** Asks for the project of a new conversation; the one with the newest activity is first. */
export function NewConversationSheet({ onClose, onOpen }: { onClose: () => void; onOpen: (routeKey: string) => void }) {
  const machine = machineLabelOf(usePhoneCapabilities());
  const projects = useQuery({ queryKey: MOBILE_PROJECTS_QUERY_KEY, queryFn: fetchMobileProjects, staleTime: 60_000 });
  const conversations = useQuery(mobileConversationsQuery);
  const open = (routeKey: string) => {
    onClose();
    onOpen(routeKey);
  };
  const { start, isHeld } = usePhoneStart(open);
  // As it was when the sheet opened: a row must not move away under the finger.
  const [rows, setRows] = useState<readonly ConversationRow[] | undefined>(conversations.data);
  if (rows === undefined && conversations.data) setRows(conversations.data);
  const newest = (group: { rows: ConversationRow[] }) => (group.rows[0] ? recencyAt(group.rows[0]) : '');
  const groups = groupMobileConversations(rows ?? [], projects.data ?? [])
    .filter(({ canCreate }) => canCreate)
    .sort((a, b) => newest(b).localeCompare(newest(a)));
  const phase = phoneListPhase(projects, groups.length);

  return (
    <PhoneSheet title="New conversation" onClose={onClose} name="phone-new-conversation">
      <p className="text-xs text-muted-foreground">It starts on {machine}, in the project you choose.</p>
      {phase !== 'ready' ? (
        <PhoneListState
          phase={phase}
          loading="Loading projects…"
          empty={{ title: 'No projects on this machine.', detail: `Add a project on ${machine} first.` }}
          error={{ title: 'Couldn’t load the projects.' }}
          retry="Load the projects again"
          retrying={projects.isFetching}
          onRetry={() => void projects.refetch()}
        />
      ) : (
        <ul aria-label="Projects" className="-mx-4 divide-y divide-border">
          {groups.map(({ key, label }) => (
            <li key={key}>
              <button
                type="button"
                aria-disabled={isHeld(key)}
                onClick={() => void start(key)}
                className="phone-row block min-h-touch w-full px-4 py-3 text-left active:bg-muted"
              >
                <span className={MOBILE_ROW_TITLE_CLASS}>{label}</span>
                {isHeld(key) ? <span className={MOBILE_ROW_META_CLASS}>Starting…</span> : null}
              </button>
              <PhoneStartNotice projectKey={key} onOpen={open} />
            </li>
          ))}
        </ul>
      )}
    </PhoneSheet>
  );
}
