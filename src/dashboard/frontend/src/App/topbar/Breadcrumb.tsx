// The top bar's crumb (PAN-5292 WI-E8, FR-E7, E-D16).
//
// On the Command Deck it reads "<project name> / <active Stage pane label>";
// with no project selected it reads "All projects"; on the No-project deck it
// reads "No project / <pane label>". Every other route shows its page title.
// PAN-5343 H-D4: the All projects deck reads "All projects / <pane label>",
// or "All projects / N conversations side by side" while N ≥ 2 panes show.
// With no pane active, PAN-5414 reads just "All projects" with no separator.
// The project name comes from the registered project (`overdeck`), never its
// key (for example `od-registry`). PAN-6385: on a project deck or the
// No-project deck, when the active pane is a conversation whose conversation
// is in `['conversations']`, the crumb's first segment is that conversation's
// effective project name (or "No project") instead of the deck label — so the
// crumb agrees with the header's project chip and changes when the
// conversation is moved. The All projects crumb never changes.

import { useQuery } from '@tanstack/react-query';
import type { Tab } from '../../components/Header';
import { fetchConversations } from '../../lib/conversationListFetch';
import {
  ALL_PROJECTS_KEY,
  ALL_PROJECTS_LABEL,
  NO_PROJECT_KEY,
  NO_PROJECT_LABEL,
  resolveEffectiveProjectKey,
} from '../../components/CommandDeck/projectsData';
import { fetchRegisteredProjects } from '../../components/CommandDeck/UnknownProjectState';
import { selectDeckLayout, useDeckLayoutStore } from '../../lib/deckLayoutStore';
import { leafCount } from '../../lib/paneLayout';
import { useRootLabel } from '../../components/explorer/rootForConversation';
import { selectActivePane, usePanesStore } from '../../lib/panesStore';
import { projectCrumbLabel, TAB_TITLES } from '../appChromeLabels';
import { CONVERSATIONS_SHARED_STALE_MS } from '../../lib/selectors/agentsWorking';

// PAN-6977: hidden below md, where it had 0–35 px; the tab name gives way first, but never to nothing.
// PAN-8327: from 900 px a long tab name gives way before the search box does, down to a crumb of 168 px
// (212 = a search box of 200 px and its gap; `cqw` counts the container around both).
const CRUMB_CLASS = 'chrome-control flex min-w-0 shrink items-center gap-1.5 text-sm max-md:hidden min-[900px]:max-w-[max(168px,calc(100cqw-212px))]';

/** PAN-6385: the project label of the conversation in the active pane; undefined = not a resolvable conversation pane. */
function useConversationCrumbProject(conversationId: string | undefined): string | undefined {
  // PAN-6485: read the shared ['conversations'] cache; useAgentsWorking owns the poll.
  const { data: conversations } = useQuery({
    queryKey: ['conversations'],
    queryFn: fetchConversations,
    enabled: Boolean(conversationId),
    staleTime: CONVERSATIONS_SHARED_STALE_MS,
  });
  const { data: projects } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60000 });
  if (!conversationId || !Array.isArray(conversations) || !Array.isArray(projects)) return undefined;
  const conv = conversations.find((c) => c.name === conversationId);
  if (!conv) return undefined;
  const key = resolveEffectiveProjectKey(conv, projects);
  const project = key ? projects.find((p) => p.key === key) : undefined;
  return project ? project.name || project.key : NO_PROJECT_LABEL;
}

function DeckCrumb({ projectKey }: { projectKey: string }) {
  const isNoProject = projectKey === NO_PROJECT_KEY;
  const projectName = useRootLabel(isNoProject ? null : `project:${projectKey}`);
  const activePane = usePanesStore(selectActivePane(projectKey));
  const paneLabel = activePane?.label ?? 'Home';
  const conversationProject = useConversationCrumbProject(activePane?.paneType === 'agent' ? activePane.conversationId : undefined);
  const deckLabel = isNoProject ? projectCrumbLabel(projectKey) : projectName ?? projectKey;
  const project = conversationProject ?? deckLabel;
  return (
    <div className={CRUMB_CLASS} data-testid="topbar-crumb" title={`${project} / ${paneLabel}`}>
      <span className="min-w-0 truncate font-medium text-foreground">
        {project}
      </span>
      <span className="shrink-0 text-muted-foreground" aria-hidden="true">/</span>
      <span className="min-w-[2.25rem] shrink-[9999] truncate text-muted-foreground">{paneLabel}</span>
    </div>
  );
}

function AllProjectsCrumb() {
  const layout = useDeckLayoutStore(selectDeckLayout(ALL_PROJECTS_KEY));
  const paneLabel = usePanesStore(selectActivePane(ALL_PROJECTS_KEY))?.label;
  const shown = layout ? leafCount(layout) : 0;
  const detail = shown >= 2 ? `${shown} conversations side by side` : paneLabel || null;
  return (
    <div className={CRUMB_CLASS} data-testid="topbar-crumb" title={detail ? `${ALL_PROJECTS_LABEL} / ${detail}` : ALL_PROJECTS_LABEL}>
      <span className="min-w-0 truncate font-medium text-foreground">{ALL_PROJECTS_LABEL}</span>
      {detail && (
        <>
          <span className="shrink-0 text-muted-foreground" aria-hidden="true">/</span>
          <span className="min-w-[2.25rem] shrink-[9999] truncate text-muted-foreground">{detail}</span>
        </>
      )}
    </div>
  );
}

function EpicCrumb({ epicKey }: { epicKey: string }) {
  return (
    <div className={CRUMB_CLASS} data-testid="topbar-crumb" title={`${TAB_TITLES.workspaces} / ${epicKey}`}>
      <span className="min-w-0 truncate font-medium text-foreground">{TAB_TITLES.workspaces}</span>
      <span className="shrink-0 text-muted-foreground" aria-hidden="true">/</span>
      <span className="min-w-[2.25rem] shrink-[9999] truncate font-mono-ui text-muted-foreground">{epicKey}</span>
    </div>
  );
}

/** `epicKey`: the epic whose page is on screen (PAN-7139). */
export function Breadcrumb({ activeTab, selectedProjectKey, epicKey }: { activeTab: Tab; selectedProjectKey: string | null; epicKey?: string | null }) {
  if (activeTab === 'epic' && epicKey) return <EpicCrumb epicKey={epicKey} />;
  if (activeTab === 'command-deck') {
    if (selectedProjectKey === ALL_PROJECTS_KEY) return <AllProjectsCrumb />;
    if (selectedProjectKey) return <DeckCrumb projectKey={selectedProjectKey} />;
    return (
      <div className={CRUMB_CLASS} data-testid="topbar-crumb" title="All projects">
        <span className="text-muted-foreground">All projects</span>
      </div>
    );
  }
  return (
    <div className={CRUMB_CLASS} data-testid="topbar-crumb" title={TAB_TITLES[activeTab]}>
      <span className="truncate font-medium text-foreground">{TAB_TITLES[activeTab]}</span>
    </div>
  );
}
