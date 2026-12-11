import { cn } from '../../lib/utils';

export type VerbBadgeVariant =
  | 'WORK RUNNING'
  | 'REVIEW RUNNING'
  | 'SHIP RUNNING'
  | 'STRIKE RUNNING'
  | 'PLANNING'
  | 'INPUT'
  | 'READY TO MERGE'
  | 'MERGED'
  | 'MERGED · NEEDS CLOSE-OUT'
  | 'CLOSED'
  | 'CHANGES REQUESTED'
  | 'MERGE BLOCKED'
  | 'CI BLOCKED'
  | 'STUCK · Nh'
  | 'UNREACHABLE'
  | 'QUEUED FOR PLAN'
  | 'READY'
  | 'STOPPED'
  | 'AWAITING REVIEW'
  | 'DRAFT PR'
  | 'PR OUTSIDE PIPELINE'
  | 'AGENT IDLE'
  | 'WORK STARTING'
  | 'WORK STOPPED'
  | 'PLAN READY'
  | 'PLAN RELEASED'
  | 'NO AGENT';

type StaticVerbBadgeVariant = Exclude<VerbBadgeVariant, 'STUCK · Nh'>;

type VerbBadgeConfig = {
  label: string;
  className: string;
  pulse: boolean;
};

const STATIC_VARIANTS = {
  'WORK RUNNING': {
    label: 'WORK RUNNING',
    className: 'badge-bg-info badge-border-info text-info-foreground',
    pulse: true,
  },
  'REVIEW RUNNING': {
    label: 'REVIEW RUNNING',
    className: 'badge-bg-warning badge-border-warning text-warning-foreground',
    pulse: true,
  },
  'SHIP RUNNING': {
    label: 'SHIP RUNNING',
    className: 'badge-bg-signal-review badge-border-signal-review text-signal-review-foreground',
    pulse: true,
  },
  'STRIKE RUNNING': {
    label: 'STRIKE RUNNING',
    // Bright orange — distinct from WORK RUNNING (blue), REVIEW RUNNING (amber),
    // SHIP RUNNING (purple). Inline because Tailwind theme tokens don't yet have
    // a dedicated "strike" signal slot.
    className: 'border-[#ff6a00] bg-[#ff6a00]/15 text-[#ff6a00]',
    pulse: true,
  },
  PLANNING: {
    label: 'PLANNING',
    className: 'badge-bg-signal-review badge-border-signal-review text-signal-review-foreground',
    pulse: true,
  },
  INPUT: {
    label: 'INPUT',
    className: 'badge-bg-warning badge-border-warning text-warning-foreground',
    pulse: true,
  },
  'READY TO MERGE': {
    label: 'READY TO MERGE',
    className: 'badge-bg-success badge-border-success text-success-foreground',
    pulse: false,
  },
  MERGED: {
    label: 'MERGED',
    className: 'badge-bg-success badge-border-success text-success-foreground',
    pulse: false,
  },
  'MERGED · NEEDS CLOSE-OUT': {
    label: 'MERGED · NEEDS CLOSE-OUT',
    className: 'badge-bg-success badge-border-success text-success-foreground',
    pulse: false,
  },
  CLOSED: {
    label: 'CLOSED',
    className: 'bg-transparent border-border text-muted-foreground',
    pulse: false,
  },
  'CHANGES REQUESTED': {
    label: 'CHANGES REQUESTED',
    className: 'badge-bg-destructive badge-border-destructive text-destructive-foreground',
    pulse: false,
  },
  'MERGE BLOCKED': {
    label: 'MERGE BLOCKED',
    className: 'badge-bg-destructive badge-border-destructive text-destructive-foreground',
    pulse: false,
  },
  'CI BLOCKED': {
    label: 'CI BLOCKED',
    className: 'badge-bg-warning badge-border-warning text-warning-foreground',
    pulse: false,
  },
  UNREACHABLE: {
    label: 'UNREACHABLE',
    className: 'badge-bg-destructive badge-border-destructive text-destructive-foreground',
    pulse: false,
  },
  'QUEUED FOR PLAN': {
    label: 'QUEUED FOR PLAN',
    className: 'bg-transparent border-border text-muted-foreground',
    pulse: false,
  },
  READY: {
    label: 'READY',
    className: 'badge-bg-info badge-border-info text-info-foreground',
    pulse: false,
  },
  STOPPED: {
    label: 'STOPPED',
    // PAN-1985: distinct neutral tone so a stopped-but-resumable agent
    // reads differently from WORK RUNNING (which would be misleading).
    className: 'bg-transparent border-muted-foreground/40 text-muted-foreground',
    pulse: false,
  },
  'AWAITING REVIEW': {
    label: 'AWAITING REVIEW',
    className: 'bg-transparent border-border text-muted-foreground',
    pulse: false,
  },
  'DRAFT PR': {
    label: 'DRAFT PR',
    className: 'bg-transparent border-border text-muted-foreground',
    pulse: false,
  },
  'PR OUTSIDE PIPELINE': {
    label: 'PR OUTSIDE PIPELINE',
    className: 'badge-bg-warning badge-border-warning text-warning-foreground',
    pulse: false,
  },
  'AGENT IDLE': {
    label: 'AGENT IDLE',
    className: 'bg-transparent border-border text-muted-foreground',
    pulse: false,
  },
  'WORK STARTING': {
    label: 'WORK STARTING',
    className: 'bg-transparent border-border text-muted-foreground',
    pulse: false,
  },
  'WORK STOPPED': {
    label: 'WORK STOPPED',
    className: 'bg-transparent border-muted-foreground/40 text-muted-foreground',
    pulse: false,
  },
  'PLAN READY': {
    label: 'PLAN READY',
    className: 'badge-bg-info badge-border-info text-info-foreground',
    pulse: false,
  },
  'PLAN RELEASED': {
    label: 'PLAN RELEASED',
    className: 'bg-transparent border-border text-muted-foreground',
    pulse: false,
  },
  'NO AGENT': {
    label: 'NO AGENT',
    className: 'bg-transparent border-border text-muted-foreground',
    pulse: false,
  },
} satisfies Record<StaticVerbBadgeVariant, VerbBadgeConfig>;

const STUCK_CONFIG = {
  className: 'badge-bg-destructive badge-border-destructive text-destructive-foreground',
  pulse: false,
} satisfies Omit<VerbBadgeConfig, 'label'>;

type StaticVerbBadgeProps = {
  variant: StaticVerbBadgeVariant;
  hours?: never;
  className?: string;
};

type StuckVerbBadgeProps = {
  variant: 'STUCK · Nh';
  hours: number;
  className?: string;
};

export type VerbBadgeProps = StaticVerbBadgeProps | StuckVerbBadgeProps;

export default function VerbBadge(props: VerbBadgeProps) {
  const config = props.variant === 'STUCK · Nh'
    ? { ...STUCK_CONFIG, label: `STUCK · ${props.hours}h` }
    : STATIC_VARIANTS[props.variant];

  return (
    <span
      data-component="verb-badge"
      data-variant={props.variant}
      className={cn(
        'inline-flex items-center gap-[5px] rounded-[var(--radius-sm)] border px-[6px] py-[2px] text-[10px] font-medium uppercase leading-none tracking-[0.05em]',
        config.className,
        props.className,
      )}
    >
      {config.pulse && (
        <span
          aria-hidden="true"
          className="h-[6px] w-[6px] rounded-full bg-current pulse"
        />
      )}
      <span>{config.label}</span>
    </span>
  );
}
