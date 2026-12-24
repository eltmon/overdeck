import { useState, type ReactNode } from 'react';
import { Lock } from 'lucide-react';
import type { DiskBreakdownEntry, DiskBreakdownSnapshot, ResourceActionRequestItem } from '@overdeck/contracts';

import { useNow } from '../../hooks/useNow';
import { RESOURCE_ACTIONS } from '../../lib/issueActions';
import type { ReclaimCandidate, ResourceStack } from '../../types';
import { relativeTime } from '../AgentPillPopoverRow';
import { formatDecimalBytes, shortenHome } from './resourceFormat';

/**
 * PAN-5846 WI-6: "Disk breakdown and reclaim" (SPEC section 5) — what fills
 * the disk, largest first, with each entry's reclaim button. Protected
 * entries show a lock and never a button, even when they are the largest.
 * Workspaces of open issues fold into one row. Every button opens the
 * resource action dialog through `onAction`; nothing here deletes directly.
 */
export const DISK_FIRST_ROWS = 26;
const EVERYTHING_ELSE_MIN_FRACTION = 0.02;
const NODE_MODULES_SHOWN_MIN_BYTES = 1e6;

const ACTION_BUTTON = 'border border-border px-2 py-1 text-xs text-foreground hover:bg-muted';
const QUIET_TAG = 'badge badge-bg-muted badge-border-muted text-[11px] text-muted-foreground';

interface DiskBreakdownSectionProps {
  breakdown: DiskBreakdownSnapshot | null;
  stackCandidates?: ReclaimCandidate[];
  stacks?: ResourceStack[];
  onAction?: (items: ResourceActionRequestItem[]) => void;
  onTeardown?: (stack: ResourceStack) => void;
  now?: number;
}

type ListItem =
  | { kind: 'entry'; entry: DiskBreakdownEntry; bytes: number }
  | { kind: 'open-workspaces'; entries: DiskBreakdownEntry[]; bytes: number }
  | { kind: 'everything-else'; mount: string; bytes: number };

function actionLabel(actionId: string): string {
  return RESOURCE_ACTIONS.find((entry) => entry.key === actionId)?.label ?? actionId;
}

function isOpenWorkspace(entry: DiskBreakdownEntry): boolean {
  return entry.kind === 'workspace' && !entry.closedIssue && entry.actionId === null;
}

/** `hh:mm` in UTC. */
function clockUtc(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '—';
  return `${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')}`;
}

function listItems(breakdown: DiskBreakdownSnapshot): ListItem[] {
  const openWorkspaces = breakdown.entries.filter(isOpenWorkspace);
  const items: ListItem[] = breakdown.entries
    .filter((entry) => !isOpenWorkspace(entry) && entry.keptUntil === undefined)
    .map((entry) => ({ kind: 'entry', entry, bytes: entry.bytes }));
  if (openWorkspaces.length > 0) {
    items.push({ kind: 'open-workspaces', entries: openWorkspaces, bytes: openWorkspaces.reduce((sum, entry) => sum + entry.bytes, 0) });
  }
  const filesystem = breakdown.filesystem;
  if (filesystem) {
    const gap = filesystem.usedBytes - breakdown.measuredBytes;
    if (gap > filesystem.usedBytes * EVERYTHING_ELSE_MIN_FRACTION) items.push({ kind: 'everything-else', mount: filesystem.mount, bytes: gap });
  }
  return items.sort((a, b) => b.bytes - a.bytes);
}

export function DiskBreakdownSection({ breakdown, stackCandidates = [], stacks = [], onAction, onTeardown, now: nowOverride }: DiskBreakdownSectionProps) {
  const tick = useNow();
  const now = nowOverride ?? tick.getTime();
  const [showAll, setShowAll] = useState(false);
  const [openWorkspacesShown, setOpenWorkspacesShown] = useState(false);

  const head = (
    <div className="mb-2">
      <div className="eyebrow">Disk</div>
      <h2 className="text-[15px] font-semibold text-foreground">Disk breakdown and reclaim</h2>
      <p className="text-xs text-muted-foreground">What fills the disk, largest first. Protected entries have no button, even when they are the largest.</p>
    </div>
  );

  if (breakdown === null) {
    return (
      <section id="disk" className="mb-6" aria-label="Disk breakdown and reclaim">
        {head}
        <p className="text-sm text-muted-foreground">Measuring disk…</p>
      </section>
    );
  }

  const items = listItems(breakdown);
  const kept = breakdown.entries.filter((entry) => entry.keptUntil !== undefined).sort((a, b) => Date.parse(a.keptUntil ?? '9999-12-31') - Date.parse(b.keptUntil ?? '9999-12-31'));
  const shown = showAll ? items : items.slice(0, DISK_FIRST_ROWS);
  const maxBytes = Math.max(1, ...items.map((item) => item.bytes));
  const rowProps = { maxBytes, now, onAction };

  return (
    <section id="disk" className="mb-6" aria-label="Disk breakdown and reclaim">
      {head}
      <p className="mb-3 flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <span className="text-[15px] font-medium text-foreground">
          Reclaimable now: {formatDecimalBytes(breakdown.reclaimableBytes)}
          {breakdown.filesystem && <> of {formatDecimalBytes(breakdown.filesystem.usedBytes)} used</>}
        </span>
        <span className="text-xs text-muted-foreground">
          {breakdown.entries.length} {breakdown.entries.length === 1 ? 'entry covers' : 'entries cover'} {formatDecimalBytes(breakdown.measuredBytes)}
        </span>
      </p>
      <ul className="m-0 list-none border-t border-border p-0">
        {shown.map((item) => {
          if (item.kind === 'entry') return <EntryRow key={item.entry.id} entry={item.entry} {...rowProps} />;
          if (item.kind === 'everything-else') {
            return (
              <SummaryRow
                key="everything-else"
                rowId="disk:everything-else"
                title={<span>Everything else on {item.mount}</span>}
                subtitle="Not broken down: system files, other home directories, Docker image layers outside this list"
                bytes={item.bytes}
                maxBytes={maxBytes}
                action={<span className="text-xs text-muted-foreground">not measured</span>}
              />
            );
          }
          return (
            <li key="open-workspaces">
              <ul className="m-0 list-none p-0">
                <SummaryRow
                  rowId="disk:open-workspaces"
                  title={(
                    <button
                      type="button"
                      aria-expanded={openWorkspacesShown}
                      className="text-left font-medium text-foreground"
                      onClick={() => setOpenWorkspacesShown((current) => !current)}
                    >
                      <span className="text-muted-foreground">{openWorkspacesShown ? '▾' : '▸'} </span>
                      Workspaces of open issues ({item.entries.length})
                    </button>
                  )}
                  subtitle="No reclaim action while the issue is open"
                  bytes={item.bytes}
                  maxBytes={maxBytes}
                  action={<span className="text-xs text-muted-foreground">open issues</span>}
                />
              </ul>
              {openWorkspacesShown && (
                <ul className="m-0 list-none p-0 pl-4">
                  {item.entries.map((entry) => <EntryRow key={entry.id} entry={entry} {...rowProps} />)}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
      {items.length > DISK_FIRST_ROWS && (
        <button type="button" className="mt-2 text-xs text-muted-foreground hover:text-foreground hover:underline" onClick={() => setShowAll((current) => !current)}>
          {showAll ? `Show the largest ${DISK_FIRST_ROWS}` : `Show all ${items.length}`}
        </button>
      )}
      {kept.length > 0 && (
        <div className="mt-4">
          <h3 className="text-sm font-medium text-foreground">Kept after a clean-up</h3>
          <p className="mb-1 text-xs text-muted-foreground">These Docker volumes may hold data somebody still needs. Overdeck removes each one on its date, unless its issue is open again.</p>
          <ul className="m-0 list-none border-t border-border p-0">
            {kept.map((entry) => (
              <li key={entry.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-border py-1.5 text-sm" data-row-id={`disk:${entry.id}`}>
                <span className="min-w-0 basis-full break-words text-foreground sm:flex-1 sm:basis-0 sm:truncate" title={entry.label}>{entry.issueId ? `${entry.issueId} · ` : ''}{entry.label}</span>
                <span className="font-mono-ui text-xs tabular-nums text-foreground">{formatDecimalBytes(entry.bytes)}</span>
                <span className="text-xs text-muted-foreground">{entry.keptUntil ? `until ${new Date(entry.keptUntil).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}` : 'until you remove it'}</span>
                {entry.actionId && (
                  <button type="button" className={ACTION_BUTTON} data-action={entry.actionId} onClick={() => onAction?.([{ action: 'remove-kept-volume', target: entry.id }])}>
                    {actionLabel(entry.actionId)}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {stackCandidates.length > 0 && (
        <div className="mt-4">
          <h3 className="mb-1 text-sm font-medium text-foreground">Closed-issue Docker stacks</h3>
          <ul className="m-0 list-none border-t border-border p-0">
            {stackCandidates.map((candidate) => {
              const stack = stacks.find((row) => row.issueId === candidate.issueId);
              return (
                <li key={`${candidate.issueId ?? ''}:${candidate.label}`} className="flex items-center gap-4 border-b border-border py-1.5 text-sm" data-row-id={`disk-stack:${candidate.issueId ?? candidate.label}`}>
                  <span className="min-w-0 flex-1 truncate text-foreground">{candidate.label}</span>
                  <span className="font-mono-ui text-xs tabular-nums text-foreground">{formatDecimalBytes(candidate.diskBytes)} disk</span>
                  <span className="font-mono-ui text-xs tabular-nums text-muted-foreground">{formatDecimalBytes(candidate.ramBytes)} RAM</span>
                  {stack && onTeardown && (
                    <button type="button" className={ACTION_BUTTON} onClick={() => onTeardown(stack)}>Tear down</button>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}

// Size bars are neutral (Broadsheet: no decorative color), as in the SPEC mockup.
const BAR_TRACK = { background: 'color-mix(in srgb, var(--muted-foreground) 14%, transparent)' };
const BAR_FILL = { background: 'color-mix(in srgb, var(--muted-foreground) 55%, transparent)' };

const ROW = 'grid grid-cols-[minmax(0,2.4fr)_minmax(80px,1fr)_80px_92px_190px] items-center gap-3.5 border-b border-border py-1.5 text-sm';

function SizeBar({ bytes, maxBytes }: { bytes: number; maxBytes: number }) {
  const width = Math.max(1, Math.round((bytes / maxBytes) * 100));
  return (
    <div className="h-1.5 overflow-hidden rounded-sm" style={BAR_TRACK} aria-hidden="true">
      <span className="block h-full rounded-sm" style={{ ...BAR_FILL, width: `${width}%` }} />
    </div>
  );
}

function SummaryRow({ rowId, title, subtitle, bytes, maxBytes, action }: {
  rowId: string;
  title: ReactNode;
  subtitle: string;
  bytes: number;
  maxBytes: number;
  action: ReactNode;
}) {
  return (
    <li className={ROW} data-row-id={rowId}>
      <div className="min-w-0">
        <div className="truncate text-foreground">{title}</div>
        <span className="block truncate font-mono-ui text-xs text-muted-foreground">{subtitle}</span>
      </div>
      <SizeBar bytes={bytes} maxBytes={maxBytes} />
      <div className="text-right font-mono-ui tabular-nums text-foreground">{formatDecimalBytes(bytes)}</div>
      <div />
      <div className="text-right">{action}</div>
    </li>
  );
}

function EntryRow({ entry, maxBytes, now, onAction }: {
  entry: DiskBreakdownEntry;
  maxBytes: number;
  now: number;
  onAction?: (items: ResourceActionRequestItem[]) => void;
}) {
  const path = entry.path === null ? null : shortenHome(entry.path);
  const nodeModules = entry.kind === 'workspace' && entry.nodeModulesBytes !== null && entry.nodeModulesBytes >= NODE_MODULES_SHOWN_MIN_BYTES
    ? ` · node_modules ${formatDecimalBytes(entry.nodeModulesBytes)}`
    : '';
  let tag: ReactNode = null;
  if (entry.closedIssue) tag = <span className={QUIET_TAG}>closed issue</span>;
  else if (entry.kind === 'docker' && entry.stale) {
    tag = <span className={QUIET_TAG} title="The Docker collector cannot read now; this is its last successful read">last read {clockUtc(entry.measuredAt)}</span>;
  }

  let action: ReactNode;
  if (entry.protected) {
    action = (
      <span className="inline-flex cursor-help items-center gap-1.5 text-xs text-muted-foreground" data-protected title={entry.protectedReason ?? 'Overdeck never deletes this.'}>
        <Lock className="h-3 w-3" aria-hidden="true" />
        Protected
      </span>
    );
  } else if (entry.actionId !== null) {
    const actionId = entry.actionId;
    const items: ResourceActionRequestItem[] = actionId === 'reclaim-venv' ? [{ action: actionId, target: entry.id }] : [{ action: actionId }];
    action = (
      <button type="button" className={ACTION_BUTTON} data-action={actionId} onClick={() => onAction?.(items)}>
        {actionLabel(actionId)}
      </button>
    );
  } else {
    action = <span className="text-xs text-muted-foreground">no reclaim action</span>;
  }

  return (
    <li className={ROW} data-row-id={`disk:${entry.id}`}>
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-foreground">{entry.label}</span>
          {tag}
        </div>
        {(path !== null || nodeModules) && (
          <span className="block truncate font-mono-ui text-xs text-muted-foreground">{path}{nodeModules}</span>
        )}
      </div>
      <SizeBar bytes={entry.bytes} maxBytes={maxBytes} />
      <div className="text-right font-mono-ui tabular-nums text-foreground">{formatDecimalBytes(entry.bytes)}</div>
      <div className="text-right text-xs text-muted-foreground">{entry.newestChange ? relativeTime(entry.newestChange, now) : ''}</div>
      <div className="text-right">{action}</div>
    </li>
  );
}
