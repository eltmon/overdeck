/**
 * PAN-2908 · C-SIMPLE / PAN-6033 — Simple Home, one sheet.
 *
 * Order: "How can I help you?" with the status line, the Home composer
 * (PAN-4280), Get set up while a required check fails, what changed in the
 * projects since the person looked (PAN-7685, only with news), then the four
 * sections — Needs you, Ready when you are, Working now, Finished this week —
 * and the quiet setup strip once every required check passes. With no work
 * at all, the fresh-install blocks replace the four sections (FR-10).
 * Data: useHomeDerivations (shared with Advanced Home, D-5), whose Needs-you
 * rows come from the shared selector (PAN-5371), so the count agrees with the
 * top bar; selectActivePauses for the operator's holds (D-6); homeRows for the
 * rows of all projects or of the one in the address (PAN-8034). One action per
 * row; destructive actions do not exist here (Advanced only).
 */
import { countNeedsYou } from '@overdeck/contracts';
import { useQuery } from '@tanstack/react-query';
import { useMoneyFormat } from '../../lib/displayCurrency';
import { useHomeColumns } from '../../lib/homeColumns';
import { useDashboardStore } from '../../lib/store';
import { cn } from '../../lib/utils';
import { useHomeDerivations } from '../../lib/simple/useHomeDerivations';
import { selectActivePauses } from '../../lib/selectors/activePauses';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import { gapsOf, needsYouCount, useNeedsYouGaps } from '../../lib/needsYouPush';
import { fetchRegisteredProjects } from '../../lib/registeredProjects';
import { useProjectResolver } from '../../lib/selectors/projectOf';
import { homeRows } from '../../lib/simple/homeRows';
import { setWorkFilter, useWorkRoute } from '../../lib/work/workRoute';
import { navigateToIssue } from '../AgentPillPopoverRow';
import { ALL_PROJECTS_KEY, ALL_PROJECTS_LABEL, fetchProjects } from '../CommandDeck/projectsData';
import { ProjectChoiceButton } from '../frame/ProjectChoiceButton';
import { HomeComposer } from '../home/HomeComposer';
import { HomeProjectNews } from '../home/HomeProjectNews';
import { GetSetUpCard, useGetSetUpReport } from '../home/GetSetUpCard';
import { SetupStrip } from '../home/SetupStrip';
import { HomeColumnsButton, HomeSheetHeader } from '../home/sheet/HomeSheetHeader';
import { StatusLine } from '../home/sheet/StatusLine';
import { useHomeRowFacts } from '../home/useHomeRowFacts';
import { SimpleNeedsYouSection } from './SimpleNeedsYouSection';
import { SimpleReadySection } from './SimpleReadySection';
import { SimpleWorkingSection } from './SimpleWorkingSection';
import { SimpleFinishedSection } from './SimpleFinishedSection';
import { SimpleFreshInstall } from './SimpleFreshInstall';

const S = SIMPLE_STRINGS.home;

async function fetchMetricsSummary(): Promise<{ today?: { totalCost?: number } }> {
  const response = await fetch('/api/metrics/summary');
  if (!response.ok) throw new Error(`Metrics summary request failed (${response.status})`);
  return response.json() as Promise<{ today?: { totalCost?: number } }>;
}

export function SimpleHomePage() {
  const agentsById = useDashboardStore((s) => s.agentsById);
  const derivedByIssueId = useDashboardStore((s) => s.derivedIssueStateByIssueId);
  const home = useHomeDerivations();
  const setup = useGetSetUpReport();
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

  const pauses = selectActivePauses(agentsById, derivedByIssueId);
  const rows = homeRows(home, pauses, chosen ? { projectKey: chosen.key, projectOf } : undefined);
  const gaps = gapsOf(needsYouGaps, chosen?.key ?? null);
  // A chosen project without rows is no new installation: the other projects may have work.
  const fresh = !chosen && rows.empty;
  // Before the projects are read, "no project" only means "not known yet".
  const reading = chosen !== null && !settled;
  const noProjects = projectsQuery.isSuccess && projectsQuery.data.length === 0;

  return (
    <div data-component="simple-home-page" className="@container/home h-full w-full overflow-y-auto">
      <div className={cn('mx-auto w-full px-4 pb-24 pt-6 @[640px]/home:px-6 @[640px]/home:pt-10', columnsShown ? 'max-w-[920px]' : 'max-w-[760px]')}>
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
          </>
        )}>
          {fresh && noProjects ? (
            <p className="mt-1.5 text-[13px] text-muted-foreground">{S.welcome}</p>
          ) : !reading && (
            <StatusLine
              items={[
                { id: 'needs-you', count: needsYouCount(countNeedsYou(rows.needsItems), gaps), label: S.statusNeedYou, target: 'home-needs', tone: 'needs-you' },
                { id: 'working', count: rows.working.length, label: S.statusWorking, target: 'home-working', tone: 'live' },
                { id: 'ready', count: rows.ready.length, label: S.statusReady, target: 'home-ready' },
                { id: 'finished', count: rows.finished.length, label: S.statusFinished, target: 'home-finished' },
                ...(typeof costToday === 'number' ? [{ id: 'cost', count: formatCost(costToday), label: 'today', tone: 'cost' as const }] : []),
              ]}
            />
          )}
        </HomeSheetHeader>

        <div className="mt-[18px]"><HomeComposer mode="simple" /></div>

        {setup.valid && setup.showCard && <div className="mt-6"><GetSetUpCard /></div>}

        {fresh ? (
          <SimpleFreshInstall showFirstProject={noProjects} />
        ) : reading ? (
          <p role="status" className="mt-10 text-[13px] text-muted-foreground">{S.readingProjects}</p>
        ) : (
          <>
            <HomeProjectNews projects={(projectsQuery.data ?? []).filter((project) => !chosen || project.key === chosen.key)} />
            <SimpleNeedsYouSection cards={rows.cards} project={chosen ? { ...chosen, outside: rows.outside } : undefined} byIdentifier={home.byIdentifier} factsOf={factsOf} onOpenIssue={navigateToIssue} />
            <SimpleReadySection ready={rows.ready} readyToStart={rows.readyToStart} filed={rows.filed} factsOf={factsOf} onOpenIssue={navigateToIssue} />
            <SimpleWorkingSection working={rows.working} trouble={rows.trouble} paused={rows.paused} factsOf={factsOf} onOpenIssue={navigateToIssue} />
            <SimpleFinishedSection finished={rows.finished} factsOf={factsOf} onOpenIssue={navigateToIssue} />
          </>
        )}

        {setup.valid && !setup.showCard && <SetupStrip showMemory />}
      </div>
    </div>
  );
}
