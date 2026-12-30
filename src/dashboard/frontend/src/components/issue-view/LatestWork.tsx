/** PAN-8026 (WI-5) — "Latest" on the Overview: the newest of the work story, how long it has run, and the pages it has open. */
import { deriveExpectation } from '../../lib/simple/derive';
import { selectAgentById, useDashboardStore } from '../../lib/store';
import { useSharedTick } from '../../lib/useSharedTick';
import type { Issue } from '../../types';
import { SimpleBrowserTabs } from '../simple/SimpleBrowserTabs';
import type { ShownSession } from './shownSession';
import { NO_STORY, WorkStory } from './WorkStory';

const LATEST_ENTRIES = 5;

/** How long the agent has worked; nothing while it does not. */
function Expectation({ agentId, issue }: { agentId: string; issue: Issue | null }) {
  const agent = useDashboardStore(selectAgentById(agentId));
  const now = useSharedTick();
  if (agent?.status !== 'running' && agent?.status !== 'starting') return null;
  const text = deriveExpectation(agent, issue?.taskCounts ?? null, now.getTime());
  return text ? <p className="mb-[4px] text-[12px] text-muted-foreground first-letter:uppercase">{text}</p> : null;
}

export function LatestWork({ issueId, issue, session, listsLoaded, onOpenStory }: {
  issueId: string;
  issue: Issue | null;
  /** The session that the Conversation tab shows. */
  session: ShownSession | null;
  /** False until the issue's sessions are known. */
  listsLoaded: boolean;
  onOpenStory: () => void;
}) {
  return (
    <>
      {session ? (
        <>
          {session.agentId ? <Expectation agentId={session.agentId} issue={issue} /> : null}
          <WorkStory conversation={session.conversation} agentId={session.agentId} issueTitle={issue?.title ?? issueId} limit={LATEST_ENTRIES} />
          <button type="button" className="mt-[6px] text-[12px] text-primary-ink hover:underline" onClick={onOpenStory}>The whole story</button>
        </>
      ) : <p className="text-[12px] text-muted-foreground">{listsLoaded ? NO_STORY : 'Loading…'}</p>}
      <SimpleBrowserTabs issueId={issueId} signIns={false} />
    </>
  );
}
