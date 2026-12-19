/** The filterable row list that the Activity log and Domain events tabs share. */
import { useDeferredValue, useState, type MouseEvent, type ReactNode } from 'react';
import { DiagnosticsEmpty, DiagnosticsList, RowTime } from './DiagnosticsList';
import { filterLogRows, formatActivityDetails, inferCategory, type ActivityEntry, type ActivityLogRow } from './activityLogModel';

const ANSI_COLOR = /\x1b\[[0-9;]*m/g;

const LEVEL_TEXT: Record<ActivityEntry['level'], string> = {
  error: 'text-destructive-foreground',
  warn: 'text-warning-foreground',
  info: 'text-body-foreground',
  success: 'text-body-foreground',
};

function DashboardLink({ path, children }: { path: string; children: ReactNode }) {
  // Only dashboard paths navigate in place; `//host` is another site.
  const internal = path.startsWith('/') && !path.startsWith('//');
  const open = (event: MouseEvent) => {
    if (!internal || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    window.history.pushState(null, '', path);
    window.dispatchEvent(new PopStateEvent('popstate'));
  };
  if (!internal && !/^https?:\/\//.test(path)) return <span>{children}</span>;
  return (
    <a
      href={path}
      onClick={open}
      {...(internal ? {} : { target: '_blank', rel: 'noreferrer' })}
      className="text-primary-ink underline-offset-2 hover:underline"
    >
      {children}
    </a>
  );
}

function TextBlock({ label, text }: { label: string; text: string }) {
  return (
    <div className="mt-2">
      <p className="text-[11px] text-muted-foreground">{label}</p>
      <pre className="mt-1 max-h-64 overflow-y-auto whitespace-pre-wrap rounded-md border border-border bg-background p-2 font-mono text-[11px] text-body-foreground [overflow-wrap:anywhere]">
        {text.replace(ANSI_COLOR, '')}
      </pre>
    </div>
  );
}

function ActivityRowDetails({ entry }: { entry: ActivityEntry }) {
  const category = inferCategory(entry);
  const details = formatActivityDetails(entry.details);
  const facts = [new Date(entry.timestamp).toLocaleString(), entry.source, entry.level, ...(category === 'other' ? [] : [category])];
  return (
    <div className="list-meta px-2.5 pb-2.5 pt-1.5 text-xs">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-muted-foreground">
        <span className="font-mono-ui text-[11px]">{facts.join(' · ')}</span>
        {entry.issueId && (
          <DashboardLink path={`/command-deck?issue=${encodeURIComponent(entry.issueId)}&tab=activity`}>Open {entry.issueId}</DashboardLink>
        )}
        {entry.link && <DashboardLink path={entry.link}>Open {entry.link}</DashboardLink>}
      </div>
      {(entry.command || entry.status) && (
        <p className="mt-1 font-mono text-[11px] text-body-foreground [overflow-wrap:anywhere]">
          {[entry.command, entry.status].filter(Boolean).join(' · ')}
        </p>
      )}
      {entry.triggeringEvent && (
        <p className="mt-1 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">event: {entry.triggeringEvent}</p>
      )}
      {details && <TextBlock label="Details" text={details} />}
      {entry.output && <TextBlock label="Output" text={entry.output} />}
    </div>
  );
}

function ActivityRow({ entry, open, onToggle }: { entry: ActivityEntry; open: boolean; onToggle: () => void }) {
  return (
    <div data-component="activity-item" data-level={entry.level}>
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="list-row grid w-full grid-cols-[58px_minmax(0,1fr)] items-baseline gap-2.5 px-2.5 py-1 text-left focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring @[561px]:grid-cols-[86px_120px_minmax(0,1fr)]"
      >
        <RowTime iso={entry.timestamp} />
        <span className="hidden truncate font-mono-ui text-[11px] text-muted-foreground @[561px]:block">{entry.source}</span>
        <span
          className={`font-mono text-[11.5px] [overflow-wrap:anywhere] ${LEVEL_TEXT[entry.level] ?? LEVEL_TEXT.info} ${open ? 'whitespace-pre-wrap' : 'line-clamp-3 @[561px]:line-clamp-1 @[561px]:break-all'}`}
        >
          {(entry.level === 'error' || entry.level === 'warn') && (
            <span className="sr-only">{entry.level === 'error' ? 'Error: ' : 'Warning: '}</span>
          )}
          {entry.message}
        </span>
      </button>
      {open && <ActivityRowDetails entry={entry} />}
    </div>
  );
}

export function ActivityLogRows({ rows, familyKey = null, emptyHint }: {
  rows: ActivityLogRow[];
  familyKey?: string | null;
  emptyHint: string;
}) {
  const [query, setQuery] = useState('');
  // Typing stays ahead of filtering a long log.
  const deferredQuery = useDeferredValue(query);
  const visible = filterLogRows(rows, deferredQuery, familyKey);
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) => setOpenIds((current) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  return (
    <>
      <div className="mb-2.5 flex items-center gap-2.5">
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Filter by issue, source or text"
          aria-label="Filter diagnostics"
          className="h-[30px] min-w-0 flex-1 rounded-lg border border-border bg-card px-2.5 text-[13px] text-foreground placeholder:text-muted-foreground"
        />
        <span role="status" className="shrink-0 font-mono-ui text-[11px] tabular-nums text-muted-foreground empty:hidden">
          {visible.length === rows.length ? '' : `${visible.length} of ${rows.length}`}
        </span>
      </div>
      {visible.length > 0 ? (
        <DiagnosticsList
          items={visible}
          estimate={28}
          render={(row) => <ActivityRow entry={row.entry} open={openIds.has(row.id)} onToggle={() => toggle(row.id)} />}
        />
      ) : rows.length === 0 ? (
        <DiagnosticsEmpty title="No activity yet" hint={emptyHint} />
      ) : (
        <DiagnosticsEmpty title="No rows match" />
      )}
    </>
  );
}
