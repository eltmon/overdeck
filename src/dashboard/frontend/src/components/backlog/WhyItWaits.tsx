/**
 * PAN-8032: the part "Why it waits" in the Overview of an issue: what holds it
 * back, in the sentences of the Backlog page, the objection of the planner, and
 * the corrections of the sequencer. It took over the side panel of the Backlog
 * page. An issue in flight waits for nothing, so it keeps only its code areas,
 * and a note when the work before it was taken back (PAN-8314).
 */
import { useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Waypoints } from 'lucide-react';
import { pauseAfterFailure } from '../../lib/readAgain';
import { useWordsOf } from '../issue-times/useWordsOf';
import type { OrderBookView } from '../orders/types';
import { navigateToBacklogMap } from './backlogMapAddress';
import { listedStateOf } from './list/backlogRows';
import { backlogRowStatus } from './list/rowStatus';
import { fetchOrderBooks } from './list/useProjectBacklog';
import { buildBacklogIndex, type BacklogIndex } from './page/backlogIndex';
import { useSequenceEdits } from './page/useSequenceEdits';
import { takenBackNotes, whyNotRunning } from './page/whyNotRunning';
import type { PickupStage } from './pickupStatus';
import { writePickupLabels, type PickupLabelBody } from './pickupWrites';
import type { SequenceNode, SequenceResponse } from './sequence';
import { mergeUnrankedNodes } from './unrankedNodes';
import { useIssueSequence } from './useIssueSequence';
import { usePickupState } from './usePickupState';
import { useWordFor } from './useWordFor';
import { CodeAreas, Dependencies, Group, IssueLink, OrderBooks } from './WhyItWaitsCorrections';
import styles from './whyItWaits.module.css';

export interface WhyItWaitsProps {
  issueId: string;
  stage: PickupStage;
  /** Open the issue on its tracker, where the planner wrote its objection. */
  onReadObjection: () => void;
}

/** The issue in the answer, and the lookups over it. Null: the backlog does not know the issue. */
function known(data: SequenceResponse | undefined, issueId: string): { own: SequenceNode; index: BacklogIndex; data: SequenceResponse } | null {
  if (!data) return null;
  const nodes = mergeUnrankedNodes(data.nodes, data.unranked ?? []);
  const own = nodes.find((node) => node.issueId.toUpperCase() === issueId.toUpperCase());
  return own ? { own, index: buildBacklogIndex({ ...data, nodes }), data } : null;
}

type Known = NonNullable<ReturnType<typeof known>>;

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section data-testid="why-it-waits">
      <h3 className="mb-[8px] text-[13px] font-semibold text-foreground">{title}</h3>
      <div data-section="PickupGateCard">
        <div data-section="DrawerPickupSection / PickupGateControls">{children}</div>
      </div>
    </section>
  );
}

function NotRead({ children, onRetry }: { children: ReactNode; onRetry: () => void }) {
  return (
    <div role="alert" className={styles.why}>
      <p>{children}</p>
      <div className={styles.buttons}><button type="button" className={styles.button} onClick={onRetry}>Try again</button></div>
    </div>
  );
}

function Objection({ issueId, onRead }: { issueId: string; onRead: () => void }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const write = async (body: PickupLabelBody) => {
    setBusy(true);
    await writePickupLabels(queryClient, issueId, body);
    setBusy(false);
  };
  return (
    <div data-testid="why-it-waits-objection" className="my-[10px] rounded-[var(--radius)] border p-[10px] badge-bg-warning badge-border-warning">
      <p className="text-[12px] leading-[1.45] text-foreground">
        The planner thinks this work should not be done as written. It wrote why on the issue.
      </p>
      <div className={styles.buttons}>
        <button type="button" className={styles.button} onClick={onRead}>Read the objection<ExternalLink aria-hidden size={12} /></button>
        <button type="button" className={styles.button} disabled={busy} onClick={() => { void write({ objection: false }); }}>Dismiss it</button>
        <button type="button" className={styles.button} disabled={busy} onClick={() => { void write({ objection: false, parked: true }); }}>Park the issue</button>
      </div>
    </div>
  );
}

/** "A", "A and B" or "A, B and C", each a way to its issue. */
function IssueLinks({ ids, index }: { ids: readonly string[]; index: BacklogIndex }) {
  return ids.map((id, at) => (
    <span key={id}>{at === 0 ? '' : at === ids.length - 1 ? ' and ' : ', '}<IssueLink issueId={id} index={index} /></span>
  ));
}

/** The full map around the issue, on the Backlog page. Only a ranked issue has a place on it. */
function ShowOnMap({ issueId, project }: { issueId: string; project: string | null }) {
  return (
    <div className={styles.buttons}>
      <button type="button" className={styles.button} onClick={() => navigateToBacklogMap(project, issueId)}><Waypoints aria-hidden size={12} />Show on the map</button>
    </div>
  );
}

function Answer({ own, index, data, books, objection }: Known & { books: readonly OrderBookView[]; objection: ReactNode }) {
  const issueId = own.issueId;
  const project = data.project ?? null;
  const edits = useSequenceEdits(project);
  const wordsOf = useWordsOf();
  const wordFor = useWordFor();
  const epic = index.isEpic(issueId);
  const active = books.find((book) => book.phase === 'active' && book.items.some((item) => item.issue.toUpperCase() === issueId.toUpperCase()));
  const words = wordsOf(issueId, listedStateOf(own.state));
  const { group } = backlogRowStatus({
    facts: { ...own.state!, epic },
    words,
    autoPickupBacklog: data.autoPickupBacklog === true,
    activeBookName: active?.name ?? null,
    wait: own.wait,
    bookHeld: own.bookHeld,
  });
  const why = whyNotRunning({
    issueId, index, group, words, bookName: active?.name ?? null, slots: data.slots ?? null, position: own.line ?? null,
    wordsFor: (id) => wordFor(id, index.node(id)?.state),
  });
  const frees = own.frees ?? [];
  const others = index.dependents(issueId).filter((id) => !frees.includes(id));
  const pulledBy = index.dependents(issueId).flatMap((id) => index.node(id) ?? []).filter((other) => other.rank < own.rank).sort((a, b) => a.rank - b.rank)[0];
  return (
    <>
      <div className={styles.why} data-testid="why-sentences">{why.map((sentence) => <p key={sentence}>{sentence}</p>)}</div>
      {objection}
      {frees.length + others.length > 0 && (
        <p className={styles.quiet} data-testid="why-dependents">
          {frees.length > 0 && <>When it lands, <IssueLinks ids={frees} index={index} /> can start. </>}
          {others.length > 0 && <><IssueLinks ids={others} index={index} /> {frees.length > 0 ? 'also ' : ''}{others.length > 1 ? 'wait' : 'waits'} for it.</>}
        </p>
      )}
      {!own.unranked && <ShowOnMap issueId={issueId} project={project} />}
      {!own.unranked && <Dependencies issueId={issueId} index={index} project={project} edits={edits} />}
      {!own.unranked && !epic && <CodeAreas issueId={issueId} index={index} zones={data.zones ?? []} edits={edits} />}
      {!epic && <OrderBooks issueId={issueId} project={project} books={books} />}
      {!epic && (
        <Group title="Its place">
          <p className={styles.why}>
            {own.unranked
              ? 'Not ranked yet. The next pass ranks it.'
              : <>Number {own.place ?? '–'} in pickup order. {own.why}{pulledBy && <> It moved up because <IssueLink issueId={pulledBy.issueId} index={index} /> waits for it.</>}</>}
          </p>
        </Group>
      )}
    </>
  );
}

function AreasInFlight({ own, index, data }: Known) {
  const project = data.project ?? null;
  const edits = useSequenceEdits(project);
  const notes = takenBackNotes(own);
  return (
    <>
      {notes.length > 0 && <div className={styles.why}>{notes.map((note) => <p key={note}>{note}</p>)}</div>}
      <CodeAreas issueId={own.issueId} index={index} zones={data.zones ?? []} edits={edits} title={notes.length > 0 ? undefined : ''} />
      <ShowOnMap issueId={own.issueId} project={project} />
    </>
  );
}

export function WhyItWaits({ issueId, stage, onReadObjection }: WhyItWaitsProps) {
  const open = stage === 'open';
  const sequence = useIssueSequence(issueId, stage !== 'finished');
  const pickup = usePickupState(issueId, open);
  const project = sequence.data?.project ?? null;
  // Without the books, an issue of the active one would read "nobody has released it".
  const books = useQuery<OrderBookView[]>({
    queryKey: project ? ['order-books', project] : ['order-books'],
    queryFn: () => fetchOrderBooks(project),
    staleTime: 15_000,
    enabled: open && sequence.data !== undefined,
    ...pauseAfterFailure(false),
  });
  if (stage === 'finished') return null;
  const retry = () => {
    if (sequence.state === 'failed') sequence.refetch();
    else void books.refetch();
  };
  const answer = known(sequence.data, issueId);

  if (!open) {
    if (sequence.state === 'failed') return <Part title="Code areas"><NotRead onRetry={retry}>Overdeck could not read the code areas of {issueId}.</NotRead></Part>;
    if (!answer || answer.own.unranked || answer.index.isEpic(answer.own.issueId)) return null;
    return <Part title={answer.own.takenBack?.length ? 'What came before it' : 'Code areas'}><AreasInFlight {...answer} /></Part>;
  }

  const objection = pickup.facts.objection ? <Objection issueId={issueId} onRead={onReadObjection} /> : null;
  if (sequence.state === 'failed' || (sequence.data && !books.data && books.errorUpdateCount > 0)) {
    return <Part title="Why it waits"><NotRead onRetry={retry}>Overdeck could not read why {issueId} waits.</NotRead>{objection}</Part>;
  }
  if (sequence.state === 'loading' || !books.data) {
    return <Part title="Why it waits"><p className={styles.quiet}>Reading why it waits…</p>{objection}</Part>;
  }
  if (!answer) return objection && <Part title="Why it waits">{objection}</Part>;
  return <Part title="Why it waits"><Answer {...answer} books={books.data} objection={objection} /></Part>;
}
