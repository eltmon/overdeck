import { useId, type ReactNode } from 'react';

import { cn } from '../../lib/utils';
import { IssueAnchor, keepBrowserMenu } from '../issue-link/IssueAnchor';
import { TrackerButton } from '../issue-link/TrackerButton';
import PhaseGlyph, { type PhaseGlyphPhase } from './PhaseGlyph';
import { IssuePeek } from '../issue-detail/IssuePeek';
import { useConvoDock } from '../../lib/convoDock';

export type IssueRowVariant = 'pipeline' | 'command-deck';
export type IssueRowPriority = 'urgent' | 'high' | 'medium' | 'low';

export type IssueRowProject = {
  name: ReactNode;
  markClassName?: string;
};

export type IssueRowAgent = {
  name?: ReactNode;
  sub?: ReactNode;
};

export type IssueRowLedger = {
  runtime?: ReactNode;
  cost?: ReactNode;
};

export type IssueRowAssignee = {
  name: string;
};

export type IssueRowProps = {
  issueId: string;
  /** Canonical tracker URL (e.g. the issue's Linear/GitHub `url`). When omitted,
   *  a GitHub URL is derived from the issue id for known GitHub-tracked prefixes. */
  trackerUrl?: string;
  phase: PhaseGlyphPhase;
  priority: IssueRowPriority;
  title: ReactNode;
  project?: IssueRowProject;
  labels?: ReactNode[];
  verbBadge?: ReactNode;
  /** PAN-1692: extra badge rendered after the title (e.g. the auto-merge chip). */
  trailingBadge?: ReactNode;
  /** What the issue waits for and its times, before the project and the labels (PAN-7616). */
  stateLine?: ReactNode;
  agent?: IssueRowAgent;
  ledger?: IssueRowLedger;
  assignee?: IssueRowAssignee;
  variant?: IssueRowVariant;
  /** PAN-1234: keyboard navigation focus indicator. */
  focused?: boolean;
  onOpen?: (issueId: string) => void;
  onContextMenu?: () => void;
  /** PAN-2908 C-CONVO: hover quick-look peek (level 1 · glance). */
  peek?: boolean;
  actionMenu?: ReactNode;
  className?: string;
};

const GRID_TEMPLATES = {
  // PAN-1234: visual contract from PRD §4.1 — fixed columns keep the row
  // geometry predictable and testable. The action menu is positioned
  // absolutely so it does not add an implicit eighth column.
  // PAN-7061: the row only grids from @[1100px], which needs an @container
  // ancestor (PipelineView marks its section). Without one it stays flex and
  // always uses the narrow, stacked layout.
  pipeline: '14px 92px 14px 1fr 220px 84px 26px',
  'command-deck': '14px 92px 14px 1fr 220px 84px 26px',
} satisfies Record<IssueRowVariant, string>;

const ROW_CLASSES = {
  pipeline: 'gap-x-[10px] gap-y-[6px] @[1100px]:gap-[14px] py-[10px] pl-[18px] pr-[22px]',
  'command-deck': 'gap-x-[10px] gap-y-[6px] @[1100px]:gap-[12px] py-[9px] pl-[18px] pr-[22px]',
} satisfies Record<IssueRowVariant, string>;

const PRIORITY_BORDER_CLASSES = {
  urgent: 'before:bg-destructive',
  high: 'before:bg-warning',
  medium: 'before:bg-[rgb(255_255_255_/_22%)]',
  low: 'before:bg-transparent',
} satisfies Record<IssueRowPriority, string>;

const AVATAR_TONE_CLASSES = [
  'bg-primary text-primary-foreground',
  'bg-warning text-warning-foreground',
  'bg-success text-success-foreground',
  'bg-info text-info-foreground',
  'bg-destructive text-destructive-foreground',
] as const;

function hashString(value: string) {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return hash;
}

function avatarInitials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const source = parts.length > 1 ? `${parts[0][0]}${parts[1][0]}` : name.slice(0, 2);
  return source.toUpperCase();
}

export default function IssueRow({
  issueId,
  trackerUrl,
  phase,
  priority,
  title,
  project,
  labels = [],
  verbBadge,
  trailingBadge,
  stateLine,
  agent,
  ledger,
  assignee,
  variant = 'pipeline',
  focused = false,
  onOpen,
  onContextMenu,
  actionMenu,
  className,
  peek = false,
}: IssueRowProps) {
  const avatarName = assignee?.name ?? issueId;
  const avatarTone = AVATAR_TONE_CLASSES[hashString(avatarName) % AVATAR_TONE_CLASSES.length];
  const hasLedger = Boolean(ledger?.runtime || ledger?.cost);
  const hasAgent = Boolean(agent?.name);
  const gridTemplateColumns = GRID_TEMPLATES[variant];
  const open = () => onOpen?.(issueId);
  // The row is a plain box for the mouse; the title link is its Tab stop (PAN-8429).
  const link = { issueId, onOpen: onOpen && open };
  const stateId = useId();

  const addToDock = useConvoDock((state) => state.add);
  const row = (
    <div
      data-component="issue-row"
      data-issue-id={issueId}
      data-phase={phase}
      data-priority={priority}
      data-variant={variant}
      className={cn(
        'group relative flex w-full flex-wrap items-center border-b border-border text-left transition-colors duration-200 last:border-b-0 hover:bg-accent before:absolute before:bottom-[8px] before:left-[10px] before:top-[8px] before:w-[2px] before:rounded-[2px] @[1100px]:grid',
        ROW_CLASSES[variant],
        PRIORITY_BORDER_CLASSES[priority],
        focused && 'ring-2 ring-primary z-10',
        className,
      )}
      style={{ gridTemplateColumns }}
      onClick={open}
      onContextMenu={(event) => {
        if (!onContextMenu) return;
        event.preventDefault();
        event.stopPropagation();
        onContextMenu();
      }}
    >
      <span aria-hidden="true" className="hidden @[1100px]:block" />
      {/* The ID leads to the issue in Overdeck (PAN-8027); the tracker has a button of its own. */}
      <span className="flex min-w-0 shrink-0 items-center gap-[4px]">
        <IssueAnchor {...link} tabIndex={-1} onContextMenu={keepBrowserMenu} className="truncate font-mono text-[11px] leading-none tracking-[0.02em] text-muted-foreground" />
        <TrackerButton issueId={issueId} url={trackerUrl} className="-my-[4px]" />
      </span>
      <PhaseGlyph phase={phase} />
      <span className="order-last min-w-0 basis-full @[1100px]:order-none">
        <span className="flex min-w-0 flex-wrap items-center gap-[8px] @[1100px]:flex-nowrap">
          <span className="line-clamp-2 basis-full text-[13px] leading-[1.35] text-foreground @[1100px]:block @[1100px]:basis-auto @[1100px]:truncate @[1100px]:leading-none"><IssueAnchor
              {...link}
              aria-label={typeof title === 'string' ? `${issueId} ${title}` : undefined}
              aria-describedby={stateId}
              // The link is cut itself, so its focus ring stays whole (PAN-8429).
              className="line-clamp-2 w-fit max-w-full -outline-offset-2 @[1100px]:block @[1100px]:truncate"
            >
              {title}
            </IssueAnchor></span>
          {verbBadge && <span className="shrink-0">{verbBadge}</span>}
          {trailingBadge && <span className="shrink-0">{trailingBadge}</span>}
        </span>
        <span id={stateId} className="mt-[7px] flex min-w-0 flex-wrap items-center gap-[6px] text-[11px] leading-none text-muted-foreground">
          {stateLine}
          {project && (
            <span className="inline-flex min-w-0 items-center gap-[6px]">
              <span className={cn('h-[14px] w-[14px] shrink-0 rounded-[3px] bg-muted', project.markClassName)} />
              <span className="truncate">{project.name}</span>
            </span>
          )}
          {project && labels.length > 0 && (
            <span className="h-[3px] w-[3px] rounded-full bg-muted-foreground/50" />
          )}
          {labels.map((label, index) => (
            <span
              key={index}
              className="rounded-[var(--radius-sm)] border border-border bg-muted px-[6px] py-[1px] text-[10px] font-medium leading-none text-muted-foreground"
            >
              {label}
            </span>
          ))}
        </span>
      </span>
      <span className="flex min-w-0 flex-1 items-baseline gap-[8px] font-mono leading-none @[1100px]:block">
        <span
          data-component="issue-row-agent-name"
          className={cn(
            'block truncate text-[11px]',
            hasAgent ? 'text-foreground' : 'font-sans italic text-muted-foreground',
          )}
        >
          {agent?.name ?? 'Unassigned'}
        </span>
        <span className="block truncate text-[10px] text-muted-foreground @[1100px]:mt-[3px]">
          {agent?.sub ?? '—'}
        </span>
      </span>
      <span
        data-component="issue-row-ledger"
        className={cn(
          'min-w-0 text-right font-mono leading-none [font-variant-numeric:tabular-nums]',
          !hasLedger && 'opacity-55',
        )}
      >
        <span className="block truncate text-[11px] text-muted-foreground">{ledger?.runtime ?? '—'}</span>
        <span className="mt-[2px] block truncate text-[10px] text-signal-cost-foreground">{ledger?.cost ?? '—'}</span>
      </span>
      <span
        data-component="issue-row-avatar"
        className={cn(
          'flex h-[22px] w-[22px] items-center justify-center rounded-full border border-border text-[9px] font-semibold leading-none',
          avatarTone,
        )}
      >
        {avatarInitials(avatarName)}
      </span>
      {actionMenu ? (
        <span
          className="absolute right-[22px] top-[8px] @[1100px]:top-1/2 @[1100px]:-translate-y-1/2"
          onClick={(event) => event.stopPropagation()}
        >
          <span
            data-component="issue-row-action-menu"
            className="opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
          >
            {actionMenu}
          </span>
        </span>
      ) : null}
    </div>
  );
  return peek ? (
    <IssuePeek issueId={issueId} onDock={addToDock}>
      {row}
    </IssuePeek>
  ) : row;
}
