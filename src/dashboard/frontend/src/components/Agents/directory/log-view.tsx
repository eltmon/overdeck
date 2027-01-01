/**
 * The delegation log on the Agents page (PAN-8211), `/agents?view=log`: who hands work to whom, for
 * which capabilities, how it ends, what it costs, and each delegation itself.
 *
 * The server decides whose delegations it shows; a person without access gets one sentence and no
 * content. A rate or an amount that is not known reads "Unavailable", never 0. What the same tokens
 * would cost on the asking model is an estimate and always says so.
 *
 * A link such as the one in a conversation opens one delegation (`delegation=`) above the list, also when it is older
 * than the chosen time (PAN-8208).
 *
 * The steps of one run of a playbook stand together (`log-run.tsx`, PAN-8214).
 *
 * No row moves under the pointer. The list shows only when the numbers above it are read or have failed, news
 * waits while somebody is in the log (`useStillLog.ts`), and messages take no room.
 *
 * The mockup is docs/design/pan-8211-delegation-log-mockup.html.
 */
import { useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { DELEGATION_EXPORT_MAX, type DelegationGroup, type DelegationRate } from '@overdeck/contracts';

import { cn } from '../../../lib/utils';
import { Money } from '../../shared/Money';
import { groupRuns, LogRun } from './log-run';
import { LogRow } from './log-row';
import { LogError, logUrl, useLogDetail, useLogFilter, useLogRows, useLogSummary, type LogDays, useOpenedDelegation } from './log-data';
import { useRuns } from './playbooks-data';
import { useStillLog } from './useStillLog';

const DAYS_LABEL: Record<LogDays, string> = { 1: '24 hours', 7: '7 days', 30: '30 days', all: 'All that is kept' };
/** Groups shown before "Show all", so that the log itself is near on a phone. */
const GROUPS_FIRST = 5;
const UNAVAILABLE = 'Unavailable';
const LINK_BUTTON = 'text-[12px] font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:min-h-11';

const isPrivate = (error: unknown): boolean => error instanceof LogError && (error.status === 401 || error.status === 403);

const Note = ({ children }: { children: ReactNode }) => <span className="block text-[11px] text-muted-foreground">{children}</span>;
/** Never broken in the middle. */
const Of = ({ count, of }: DelegationRate) => <span className="whitespace-nowrap">{count} of {of}</span>;

function Rate({ rate }: { rate: DelegationRate }) {
  if (rate.of === 0) return UNAVAILABLE;
  return <>{Math.round((100 * rate.count) / rate.of)}%<Note><Of {...rate} /></Note></>;
}

function Cost({ cost }: { cost: DelegationGroup['cost'] }) {
  if (cost.usd === null) return UNAVAILABLE;
  return <><Money usd={cost.usd} className="text-signal-cost" /><Note>known for <Of count={cost.known} of={cost.of} /></Note></>;
}

function Estimate({ estimate }: { estimate: DelegationGroup['estimate'] }) {
  if (estimate === null) return UNAVAILABLE;
  const saved = estimate.callerModelUsd - estimate.actualUsd;
  return (
    <>
      <Money usd={estimate.callerModelUsd} className="text-signal-cost" />
      <Note>Estimate: about <Money usd={Math.abs(saved)} className="text-signal-cost" /> {saved < 0 ? 'more spent' : 'saved'}, <span className="whitespace-nowrap">{estimate.known} compared</span></Note>
    </>
  );
}

/** A table. On a narrow page it is closed at first and its rows are blocks, so that the log itself is near. */
function Groups({ title, of, groups, open, onOpen }: { title: string; of: string; groups: ReadonlyArray<DelegationGroup & { name: string }>; open: boolean; onOpen: (open: boolean) => void }) {
  const [all, setAll] = useState(false);
  const id = `delegations-by-${of.toLowerCase()}`;
  const head = [of, 'Delegations', 'Refused', 'Failed', 'Cost', 'On the asking model'];
  return (
    <section aria-label={title} className="mt-2 @2xl:mt-7">
      <h2 className="text-[14px] font-medium @2xl:mb-1">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => onOpen(!open)}
          className="flex min-h-8 w-full items-center gap-2 text-left hover:text-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:min-h-11 @2xl:hidden"
        >
          <ChevronRight aria-hidden="true" className={cn('h-4 w-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
          {title} · {groups.length}
        </button>
        <span className="hidden @2xl:inline">{title}</span>
      </h2>
      <div id={id} className={cn('@2xl:block', !open && 'hidden')}>
        {groups.length === 0 ? <p className="text-muted-foreground">None in this time.</p> : (
          // The roles stay, because a table that is laid out in blocks loses its own.
          <table role="table" aria-label={title} className="block w-full @2xl:table">
            <thead role="rowgroup" className="sr-only @2xl:not-sr-only @2xl:table-header-group">
              <tr role="row">
                {head.map((name, index) => <th key={name} role="columnheader" scope="col" className={`py-1 text-[12px] font-normal text-muted-foreground ${index === 0 ? 'text-left' : 'pl-4 text-right'}`}>{name}</th>)}
              </tr>
            </thead>
            <tbody role="rowgroup" className="block @2xl:table-row-group">
              {(all ? groups : groups.slice(0, GROUPS_FIRST)).map((group) => (
                <tr key={group.key} role="row" className="block border-t border-border py-2 @2xl:table-row">
                  <th role="rowheader" scope="row" className="block py-0.5 text-left align-top font-normal [overflow-wrap:anywhere] @2xl:table-cell @2xl:py-2">{group.name}</th>
                  {[group.total, <Rate rate={group.refusals} />, <Rate rate={group.failures} />, <Cost cost={group.cost} />, <Estimate estimate={group.estimate} />].map((value, index) => (
                    <td key={head[index + 1]} role="cell" className="flex justify-between gap-4 py-0.5 text-right align-top tabular-nums @2xl:table-cell @2xl:py-2 @2xl:pl-4">
                      <span aria-hidden="true" className="text-left text-muted-foreground @2xl:hidden">{head[index + 1]}</span>
                      <span>{value}</span>
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {groups.length > GROUPS_FIRST && (
          <button type="button" aria-expanded={all} onClick={() => setAll(!all)} className={`mt-1 ${LINK_BUTTON}`}>{all ? 'Show fewer' : `Show all ${groups.length}`}</button>
        )}
      </div>
    </section>
  );
}

/** As wide with its options as before they are read, so that the filter never wraps anew. */
export function Choice({ label, value, options, onChange }: { label: string; value: string; options: ReadonlyArray<readonly [string, string]>; onChange: (value: string) => void }) {
  // While the numbers load there are no options yet, and the chosen one must stay.
  const shown = options.some(([id]) => id === value) ? options : [...options, [value, value] as const];
  return (
    <label className="flex min-w-0 flex-col gap-0.5 text-[12px] text-muted-foreground @2xl:w-[168px]">
      {label}
      <select value={value} onChange={(event) => onChange(event.target.value)} className="min-h-8 w-full rounded-[var(--radius-sm)] border border-border bg-card px-2 text-[12px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:min-h-11">
        {shown.map(([id, text]) => <option key={id} value={id}>{text}</option>)}
      </select>
    </label>
  );
}

export function ViewLog() {
  const [filter, change] = useLogFilter();
  const name = JSON.stringify(filter);
  const rows = useLogRows(filter);
  const [openedId, close] = useOpenedDelegation();
  const opened = useLogDetail(openedId);
  const summary = useLogSummary(filter);
  const runs = useRuns(null, true);
  const [drawnRuns, setDrawnRuns] = useState(runs.data);
  /** Which tables are open on a narrow page. Another filter does not close them. */
  const [openTables, setOpenTables] = useState({ pairs: false, capabilities: false });
  // Numbers that failed at first and come later do not push the list down: the line that stands there offers them.
  const [without, setWithout] = useState<string | null>(null);
  if (without !== null && without !== name) setWithout(null);
  // A read that is repeated has no answer yet, whatever the one before it said.
  const answered = summary.data !== undefined || (summary.isFetched && !summary.isFetching);
  if (rows.data && answered && !summary.data && without !== name) setWithout(name);
  const ready = rows.data !== undefined && (answered || without === name) && (openedId === null || opened.isFetched) && runs.isFetched;
  const log = useStillLog(name, rows.data, summary.data, ready);
  // The evidence of a step makes its row higher, so it waits like a new row.
  if (!log.still && drawnRuns !== runs.data) setDrawnRuns(runs.data);

  if (isPrivate(rows.error) || isPrivate(summary.error) || isPrivate(opened.error)) {
    return <p data-component="delegation-log" className="p-4 text-[13px]">The delegation log is private. Ask the person who runs this Overdeck.</p>;
  }

  // A first read that failed is pending again while it is repeated, so `isError` alone would let the page flicker.
  const failed = rows.isFetched && !rows.data;
  const numbers = ready && without !== name ? log.summary : undefined;
  const again = (text: string, run: () => void) => <>{text} <button type="button" onClick={run} className={`pointer-events-auto ${LINK_BUTTON}`}>Try again</button></>;
  const showNumbers = () => { setWithout(null); log.release(); };
  const readNumbers = () => void summary.refetch().then(({ data }) => { if (data) showNumbers(); });
  const old = rows.data && rows.isError ? again('The delegations could not be loaded again. This is how they were before.', () => void rows.refetch())
    : summary.data && summary.isError ? again('The numbers could not be loaded again. These are from before.', () => void summary.refetch())
      : null;
  return (
    <div data-component="delegation-log" className="h-full overflow-y-auto text-[13px] text-foreground">
      <div {...log.areaProps} className="mx-auto max-w-[1100px] p-4 @container">
        <div role="group" aria-label="Filter" className="grid grid-cols-2 items-end gap-x-3 gap-y-2 @2xl:flex">
          <Choice label="Time" value={filter.days} options={Object.entries(DAYS_LABEL)} onChange={(days) => change({ days: days as LogDays })} />
          <Choice label="Project" value={filter.project} options={[['', 'All projects'], ...(log.summary?.projects ?? []).map((key) => [key, key] as const)]} onChange={(project) => change({ project })} />
          <Choice
            label="Asked by"
            value={filter.caller}
            options={[['', 'Everyone'], ...(log.summary?.callers ?? []).map(({ id, label }) => [id, id === label ? label : `${label} · ${id}`] as const)]}
            onChange={(caller) => change({ caller })}
          />
          <a href={logUrl('/export.jsonl', filter)} download="delegations.jsonl" className={`inline-flex min-h-8 items-center @2xl:ml-auto ${LINK_BUTTON}`}>Export as JSONL</a>
        </div>
        {openedId !== null && opened.isFetched && (
          <section aria-labelledby="delegation-opened" className="mt-4">
            <div className="mb-1 flex min-h-8 items-center justify-between gap-3 max-sm:min-h-11">
              <h2 id="delegation-opened" className="text-[14px] font-medium">The delegation you opened</h2>
              <button type="button" onClick={close} className={LINK_BUTTON}>Close</button>
            </div>
            {opened.data ? <ul><LogRow key={openedId} record={opened.data.record} opened /></ul>
              : opened.error instanceof LogError && opened.error.status === 404 ? <p>There is no such delegation, or it is older than the log keeps.</p>
                : <p role="alert">{again('The delegation could not be loaded.', () => void opened.refetch())}</p>}
          </section>
        )}
        {failed ? (
          <p role="alert" className="mt-4">{again('The delegations could not be loaded.', () => { void rows.refetch(); void summary.refetch(); })}</p>
        ) : !ready && <p className="mt-4 text-muted-foreground">Loading the delegations…</p>}
        {ready && without === name && (
          <p role="alert" className="mt-4">
            {summary.data
              ? <>The numbers are here now. <button type="button" onClick={showNumbers} className={LINK_BUTTON}>Show</button></>
              : again('The numbers could not be loaded.', readNumbers)}
          </p>
        )}
        {numbers && numbers.overall.total > 0 && (
          <div className="mt-4 @2xl:mt-0">
            {numbers.truncated && (
              <p className="mt-4 text-muted-foreground">There are more than {DELEGATION_EXPORT_MAX.toLocaleString('en-US')} delegations. The numbers and the export hold the newest ones.</p>
            )}
            <Groups title="Common pairings" of="Pair" open={openTables.pairs} onOpen={(pairs) => setOpenTables({ ...openTables, pairs })} groups={numbers.pairs.map((pair) => ({ ...pair, name: `${pair.caller.label} → ${pair.target.label}` }))} />
            <Groups title="Capabilities" of="Capability" open={openTables.capabilities} onOpen={(capabilities) => setOpenTables({ ...openTables, capabilities })} groups={numbers.capabilities.map((group) => ({ ...group, name: group.capability }))} />
          </div>
        )}
        {ready && log.records.length === 0 && (
          <p className="mt-4 text-muted-foreground">No delegations here. One appears when an agent or a person hands work to a worker, a linked machine or an external agent.</p>
        )}
        {ready && log.records.length > 0 && (
          <section aria-labelledby="delegations-each" className="mt-5 @2xl:mt-7">
            <div className="mb-1 flex min-h-8 items-center justify-between gap-3 max-sm:min-h-11">
              <h2 id="delegations-each" className="text-[14px] font-medium">Delegations</h2>
              {log.changes > 0 && <button type="button" onClick={log.release} className={LINK_BUTTON}>{log.changes} {log.changes === 1 ? 'change' : 'changes'} · Show</button>}
            </div>
            <ul>{groupRuns(log.records).map(({ run, records }) => (run === null
              ? <LogRow key={records[0]!.id} record={records[0]!} />
              : <LogRun key={run} id={run} records={records} run={drawnRuns?.runs.find(({ id }) => id === run)} />))}</ul>
            {rows.hasNextPage && (
              <button type="button" disabled={rows.isFetchingNextPage} onClick={() => void rows.fetchNextPage()} className={`mt-2 ${LINK_BUTTON}`}>
                {rows.isFetchingNextPage ? 'Loading…' : 'Show older delegations'}
              </button>
            )}
          </section>
        )}
        {ready && old && (
          // Over the end of the page, without room of its own.
          <div className="pointer-events-none sticky bottom-3 z-10 h-0">
            <p role="alert" className="absolute inset-x-0 bottom-0 mx-auto w-fit max-w-full rounded-md border border-border bg-popover px-3 py-1.5 shadow-md">{old}</p>
          </div>
        )}
      </div>
    </div>
  );
}
