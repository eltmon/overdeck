/**
 * The Backlog page (PAN-6396): the shared issue table of Project Home at full
 * size, with the pipeline first, and a side panel that says why the selected
 * issue is not running, draws the map around it and corrects the sequencer.
 * Approved mockup: docs/design/mockups/backlog-page, page A with Lines.
 */
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, MoreHorizontal } from 'lucide-react';

import { BacklogForecast } from '../components/backlog/BacklogForecast';
import { BacklogProjectPicker, readBacklogProjectParam } from '../components/backlog/BacklogProjectPicker';
import { BacklogPanel } from '../components/backlog/list/BacklogPanel';
import { writePickupLabels } from '../components/backlog/list/BacklogPickupMenuItems';
import { PICKUP_ORDER, nextIssueSort, type BacklogRow, type BacklogSectionKey } from '../components/backlog/list/backlogRows';
import { IssueTableHead } from '../components/backlog/list/IssueTableHead';
import { type BacklogGroupKey, type RowAction, type RowStatus } from '../components/backlog/list/rowStatus';
import { issuePrefixOf, useBacklogRows, useBacklogSequence } from '../components/backlog/list/useProjectBacklog';
import tableStyles from '../components/backlog/list/issueTable.module.css';
import { BacklogFacts, type FactTarget } from '../components/backlog/page/BacklogFacts';
import { BacklogFocusMap, MapKey } from '../components/backlog/page/BacklogFocusMap';
import { BacklogIssuePanel, type OpenIssue } from '../components/backlog/page/BacklogIssuePanel';
import { CodeAreasDialog } from '../components/backlog/page/CodeAreasDialog';
import { buildBacklogIndex } from '../components/backlog/page/backlogIndex';
import { withRunningIssues } from '../components/backlog/page/runningIssues';
import { useSequenceEdits } from '../components/backlog/page/useSequenceEdits';
import { useSequencerPass } from '../components/backlog/page/useSequencerPass';
import { useStoredIssueSort } from '../components/backlog/page/useStoredIssueSort';
import { whyNotRunning } from '../components/backlog/page/whyNotRunning';
import styles from '../components/backlog/page/backlogPage.module.css';
import { mergeUnrankedNodes } from '../components/backlog/unrankedNodes';
import { bucketFeaturePhase, groupPipelineEntries, laneIssueIds, pipelineRowStatus, type BucketedFeature } from '../components/CommandDeck/pipeline-helpers';
import { PipelineSection } from '../components/CommandDeck/PipelineSection';
import { fetchRegisteredProjects } from '../components/CommandDeck/UnknownProjectState';
import { useConfirm } from '../components/DialogProvider';
import { useDeckProjects } from '../components/frame/deck/useDeckProjects';
import { useWordsOf } from '../components/issue-times/useWordsOf';
import { useHostWidth } from '../components/frame/sidePanelFit';
import { MenuItemButton, MenuSeparator, MenuSurface } from '../components/shared/ContextMenu';
import { openIssuePlanDialog } from '../components/Stage/HomePane/startIssue';
import { openStartIssueDialog } from '../components/Stage/HomePane/startIssueDialogStore';
import { isHomedElsewhere, useIssueHomes } from '../lib/issueHomes';
import { useIssueBuilders } from '../lib/issueBuilders';
import { issueByIdentifier } from '../lib/selectors/issueIndex';
import { selectIsBootstrapped, useDashboardStore } from '../lib/store';
import { useSharedTick } from '../lib/useSharedTick';
import { TicketsBeingRead } from '../components/tickets-being-read/TicketsBeingRead';

export interface BacklogSequencerPageProps {
  onIssueAction?: OpenIssue;
}

type View = 'list' | 'forecast';
type Condition = '' | 'needs-refinement' | 'stale' | 'unranked';
const CONDITIONS: ReadonlyArray<{ value: Exclude<Condition, ''>; label: string }> = [
  { value: 'needs-refinement', label: 'Needs a clearer description' },
  { value: 'stale', label: 'Could be closed' },
  { value: 'unranked', label: 'Not ranked yet' },
];

/** Under this page width the issue panel covers the page (backlogPage.module.css). */
const NARROW = 760;
const NO_COSTS: Record<string, number> = {};
const UNKNOWN_STATUS: RowStatus = { tone: 'wait', headline: 'Open', rest: '' };

function sectionNotes(slots: { inUse: number; free: number } | null): Partial<Record<BacklogSectionKey, string>> {
  return {
    ...(slots ? { next: slots.free > 0 ? 'An agent slot is free' : `All ${slots.inUse} agent slots are in use` } : {}),
    waitingIssue: 'The other issue must land first',
    waitingArea: 'One issue at a time in each area',
    notReleased: 'They start only after you release them',
  };
}

export function BacklogSequencerPage({ onIssueAction }: BacklogSequencerPageProps = {}) {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const { hostRef, hostWidth } = useHostWidth();
  const narrow = hostWidth > 0 && hostWidth < NARROW;

  // PAN-1999 FR-17: one project at a time, kept in ?project=. No key is the dashboard project.
  const [projectParam, setProjectParam] = useState<string | null>(() => readBacklogProjectParam());
  const [selected, setSelected] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [trail, setTrail] = useState<string[]>([]);
  const [fullMap, setFullMap] = useState(false);
  useEffect(() => {
    // The open issue belongs to the project the page leaves.
    const onPopState = () => {
      const next = readBacklogProjectParam();
      if (next === projectParam) return;
      setProjectParam(next);
      setSelected(null);
      setPanelOpen(false);
      setTrail([]);
      setFullMap(false);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [projectParam]);
  const sequence = useBacklogSequence(projectParam);
  const data = sequence.data;
  const project = projectParam ?? data?.project ?? null;

  // The project's features feed the pipeline lanes. The sidebar keeps these entries fresh on every page.
  const { data: registered = [] } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects });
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
  const nodeTitle = new Map(nodes.map((node) => [node.issueId, node.title] as const));
  // The feature list is empty while the server warms up after a restart, so the live issue states add what it lacks.
  const entries: BucketedFeature[] = withRunningIssues(features.map((feature) => {
    const derived = derivedById[feature.issueId] ?? derivedById[feature.issueId.toUpperCase()];
    return { feature, derived, phase: bucketFeaturePhase(feature, derived) };
  }), {
    derivedById,
    belongs: (issueId) => ownPrefixes.has(issuePrefixOf(issueId)) && !isElsewhere(issueId),
    titleOf: (issueId) => nodeTitle.get(issueId),
    projectName: project ?? '',
  }).map((entry) => ({ ...entry, builder: builders[entry.feature.issueId.toUpperCase()] }));
  const agentsPending = !sessionTreesLoaded || !buildersLoaded || features.length === 0;
  // The page does not know yet whether anything runs: no source has answered, or the server has not read the project since its start (PAN-7251). This page opened it, so a deferred one is read now (PAN-7681).
  const runningUnknown = entries.length === 0 && (!statesLoaded || (scan !== undefined && scan !== 'failed' && !keptAt));
  const laneOptions = { agentsPending };
  const lanes = groupPipelineEntries(entries, laneOptions);
  const inLane = laneIssueIds(lanes);
  const backlog = useBacklogRows(sequence, {
    projectKey: projectParam, prefixes, isElsewhere, laneIssueIds: inLane, wordsOf, includeUnranked: true, booksOf: project,
  });

  const [view, setView] = useState<View>('list');
  const [filter, setFilter] = useState('');
  const [condition, setCondition] = useState<Condition>('');
  const [chip, setChip] = useState<BacklogGroupKey | 'all'>('all');
  const [sort, setSort, showSort] = useStoredIssueSort(data ? project : undefined);
  const [wholeEpic, setWholeEpic] = useState(true);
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
  const laneStatus = new Map(entries.filter((entry) => inLane.has(entry.feature.issueId.toUpperCase()))
    .map((entry) => [entry.feature.issueId, pipelineRowStatus(entry, false, laneOptions, { issue: issueByIdentifier(issuesRaw, entry.feature.issueId), now })] as const));
  const featureTitle = new Map(entries.map(({ feature }) => [feature.issueId, feature.title] as const));
  const titleOf = (issueId: string) => rowById.get(issueId)?.title ?? index.node(issueId)?.title ?? featureTitle.get(issueId) ?? issueId;
  const statusOf = (issueId: string): RowStatus => laneStatus.get(issueId) ?? rowById.get(issueId)?.status ?? UNKNOWN_STATUS;
  const slots = data?.slots ?? null;
  const ranked = (data?.nodes.length ?? 0) > 0;
  const conditionOf = (issueId: string): Condition => {
    const node = index.node(issueId);
    return node?.unranked ? 'unranked' : node?.condition === 'needs-refinement' || node?.condition === 'stale' ? node.condition : '';
  };
  const rows = condition ? backlog.rows.filter((row) => conditionOf(row.issueId) === condition) : backlog.rows;

  const open = (issueId: string, from: 'list' | 'link') => {
    setTrail(from === 'link' && selected && panelOpen && selected !== issueId ? [...trail, selected] : []);
    setSelected(issueId);
    setPanelOpen(true);
  };
  const showList = (group: BacklogGroupKey | 'all', target: FactTarget) => {
    setView('list');
    setFullMap(false);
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
    else if (onIssueAction) onIssueAction(row.issueId, 'modal');
    else open(row.issueId, 'list');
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

  const count = (key: string) => lanes.find((lane) => lane.key === key)?.entries.length ?? 0;
  const map = (focus: string, deep: boolean) => (
    <BacklogFocusMap
      index={index}
      focus={focus}
      selected={selected ?? focus}
      deep={deep}
      titleOf={titleOf}
      statusOf={statusOf}
      onSelect={(issueId) => open(issueId, 'link')}
      onGuess={(issueId) => open(issueId, 'link')}
    />
  );
  const epic = selected ? (index.isEpic(selected) ? selected : index.epicOf(selected)) : null;
  const focus = selected && epic && (epic === selected || wholeEpic) ? epic : selected;

  const list = (
    <div className={tableStyles.card} data-testid="backlog-table">
      <IssueTableHead
        filter={filter}
        onFilter={setFilter}
        placeholder={ranked ? 'Filter the pipeline and backlog' : 'Filter the pipeline'}
        sort={sort}
        onSort={(key) => setSort(nextIssueSort(sort, key))}
        onResetSort={() => setSort(PICKUP_ORDER)}
        onPickOrder={setSort}
      >
        {ranked && (
          <select className={styles.filter} aria-label="Show" value={condition} onChange={(event) => setCondition(event.target.value as Condition)}>
            <option value="">Every issue</option>
            {CONDITIONS.map(({ value, label }) => (
              <option key={value} value={value}>{label} ({backlog.rows.filter((row) => conditionOf(row.issueId) === value).length})</option>
            ))}
          </select>
        )}
      </IssueTableHead>
      {!condition && runningUnknown && <div className={tableStyles.state} data-testid="running-unknown">Reading what is running…</div>}
      {!condition && !runningUnknown && (
        <PipelineSection
          entries={entries}
          issueCosts={NO_COSTS}
          agentsPending={agentsPending}
          scan={scan}
          keptAt={keptAt}
          filter={filter}
          sort={sort}
          nodeById={backlog.nodeById}
          onOpenIssue={(issueId) => open(issueId, 'list')}
          onStartIssue={() => openStartIssueDialog({ projectKey: project ?? undefined })}
          selectedIssueId={panelOpen ? selected : null}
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
          onClearFilter={() => { setFilter(''); setCondition(''); }}
          sort={sort}
          chip={chip}
          onChip={setChip}
          sectionNotes={sectionNotes(slots)}
          selectedIssueId={panelOpen ? selected : null}
          onOpenIssue={(issueId) => open(issueId, 'list')}
          onRowAction={onRowAction}
        />
      )}
    </div>
  );

  return (
    <div className="h-full">
      <div ref={hostRef} className={styles.page} data-testid="backlog-page">
        <header className={styles.head}>
          <h1>Backlog</h1>
          <div className={styles.segments} role="group" aria-label="View">
            {(['list', 'forecast'] as const).map((value) => (
              <button key={value} type="button" aria-pressed={view === value} onClick={() => { setView(value); setFullMap(false); }}>{value === 'list' ? 'List' : 'Forecast'}</button>
            ))}
          </div>
          <BacklogProjectPicker
            value={project}
            onChange={(key) => { setProjectParam(key); setSelected(null); setPanelOpen(false); setTrail([]); setFullMap(false); setChip('all'); setCondition(''); }}
          />
          {data && <span className={styles.meta}>{nodes.length} open {nodes.length === 1 ? 'issue' : 'issues'}</span>}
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
        </header>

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
        {ranked && backlog.state === 'ready' && (
          <BacklogFacts
            scan={scan}
            keptAt={keptAt}
            lanes={runningUnknown || (scan && !keptAt && entries.length === 0) ? null : { building: count('building'), review: count('review'), ready: count('ready'), stalled: count('stalled') }}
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
                selectedIssueId={panelOpen ? selected : null}
                onSelectIssue={(issueId) => open(issueId, 'list')}
                statusOf={statusOf}
                notReleased={backlog.rows.filter((row) => row.group === 'notReleased').length}
                onShowNotReleased={() => showList('notReleased', 'notReleased')}
              />
            ) : fullMap && focus && selected ? (
              <section aria-label="Full map" data-testid="backlog-full-map">
                <div className={styles.mapHead}>
                  <button type="button" className={styles.button} onClick={() => setFullMap(false)}><ArrowLeft aria-hidden size={13} />Back to the list</button>
                  <h2>{focus === epic ? 'The whole epic' : `Around ${focus}`}</h2>
                  {epic && epic !== selected && (
                    <div className={styles.segments} role="group" aria-label="Map shows">
                      <button type="button" aria-pressed={wholeEpic} onClick={() => setWholeEpic(true)}>Whole epic</button>
                      <button type="button" aria-pressed={!wholeEpic} onClick={() => setWholeEpic(false)}>Only {selected}</button>
                    </div>
                  )}
                </div>
                {map(focus, true)}
                <MapKey bands={focus !== epic} />
              </section>
            ) : list}
          </div>
          {selected && panelOpen && (
            <BacklogIssuePanel
              issueId={selected}
              title={titleOf(selected)}
              status={statusOf(selected)}
              row={inLane.has(selected.toUpperCase()) ? null : rowById.get(selected) ?? null}
              index={index}
              why={whyNotRunning({
                issueId: selected,
                index,
                group: inLane.has(selected.toUpperCase()) ? null : rowById.get(selected)?.group ?? null,
                words: wordsOf(selected),
                bookName: backlog.activeBookName,
                slots,
                position: backlog.rows.filter((row) => row.group === 'next').findIndex((row) => row.issueId === selected) + 1 || null,
                wordsFor: backlog.wordsFor,
              })}
              issues={nodes.filter((node) => !node.unranked).map((node) => ({ issueId: node.issueId, title: titleOf(node.issueId) }))}
              zones={data?.zones ?? []}
              projectKey={project}
              books={backlog.books}
              edits={edits}
              map={fullMap && view === 'list' ? null : index.node(selected) && !index.node(selected)!.unranked ? map(selected, false) : null}
              previous={trail.at(-1) ?? null}
              onBack={() => { setSelected(trail.at(-1) ?? selected); setTrail(trail.slice(0, -1)); }}
              onFullMap={() => { setView('list'); setFullMap(true); if (narrow) setPanelOpen(false); }}
              onSelect={(issueId) => open(issueId, 'link')}
              onClose={() => { setPanelOpen(false); setTrail([]); }}
              onOpenIssue={onIssueAction}
            />
          )}
        </div>
        {areasOpen && <CodeAreasDialog zones={data?.zones ?? []} edits={edits} onClose={() => setAreasOpen(false)} />}
      </div>
    </div>
  );
}

export default BacklogSequencerPage;
