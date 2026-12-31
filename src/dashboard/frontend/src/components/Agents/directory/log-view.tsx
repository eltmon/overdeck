/**
 * The delegation log on the Agents page (PAN-8211), `/agents?view=log`: who hands work to whom, for
 * which capabilities, how it ends, what it costs, and each delegation itself.
 *
 * The server decides whose delegations it shows; a person without access gets one sentence and no
 * content. A rate or an amount that is not known reads "Unavailable", never 0. What the same tokens
 * would cost on the caller's model is an estimate and always says so.
 *
 * The mockup is docs/design/pan-8211-delegation-log-mockup.html.
 */
import { useState, type ReactNode } from 'react';
import { DELEGATION_EXPORT_MAX, type DelegationGroup, type DelegationLogSummary, type DelegationRate } from '@overdeck/contracts';

import { Money } from '../../shared/Money';
import { LogRow } from './log-row';
import { LogError, logUrl, useLogFilter, useLogRows, useLogSummary, type LogDays } from './log-data';

const DAYS_LABEL: Record<LogDays, string> = { 1: '24 hours', 7: '7 days', 30: '30 days', all: 'All that is kept' };
/** Groups shown before "Show all", so that the log itself is near on a phone. */
const GROUPS_FIRST = 5;
const UNAVAILABLE = 'Unavailable';
const LINK_BUTTON = 'text-[12px] font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:min-h-11';

const isPrivate = (error: unknown): boolean => error instanceof LogError && (error.status === 401 || error.status === 403);

const Note = ({ children }: { children: ReactNode }) => <span className="block text-[11px] text-muted-foreground">{children}</span>;

function Rate({ rate: { count, of } }: { rate: DelegationRate }) {
  if (of === 0) return UNAVAILABLE;
  return <>{Math.round((100 * count) / of)}%<Note>{count} of {of}</Note></>;
}

function Cost({ cost }: { cost: DelegationGroup['cost'] }) {
  if (cost.usd === null) return UNAVAILABLE;
  return <><Money usd={cost.usd} className="text-signal-cost" /><Note>known for {cost.known} of {cost.of}</Note></>;
}

function Estimate({ estimate }: { estimate: DelegationGroup['estimate'] }) {
  if (estimate === null) return UNAVAILABLE;
  const saved = estimate.callerModelUsd - estimate.actualUsd;
  return (
    <>
      <Money usd={estimate.callerModelUsd} className="text-signal-cost" />
      <Note>Estimate: about <Money usd={Math.abs(saved)} className="text-signal-cost" /> {saved < 0 ? 'more spent' : 'saved'}, {estimate.known} compared</Note>
    </>
  );
}

function Groups({ title, of, groups }: { title: string; of: string; groups: ReadonlyArray<DelegationGroup & { name: string }> }) {
  const [all, setAll] = useState(false);
  const id = `delegations-by-${of.toLowerCase()}`;
  const head = [of, 'Delegations', 'Refused', 'Failed', 'Cost', "On the caller's model"];
  const cell = 'py-2 pl-4 text-right align-top tabular-nums max-sm:flex max-sm:justify-between max-sm:gap-4 max-sm:py-0.5 max-sm:pl-0';
  return (
    <section aria-labelledby={id} className="mt-7">
      <h2 id={id} className="mb-1 text-[14px] font-medium">{title}</h2>
      {groups.length === 0 ? <p className="text-muted-foreground">None in this time.</p> : (
        // The roles stay, because a table that is laid out in blocks on a phone loses its own.
        <table role="table" aria-labelledby={id} className="w-full max-sm:block">
          <thead role="rowgroup" className="max-sm:sr-only">
            <tr role="row">
              {head.map((name, index) => <th key={name} role="columnheader" scope="col" className={`py-1 text-[12px] font-normal text-muted-foreground ${index === 0 ? 'text-left' : 'pl-4 text-right'}`}>{name}</th>)}
            </tr>
          </thead>
          <tbody role="rowgroup" className="max-sm:block">
            {(all ? groups : groups.slice(0, GROUPS_FIRST)).map((group) => (
              <tr key={group.key} role="row" className="border-t border-border max-sm:block max-sm:py-2">
                <th role="rowheader" scope="row" className="py-2 text-left align-top font-normal [overflow-wrap:anywhere] max-sm:block max-sm:py-0.5">{group.name}</th>
                {[group.total, <Rate rate={group.refusals} />, <Rate rate={group.failures} />, <Cost cost={group.cost} />, <Estimate estimate={group.estimate} />].map((value, index) => (
                  <td key={head[index + 1]} role="cell" className={cell}>
                    <span aria-hidden="true" className="text-muted-foreground sm:hidden">{head[index + 1]}</span>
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
    </section>
  );
}

function Choice({ label, value, options, onChange }: { label: string; value: string; options: ReadonlyArray<readonly [string, string]>; onChange: (value: string) => void }) {
  // While the numbers load there are no options yet, and the chosen one must stay.
  const shown = options.some(([id]) => id === value) ? options : [...options, [value, value] as const];
  return (
    <label className="flex min-w-0 flex-col gap-0.5 text-[12px] text-muted-foreground">
      {label}
      <select value={value} onChange={(event) => onChange(event.target.value)} className="min-h-8 max-w-[220px] rounded-[var(--radius-sm)] border border-border bg-card px-2 text-[12px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:min-h-11">
        {shown.map(([id, text]) => <option key={id} value={id}>{text}</option>)}
      </select>
    </label>
  );
}

function Numbers({ summary }: { summary: DelegationLogSummary }) {
  return (
    <>
      {summary.truncated && (
        <p className="mt-4 text-muted-foreground">There are more than {DELEGATION_EXPORT_MAX.toLocaleString('en-US')} delegations. The numbers and the export hold the newest ones.</p>
      )}
      <Groups title="Common pairings" of="Pair" groups={summary.pairs.map((pair) => ({ ...pair, name: `${pair.caller.label} → ${pair.target.label}` }))} />
      <Groups title="Capabilities" of="Capability" groups={summary.capabilities.map((group) => ({ ...group, name: group.capability }))} />
    </>
  );
}

export function ViewLog() {
  const [filter, change] = useLogFilter();
  const [said, setSaid] = useState('');
  const rows = useLogRows(filter);
  const summary = useLogSummary(filter);

  if (isPrivate(rows.error) || isPrivate(summary.error)) {
    return <p data-component="delegation-log" className="p-4 text-[13px]">The delegation log is private. Ask the person who runs this Overdeck.</p>;
  }

  const records = rows.data?.pages.flatMap((page) => page.records);
  const failed = rows.isError || summary.isError;
  const set = (patch: Parameters<typeof change>[0]) => { setSaid(''); change(patch); };
  return (
    <div data-component="delegation-log" className="h-full overflow-y-auto text-[13px] text-foreground">
      <div className="mx-auto max-w-[1100px] p-4">
        <div role="group" aria-label="Filter" className="flex flex-wrap items-end gap-x-3 gap-y-2">
          <Choice label="Time" value={filter.days} options={Object.entries(DAYS_LABEL)} onChange={(days) => set({ days: days as LogDays })} />
          <Choice label="Project" value={filter.project} options={[['', 'All projects'], ...(summary.data?.projects ?? []).map((key) => [key, key] as const)]} onChange={(project) => set({ project })} />
          <Choice
            label="Asked by"
            value={filter.caller}
            options={[['', 'Everyone'], ...(summary.data?.callers ?? []).map(({ id, label }) => [id, id === label ? label : `${label} · ${id}`] as const)]}
            onChange={(caller) => set({ caller })}
          />
          <a href={logUrl('/export.jsonl', filter)} download="delegations.jsonl" className={`inline-flex min-h-8 items-center sm:ml-auto ${LINK_BUTTON}`}>Export as JSONL</a>
        </div>
        {failed && (
          <p role="alert" className="mt-4">
            {records || summary.data ? 'The delegations could not be loaded again. This is how they were before. ' : 'The delegations could not be loaded. '}
            <button type="button" onClick={() => { void rows.refetch(); void summary.refetch(); }} className={LINK_BUTTON}>Try again</button>
          </p>
        )}
        {(rows.isPending || summary.isPending) && !failed && <p className="mt-4 text-muted-foreground">Loading the delegations…</p>}
        {records?.length === 0 && (
          <p className="mt-4 text-muted-foreground">No delegations here. One appears when an agent or a person hands work to a worker, a linked machine or an external agent.</p>
        )}
        {summary.data && summary.data.overall.total > 0 && <Numbers summary={summary.data} />}
        <p role="status" className="mt-4">{said}</p>
        {records && records.length > 0 && (
          <section aria-labelledby="delegations-each" className="mt-7">
            <h2 id="delegations-each" className="mb-1 text-[14px] font-medium">Delegations</h2>
            <ul>{records.map((record) => <LogRow key={record.id} record={record} onSaid={setSaid} />)}</ul>
            {rows.hasNextPage && (
              <button type="button" disabled={rows.isFetchingNextPage} onClick={() => void rows.fetchNextPage()} className={`mt-2 ${LINK_BUTTON}`}>
                {rows.isFetchingNextPage ? 'Loading…' : 'Show older delegations'}
              </button>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
