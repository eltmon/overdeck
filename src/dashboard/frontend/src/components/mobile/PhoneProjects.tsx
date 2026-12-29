/** The tab Projects and the page of one project (PAN-7945). */
import { useQuery } from '@tanstack/react-query';

import { MOBILE_ROW_META_CLASS } from './brand';
import { groupMobileConversations, type MobileConversationGroup } from './conversationGroups';
import { mobileConversationsQuery, type ConversationRow } from './mobileConversationList';
import { mobileProjectPath, navigateMobilePath } from './mobileNavigation';
import { fetchMobileProjects, MOBILE_PROJECTS_QUERY_KEY } from './mobileProjects';
import { machineLabelOf, usePhoneCapabilities } from './phoneCapabilities';
import { pipelineLink, ProjectActionSlot, timelapseLink } from './phoneActions';
import { PhoneLinkList } from './PhoneNavigation';
import { phoneListPhase, PhoneListState, PhoneRow } from './PhonePrimitives';
import { PhoneStartNotice, usePhoneStart } from './phoneStart';
import { newestThreads, PhoneThreads } from './PhoneThreads';

const CHATS_SHOWN = 10;
const HEADING = 'px-4 pb-1 pt-4 text-base font-medium text-foreground';

const openChat = (id: string) => navigateMobilePath(`/m?${new URLSearchParams({ conversation: id }).toString()}`);
const chats = (count: number) => `${count} ${count === 1 ? 'chat' : 'chats'}`;

function useProjects() {
  const query = useQuery({ queryKey: MOBILE_PROJECTS_QUERY_KEY, queryFn: fetchMobileProjects, staleTime: 60_000 });
  const conversations = useQuery(mobileConversationsQuery);
  const groups: MobileConversationGroup<ConversationRow>[] = groupMobileConversations(conversations.data ?? [], query.data ?? []).filter(({ canCreate }) => canCreate);
  return { query, conversations, groups };
}

/** The states of the project list, for the tab and for a page that waits for its project. */
function ProjectsState({ query, phase, empty }: { query: ReturnType<typeof useProjects>['query']; phase: 'loading' | 'error' | 'empty'; empty: { title: string; detail?: string } }) {
  return (
    <PhoneListState
      phase={phase}
      loading="Loading projects…"
      empty={empty}
      error={{ title: 'Couldn’t load the projects.' }}
      retry="Load the projects again"
      retrying={query.isFetching}
      onRetry={() => void query.refetch()}
    />
  );
}

export function PhoneProjects() {
  const machine = machineLabelOf(usePhoneCapabilities());
  const { query, conversations, groups } = useProjects();
  const phase = phoneListPhase(query, groups.length);
  return (
    <div data-component="phone-projects">
      {phase !== 'ready' ? (
        <ProjectsState query={query} phase={phase} empty={{ title: 'No projects on this machine.', detail: `Add a project on ${machine}.` }} />
      ) : (
        <ul aria-label="Projects" className="divide-y divide-border border-b border-border">
          {groups.map(({ key, label, rows }) => (
            <li key={key} data-phone-item={key}>
              <PhoneRow title={label} meta={conversations.data ? chats(rows.length) : undefined} onOpen={() => navigateMobilePath(mobileProjectPath(key))} />
            </li>
          ))}
        </ul>
      )}
      <h2 className={HEADING}>Work</h2>
      <PhoneLinkList label="Work" links={[pipelineLink(), timelapseLink()]} />
    </div>
  );
}

/** The project's name for the header; its key until the list is read. */
export function PhoneProjectName({ projectKey }: { projectKey: string }) {
  const { query } = useProjects();
  return <>{query.data?.find(({ key }) => key === projectKey)?.name || projectKey}</>;
}

export function PhoneProject({ projectKey }: { projectKey: string }) {
  const machine = machineLabelOf(usePhoneCapabilities());
  const { query, conversations, groups } = useProjects();
  const { start, isHeld } = usePhoneStart(openChat);
  const group = groups.find(({ key }) => key === projectKey);
  if (!group) {
    const phase = phoneListPhase(query, 0);
    return <ProjectsState query={query} phase={phase === 'ready' ? 'empty' : phase} empty={{ title: 'This project is not on this machine.', detail: `${machine} has no project “${projectKey}”.` }} />;
  }
  const threads = newestThreads(group.rows, CHATS_SHOWN);
  const phase = phoneListPhase(conversations, threads.length);
  return (
    <div data-component="phone-project">
      <div className="px-4 py-4">
        <button
          type="button"
          aria-disabled={isHeld(projectKey)}
          onClick={() => void start(projectKey)}
          className="min-h-touch w-full rounded-sm bg-primary px-4 text-sm font-medium text-primary-foreground"
        >
          {isHeld(projectKey) ? 'Starting…' : 'Start a conversation'}
        </button>
      </div>
      <PhoneStartNotice projectKey={projectKey} onOpen={openChat} />
      <div className="border-t border-border">
        <ProjectActionSlot projectKey={projectKey} />
      </div>
      <h2 className={HEADING}>Chats</h2>
      {phase === 'ready' ? (
        <>
          <PhoneThreads label="Chats" threads={threads} projects={query.data ?? []} machine={machine} onOpen={openChat} />
          {group.rows.length > threads.length && <p className={`${MOBILE_ROW_META_CLASS} px-4 py-3`}>The newest of {chats(group.rows.length)}. The tab Chats has all of them.</p>}
        </>
      ) : (
        <PhoneListState
          phase={phase}
          loading="Loading conversations…"
          empty={{ title: 'No conversations in this project.' }}
          error={{ title: 'Couldn’t load conversations.' }}
          retry="Load the conversations again"
          retrying={conversations.isFetching}
          onRetry={() => void conversations.refetch()}
        />
      )}
    </div>
  );
}
