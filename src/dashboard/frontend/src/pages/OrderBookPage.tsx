/**
 * The Order books page (PAN-5597), the third part of Backlog (PAN-8038): it
 * stands at `/backlog/orders` under the head the parts share. One column lists the books grouped by the
 * server-derived phase; the detail shows the selected book's header, the
 * notices that apply, one issue list and More settings; an Add issues panel
 * opens with a click, for one book only (PAN-7687). The page never re-derives
 * a book's phase: the server computes it with the same rule dispatch uses.
 *
 * `useOrderBooks` holds what is open and reads it. Every request carries the
 * explicit project scope (`?project=`), and the books query is keyed by it, so
 * a late response for one project can never land under another. In All projects
 * that scope is the project of the open book.
 */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Loader2 } from 'lucide-react';

import { BacklogHead } from '../components/backlog/page/BacklogHead';
import styles from '../components/backlog/page/backlogPage.module.css';
import { ALL_PROJECTS_KEY } from '../components/CommandDeck/projectsData';
import { AddIssuesPanel } from '../components/orders/AddIssuesPanel';
import { BookHeader } from '../components/orders/BookHeader';
import { BookIssueList } from '../components/orders/BookIssueList';
import { usePrereqReasoner } from '../components/orders/usePrereqReasons';
import { BookList } from '../components/orders/BookList';
import { bookKey, finishedRule } from '../components/orders/bookRows';
import { bookWorkOf, itemStatus, orderBookContext } from '../components/orders/itemStatus';
import { ChooseHomes } from '../components/orders/ChooseHomes';
import { MoreSettings } from '../components/orders/MoreSettings';
import { bookPath, errorMessage, orderBookRequest } from '../components/orders/orderBookApi';
import { OrderBookProjectPicker } from '../components/orders/OrderBookProjectPicker';
import type { BookListRow, OrderBookFindingView, OrderBookView } from '../components/orders/types';
import { useOrderBooks } from '../components/orders/useOrderBooks';
import { SettingsPathText } from '../components/settings-path/SettingsPathText';
import { FLYWHEEL_STATUS_QUERY_KEY, useFlywheelRunning } from '../lib/flywheelApi';
import { openSettingsSection } from '../lib/settingsSection';
import { IssueOpener } from '../components/issue-link/IssueOpener';
import { useWordsOf } from '../components/issue-times/useWordsOf';
import { useDashboardStore } from '../lib/store';

const REMOVABLE_FINDINGS = new Set(['issue-not-open', 'issue-abandoned', 'duplicate-membership']);

function formatShortDate(iso: string | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

const LIST_ID = 'order-book-list';

/** "4 books, 2 drafts": every book that is not archived, and how many of them wait to be queued. */
function liveBooksLine(books: BookListRow[], isFinished: (book: BookListRow) => boolean): string {
  const live = books.filter((book) => book.phase !== 'archived');
  const drafts = live.filter((book) => book.phase === 'draft' && !isFinished(book)).length;
  return `${plural(live.length, 'book', 'books')}${drafts > 0 ? `, ${plural(drafts, 'draft', 'drafts')}` : ''}`;
}

/** The panel is last on a stacked page, so opening it would change nothing on the screen. Runs once, when it mounts. */
function scrollIntoPlace(panel: HTMLDivElement | null) {
  panel?.scrollIntoView({ block: 'nearest' });
}

export function OrderBookPage() {
  const queryClient = useQueryClient();
  const flywheelRunning = useFlywheelRunning();
  const derivedById = useDashboardStore((s) => s.derivedIssueStateByIssueId);
  const orders = useOrderBooks();
  const { all, books, project, selected, applyBook } = orders;
  const selectedKey = selected ? bookKey(project, selected.id) : null;
  const [creating, setCreating] = useState(false);
  const [actionError, setActionError] = useState<{ book: string; message: string } | null>(null);
  /** The book Add issues is open for. Choosing a book closes it, so it never hides the list by itself. */
  const [addOpenFor, setAddOpenFor] = useState<string | null>(null);
  const [listUnfolded, setListUnfolded] = useState(false);
  const prereqReasoner = usePrereqReasoner(orders.readProject, orders.opens);
  const activeBook = books.find((book) => book.phase === 'active') ?? null;

  const openPanelFor = (key: string | null) => {
    setAddOpenFor(key);
    setListUnfolded(false);
  };

  const leaveBook = () => {
    setAddOpenFor(null);
    setActionError(null);
  };

  const onBookChange = (updated: OrderBookView) => {
    setActionError(null);
    const key = bookKey(updated.project ?? project, updated.id);
    if (updated.phase === 'archived') setAddOpenFor((current) => (current === key ? null : current));
    applyBook(updated);
  };

  // The error belongs to the book it happened in, also when another one is open by then.
  const onError = (message: string) => {
    if (selectedKey) setActionError({ book: selectedKey, message });
  };

  const createBook = async (name: string, chosenProject?: string) => {
    const target = chosenProject ?? project;
    const answer = await orderBookRequest('/api/orders', target, { method: 'POST', body: { name } });
    const created = { ...answer, project: answer.project ?? target };
    leaveBook();
    applyBook(created);
    orders.selectBook(created);
    // Adding issues is the only thing to do in a new book.
    openPanelFor(bookKey(created.project, created.id));
  };

  const mutateSelected = async (suffix: string, method: 'PATCH' | 'DELETE', body?: unknown) => {
    if (!selected) return;
    try {
      onBookChange(await orderBookRequest(bookPath(selected.id, suffix), project, { method, body }));
    } catch (cause) {
      onError(errorMessage(cause));
    }
  };

  const editorProps = selected ? { book: selected, project, onBookChange, onError } : null;
  const addOpen = selected !== null && selected.phase !== 'archived' && addOpenFor === selectedKey;

  return (
    <main className="flex h-full w-full flex-col overflow-hidden bg-background @container/orders" aria-label="Order books page">
      {/* `.page` is the container the narrow rules of the head ask. */}
      <div className={styles.page}>
        <BacklogHead part="orders" project={project ?? null}>
          <div className="flex min-w-0 items-center gap-1.5 text-[12px] text-muted-foreground">
            Project
            <OrderBookProjectPicker
              label="Order book project"
              placeholder={orders.loading ? 'Loading…' : 'Choose a project'}
              allowAll
              value={all ? ALL_PROJECTS_KEY : project ?? null}
              onChange={(key) => {
                leaveBook();
                orders.selectProject(key === ALL_PROJECTS_KEY ? null : key);
              }}
              className="max-w-[12rem]"
            />
          </div>
          <span className={styles.meta}>A book is a list of issues the Flywheel works through, in the order you set.</span>
        </BacklogHead>

        <div className="min-h-0 flex-1 overflow-auto">
          {/* Layout, by the page's own width (PAN-7060): stacked under 900 px. From 900 px the book
              list sits left of the book. An open Add issues panel folds the list to one line and
              goes below it, until 1280 px give it a third column (PAN-7687). The last row takes the
              free height, or a long book would stretch the first one. */}
          <div className={`grid min-w-0 grid-cols-[minmax(0,1fr)] gap-5 p-4 @[600px]/orders:p-5 ${addOpen
            ? '@[900px]/orders:grid-cols-[300px_minmax(0,1fr)] @[900px]/orders:grid-rows-[auto_1fr] @[1280px]/orders:grid-cols-[250px_minmax(0,1fr)_340px]'
            : '@[900px]/orders:grid-cols-[250px_minmax(0,1fr)]'}`}
          >
            <div className="min-w-0 @[900px]/orders:col-start-1 @[900px]/orders:row-start-1 @[1280px]/orders:row-span-2">
              {addOpen && (
                <button
                  type="button"
                  aria-expanded={listUnfolded}
                  aria-controls={LIST_ID}
                  onClick={() => setListUnfolded((open) => !open)}
                  className={`w-full rounded-md border border-border bg-card px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-accent @[1280px]/orders:hidden ${listUnfolded ? 'mb-3' : ''}`}
                >
                  {listUnfolded ? '▾' : '▸'} {liveBooksLine(orders.rows, finishedRule(derivedById))}
                </button>
              )}
              {/* Stacked, a long list scrolls in itself, so it never pushes the book off the screen. */}
              <div id={LIST_ID} className={`max-h-[45vh] overflow-y-auto @[900px]/orders:max-h-none @[900px]/orders:overflow-visible ${addOpen && !listUnfolded ? 'hidden @[1280px]/orders:block' : ''}`}>
                {/* Without a project there is nothing to list, and nowhere to put a new book. */}
                {(all || !orders.projectIsGone) && <BookList
                  books={orders.rows}
                  selectedKey={orders.selectedKey}
                  onSelect={(row) => {
                    leaveBook();
                    orders.selectBook(row);
                  }}
                  allProjects={all}
                  onCreate={createBook}
                  creating={creating}
                  onCreatingChange={setCreating}
                />}
                {orders.reading > 0 && (
                  <p role="status" className="mt-4 px-1 text-[11px] text-muted-foreground">
                    Reading the books of {plural(orders.reading, 'more project', 'more projects')}…
                  </p>
                )}
                {orders.failed.map((entry) => (
                  <p key={entry.project} className="mt-2 px-1 text-[11px] text-destructive [overflow-wrap:anywhere]">
                    The books of {entry.projectName ?? entry.project} could not be read: {entry.message}
                  </p>
                ))}
              </div>
            </div>

            <section className="grid min-w-0 content-start gap-4 @[900px]/orders:col-start-2 @[900px]/orders:row-span-2 @[900px]/orders:row-start-1" aria-label="Selected order book">
              {orders.loading && (
                <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
                  <Loader2 className="h-4 w-4 animate-spin" /> Loading order books…
                </div>
              )}
              {orders.failedRead && (
                <div className="rounded-lg border border-destructive/[0.32] bg-destructive/[0.08] p-3 text-sm text-destructive" role="alert">
                  {errorMessage(orders.failedRead.error)}
                  <button type="button" onClick={() => void orders.failedRead?.refetch()} className="ml-3 underline">Retry</button>
                </div>
              )}
              {orders.linkNotice && (
                <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-border bg-card p-3 text-sm text-foreground">
                  <span className="min-w-0 [overflow-wrap:anywhere]">{orders.linkNotice}</span>
                  {orders.projectIsGone && (
                    <button type="button" onClick={() => orders.selectProject(null)} className="rounded-md border border-border px-2.5 py-1 text-xs hover:bg-accent">Show all projects</button>
                  )}
                </div>
              )}
              {orders.empty && (
                <div className="grid max-w-lg gap-3 rounded-lg border border-dashed border-border p-6 text-sm">
                  <h2 className="text-base font-medium text-foreground">No order books yet</h2>
                  <p className="text-muted-foreground">Use a book when the order of work matters: a migration, a refactor, a release push.</p>
                  <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
                    <li>Create a book and add issues.</li>
                    <li>Queue it.</li>
                    <li>The Flywheel works through it.</li>
                  </ol>
                  <div>
                    <button type="button" onClick={() => setCreating(true)} className="rounded-md border border-primary bg-primary px-3 py-1.5 text-xs text-primary-foreground hover:opacity-90">New book</button>
                  </div>
                </div>
              )}
              {!orders.loading && !orders.failedRead && !orders.linkNotice && orders.rows.length > 0 && !selected && (
                <p className="text-sm text-muted-foreground">Select a book on the left, or create one.</p>
              )}

              {selected && editorProps && (
                <>
                  <BookHeader
                    key={selectedKey}
                    {...editorProps}
                    activeBookName={activeBook?.name ?? null}
                    flywheelRunning={flywheelRunning}
                    onAddIssues={() => {
                      // Without a chosen book, All projects opens the first row, which changes while projects are still being read.
                      if (all) orders.selectBook({ id: selected.id, project });
                      openPanelFor(addOpen ? null : selectedKey);
                    }}
                    onStarted={() => {
                      setActionError(null);
                      void queryClient.invalidateQueries({ queryKey: FLYWHEEL_STATUS_QUERY_KEY });
                      orders.refresh();
                    }}
                  />
                  {actionError?.book === selectedKey && <p role="alert" className="text-xs text-destructive">{actionError.message}</p>}

                  <BookNotices book={selected}
                    onResume={() => void mutateSelected('', 'PATCH', { settings: { posture: 'open', postureReason: 'Operator reopened pickup.' } })}
                    onRemove={(issue) => void mutateSelected(`/items/${encodeURIComponent(issue)}`, 'DELETE')}
                  />

                  {selected.phase !== 'draft' && selected.items.length > 0 && (
                    <ProgressLine book={selected} derivedById={derivedById} />
                  )}

                  <BookIssueList
                    key={`list-${selectedKey}`}
                    {...editorProps}
                    flywheelRunning={flywheelRunning}
                    prereqReasoner={prereqReasoner}
                  />
                  <MoreSettings key={`settings-${selectedKey}`} {...editorProps} />
                </>
              )}
            </section>

            {selected && editorProps && addOpen && (
              <div
                key={`add-${selectedKey}`}
                ref={scrollIntoPlace}
                className="min-w-0 self-start @[900px]/orders:col-start-1 @[900px]/orders:row-start-2 @[1280px]/orders:col-start-3 @[1280px]/orders:row-span-2 @[1280px]/orders:row-start-1"
              >
                <AddIssuesPanel {...editorProps} books={books} onClose={() => openPanelFor(null)} />
              </div>
            )}
          </div>
        </div>
      </div>
    </main>
  );
}

function BookNotices({ book, onResume, onRemove }: {
  book: OrderBookView;
  onResume: () => void;
  onRemove: (issue: string) => void;
}) {
  /** The tickets the Choose homes dialog is open for (PAN-7807). */
  const [homeless, setHomeless] = useState<string[] | null>(null);
  if (book.phase === 'archived') return null;
  const blocks = book.validation?.blocks ?? [];
  const warns = book.validation?.warns ?? [];
  const problemCount = blocks.length + warns.length;
  const hasBlocks = blocks.length > 0;
  const paused = book.settings.posture === 'drain';
  const pausedOn = formatShortDate(book.settings.postureSetAt);

  const findingLine = (finding: OrderBookFindingView, warning: boolean) => (
    <li key={`${finding.code}-${finding.issue}-${finding.message}`} className="flex items-start gap-2">
      {warning && <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-label="Warning" />}
      <div className="shrink-0 font-mono text-foreground">
        {/* A problem of the whole book holds the ID of the book here, which is no issue. */}
        {book.items.some((item) => item.issue.toUpperCase() === finding.issue.toUpperCase())
          ? <IssueOpener issueId={finding.issue} />
          : finding.issue}
      </div>
      <span className="min-w-0 flex-1 text-body-foreground">
        <SettingsPathText text={finding.message} />
        {finding.settingsSection && (
          <>
            {' '}
            <a
              href={`/settings#${finding.settingsSection}`}
              className="text-foreground underline"
              onClick={(event) => {
                event.preventDefault();
                openSettingsSection(finding.settingsSection!);
              }}
            >
              Open Tracker Keys
            </a>
          </>
        )}
      </span>
      {!warning && REMOVABLE_FINDINGS.has(finding.code) && (
        <button type="button" onClick={() => onRemove(finding.issue)} className="shrink-0 rounded-md border border-border bg-card px-1.5 py-0.5 text-[11px] text-foreground hover:bg-accent">
          Remove
        </button>
      )}
      {finding.code === 'home-missing' && (
        <button type="button" onClick={() => setHomeless(finding.issues ?? [finding.issue])} className="shrink-0 rounded-md border border-border bg-card px-1.5 py-0.5 text-[11px] text-foreground hover:bg-accent">
          Choose homes
        </button>
      )}
    </li>
  );

  return (
    <>
      {homeless && <ChooseHomes issues={homeless} onClose={() => setHomeless(null)} />}
      {paused && (
        <div role="status" data-notice="paused" className="flex flex-wrap items-center gap-3 rounded-lg border border-warning/[0.32] bg-warning/[0.08] p-3 text-xs">
          <div className="min-w-0 flex-1">
            <p className="text-foreground">Pickup is paused. Work already running will finish. Nothing new starts from this book.</p>
            <p className="mt-0.5 text-muted-foreground">
              Paused by {book.settings.postureSetBy ?? 'operator'}{pausedOn ? ` on ${pausedOn}` : ''}: &quot;{book.settings.postureReason ?? 'No reason recorded.'}&quot;
            </p>
          </div>
          <button type="button" onClick={onResume} className="rounded-md border border-border bg-card px-2.5 py-1.5 text-foreground hover:bg-accent">Resume pickup</button>
        </div>
      )}
      {problemCount > 0 && (
        <div
          data-notice="problems"
          className={hasBlocks
            ? 'rounded-lg border border-destructive/[0.32] bg-destructive/[0.08] p-3 text-xs'
            : 'rounded-lg border border-warning/[0.32] bg-warning/[0.08] p-3 text-xs'}
        >
          <h3 className={`mb-2 font-medium ${hasBlocks ? 'text-destructive' : 'text-warning'}`}>
            {!hasBlocks
              ? `${plural(warns.length, 'warning', 'warnings')} for this book`
              : book.phase === 'draft'
                ? `${plural(blocks.length, 'thing', 'things')} to fix before you can queue this book`
                : `${plural(problemCount, 'problem', 'problems')} in this book`}
          </h3>
          <ul className="grid gap-1.5">
            {blocks.map((finding) => findingLine(finding, false))}
            {warns.map((finding) => findingLine(finding, true))}
          </ul>
        </div>
      )}
    </>
  );
}

function ProgressLine({ book, derivedById }: { book: OrderBookView; derivedById: Parameters<typeof orderBookContext>[1] }) {
  const context = orderBookContext(book, derivedById, false, useWordsOf());
  const { total, landed, abandoned, remaining } = bookWorkOf(book, derivedById);
  const inProgress = book.items.filter((item) => ['working', 'review'].includes(itemStatus(context, item).kind)).length;
  const waiting = remaining - inProgress;
  const parts = [
    `${landed} of ${total} landed`,
    inProgress > 0 ? `${inProgress} in progress` : '',
    waiting > 0 ? `${waiting} waiting` : '',
    abandoned > 0 ? `${abandoned} closed, not done` : '',
  ].filter(Boolean);
  return (
    <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground" data-section="OrderBookProgress">
      <span className="flex h-1.5 min-w-32 flex-1 overflow-hidden rounded-sm bg-muted" aria-hidden="true">
        <span className="h-full bg-success" style={{ width: `${(landed / total) * 100}%` }} />
        <span className="h-full bg-info" style={{ width: `${(inProgress / total) * 100}%` }} />
      </span>
      <span>{parts.join(' · ')}</span>
    </div>
  );
}
