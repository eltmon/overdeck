/**
 * The order-book list (PAN-5597 WI-5): the left column of the Order books
 * page, grouped by the server-derived phase — Active, Queued, Drafts,
 * Finished, and a collapsed Archived group. The page owns whether the new-book form is open,
 * so its empty state can open the same form.
 *
 * In All projects (PAN-7687) each row names its project, and a new book asks for one.
 */
import { useState } from 'react';
import { X } from 'lucide-react';

import type { BookWork } from '../../../../../lib/orders/book-work.js';
import { IN_FLIGHT_STATES } from '../../lib/pipeline-state';
import { useDashboardStore } from '../../lib/store';
import { finishedRule, groupRows, isFinishedBook, projectNameOf, rowKey } from './bookRows';
import { bookWorkOf } from './itemStatus';
import { errorMessage } from './orderBookApi';
import { OrderBookProjectPicker } from './OrderBookProjectPicker';
import type { BookListRow } from './types';

interface BookListProps {
  books: BookListRow[];
  /** The `bookKey` of the open book. */
  selectedKey: string | null;
  onSelect: (row: BookListRow) => void;
  /** `project` is set in All projects only, where the form asks for it. */
  onCreate: (name: string, project?: string) => Promise<void>;
  creating: boolean;
  onCreatingChange: (creating: boolean) => void;
  allProjects?: boolean;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/** The words a draft carries when a person can queue it now (PAN-7687). */
const READY_TO_QUEUE = 'ready to queue';

export function bookMetaLine(book: BookListRow, work: BookWork): string {
  const { total, remaining } = work;
  const landed = `${work.landed} of ${total} landed`;
  const finished = `Finished · ${work.landed === total ? `all ${total} landed` : landed}`;
  if (isFinishedBook(book, work)) return finished;
  if (book.phase === 'draft') {
    const fix = book.validation?.blocks.length ?? 0;
    const left = remaining === total ? plural(total, 'issue') : remaining === 0 ? landed : `${remaining} of ${total} still to do`;
    // Without a validation nobody has checked the draft, so the line claims nothing.
    const ready = remaining > 0 && book.validation !== undefined && fix === 0;
    return `Draft${ready ? ` · ${READY_TO_QUEUE}` : ''} · ${left}${fix > 0 ? ` · ${fix} to fix` : ''}`;
  }
  // The list of all projects does not count what landed in an archived book.
  if (book.phase === 'archived') return book.progress ? landed : plural(total, 'issue');
  if (book.finished) return finished;
  if (book.phase === 'queued') return `Queued · ${plural(book.items.length, 'issue')}`;
  return `${landed}${book.settings?.posture === 'drain' ? ' · paused' : ''}`;
}

/** The meta line, with the tag on the words that ask a person to act. */
function MetaLine({ text }: { text: string }) {
  const [before, after] = text.split(READY_TO_QUEUE);
  if (after === undefined) return <>{text}</>;
  return <>{before}<span className="rounded-md border px-1 badge-bg-warning badge-border-warning text-warning-foreground">{READY_TO_QUEUE}</span>{after}</>;
}

function ProgressBar({ work, inProgress }: { work: BookWork; inProgress: number }) {
  const { total, landed } = work;
  const landedPct = total > 0 ? (landed / total) * 100 : 0;
  const progressPct = total > 0 ? (inProgress / total) * 100 : 0;
  return (
    <span className="mt-1.5 flex h-1 w-full overflow-hidden rounded-sm bg-muted" aria-hidden="true">
      <span className="h-full bg-success" style={{ width: `${landedPct}%` }} />
      <span className="h-full bg-info" style={{ width: `${progressPct}%` }} />
    </span>
  );
}

export function BookList({ books, selectedKey, onSelect, onCreate, creating, onCreatingChange, allProjects = false }: BookListProps) {
  const derivedById = useDashboardStore((s) => s.derivedIssueStateByIssueId);
  // Collapsed by default, but open when the page lands on an archived book (a ?book= link).
  const [archivedOpen, setArchivedOpen] = useState(() => books.some((book) => rowKey(book) === selectedKey && book.phase === 'archived'));
  const [name, setName] = useState('');
  const [newBookProject, setNewBookProject] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const inFlight = new Set(
    Object.values(derivedById)
      .filter((entry) => IN_FLIGHT_STATES.has(entry.state))
      .map((entry) => entry.issueId.toUpperCase()),
  );
  const inProgressOf = (book: BookListRow) => book.items.filter((item) => inFlight.has(item.issue.toUpperCase())).length;

  const { active, queued, drafts, finished, archived } = groupRows(books, allProjects, finishedRule(derivedById));
  const canCreate = name.trim() !== '' && !submitting && (!allProjects || newBookProject !== null);

  const submit = async () => {
    if (!canCreate) return;
    setSubmitting(true);
    setError(null);
    try {
      await onCreate(name.trim(), allProjects ? newBookProject ?? undefined : undefined);
      setName('');
      setNewBookProject(null);
      onCreatingChange(false);
    } catch (cause) {
      setError(errorMessage(cause));
    }
    setSubmitting(false);
  };

  const row = (book: BookListRow) => {
    const selected = rowKey(book) === selectedKey;
    const work = bookWorkOf(book, derivedById);
    const showBar = book.phase === 'active' || (book.finished && book.phase !== 'archived');
    return (
      <button
        key={rowKey(book)}
        type="button"
        onClick={() => onSelect(book)}
        aria-current={selected ? 'true' : undefined}
        data-book={book.id}
        data-project={book.project}
        className={`block w-full rounded-md border px-2.5 py-2 text-left ${selected ? 'border-border bg-card' : 'border-transparent hover:bg-accent'}`}
      >
        <span className="flex items-baseline gap-2">
          <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">{book.name}</span>
          {book.phase === 'queued' && book.queuePosition !== null && (
            <span className="shrink-0 font-mono text-[11px] text-faint-foreground">#{book.queuePosition}</span>
          )}
        </span>
        {allProjects && <span className="mt-0.5 block truncate text-[11px] text-body-foreground" title={projectNameOf(book)}>{projectNameOf(book)}</span>}
        <span className="mt-0.5 block text-[11px] text-muted-foreground"><MetaLine text={bookMetaLine(book, work)} /></span>
        {showBar && <ProgressBar work={work} inProgress={inProgressOf(book)} />}
      </button>
    );
  };

  const eyebrow = 'eyebrow mt-4 mb-1.5 px-1';
  return (
    <nav aria-label="Order books" className="flex flex-col" data-section="OrderBookList">
      {creating ? (
        <div className="grid gap-2 rounded-md border border-border bg-card p-2">
          <label className="sr-only" htmlFor="new-order-book-name">Book name</label>
          <div className="flex items-center gap-1.5">
            <input
              id="new-order-book-name"
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void submit();
                if (event.key === 'Escape') onCreatingChange(false);
              }}
              placeholder="Book name"
              className="min-w-0 flex-1 rounded-md border border-input bg-background px-2 py-1.5 text-xs text-foreground outline-none focus:border-primary"
            />
            <button type="button" aria-label="Cancel new book" onClick={() => onCreatingChange(false)} className="text-muted-foreground hover:text-foreground">
              <X className="h-4 w-4" />
            </button>
          </div>
          {allProjects && (
            <OrderBookProjectPicker label="Project of the new book" placeholder="Choose a project" value={newBookProject} onChange={setNewBookProject} />
          )}
          <button
            type="button"
            onClick={() => void submit()}
            disabled={!canCreate}
            className="rounded-md border border-primary bg-primary px-2 py-1.5 text-xs text-primary-foreground disabled:opacity-40"
          >
            {submitting ? 'Creating…' : 'Create book'}
          </button>
          {error && <span role="alert" className="text-xs text-destructive">{error}</span>}
        </div>
      ) : (
        <button
          type="button"
          onClick={() => onCreatingChange(true)}
          className="rounded-md border border-dashed border-border px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-accent"
        >
          + New book
        </button>
      )}

      <h3 className={eyebrow}>Active</h3>
      {active.length > 0
        ? active.map(row)
        : <p className="px-1 text-[11px] text-muted-foreground">
            {allProjects ? 'No book is active in any project.' : finished.some((book) => book.phase === 'queued')
              ? 'Every queued book has finished, so the Flywheel follows the backlog.'
              : 'No book is queued, so the Flywheel follows the backlog.'}
          </p>}

      {queued.length > 0 && <><h3 className={eyebrow}>Queued</h3>{queued.map(row)}</>}
      {drafts.length > 0 && <><h3 className={eyebrow}>Drafts</h3>{drafts.map(row)}</>}
      {finished.length > 0 && <><h3 className={eyebrow}>Finished</h3>{finished.map(row)}</>}
      {archived.length > 0 && (
        <>
          <h3 className={eyebrow}>
            <button type="button" aria-expanded={archivedOpen} onClick={() => setArchivedOpen((open) => !open)} className="uppercase tracking-[inherit] hover:text-foreground">
              {archivedOpen ? '▾' : '▸'} Archived ({archived.length})
            </button>
          </h3>
          {archivedOpen && archived.map(row)}
        </>
      )}
    </nav>
  );
}
