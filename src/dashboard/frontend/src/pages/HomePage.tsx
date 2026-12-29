/**
 * PAN-6033 — Advanced Home, one sheet: the Simple sheet made denser.
 *
 * Order (FR-4): "How can I help you?" with the status line, the Home composer,
 * Get set up while a required check fails, the memory-failure alert, then
 * Needs you, Ready for a go-ahead, Working now, Finished this week, and a
 * two-column bottom of Projects and Memory activity; the quiet setup strip
 * closes the sheet once every required check passes. With no work at all the
 * fresh layout (FR-11) shows Projects, a Pipeline placeholder and Memory
 * activity. Rows come from the same derivations as Simple (D-5); counts use
 * the top bar's selectors (PAN-5292), so they agree.
 */
import { countNeedsYou } from '@overdeck/contracts';
import { useQuery } from '@tanstack/react-query';
import { needsYouCount, useNeedsYouGaps } from '../lib/needsYouPush';
import { fetchProjects } from '../components/CommandDeck/projectsData';
import { usePlannedBacklogVisibility } from '../hooks/usePlannedBacklogVisibility';
import { useDashboardStore, selectLatestMemoryFailure } from '../lib/store';
import { formatCost, useMoneyFormat } from '../lib/displayCurrency';
import { useHomeDerivations } from '../lib/simple/useHomeDerivations';
import { useAgentsWorking } from '../lib/selectors/agentsWorking';
import { selectActivePauses } from '../lib/selectors/activePauses';
import { HomeComposer } from '../components/home/HomeComposer';
import { GetSetUpCard, useGetSetUpReport } from '../components/home/GetSetUpCard';
import { SetupStrip } from '../components/home/SetupStrip';
import { HomeSheetHeader } from '../components/home/sheet/HomeSheetHeader';
import { HomeSection } from '../components/home/sheet/HomeSection';
import { StatusLine, type StatusLineItem } from '../components/home/sheet/StatusLine';
import { AdvancedNeedsYouSection } from '../components/home/advanced/AdvancedNeedsYouSection';
import { AdvancedReadySection } from '../components/home/advanced/AdvancedReadySection';
import { AdvancedWorkingSection } from '../components/home/advanced/AdvancedWorkingSection';
import { AdvancedFinishedSection } from '../components/home/advanced/AdvancedFinishedSection';
import { MemoryFailureAlert } from '../components/home/advanced/MemoryFailureAlert';
import { MemoryActivity, selectActionObservations } from '../components/home/advanced/MemoryActivity';
import { ProjectsGrid } from '../components/home/advanced/ProjectsGrid';
import { buildWorkspaceRollups, hasRollupContent } from '../components/home/advanced/workspaceRollups';
import { useSharedTick } from '../lib/useSharedTick';

interface MetricsSummaryResponse {
  today?: {
    totalCost?: number;
  };
}

interface HomePageProps {
  /** PAN-1970: open the New Project modal. */
  onNewProject?: () => void;
  /** PAN-1969: open a registered project's deck (same path as the sidebar). */
  onSelectProject?: (projectName: string) => void;
  /** Open Settings (Memory tab) — used by the memory-extraction failure alert and Get set up. */
  onOpenSettings?: () => void;
  now?: Date;
}

async function fetchMetricsSummary(): Promise<MetricsSummaryResponse> {
  const response = await fetch('/api/metrics/summary');
  if (!response.ok) throw new Error(`Metrics summary request failed (${response.status})`);
  return response.json() as Promise<MetricsSummaryResponse>;
}

export function HomePage({ onNewProject, onSelectProject, onOpenSettings, now }: HomePageProps = {}) {
  // PAN-6445: relative times advance on the shared 5 s tick; the `now` test prop overrides it.
  const tick = useSharedTick();
  const metricsQuery = useQuery({
    queryKey: ['metrics-summary'],
    queryFn: fetchMetricsSummary,
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  });
  const projectsQuery = useQuery({
    queryKey: ['command-deck-projects'],
    queryFn: fetchProjects,
    staleTime: 30_000,
    retry: false,
  });
  const showPlannedBacklog = usePlannedBacklogVisibility((state) => state.showPlannedBacklog);
  const issuesRaw = useDashboardStore((state) => state.issuesRaw);
  const statusByIssueId = useDashboardStore((state) => state.statusByIssueId);
  const observationsByIssueId = useDashboardStore((state) => state.observationsByIssueId);
  const agentsById = useDashboardStore((state) => state.agentsById);
  const derivedIssueStateByIssueId = useDashboardStore((state) => state.derivedIssueStateByIssueId);
  const memoryFailure = useDashboardStore(selectLatestMemoryFailure);
  const { display } = useMoneyFormat();
  // The same selectors as the top bar's Needs-you button and Agents menu, so the counts agree (PAN-5292 FR-E8).
  const { buckets, byIdentifier, needsItems, cards, secondary, filed } = useHomeDerivations();
  const agentsWorking = useAgentsWorking();
  const needsYouGaps = useNeedsYouGaps();
  const pauses = selectActivePauses(agentsById, derivedIssueStateByIssueId);
  const setup = useGetSetUpReport();

  const currentTime = now ?? tick;
  const nowMs = currentTime.getTime();
  const rollups = buildWorkspaceRollups({ issuesRaw, statusByIssueId, observationsByIssueId, agentsById, derivedIssueStateByIssueId });
  const issuesById = new Map([...byIdentifier.values()].map((d) => [d.issue.identifier.toUpperCase(), { title: d.issue.title }]));
  const observations = selectActionObservations(observationsByIssueId ?? {});
  const dailyCost = metricsQuery.data?.today?.totalCost;
  const freeGb = setup.report?.memory?.availableGb;

  const statusItems: StatusLineItem[] = [
    { id: 'needs-you', count: needsYouCount(countNeedsYou(needsItems), needsYouGaps), label: 'need you', target: 'home-needs', tone: 'needs-you' },
    { id: 'not-checked', count: needsYouGaps.old.length, label: `${needsYouGaps.old.length === 1 ? 'project' : 'projects'} not checked lately` },
    { id: 'not-readable', count: needsYouGaps.unreadable.length, label: `${needsYouGaps.unreadable.length === 1 ? 'project' : 'projects'} could not be checked`, target: 'home-needs' },
    { id: 'working', count: agentsWorking.count, label: 'agents working', target: 'home-working', tone: 'live' },
    { id: 'paused', count: pauses.length, label: 'paused', target: 'home-working' },
    { id: 'ready', count: buckets.ready.length, label: 'ready to merge', target: 'home-ready' },
  ];
  if (typeof dailyCost === 'number' && Number.isFinite(dailyCost)) {
    statusItems.push({ id: 'cost', count: formatCost(dailyCost, undefined, display), label: 'today', tone: 'cost' });
  }
  if (typeof freeGb === 'number') statusItems.push({ id: 'free', count: String(freeGb), label: 'GB free' });

  const fresh = cards.length === 0
    && buckets.ready.length === 0
    && secondary.readyToStart.length === 0
    && filed.length === 0
    && agentsWorking.count === 0
    && secondary.trouble.length === 0
    && pauses.length === 0
    // PAN-7746: their names stand in the Needs you section.
    && needsYouGaps.unreadable.length === 0
    && buckets.finished.length === 0
    // "Other workspace status" rows are sheet rows too (D-7).
    && ![...rollups.values()].some(hasRollupContent);

  const projectsGrid = (
    <ProjectsGrid
      projects={projectsQuery.data ?? []}
      isLoading={projectsQuery.isLoading}
      isError={projectsQuery.isError}
      showPlannedBacklog={showPlannedBacklog}
      onSelectProject={onSelectProject}
      onNewProject={onNewProject}
    />
  );
  const memoryActivity = <MemoryActivity observations={observations} now={currentTime} />;

  return (
    <div className="@container/home h-full w-full overflow-y-auto bg-background">
      <div className="mx-auto w-full max-w-[920px] px-4 pb-24 pt-6 @[640px]/home:px-6 @[640px]/home:pt-10">
        <HomeSheetHeader>
          <StatusLine items={statusItems} />
        </HomeSheetHeader>

        <div className="mt-[18px]"><HomeComposer mode="advanced" /></div>

        {setup.valid && setup.showCard && <div className="mt-6"><GetSetUpCard onOpenSettings={onOpenSettings} /></div>}

        {memoryFailure && <MemoryFailureAlert failure={memoryFailure} onOpenSettings={onOpenSettings} />}

        {fresh ? (
          <>
            {projectsGrid}
            <HomeSection title="Pipeline" bare>
              <div className="rounded-[10px] border border-dashed border-border px-4 py-3.5 text-[12.5px] text-muted-foreground">
                Needs you, Ready, Working and Finished appear here once an issue is moving.
              </div>
            </HomeSection>
            {memoryActivity}
          </>
        ) : (
          <>
            <AdvancedNeedsYouSection cards={cards} agentsById={agentsById ?? {}} now={nowMs} />
            <AdvancedReadySection ready={buckets.ready} readyToStart={secondary.readyToStart} filed={filed} now={nowMs} />
            <AdvancedWorkingSection
              working={agentsWorking}
              agentsById={agentsById ?? {}}
              issuesById={issuesById}
              rollups={rollups}
              derivationsById={byIdentifier}
              trouble={secondary.trouble}
              paused={pauses}
              now={nowMs}
            />
            <AdvancedFinishedSection finished={buckets.finished} />
            <div className="grid grid-cols-1 gap-x-6 @[760px]/home:grid-cols-2">
              {projectsGrid}
              {memoryActivity}
            </div>
          </>
        )}

        {setup.valid && !setup.showCard && <SetupStrip showMemory={false} onOpenSettings={onOpenSettings} />}
      </div>
    </div>
  );
}
