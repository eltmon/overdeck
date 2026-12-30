/**
 * PAN-6396: the Backlog page's side panel. Why this issue is not running, what
 * to do about it, the map around it, and the corrections of the sequencer:
 * dependencies and code areas.
 */
import type { ReactNode } from 'react';
import { toast } from 'sonner';
import { ArrowLeft, Maximize2, X } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport';
import { useConfirm } from '../../DialogProvider';
import type { OrderBookView } from '../../orders/types';
import { openStartIssueDialog } from '../../Stage/HomePane/startIssueDialogStore';
import { PLAN_AND_START } from '../../../lib/issueStateWords';
import { openIssuePlanDialog } from '../../../lib/planDialogStore';
import { BacklogIssueActions } from '../BacklogIssueActions';
import { PickupGateControls } from '../PickupGateControls';
import { writePickupLabels } from '../list/BacklogPickupMenuItems';
import type { BacklogRow } from '../list/backlogRows';
import type { RowStatus } from '../list/rowStatus';
import { RowStatusRest } from '../list/RowStatusRest';
import { CodeAreas, Dependencies, OrderBooks } from '../WhyItWaitsCorrections';
import type { BacklogIndex } from './backlogIndex';
import type { SequenceEdits } from './useSequenceEdits';
import { joinIssues } from './whyNotRunning';
import styles from './backlogPage.module.css';

export type OpenIssue = (issueId: string, mode: 'browser' | 'modal' | 'panel') => void;

export interface BacklogIssuePanelProps {
  issueId: string;
  title: string;
  status: RowStatus;
  /** Null for an issue in flight. */
  row: BacklogRow | null;
  index: BacklogIndex;
  why: readonly string[];
  zones: ReadonlyArray<{ id: string; title: string; paths: readonly string[] }>;
  projectKey: string | null;
  /** The project's order books. */
  books: readonly OrderBookView[];
  edits: SequenceEdits;
  /** The map around the issue; absent while the full map is open. */
  map: ReactNode;
  previous: string | null;
  onBack: () => void;
  onFullMap: () => void;
  onSelect: (issueId: string) => void;
  onClose: () => void;
  onOpenIssue?: OpenIssue;
}

function Buttons({ issueId, index, row, projectKey, onOpenIssue }: Pick<BacklogIssuePanelProps, 'issueId' | 'index' | 'row' | 'projectKey' | 'onOpenIssue'>) {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const closeStale = async () => {
    const sure = await confirm({ title: `Close ${issueId}?`, message: 'The sequencer thinks this issue is out of date. Closing it closes the issue in the tracker.', confirmLabel: 'Close the issue', variant: 'destructive' });
    if (!sure) return;
    const res = await fetch(`/api/issues/${encodeURIComponent(issueId)}/close`, { method: 'POST', headers: await dashboardMutationJsonHeaders(), body: '{}' }).catch(() => null);
    if (res?.ok) toast.success(`${issueId} closed`);
    else toast.error(res ? `${issueId} was not closed: HTTP ${res.status}` : 'The server did not answer. Check the issue before you try again.');
    void queryClient.invalidateQueries({ queryKey: ['backlog-sequence'] });
  };
  const facts = row?.facts;
  const write = (body: Parameters<typeof writePickupLabels>[2]) => { void writePickupLabels(queryClient, issueId, body); };
  const strong = `${styles.button} ${styles.strong}`;
  return (
    <div className={styles.buttons}>
      {row?.group === 'notReleased' && <button type="button" className={strong} onClick={() => write({ ready: true, released: true })}>Release, start in its turn</button>}
      {row && ['next', 'waiting', 'notReleased'].includes(row.group) && (
        <button type="button" className={styles.button} onClick={() => openStartIssueDialog({ projectKey: projectKey ?? undefined, query: issueId })}>Start now…</button>
      )}
      {row && (row.group === 'needsPlan' || (row.group === 'queued' && !facts?.planned)) && <button type="button" className={strong} onClick={() => openIssuePlanDialog(issueId)}>{PLAN_AND_START}</button>}
      {row && index.node(issueId)?.condition === 'stale' && <button type="button" className={styles.button} onClick={() => { void closeStale(); }}>Close issue…</button>}
      {facts?.parked && !facts.vetoed && <button type="button" className={strong} onClick={() => write({ parked: false })}>Unpark</button>}
      {onOpenIssue && (
        <button type="button" className={facts?.objection ? strong : styles.button} onClick={() => onOpenIssue(issueId, 'modal')}>{facts?.objection ? 'Decide' : 'Open issue'}</button>
      )}
    </div>
  );
}

export function BacklogIssuePanel(props: BacklogIssuePanelProps) {
  const { issueId, title, status, row, index, why, map, previous, onBack, onFullMap, onSelect, onClose, onOpenIssue } = props;
  const node = index.node(issueId);
  const ranked = node !== undefined && !node.unranked;
  const epic = index.isEpic(issueId);
  const parent = index.epicOf(issueId);
  const frees = node?.frees ?? [];
  const pulledBy = ranked && row
    ? index.dependents(issueId).flatMap((id) => index.node(id) ?? []).filter((other) => other.rank < node.rank).sort((a, b) => a.rank - b.rank)[0]
    : undefined;
  return (
    <aside className={styles.panel} aria-label={`${issueId} details`} data-testid="backlog-issue-panel">
      <div className={styles.panelHead}>
        {previous && (
          <button type="button" className={styles.icon} aria-label={`Back to ${previous}`} title={`Back to ${previous}`} onClick={onBack}><ArrowLeft aria-hidden size={14} /></button>
        )}
        <span className={styles.boxId}>{issueId}</span>
        <span className={styles.boxStatus} data-tone={status.tone} title={`${status.headline}${status.rest}`}>
          <span aria-hidden className={styles.boxDot} />
          <span><b>{status.headline}</b><RowStatusRest status={status} /></span>
        </span>
        <button type="button" className={styles.icon} aria-label="Close" onClick={onClose}><X aria-hidden size={14} /></button>
      </div>
      <h2>{title}</h2>
      {parent && <p className={styles.sub}>Part of <button type="button" className={styles.link} onClick={() => onSelect(parent)}>{parent} {index.node(parent)?.title ?? ''}</button></p>}
      <div className={styles.why} data-testid="backlog-why">
        {why.map((sentence) => <p key={sentence}>{sentence}</p>)}
        {frees.length > 0 && <p className={styles.sub}>When it lands, {joinIssues(frees)} can start.</p>}
      </div>
      <Buttons {...props} />

      {map && (
        <section className={styles.section}>
          <h3>{epic ? 'Its order' : 'Around it'}<button type="button" className={styles.button} onClick={onFullMap}><Maximize2 aria-hidden size={12} />Full map</button></h3>
          {map}
        </section>
      )}
      {ranked && row && <Dependencies {...props} project={props.projectKey} />}
      {ranked && !epic && <CodeAreas issueId={issueId} index={index} zones={props.zones} edits={props.edits} />}
      {row && !epic && (
        <section className={styles.section}>
          <h3>Its place</h3>
          <p>
            {ranked
              ? `Number ${row.rank ?? '–'} in pickup order. ${node.why}${pulledBy ? ` It moved up because ${pulledBy.issueId} waits for it.` : ''}`
              : 'Not ranked yet. The next pass ranks it.'}
          </p>
        </section>
      )}
      {row && !epic && <OrderBooks {...props} project={props.projectKey} />}
      <details className={styles.more}>
        <summary>All actions and pickup settings</summary>
        {onOpenIssue && (
          <div className={styles.buttons}>
            <button type="button" className={styles.button} onClick={() => onOpenIssue(issueId, 'panel')}>Open in its project</button>
            <button type="button" className={styles.button} onClick={() => onOpenIssue(issueId, 'browser')}>Open in the tracker</button>
          </div>
        )}
        <PickupGateControls issueId={issueId} host="backlog" onOpenIssueBrowser={onOpenIssue ? (id) => onOpenIssue(id, 'browser') : undefined} />
        <BacklogIssueActions key={issueId} issueId={issueId} />
      </details>
    </aside>
  );
}
