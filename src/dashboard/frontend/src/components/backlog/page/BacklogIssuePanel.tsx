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
import { addWarningText, bookPath, errorMessage, orderBookRequest } from '../../orders/orderBookApi';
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
import type { BacklogIndex, Dependency } from './backlogIndex';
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
  /** Every issue of the sequence, for the "must land first" picker. */
  issues: ReadonlyArray<{ issueId: string; title: string }>;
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

const percent = (confidence: number) => `${Math.round(confidence * 100)}%`;

function sourceWords(source: string, confidence: number): string {
  if (source === 'operator') return 'You added it';
  if (source === 'github-ref') return 'Written in the issue';
  if (source === 'plan') return 'From the files in its plan';
  return `The sequencer is ${percent(confidence)} sure`;
}

function Correction({ children, detail, actions }: { children: ReactNode; detail: string; actions: ReactNode }) {
  return (
    <div className={styles.fix}>
      <div className={styles.fixText}><span>{children}</span><small>{detail}</small></div>
      {actions}
    </div>
  );
}

function Dependencies({ issueId, index, issues, edits, onSelect }: Pick<BacklogIssuePanelProps, 'issueId' | 'index' | 'issues' | 'edits' | 'onSelect'>) {
  const blockers = index.blockers(issueId);
  const guesses = index.guesses(issueId);
  const linked = new Set([issueId, ...blockers.map((entry) => entry.issueId), ...guesses.map((entry) => entry.issueId)]);
  const titleOf = (id: string) => index.node(id)?.title ?? '';
  const link = (id: string) => <span title={titleOf(id)}><button type="button" className={styles.link} onClick={() => onSelect(id)}>{id}</button> {titleOf(id)}</span>;
  const drop = ({ from, to, source }: Dependency) => {
    // An entry the operator added is taken back; the sequencer's own is rejected, so a later pass cannot bring it back.
    const own = source === 'operator';
    void edits.dependency({ from, to, action: own ? 'remove' : 'dismiss' }, `${to} no longer waits for ${from}`, own ? 'add' : undefined);
  };
  return (
    <section className={styles.section}>
      <h3>Must land first</h3>
      {blockers.map((entry) => (
        <Correction
          key={entry.issueId}
          detail={entry.viaEpic ? `All of ${entry.viaEpic} waits for it` : sourceWords(entry.source, entry.confidence)}
          actions={<button type="button" className={styles.button} disabled={edits.pending} onClick={() => drop(entry)}>Not needed</button>}
        >
          {link(entry.issueId)}
        </Correction>
      ))}
      {guesses.map((entry) => (
        <Correction
          key={entry.issueId}
          detail={sourceWords('ai-inferred', entry.confidence)}
          actions={(
            <>
              <button type="button" className={styles.button} data-testid="confirm-guess" disabled={edits.pending} onClick={() => { void edits.dependency({ from: entry.from, to: entry.to, action: 'add' }, `${entry.to} now waits for ${entry.from}`); }}>Confirm</button>
              <button type="button" className={styles.button} disabled={edits.pending} onClick={() => { void edits.dependency({ from: entry.from, to: entry.to, action: 'dismiss' }, `${entry.to} does not wait for ${entry.from}`); }}>Dismiss</button>
            </>
          )}
        >
          {link(entry.issueId)}
        </Correction>
      ))}
      {blockers.length + guesses.length === 0 && <p className={styles.quiet}>No other issue.</p>}
      {guesses.length > 0 && <p className={styles.sub}>A guess does not hold the issue back until you confirm it.</p>}
      <select
        className={styles.picker}
        aria-label="Add an issue that must land first"
        value=""
        disabled={edits.pending}
        onChange={(event) => {
          const from = event.target.value;
          if (from) void edits.dependency({ from, to: issueId, action: 'add' }, `${issueId} now waits for ${from}`, index.isDismissed(from, issueId) ? 'dismiss' : 'remove');
        }}
      >
        <option value="">Add an issue that must land first…</option>
        {issues.filter((issue) => !linked.has(issue.issueId)).map((issue) => (
          <option key={issue.issueId} value={issue.issueId}>{issue.issueId} {issue.title}</option>
        ))}
      </select>
    </section>
  );
}

function CodeAreas({ issueId, index, zones, edits }: Pick<BacklogIssuePanelProps, 'issueId' | 'index' | 'zones' | 'edits'>) {
  const node = index.node(issueId);
  const mine = node?.effectiveZones ?? [];
  const guesses = node?.suggestedZones ?? [];
  const taken = new Set([...mine, ...guesses].map((entry) => entry.zone));
  const pathsOf = (zone: string) => zones.find((entry) => entry.id === zone)?.paths.join(', ');
  /** The operator took the issue out of this area before. */
  const isExcluded = (zone: string) => node?.zones?.some((entry) => entry.zone === zone && entry.source === 'operator' && entry.excluded) === true;
  const holderOf = (zone: string) => node?.heldZones?.find((entry) => entry.zone === zone)?.holder;
  const confidenceOf = (zone: string) => node?.zones?.find((entry) => entry.zone === zone && entry.source === 'ai-inferred')?.confidence ?? 1;
  const write = (zone: string, action: 'add' | 'exclude' | 'clear', undo?: 'add' | 'exclude' | 'clear') => {
    const title = index.zoneTitle(zone);
    void edits.zone({ issueId, zone, action }, action === 'add' ? `${issueId} is now in ${title}` : `${issueId} is no longer in ${title}`, undo);
  };
  return (
    <section className={styles.section}>
      <h3>Code areas</h3>
      {mine.map(({ zone, source }) => {
        const holder = holderOf(zone);
        return (
          <Correction
            key={zone}
            detail={`${sourceWords(source, confidenceOf(zone))}${holder ? `, held by ${holder}` : ''}`}
            actions={<button type="button" className={styles.button} disabled={edits.pending} onClick={() => (source === 'operator' ? write(zone, 'clear', 'add') : write(zone, 'exclude', 'clear'))}>Remove</button>}
          >
            <span title={pathsOf(zone)}>{index.zoneTitle(zone)}</span>
          </Correction>
        );
      })}
      {guesses.map(({ zone, confidence }) => (
        <Correction
          key={zone}
          detail={sourceWords('ai-inferred', confidence)}
          actions={(
            <>
              <button type="button" className={styles.button} disabled={edits.pending} onClick={() => write(zone, 'add', 'clear')}>Confirm</button>
              <button type="button" className={styles.button} disabled={edits.pending} onClick={() => write(zone, 'exclude', 'clear')}>Dismiss</button>
            </>
          )}
        >
          <span title={pathsOf(zone)}>Maybe {index.zoneTitle(zone)}</span>
        </Correction>
      ))}
      {taken.size === 0 && <p className={styles.quiet}>None. It can run beside any other issue.</p>}
      {zones.length > taken.size && (
        <select className={styles.picker} aria-label="Add a code area" value="" disabled={edits.pending} onChange={(event) => { const zone = event.target.value; if (zone) write(zone, 'add', isExcluded(zone) ? 'exclude' : 'clear'); }}>
          <option value="">Add a code area…</option>
          {zones.filter((zone) => !taken.has(zone.id)).map((zone) => <option key={zone.id} value={zone.id}>{zone.title}</option>)}
        </select>
      )}
    </section>
  );
}

/** The book of this project that takes a new issue, with the lane chosen here. */
function OrderBooks({ issueId, projectKey, books }: Pick<BacklogIssuePanelProps, 'issueId' | 'projectKey' | 'books'>) {
  const queryClient = useQueryClient();
  const open = books.filter((book) => book.status !== 'complete');
  const holding = open.find((book) => book.items.some((item) => item.issue.toUpperCase() === issueId.toUpperCase()));
  const target = open.find((book) => book.phase === 'active') ?? open.find((book) => book.phase === 'queued') ?? open[0];
  if (!holding && !target) return null;
  const add = async (lane: 'A' | 'B') => {
    try {
      const warning = addWarningText(await orderBookRequest<unknown>(bookPath(target!.id, '/items'), projectKey, { method: 'POST', body: { item: { issue: issueId, lane } } }));
      const said = `${issueId} added to order book ${target!.name}.`;
      if (warning) toast.warning(`${said} ${warning}`, { duration: 10_000 });
      else toast.success(said);
      void queryClient.invalidateQueries({ queryKey: ['order-books'] });
      void queryClient.invalidateQueries({ queryKey: ['backlog-sequence'] });
    } catch (cause) {
      toast.error(`${issueId} was not added: ${errorMessage(cause)}`);
    }
  };
  return (
    <section className={styles.section}>
      <h3>Order book</h3>
      {holding ? <p>In {holding.name}.</p> : (
        <>
          <p>Add it to {target!.name}.</p>
          <div className={styles.buttons}>
            <button type="button" className={styles.button} title="Runs beside other issues of this lane, up to the book's limit" onClick={() => { void add('A'); }}>Parallel lane</button>
            <button type="button" className={styles.button} title="Runs one issue at a time" onClick={() => { void add('B'); }}>One at a time</button>
          </div>
        </>
      )}
    </section>
  );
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
      {ranked && row && <Dependencies {...props} />}
      {ranked && !epic && <CodeAreas {...props} />}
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
      {row && !epic && <OrderBooks {...props} />}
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
