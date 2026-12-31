/**
 * PAN-6396, PAN-8032: the corrections of the sequencer for one issue: what must
 * land first, its code areas, and the order book with its lane.
 */
import { useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { IssueNameLink } from '../issue-link/IssueOpener';
import { addWarningText, bookPath, errorMessage, orderBookRequest } from '../orders/orderBookApi';
import type { OrderBookView } from '../orders/types';
import type { BacklogIndex, Dependency } from './page/backlogIndex';
import type { SequenceEdits } from './page/useSequenceEdits';
import { useSequenceChoices } from './useIssueSequence';
import styles from './whyItWaits.module.css';

export function Group({ title, children }: { title?: string; children: ReactNode }) {
  return <div className={title ? styles.group : undefined}>{title && <h4>{title}</h4>}{children}</div>;
}

export function IssueLink({ issueId, index }: { issueId: string; index: BacklogIndex }) {
  return <IssueNameLink issueId={issueId} title={index.node(issueId)?.title} className={styles.link} />;
}

function sourceWords(source: string, confidence: number): string {
  if (source === 'operator') return 'You added it';
  if (source === 'github-ref') return 'Written in the issue';
  if (source === 'plan') return 'From the files in its plan';
  return `The sequencer is ${Math.round(confidence * 100)}% sure`;
}

function Correction({ children, detail, actions }: { children: ReactNode; detail: string; actions: ReactNode }) {
  return (
    <div className={styles.fix}>
      <div className={styles.fixText}><span>{children}</span><small>{detail}</small></div>
      {actions}
    </div>
  );
}

/** The list to choose from. It reads the ranked issues only when it is open. */
function AddDependency({ project, linked, pending, onChoose }: {
  project: string | null; linked: ReadonlySet<string>; pending: boolean; onChoose: (issueId: string) => void;
}) {
  const choices = useSequenceChoices(project);
  if (choices.state === 'failed') {
    return (
      <p className={styles.quiet}>
        The list of issues could not be read. <button type="button" className={styles.button} onClick={choices.refetch}>Try again</button>
      </p>
    );
  }
  return (
    <select
      autoFocus
      className={styles.picker}
      aria-label="Add an issue that must land first"
      value=""
      disabled={pending}
      onChange={(event) => { if (event.target.value) onChoose(event.target.value); }}
    >
      <option value="">{choices.state === 'loading' ? 'Reading the issues…' : 'Add an issue that must land first…'}</option>
      {choices.data?.filter((issue) => !linked.has(issue.issueId)).map((issue) => (
        <option key={issue.issueId} value={issue.issueId}>{issue.issueId} {issue.title}</option>
      ))}
    </select>
  );
}

export function Dependencies({ issueId, index, project, edits }: { issueId: string; index: BacklogIndex; project: string | null; edits: SequenceEdits }) {
  const [adding, setAdding] = useState(false);
  const blockers = index.blockers(issueId);
  const guesses = index.guesses(issueId);
  const linked = new Set([issueId, ...blockers.map((entry) => entry.issueId), ...guesses.map((entry) => entry.issueId)]);
  const link = (id: string) => <span title={index.node(id)?.title}><IssueLink issueId={id} index={index} /> {index.node(id)?.title}</span>;
  const drop = ({ from, to, source }: Dependency) => {
    // An entry the operator added is taken back; the sequencer's own is rejected, so a later pass cannot bring it back.
    const own = source === 'operator';
    void edits.dependency({ from, to, action: own ? 'remove' : 'dismiss' }, `${to} no longer waits for ${from}`, own ? 'add' : undefined);
  };
  const add = async (from: string) => {
    const added = await edits.dependency({ from, to: issueId, action: 'add' }, `${issueId} now waits for ${from}`, index.isDismissed(from, issueId) ? 'dismiss' : 'remove');
    if (added) setAdding(false);
  };
  return (
    <Group title="Must land first">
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
      {guesses.length > 0 && <p className={styles.quiet}>A guess does not hold the issue back until you confirm it.</p>}
      <div className={styles.add}>
        {adding
          ? <AddDependency project={project} linked={linked} pending={edits.pending} onChoose={(from) => { void add(from); }} />
          : <button type="button" className={styles.button} onClick={() => setAdding(true)}>Add something it waits for</button>}
      </div>
    </Group>
  );
}

export function CodeAreas({ issueId, index, zones, edits, title = 'Code areas' }: {
  issueId: string;
  index: BacklogIndex;
  zones: ReadonlyArray<{ id: string; title: string; paths: readonly string[] }>;
  edits: SequenceEdits;
  /** Empty: the caller has the heading. */
  title?: string;
}) {
  const [adding, setAdding] = useState(false);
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
    const name = index.zoneTitle(zone);
    return edits.zone({ issueId, zone, action }, action === 'add' ? `${issueId} is now in ${name}` : `${issueId} is no longer in ${name}`, undo);
  };
  const add = async (zone: string) => {
    if (await write(zone, 'add', isExcluded(zone) ? 'exclude' : 'clear')) setAdding(false);
  };
  return (
    <Group title={title}>
      {mine.map(({ zone, source }) => {
        const holder = holderOf(zone);
        return (
          <Correction
            key={zone}
            detail={`${sourceWords(source, confidenceOf(zone))}${holder ? `, held by ${holder}` : ''}`}
            actions={<button type="button" className={styles.button} disabled={edits.pending} onClick={() => { void (source === 'operator' ? write(zone, 'clear', 'add') : write(zone, 'exclude', 'clear')); }}>Remove</button>}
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
              <button type="button" className={styles.button} disabled={edits.pending} onClick={() => { void write(zone, 'add', 'clear'); }}>Confirm</button>
              <button type="button" className={styles.button} disabled={edits.pending} onClick={() => { void write(zone, 'exclude', 'clear'); }}>Dismiss</button>
            </>
          )}
        >
          <span title={pathsOf(zone)}>Maybe {index.zoneTitle(zone)}</span>
        </Correction>
      ))}
      {taken.size === 0 && <p className={styles.quiet}>None. It can run beside any other issue.</p>}
      {zones.length > taken.size && (
        <div className={styles.add}>
          {adding ? (
            <select autoFocus className={styles.picker} aria-label="Add a code area" value="" disabled={edits.pending} onChange={(event) => { if (event.target.value) void add(event.target.value); }}>
              <option value="">Add a code area…</option>
              {zones.filter((zone) => !taken.has(zone.id)).map((zone) => <option key={zone.id} value={zone.id}>{zone.title}</option>)}
            </select>
          ) : <button type="button" className={styles.button} onClick={() => setAdding(true)}>Add a code area</button>}
        </div>
      )}
    </Group>
  );
}

/** The book of this project that takes a new issue, with the lane chosen here. */
export function OrderBooks({ issueId, project, books }: { issueId: string; project: string | null; books: readonly OrderBookView[] }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const open = books.filter((book) => book.status !== 'complete');
  const holding = open.find((book) => book.items.some((item) => item.issue.toUpperCase() === issueId.toUpperCase()));
  const target = open.find((book) => book.phase === 'active') ?? open.find((book) => book.phase === 'queued') ?? open[0];
  if (!holding && !target) return null;
  const add = async (lane: 'A' | 'B') => {
    setBusy(true);
    try {
      const warning = addWarningText(await orderBookRequest<unknown>(bookPath(target!.id, '/items'), project, { method: 'POST', body: { item: { issue: issueId, lane } } }));
      const said = `${issueId} added to order book ${target!.name}.`;
      if (warning) toast.warning(`${said} ${warning}`, { duration: 10_000 });
      else toast.success(said);
      void queryClient.invalidateQueries({ queryKey: ['order-books'] });
      void queryClient.invalidateQueries({ queryKey: ['backlog-sequence'] });
      void queryClient.invalidateQueries({ queryKey: ['backlog-issue-state', issueId] });
    } catch (cause) {
      toast.error(`${issueId} was not added: ${errorMessage(cause)}`);
    }
    setBusy(false);
  };
  return (
    <Group title="Order book">
      {holding ? <p>In {holding.name}.</p> : (
        <>
          <p>Add it to {target!.name}.</p>
          <div className={styles.buttons}>
            <button type="button" className={styles.button} disabled={busy} title="Runs beside other issues of this lane, up to the book's limit" onClick={() => { void add('A'); }}>Parallel lane</button>
            <button type="button" className={styles.button} disabled={busy} title="Runs one issue at a time" onClick={() => { void add('B'); }}>One at a time</button>
          </div>
        </>
      )}
    </Group>
  );
}
