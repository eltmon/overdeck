/**
 * PAN-8034 — Home: one page for everybody (PAN-6033 made it one sheet).
 *
 * Order: "How can I help you?" with the status line, the offer of the simple view
 * after 60 days away (PAN-8326), the Home composer (PAN-4280), Get set up while a
 * required check fails, the alert while the memory extraction fails, what changed
 * in the projects since the person looked
 * (PAN-7685, only with news), then the four sections — Needs you, Ready when you
 * are, Working now, Finished this week — and the quiet setup strip once every
 * required check passes. With no work at all, the fresh-install blocks replace
 * the four sections (FR-10).
 * Data: useHomeDerivations, whose Needs-you rows come from the shared selector
 * (PAN-5371), so the count agrees with the top bar; selectActivePauses for the
 * operator's holds (D-6); homeRows for the rows of all projects or of the one in
 * the address. "Show agents and cost" adds cells to the rows, never rows. At
 * most one button for each row; a click on the title opens the issue.
 * useHomeKeys answers, approves and starts with the keyboard (PAN-8037).
 * While Overdeck is new, `SimpleHome` stands in the place of all that (PAN-8315).
 */
import { countNeedsYou } from '@overdeck/contracts';
import { useQuery } from '@tanstack/react-query';
import { useRef } from 'react';
import { useHomeView } from '../lib/homeView';
import { useMoneyFormat } from '../lib/displayCurrency';
import { useHomeColumns } from '../lib/homeColumns';
import { selectLatestMemoryFailure, useDashboardStore } from '../lib/store';
import { useHomeDerivations } from '../lib/simple/useHomeDerivations';
import { selectActivePauses } from '../lib/selectors/activePauses';
import { SIMPLE_STRINGS } from '../lib/simple/strings';
import { useConnectionState } from '../lib/connectionState';
import { usePendingInputSubjects } from '../lib/useDecisions';
import { gapsOf, needsYouCount, needsYouGapLine, useNeedsYouGaps, useNeedsYouReading } from '../lib/needsYouPush';
import { fetchRegisteredProjects } from '../lib/registeredProjects';
import { useProjectResolver } from '../lib/selectors/projectOf';
import { homeRows } from '../lib/simple/homeRows';
import { setWorkFilter, useWorkRoute } from '../lib/work/workRoute';
import { navigateToIssue } from '../components/AgentPillPopoverRow';
import { ALL_PROJECTS_KEY, ALL_PROJECTS_LABEL, fetchProjects } from '../components/CommandDeck/projectsData';
import { ProjectChoiceButton } from '../components/frame/ProjectChoiceButton';
import { HomeComposer } from '../components/home/HomeComposer';
import { HomeProjectNews, newsPlace, useHomeNews } from '../components/home/HomeProjectNews';
import { MemoryFailureAlert } from '../components/home/MemoryFailureAlert';
import { GetSetUpCard, useGetSetUpReport } from '../components/home/GetSetUpCard';
import { SetupStrip } from '../components/home/SetupStrip';
import { HomeColumnsButton, HomeSheetHeader } from '../components/home/sheet/HomeSheetHeader';
import { SimpleViewOffer } from '../components/home/SimpleViewOffer';
import { StatusLine } from '../components/home/sheet/StatusLine';
import { useHomeKeys } from '../components/home/useHomeKeys';
import { useHomePopupHold } from '../components/home/useHomePopupHold';
import { homeGroups, useHomePlaces } from '../components/home/useHomePlaces';
import { useOnlyAccountAsDefault } from '../components/home/useOnlyAccountAsDefault';
import { useHomeRowFacts } from '../components/home/useHomeRowFacts';
import { ListChanges } from '../components/shared/ListChanges';
import { HomeNeedsYouSection } from '../components/home/sections/HomeNeedsYouSection';
import { HomeReadySection } from '../components/home/sections/HomeReadySection';
import { HomeWorkingSection } from '../components/home/sections/HomeWorkingSection';
import { HomeFinishedSection } from '../components/home/sections/HomeFinishedSection';
import { HomeFreshInstall } from '../components/home/sections/HomeFreshInstall';
import { BackToSimpleView } from '../components/home/simple/BackToSimpleView';
import { SimpleHome } from '../components/home/simple/SimpleHome';

const S = SIMPLE_STRINGS.home;

async function fetchMetricsSummary(): Promise<{ today?: { totalCost?: number } }> {
  const response = await fetch('/api/metrics/summary');
  if (!response.ok) throw new Error(`Metrics summary request failed (${response.status})`);
  return response.json() as Promise<{ today?: { totalCost?: number } }>;
}

interface HomePageProps {
  /** Opens Settings: the set-up card, the strip and the alert of the memory extraction. */
  onOpenSettings?: () => void;
}

export function HomePage(props: HomePageProps) {
  return useHomeView().view === 'simple' ? <SimpleHome /> : <FullHome {...props} />;
}

function FullHome({ onOpenSettings }: HomePageProps) {
  const pageRef = useRef<HTMLDivElement>(null);
  const onKeyDown = useHomeKeys(pageRef);
  const agentsById = useDashboardStore((s) => s.agentsById);
  const derivedByIssueId = useDashboardStore((s) => s.derivedIssueStateByIssueId);
  const memoryFailure = useDashboardStore(selectLatestMemoryFailure);
  const home = useHomeDerivations();
  const setup = useGetSetUpReport();
  useOnlyAccountAsDefault(setup.report);
  const needsYouGaps = useNeedsYouGaps();
  const projectsQuery = useQuery({ queryKey: ['command-deck-projects'], queryFn: fetchProjects, staleTime: 30_000, retry: false });

  const columnsShown = useHomeColumns((s) => s.shown);
  const factsOf = useHomeRowFacts();
  const { formatCost } = useMoneyFormat();
  const metricsQuery = useQuery({
    queryKey: ['metrics-summary'],
    queryFn: fetchMetricsSummary,
    enabled: columnsShown,
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  });
  const costToday = columnsShown ? metricsQuery.data?.today?.totalCost : undefined;

  const { project: chosenKey } = useWorkRoute();
  const { settled, issue: projectOf } = useProjectResolver();
  const registered = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, staleTime: 60_000 }).data ?? [];
  const chosen = chosenKey ? { key: chosenKey, name: registered.find((project) => project.key === chosenKey)?.name ?? chosenKey } : null;

  const pending = usePendingInputSubjects();
  const pauses = selectActivePauses(agentsById, derivedByIssueId);
  const rows = homeRows(home, pauses, chosen ? { projectKey: chosen.key, projectOf } : undefined);
  const gaps = gapsOf(needsYouGaps, chosen?.key ?? null);
  // A chosen project without rows is no new installation: the other projects may have work. Nor is a project
  // that could not be read: its name stands in "Needs you" (PAN-7746).
  const nothing = !chosen && rows.empty && needsYouGaps.unreadable.length === 0;
  // Before the projects are read, "no project" only means "not known yet".
  const projectsUnread = chosen !== null && !settled;
  const noProjects = projectsQuery.isSuccess && projectsQuery.data.length === 0;

  const news = useHomeNews((projectsQuery.data ?? []).filter((project) => !chosen || project.key === chosen.key));
  // The store can hold the states of the browser's cache, before any live one.
  const liveSnapshot = useConnectionState((s) => s.liveSnapshot);
  const needsYouReading = useNeedsYouReading();
  const needsKnown = !needsYouReading && !projectsUnread;
  const places = useHomePlaces({
    name: `home:${chosen?.key ?? '*'}`,
    reading: !liveSnapshot || needsYouReading || !projectsQuery.isFetched || !news.answered || projectsUnread,
    needsKnown,
    groups: nothing || projectsUnread ? [] : homeGroups(rows, news.rows.map(newsPlace), { gap: needsYouGapLine(gaps) !== null, chosen: chosen !== null }),
    covered: home.covered,
    byIdentifier: home.byIdentifier,
    factsOf,
    onOpenIssue: navigateToIssue,
  });
  useHomePopupHold({
    items: rows.needsItems,
    known: pending.filter(({ issueId }) => !chosen || (issueId && projectOf(issueId) === chosen.key)),
    reading: places.held && !needsKnown,
    onAsked: places.release,
  });
  const fresh = nothing && !places.hasPlaces;
  const reading = projectsUnread && !places.hasPlaces;
  const { placed, stateOf } = places;
  const needs = stateOf('needs');
  // A row that hit a problem stands in "Working now", but is not being worked on.
  const trouble = new Set(rows.trouble.map(({ derivation }) => derivation.issue.identifier));

  return (
    <div ref={pageRef} onKeyDown={onKeyDown} data-component="home-page" className="@container/home h-full w-full overflow-y-auto bg-background">
      {/* One width with and without the agents and the cost, so that their button stays under the mouse. */}
      <div className="mx-auto w-full max-w-[920px] px-4 pb-24 pt-6 @[640px]/home:px-6 @[640px]/home:pt-10">
        <HomeSheetHeader title={S.sheetTitle} tools={(
          <>
            {(registered.length > 1 || chosen) && (
              <ProjectChoiceButton
                label={S.projectChoice}
                placeholder={ALL_PROJECTS_LABEL}
                allowAll
                value={chosen?.key ?? ALL_PROJECTS_KEY}
                onChange={(key) => setWorkFilter({ project: key === ALL_PROJECTS_KEY ? null : key })}
                className="max-w-[12rem]"
              />
            )}
            <HomeColumnsButton />
            {noProjects && <BackToSimpleView />}
          </>
        )}>
          {fresh && noProjects ? (
            <p className="mt-1.5 text-[13px] text-muted-foreground">{S.welcome}</p>
          ) : !reading && (
            <StatusLine
              items={[
                { id: 'needs-you', count: !needsKnown && (!needs.complete || needs.count === '–') ? '–' : needsYouCount(countNeedsYou(rows.needsItems), gaps), label: S.statusNeedYou, target: 'home-needs', tone: 'needs-you' },
                { id: 'working', count: stateOf('working', trouble).count, label: S.statusWorking, target: 'home-working', tone: 'live' },
                { id: 'paused', count: stateOf('paused').count, label: S.statusPaused, target: 'home-working' },
                { id: 'ready', count: stateOf('merge').count, label: S.statusReady, target: 'home-ready' },
                { id: 'finished', count: stateOf('finished').count, label: S.statusFinished, target: 'home-finished' },
                ...(typeof costToday === 'number' ? [{ id: 'cost', count: formatCost(costToday), label: 'today', tone: 'cost' as const }] : []),
              ]}
            />
          )}
        </HomeSheetHeader>

        <SimpleViewOffer />

        <div className="mt-[18px]"><HomeComposer shownProject={chosen?.key} /></div>

        {setup.valid && setup.showCard && <div className="mt-6"><GetSetUpCard onOpenSettings={onOpenSettings} /></div>}

        {memoryFailure && <MemoryFailureAlert failure={memoryFailure} onOpenSettings={onOpenSettings} />}

        {fresh ? (
          <HomeFreshInstall showFirstProject={noProjects} />
        ) : reading ? (
          <p role="status" className="mt-10 text-[13px] text-muted-foreground">{S.readingProjects}</p>
        ) : (
          <div {...places.listProps} className="flex flex-col">
            <ListChanges count={places.changes} onShow={places.release} />
            <HomeProjectNews news={news.rows} placed={placed} />
            <HomeNeedsYouSection cards={rows.cards} project={chosen ? { ...chosen, outside: rows.outside } : undefined} byIdentifier={home.byIdentifier} factsOf={factsOf} onOpenIssue={navigateToIssue} placed={placed} reading={!needsKnown} onShow={places.release} />
            <HomeReadySection ready={rows.ready} readyToStart={rows.readyToStart} filed={rows.filed} factsOf={factsOf} onOpenIssue={navigateToIssue} placed={placed} />
            <HomeWorkingSection working={rows.working} trouble={rows.trouble} paused={rows.paused} factsOf={factsOf} onOpenIssue={navigateToIssue} placed={placed} />
            <HomeFinishedSection finished={rows.finished} factsOf={factsOf} onOpenIssue={navigateToIssue} placed={placed} />
          </div>
        )}

        {setup.valid && !setup.showCard && <SetupStrip onOpenSettings={onOpenSettings} />}
      </div>
    </div>
  );
}
