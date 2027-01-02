/**
 * The Backlog page (PAN-6396): the shared issue table of Project Home at full
 * size, with the pipeline first, the forecast, and the full map around one
 * issue (`?map=<ID>`). It is two of the three parts of Backlog (PAN-8038):
 * What starts next and, at `?view=forecast`, the Forecast. A click on an issue opens the drawer, where "Why it
 * waits" explains it and corrects the sequencer (PAN-8032).
 * Approved mockup: docs/design/mockups/backlog-page, page A with Lines.
 */
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, MoreHorizontal } from 'lucide-react';

import { BacklogForecast } from '../components/backlog/BacklogForecast';
import { clearBacklogViewParam, readBacklogMapParam, readBacklogView, writeBacklogMapParam } from '../components/backlog/backlogMapAddress';
import { BacklogProjectPicker, readBacklogProjectParam } from '../components/backlog/BacklogProjectPicker';
import { BacklogPanel } from '../components/backlog/list/BacklogPanel';
import { writePickupLabels } from '../components/backlog/pickupWrites';
import { PICKUP_ORDER, nextIssueSort, type BacklogRow, type BacklogSectionKey } from '../components/backlog/list/backlogRows';
import { IssueTableHead } from '../components/backlog/list/IssueTableHead';
import { UNKNOWN_STATUS, type BacklogGroupKey, type RowAction, type RowStatus } from '../components/backlog/list/rowStatus';
import { issuePrefixOf, useBacklogRows, useBacklogSequence, useOrderBooksReading } from '../components/backlog/list/useProjectBacklog';
import tableStyles from '../components/backlog/list/issueTable.module.css';
import { BacklogFacts, type FactTarget } from '../components/backlog/page/BacklogFacts';
import { BacklogHead } from '../components/backlog/page/BacklogHead';
import { BacklogFocusMap, MapKey } from '../components/backlog/page/BacklogFocusMap';
import { CodeAreasDialog } from '../components/backlog/page/CodeAreasDialog';
import { buildBacklogIndex } from '../components/backlog/page/backlogIndex';
import { withRunningIssues } from '../components/backlog/page/runningIssues';
import { useSequenceEdits } from '../components/backlog/page/useSequenceEdits';
import { useSequencerPass } from '../components/backlog/page/useSequencerPass';
import { useStoredIssueSort } from '../components/backlog/page/useStoredIssueSort';
import styles from '../components/backlog/page/backlogPage.module.css';
import { mergeUnrankedNodes } from '../components/backlog/unrankedNodes';
import { bucketFeaturePhase, pipelineRowStatus, type BucketedFeature } from '../components/CommandDeck/pipeline-helpers';
import { PipelineSection } from '../components/CommandDeck/PipelineSection';
import { useHeldLanes } from '../components/CommandDeck/useHeldLanes';
import { fetchRegisteredProjects } from '../components/CommandDeck/UnknownProjectState';
import { useConfirm } from '../components/DialogProvider';
import { useDeckProjects } from '../components/frame/deck/useDeckProjects';
import { useStandingsReading, useWordsOf } from '../components/issue-times/useWordsOf';
import { MenuItemButton, MenuSeparator, MenuSurface } from '../components/shared/ContextMenu';
import { ListChanges } from '../components/shared/ListChanges';
import { useConnectionState } from '../lib/connectionState';
import { openIssueFromClick } from '../lib/openIssue';
import { openIssuePlanDialog } from '../lib/planDialogStore';
import { openStartIssueDialog } from '../components/Stage/HomePane/startIssueDialogStore';
import { isHomedElsewhere, useIssueHomes } from '../lib/issueHomes';
import { useIssueBuilders } from '../lib/issueBuilders';
import { issueByIdentifier } from '../lib/selectors/issueIndex';
import { selectIsBootstrapped, useDashboardStore } from '../lib/store';
import { useSharedTick } from '../lib/useSharedTick';
import { TicketsBeingRead } from '../components/tickets-being-read/TicketsBeingRead';

type Condition = '' | 'needs-refinement' | 'stale' | 'unranked';
const CONDITIONS: ReadonlyArray<{ value: Exclude<Condition, ''>; label: string }> = [
  { value: 'needs-refinement', label: 'Needs a clearer description' },
  { value: 'stale', label: 'Could be closed' },
  { value: 'unranked', label: 'Not ranked yet' },
];

const NO_COSTS: Record<string, number> = {};

function sectionNotes(slots: { inUse: number; free: number } | null): Partial<Record<BacklogSectionKey, string>> {
  return {
    ...(slots ? { next: slots.free > 0 ? 'An agent slot is free' : `All ${slots.inUse} agent slots are in use` } : {}),
    waitingIssue: 'The other issue must land first',
    waitingArea: 'One issue at a time in each area',
    notReleased: 'They start only after you release them',
  };
}

export function BacklogSequencerPage() {
  const queryClient = useQueryClient();
  const confirm = useConfirm();

  // PAN-1999 FR-17: one project at a time, kept in ?project=. No key is the dashboard project.
  const [projectParam, setProjectParam] = useState<string | null>(() => readBacklogProjectParam());
  const [mapIssue, setMapIssue] = useState<string | null>(() => readBacklogMapParam());
  // The map is a part of the list, so an address with `map` shows the list.
  const [view, setView] = useState(() => (readBacklogMapParam() ? 'list' : readBacklogView()));
  const leaveMap = () => {
    setMapIssue(null);
    writeBacklogMapParam(null);
  };
  useEffect(() => {
    const onPopState = () => {
      const issueId = readBacklogMapParam();
      setProjectParam(readBacklogProjectParam());
      setMapIssue(issueId);
      setView(issueId ? 'list' : readBacklogView());
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  const sequence = useBacklogSequence(projectParam);
  const data = sequence.data;
  const project = projectParam ?? data?.project ?? null;

  // The project's features feed the pipeline lanes. The sidebar keeps these entries fresh on every page.
  const { data: registered = [], isPending: projectsPending } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects });
  const { projectsWithSessions, sessionTreesLoaded } = useDeckProjects({ poll: false });
  const { builders, loaded: buildersLoaded } = useIssueBuilders();
  const derivedById = useDashboardStore((state) => state.derivedIssueStateByIssueId);
  const issuesRaw = useDashboardStore((state) => state.issuesRaw);
  const statesLoaded = useDashboardStore(selectIsBootstrapped);
  const wordsOf = useWordsOf();
  const now = useSharedTick().getTime();
  const registration = registered.find((entry) => entry.key === project);
  const deckProject = projectsWithSessions.find((entry) => project !== null && entry.key === project);
  const features = deckProject?.features ?? [];
  const scan = deckProject?.scan;
  const keptAt = deckProject?.keptAt;
  const nodes = mergeUnrankedNodes(data?.nodes ?? [], data?.unranked ?? []);
  const prefixes = registration?.issuePrefixes?.length
    ? registration.issuePrefixes
    : data ? [...new Set(nodes.map((node) => issuePrefixOf(node.issueId)))] : null;
  const ownPrefixes = new Set((prefixes ?? []).map((prefix) => prefix.toUpperCase()));
  const homes = useIssueHomes(registered);
  const isElsewhere = (issueId: string) => project !== null && isHomedElsewhere(issueId, project, homes);
  const nodeTitle = new Map(nodes.map((node) => [node.issueId.toUpperCase(), node.title] as const));
  // The ranking has no title before its answer, and none for an issue that it lacks (PAN-8573).
  const knownTitle = (issueId: string) => nodeTitle.get(issueId.toUpperCase()) || issueByIdentifier(issuesRaw, issueId)?.title;
  // The feature list is empty while the server warms up after a restart, so the live issue states add what it lacks.
  const entries: BucketedFeature[] = withRunningIssues(features.map((feature) => {
    const derived = derivedById[feature.issueId] ?? derivedById[feature.issueId.toUpperCase()];
    return { feature, derived, phase: bucketFeaturePhase(feature, derived) };
  }), {
    derivedById,
    belongs: (issueId) => ownPrefixes.has(issuePrefixOf(issueId)) && !isElsewhere(issueId),
    titleOf: knownTitle,
    projectName: project ?? '',
  }).map((entry) => ({ ...entry, builder: builders[entry.feature.issueId.toUpperCase()] }));
  const agentsPending = !sessionTreesLoaded || !buildersLoaded || features.length === 0;
  // The page does not know yet whether anything runs: no source has answered, or the server has not read the project since its start (PAN-7251). This page opened it, so a deferred one is read now (PAN-7681).
  const runningUnknown = entries.length === 0 && (!statesLoaded || (scan !== undefined && scan !== 'failed' && !keptAt));
  const laneOptions = { agentsPending };
  const standingsReading = useStandingsReading();
  const booksReading = useOrderBooksReading(project);
  // `statesLoaded` is also true for the states of the browser's cache, before any live one.
  const liveSnapshot = useConnectionState((state) => state.liveSnapshot);
  const reading = standingsReading || !liveSnapshot || runningUnknown || projectsPending || sequence.isPending || (booksReading && !sequence.isError);
  const ranked = (data?.nodes.length ?? 0) > 0;
  const factsReady = ranked && !booksReading;
  const lanes = useHeldLanes({
    // The dashboard project has no name before its sequence is here.
    name: `backlog:${projectParam ?? '*'}`,
    entries, options: laneOptions, reading,
    closed: factsReady,
    titleOf: knownTitle,
    above: { keys: factsReady ? ['facts'] : [], first: ['facts'] },
  });
  const inLane = lanes.ids;
  const backlog = useBacklogRows(sequence, {
    projectKey: projectParam, prefixes, isElsewhere, laneIssueIds: inLane, wordsOf, includeUnranked: true, booksOf: project,
  });

  const [filter, setFilter] = useState('');
  const [condition, setCondition] = useState<Condition>('');
  const [chip, setChip] = useState<BacklogGroupKey | 'all'>('all');
  const [sort, setSort, showSort] = useStoredIssueSort(data ? project : undefined);
  // The issue that is shown without the rest of its epic.
  const [aloneIssue, setAloneIssue] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [areasOpen, setAreasOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const pass = useSequencerPass(projectParam);
  const edits = useSequenceEdits(project);

  const main = useRef<HTMLDivElement>(null);
  const [jump, setJump] = useState<{ target: FactTarget } | null>(null);
  useEffect(() => {
    if (!jump) return;
    const target = jump.target === 'lanes' ? main.current : main.current?.querySelector('[data-testid="backlog-panel"]');
    target?.scrollIntoView?.({ block: 'start' });
    if (jump.target === 'lanes') main.current?.scrollTo?.({ top: 0 });
  }, [jump]);

  const index = buildBacklogIndex({ nodes, edges: data?.edges ?? [], zones: data?.zones });
  const rowById = new Map(backlog.rows.map((row) => [row.issueId, row] as const));
  const laneStatus = new Map(entries.filter(({ feature }) => inLane.has(feature.issueId.toUpperCase()) || lanes.unplaced.has(feature.issueId.toUpperCase()))
    .map((entry) => [entry.feature.issueId, pipelineRowStatus(entry, false, laneOptions, { issue: issueByIdentifier(issuesRaw, entry.feature.issueId), now })] as const));
  const featureTitle = new Map(entries.map(({ feature }) => [feature.issueId, feature.title] as const));
  const titleOf = (issueId: string) => rowById.get(issueId)?.title ?? knownTitle(issueId) ?? featureTitle.get(issueId) ?? issueId;
  const statusOf = (issueId: string): RowStatus => laneStatus.get(issueId) ?? rowById.get(issueId)?.status ?? UNKNOWN_STATUS;
  const slots = data?.slots ?? null;
  const conditionOf = (issueId: string): Condition => {
    const node = index.node(issueId);
    return node?.unranked ? 'unranked' : node?.condition === 'needs-refinement' || node?.condition === 'stale' ? node.condition : '';
  };
  const rows = (condition ? backlog.rows.filter((row) => conditionOf(row.issueId) === condition) : backlog.rows)
    // An issue that runs already keeps its place here until the step, but not its reason to wait or its button Start (PAN-8285).
    .map((row) => (lanes.unplaced.has(row.issueId.toUpperCase()) ? { ...row, status: statusOf(row.issueId) } : row));

  // What the person asks of the list shows in the true groups.
  const asked = <T,>(act: (value: T) => void) => (value: T) => { lanes.release(); act(value); };
  const onFilter = asked(setFilter);
  const onSort = asked(setSort);
  const onCondition = asked(setCondition);
  const onChip = asked(setChip);

  const showList = (group: BacklogGroupKey | 'all', target: FactTarget) => {
    lanes.release();
    setView('list');
    clearBacklogViewParam();
    leaveMap();
    setFilter('');
    setCondition('');
    showSort(PICKUP_ORDER);
    setChip(group);
    setJump({ target });
  };
  const onRowAction = (row: BacklogRow, action: RowAction) => {
    if (action === 'start') openStartIssueDialog({ projectKey: project ?? undefined, query: row.issueId });
    else if (action === 'plan') openIssuePlanDialog(row.issueId);
    else if (action === 'unpark') void writePickupLabels(queryClient, row.issueId, { parked: false });
    // The objection stands in the Overview; a planned issue would open on its plan.
    else openIssueFromClick(row.issueId, { tab: 'overview' });
  };
  const deleteRanking = async () => {
    const sure = await confirm({
      title: 'Delete the ranking?',
      message: 'This deletes the order, the dependencies, the code areas and your corrections. The next pass ranks the backlog from the start.',
      confirmLabel: 'Delete the ranking',
      variant: 'destructive',
    });
    if (sure) void pass.clear();
  };

  const count = (key: string) => {
    const shown = lanes.groups.find((lane) => lane.key === key)?.count ?? 0;
    return shown === '–' ? 0 : shown;
  };
  const lanesUnknown = runningUnknown || lanes.groups.some((lane) => lane.count === '–') || (scan && !keptAt && entries.length === 0);
  // Only a ranked issue has a place on the map; for any other the list shows.
  const mapNode = mapIssue === null ? undefined : index.node(mapIssue);
  const mapped = mapNode && !mapNode.unranked ? mapNode.issueId : null;
  const epic = mapped && (index.isEpic(mapped) ? mapped : index.epicOf(mapped));
  const wholeEpic = aloneIssue !== mapped;
  const focus = epic && (epic === mapped || wholeEpic) ? epic : mapped;

  const list = (
    <div className={tableStyles.card} data-testid="backlog-table">
      <IssueTableHead
        filter={filter}
        onFilter={onFilter}
        placeholder={ranked ? 'Filter the pipeline and backlog' : 'Filter the pipeline'}
        sort={sort}
        onSort={(key) => onSort(nextIssueSort(sort, key))}
        onResetSort={() => onSort(PICKUP_ORDER)}
        onPickOrder={onSort}
      >
        {ranked && (
          <select className={styles.filter} aria-label="Show" value={condition} onChange={(event) => onCondition(event.target.value as Condition)}>
            <option value="">Every issue</option>
            {CONDITIONS.map(({ value, label }) => (
              <option key={value} value={value}>{label} ({backlog.rows.filter((row) => conditionOf(row.issueId) === value).length})</option>
            ))}
          </select>
        )}
      </IssueTableHead>
      <div {...lanes.listProps} className="flex flex-col">
      <ListChanges count={lanes.changes(backlog.rows)} onShow={lanes.release} />
      {!condition && !lanes.held && runningUnknown && <div className={tableStyles.empty} data-testid="running-unknown">Reading what is running…</div>}
      {!condition && (lanes.held || !runningUnknown) && (
        <PipelineSection
          entries={entries}
          issueCosts={NO_COSTS}
          agentsPending={agentsPending}
          scan={scan}
          keptAt={keptAt}
          filter={filter}
          sort={sort}
          nodeById={backlog.nodeById}
          held={lanes}
          onOpenIssue={openIssueFromClick}
          onStartIssue={() => openStartIssueDialog({ projectKey: project ?? undefined })}
        />
      )}
      {!sequence.isError && (sequence.isPending || backlog.state === 'loading') ? (
        <div className={tableStyles.state} data-testid="backlog-loading">Loading the backlog…</div>
      ) : (sequence.isError && !data) || backlog.state === 'error' ? (
        <div className={tableStyles.state} role="alert" data-testid="backlog-error">
          <span>The backlog could not be read.</span>
          <button type="button" className={tableStyles.linkButton} onClick={backlog.refetch}>Retry</button>
        </div>
      ) : !ranked ? (
        <div className={tableStyles.state} data-testid="backlog-not-ranked">
          <span>
            This project's backlog is not ranked yet, so nothing says what starts next.
            {backlog.rows.length > 0 && ` The first pass reads ${backlog.rows.length} open ${backlog.rows.length === 1 ? 'issue' : 'issues'}.`}
          </span>
          <button type="button" className={`${styles.button} ${styles.strong}`} disabled={pass.busy || pass.running} onClick={() => { void pass.start('creation'); }}>Rank the backlog</button>
        </div>
      ) : (
        <BacklogPanel
          variant="page"
          rows={rows}
          filter={filter}
          onClearFilter={() => { onFilter(''); setCondition(''); }}
          sort={sort}
          chip={chip}
          onChip={onChip}
          sectionNotes={sectionNotes(slots)}
          onOpenIssue={openIssueFromClick}
          onRowAction={onRowAction}
        />
      )}
      </div>
    </div>
  );

  return (
    <div className="h-full">
      <div className={styles.page} data-testid="backlog-page">
        <BacklogHead part={view} project={projectParam}>
          <BacklogProjectPicker
            value={project}
            onChange={(key) => { setProjectParam(key); leaveMap(); setChip('all'); setCondition(''); }}
          />
          {data && <span className={styles.meta}>{nodes.length} open {nodes.length === 1 ? 'issue' : 'issues'}</span>}
          {/* On a narrow page it is a line of its own, which must not push the lanes down. */}
          {sequence.isPending && <span aria-hidden className={styles.meta}>&nbsp;</span>}
          <div className={styles.headActions}>
            {ranked && (
              <button
                type="button"
                className={`${styles.button} ${styles.wideOnly}`}
                disabled={pass.busy || pass.running}
                title="Reads only the issues that changed since the last pass, and keeps the order of the others."
                onClick={() => { void pass.start('incremental'); }}
              >
                {pass.running ? 'Ranking…' : 'Update changed'}
              </button>
            )}
            <button ref={menuButton} type="button" className={styles.icon} aria-label="More backlog actions" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((value) => !value)}>
              <MoreHorizontal aria-hidden size={14} />
            </button>
            {menuOpen && (
              <MenuSurface aria-label="More backlog actions" anchorRef={menuButton} anchorSide="bottom-end" returnFocusRef={menuButton} onClose={() => setMenuOpen(false)} className="fixed z-[1000] w-[240px]">
                <MenuItemButton onClick={() => { setMenuOpen(false); void sequence.refetch(); }}>Refresh</MenuItemButton>
                {ranked && <MenuItemButton disabled={pass.busy || pass.running} onClick={() => { setMenuOpen(false); void pass.start('incremental'); }}>Update changed issues</MenuItemButton>}
                <MenuItemButton disabled={pass.busy || pass.running} onClick={() => { setMenuOpen(false); void pass.start(ranked ? 'review' : 'creation'); }}>{ranked ? 'Rank every issue again' : 'Rank the backlog'}</MenuItemButton>
                <MenuItemButton disabled={!ranked} onClick={() => { setMenuOpen(false); setAreasOpen(true); }}>Edit code areas…</MenuItemButton>
                <MenuSeparator />
                <MenuItemButton destructive disabled={!ranked || pass.busy || pass.running} onClick={() => { setMenuOpen(false); void deleteRanking(); }}>Delete the ranking…</MenuItemButton>
              </MenuSurface>
            )}
          </div>
        </BacklogHead>

        {pass.running && (
          <div className={styles.notice} data-tone="live" role="status">
            <span><b>Ranking the backlog.</b> {pass.status?.processed ?? 0} of {pass.status?.total ?? '…'} issues read, {Math.floor(pass.elapsedSeconds / 60)} min {pass.elapsedSeconds % 60} s. The new order appears when it finishes.</span>
          </div>
        )}
        {!pass.running && pass.status?.failure && (
          <div className={styles.notice} data-tone="bad">
            <span title={pass.status.failure.reason}><b>The last pass did not start:</b> {pass.status.failure.reason} ({new Date(pass.status.failure.at).toLocaleString()})</span>
          </div>
        )}
        {pass.error && (
          <div className={styles.notice} data-tone="bad" role="alert">
            <span><b>Nothing changed:</b> {pass.error}</span>
            <button type="button" className={styles.button} onClick={pass.dismissError}>Dismiss</button>
          </div>
        )}

        <TicketsBeingRead projectKey={project} />
        {(lanes.held ? lanes.above.has('facts') : ranked && backlog.state === 'ready') && (
          <BacklogFacts
            reserve={!ranked || backlog.state !== 'ready'}
            scan={scan}
            keptAt={keptAt}
            lanes={lanesUnknown ? null : { building: count('building'), review: count('review'), ready: count('ready'), stalled: count('stalled') }}
            rows={backlog.rows}
            slots={slots}
            onJump={(target) => showList(target === 'lanes' ? 'all' : target, target)}
          />
        )}

        <div className={styles.body}>
          <div ref={main} className={styles.main}>
            {view === 'forecast' ? (
              <BacklogForecast
                project={projectParam}
                onSelectIssue={openIssueFromClick}
                statusOf={statusOf}
                notReleased={backlog.rows.filter((row) => row.group === 'notReleased').length}
                onShowNotReleased={() => showList('notReleased', 'notReleased')}
              />
            ) : mapped && focus ? (
              <section aria-label="Full map" data-testid="backlog-full-map">
                <div className={styles.mapHead}>
                  <button type="button" className={styles.button} onClick={leaveMap}><ArrowLeft aria-hidden size={13} />Back to the list</button>
                  <h2>{focus === epic ? 'The whole epic' : `Around ${focus}`}</h2>
                  {epic && epic !== mapped && (
                    <div className={styles.segments} role="group" aria-label="Map shows">
                      <button type="button" aria-pressed={wholeEpic} onClick={() => setAloneIssue(null)}>Whole epic</button>
                      <button type="button" aria-pressed={!wholeEpic} onClick={() => setAloneIssue(mapped)}>Only {mapped}</button>
                    </div>
                  )}
                </div>
                <BacklogFocusMap index={index} focus={focus} selected={mapped} titleOf={titleOf} statusOf={statusOf} onSelect={openIssueFromClick} />
                <MapKey bands={focus !== epic} />
              </section>
            ) : list}
          </div>
        </div>
        {areasOpen && <CodeAreasDialog zones={data?.zones ?? []} edits={edits} onClose={() => setAreasOpen(false)} />}
      </div>
    </div>
  );
}

export default BacklogSequencerPage;
