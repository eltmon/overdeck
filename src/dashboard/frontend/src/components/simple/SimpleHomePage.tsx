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
 * top bar; selectActivePauses for the operator's holds (D-6). One action per
 * row; destructive actions do not exist here (Advanced only).
 */
import { countNeedsYou } from '@overdeck/contracts';
import { useQuery } from '@tanstack/react-query';
import { useDashboardStore } from '../../lib/store';
import { useHomeDerivations } from '../../lib/simple/useHomeDerivations';
import { selectActivePauses } from '../../lib/selectors/activePauses';
import { SIMPLE_STRINGS } from '../../lib/simple/strings';
import { useUiMode, syncSimpleIssueUrl } from '../../lib/simple/uiMode';
import { needsYouCount, useNeedsYouGaps } from '../../lib/needsYouPush';
import { fetchProjects } from '../CommandDeck/projectsData';
import { HomeComposer } from '../home/HomeComposer';
import { HomeProjectNews } from '../home/HomeProjectNews';
import { GetSetUpCard, useGetSetUpReport } from '../home/GetSetUpCard';
import { SetupStrip } from '../home/SetupStrip';
import { HomeSheetHeader } from '../home/sheet/HomeSheetHeader';
import { StatusLine } from '../home/sheet/StatusLine';
import { SimpleNeedsYouSection } from './SimpleNeedsYouSection';
import { SimpleReadySection } from './SimpleReadySection';
import { SimpleWorkingSection, type SimplePausedRow } from './SimpleWorkingSection';
import { SimpleFinishedSection } from './SimpleFinishedSection';
import { SimpleFreshInstall } from './SimpleFreshInstall';

const S = SIMPLE_STRINGS.home;

export function SimpleHomePage() {
  const agentsById = useDashboardStore((s) => s.agentsById);
  const derivedByIssueId = useDashboardStore((s) => s.derivedIssueStateByIssueId);
  const openSimpleIssue = useUiMode((s) => s.openSimpleIssue);
  const { buckets, byIdentifier, needsItems, cards, secondary, working: unpausedWorking, filed } = useHomeDerivations();
  const setup = useGetSetUpReport();
  const needsYouGaps = useNeedsYouGaps();
  const projectsQuery = useQuery({ queryKey: ['command-deck-projects'], queryFn: fetchProjects, staleTime: 30_000, retry: false });

  // D-6: an issue with an active pause renders only as its paused row (never also as working or trouble).
  const pauses = selectActivePauses(agentsById, derivedByIssueId);
  const pausedIssueIds = new Set(pauses.map((agent) => agent.issueId?.toUpperCase()).filter((id): id is string => !!id));
  const working = unpausedWorking.filter((d) => !pausedIssueIds.has(d.issue.identifier.toUpperCase()));
  const trouble = secondary.trouble.filter((t) => !pausedIssueIds.has(t.derivation.issue.identifier.toUpperCase()));
  const paused: SimplePausedRow[] = pauses.map((agent) => ({
    agent,
    derivation: agent.issueId ? byIdentifier.get(agent.issueId.toLowerCase()) : undefined,
  }));

  const openIssue = (issueId: string) => {
    openSimpleIssue(issueId);
    syncSimpleIssueUrl(issueId);
  };

  const fresh = cards.length === 0
    && buckets.ready.length === 0
    && secondary.readyToStart.length === 0
    && filed.length === 0
    && working.length === 0
    && trouble.length === 0
    && paused.length === 0
    && buckets.finished.length === 0;
  const noProjects = projectsQuery.isSuccess && projectsQuery.data.length === 0;

  return (
    <div data-component="simple-home-page" className="@container/home h-full w-full overflow-y-auto">
      <div className="mx-auto w-full max-w-[760px] px-4 pb-24 pt-6 @[640px]/home:px-6 @[640px]/home:pt-10">
        <HomeSheetHeader title={S.sheetTitle}>
          {fresh && noProjects ? (
            <p className="mt-1.5 text-[13px] text-muted-foreground">{S.welcome}</p>
          ) : (
            <StatusLine
              items={[
                { id: 'needs-you', count: needsYouCount(countNeedsYou(needsItems), needsYouGaps), label: S.statusNeedYou, target: 'home-needs', tone: 'needs-you' },
                { id: 'working', count: working.length, label: S.statusWorking, target: 'home-working', tone: 'live' },
                { id: 'ready', count: buckets.ready.length, label: S.statusReady, target: 'home-ready' },
                { id: 'finished', count: buckets.finished.length, label: S.statusFinished, target: 'home-finished' },
              ]}
            />
          )}
        </HomeSheetHeader>

        <div className="mt-[18px]"><HomeComposer mode="simple" /></div>

        {setup.valid && setup.showCard && <div className="mt-6"><GetSetUpCard /></div>}

        {fresh ? (
          <SimpleFreshInstall showFirstProject={noProjects} />
        ) : (
          <>
            <HomeProjectNews projects={projectsQuery.data ?? []} />
            <SimpleNeedsYouSection cards={cards} onOpenIssue={openIssue} />
            <SimpleReadySection ready={buckets.ready} readyToStart={secondary.readyToStart} filed={filed} onOpenIssue={openIssue} />
            <SimpleWorkingSection working={working} trouble={trouble} paused={paused} onOpenIssue={openIssue} />
            <SimpleFinishedSection finished={buckets.finished} onOpenIssue={openIssue} />
          </>
        )}

        {setup.valid && !setup.showCard && <SetupStrip showMemory />}
      </div>
    </div>
  );
}
