import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AnimatePresence, domAnimation, LazyMotion, m } from 'framer-motion';
import { Info, AlertTriangle, CheckCircle2, XCircle } from 'lucide-react';
import { selectGodViewActivityFeed, type GodViewActivityEvent } from '../../hooks/useGodViewSocket';
import { useDashboardStore } from '../../lib/store';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { IssueAnchor } from '../issue-link/IssueAnchor';
import { FeedTooltip, type FeedTooltipAnchor } from './confluence/FeedTooltip';

/** News only (PAN-6732): an unfiltered read is mostly diagnostic rows, which recentActivity leaves out too. */
async function fetchActivityREST(): Promise<GodViewActivityEvent[]> {
  const res = await fetch('/api/activity?audience=feed,timeline&limit=200');
  if (!res.ok) throw new Error('Failed to fetch activity');
  return res.json() as Promise<GodViewActivityEvent[]>;
}

const EVENT_ICONS: Record<GodViewActivityEvent['level'], React.ReactNode> = {
  success: <CheckCircle2 className="w-3 h-3 shrink-0" />,
  error: <XCircle className="w-3 h-3 shrink-0" />,
  warn: <AlertTriangle className="w-3 h-3 shrink-0" />,
  info: <Info className="w-3 h-3 shrink-0" />,
};

const EVENT_COLORS: Record<GodViewActivityEvent['level'], string> = {
  success: 'var(--gv-green)',
  info: 'var(--gv-blue)',
  error: 'var(--gv-pink)',
  warn: 'var(--gv-amber)',
};

function isActivityForIssue(event: GodViewActivityEvent, issueId: string): boolean {
  if (event.issueId) {
    return event.issueId.toUpperCase() === issueId.toUpperCase();
  }

  if (!event.agentId) return false;
  return event.agentId.toLowerCase() === `agent-${issueId.toLowerCase()}`;
}

interface ActivityFeedProps {
  issueId?: string;
  onIssueHover?: (issueId: string) => void;
  onIssueSelect?: (issueId: string) => void;
}

interface HoveredFeedEvent {
  event: GodViewActivityEvent;
  anchor: FeedTooltipAnchor;
}

export function ActivityFeed({ issueId, onIssueHover, onIssueSelect }: ActivityFeedProps = {}) {
  const recentActivity = useDashboardStore(selectGodViewActivityFeed);
  const [hovered, setHovered] = useState<HoveredFeedEvent | null>(null);
  const { data: restActivity = [] } = useQuery({
    queryKey: ['god-view-activity'],
    queryFn: fetchActivityREST,
    refetchInterval: 30_000,
    staleTime: 5_000,
  });

  const latest = useMemo<GodViewActivityEvent[]>(() => {
    const byId = new Map<string, GodViewActivityEvent>();
    for (const event of [...recentActivity, ...restActivity]) {
      if (!issueId || isActivityForIssue(event, issueId)) byId.set(event.id, event);
    }
    return Array.from(byId.values()).sort(
      (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
    );
  }, [issueId, recentActivity, restActivity]);

  // New events can move a keyed row between pointerdown and click. Keep reading both feeds
  // while the pointer is down, but display the rows the user pressed.
  const [press, setPress] = useState<{ pointerId: number; events: GodViewActivityEvent[] } | null>(null);
  const events = press?.events ?? latest;
  useEffect(() => {
    if (!press) return;
    let frame: number | undefined;
    const release = () => setPress(null);
    const cancel = (event: PointerEvent) => {
      if (event.pointerId === press.pointerId) release();
    };
    const up = (event: PointerEvent) => {
      // Let the browser target the native click first, including when the pointer left the row.
      if (event.pointerId === press.pointerId) frame = requestAnimationFrame(release);
    };
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', cancel, true);
    window.addEventListener('blur', release);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', cancel, true);
      window.removeEventListener('blur', release);
    };
  }, [press]);

  return (
    <div className="flex flex-col gap-1 overflow-y-auto flex-1">
      <h3
        className="text-xs font-bold uppercase tracking-widest px-1 shrink-0"
        style={{ color: 'var(--gv-text-secondary)' }}
      >
        Activity
      </h3>
      <div className="flex flex-col gap-1 overflow-y-auto">
        {events.length === 0 ? (
          <div className="text-xs text-center py-4" style={{ color: 'var(--gv-text-dim)' }}>
            Awaiting events...
          </div>
        ) : (
          <LazyMotion features={domAnimation} strict>
            <AnimatePresence initial={false}>
              {events.map((event: GodViewActivityEvent) => {
                const color = EVENT_COLORS[event.level] || EVENT_COLORS.info;
                const icon = EVENT_ICONS[event.level] || EVENT_ICONS.info;
                const link = event.issueId
                  ? { issueId: event.issueId, onOpen: onIssueSelect && (() => onIssueSelect(event.issueId!)) }
                  : null;
                return (
                  <m.div
                    key={event.id}
                    initial={{ opacity: 0, x: 20 }}
                    animate={{ opacity: 1, x: 0 }}
                    exit={{ opacity: 0, x: -20 }}
                    transition={{ duration: 0.2 }}
                    data-issue={event.issueId ?? ''}
                    onPointerDown={({ pointerId, isPrimary, button }) => {
                      if (event.issueId && isPrimary && button === 0 && !press) setPress({ pointerId, events });
                    }}
                    onMouseEnter={({ currentTarget }) => {
                      if (!event.issueId) return;
                      const rect = currentTarget.getBoundingClientRect();
                      // .god-view is the containing block for the fixed tooltip (contain: paint).
                      const root = currentTarget.closest('.god-view')?.getBoundingClientRect();
                      onIssueHover?.(event.issueId);
                      setHovered({
                        event,
                        anchor: { left: rect.left - (root?.left ?? 0), top: rect.top - (root?.top ?? 0) },
                      });
                    }}
                    onMouseLeave={() => setHovered(null)}
                    onClick={() => {
                      if (event.issueId) onIssueSelect?.(event.issueId);
                    }}
                    className={`flex items-start gap-1.5 px-1 py-1 rounded ${event.issueId ? 'cursor-pointer' : ''}`}
                    style={{ background: 'rgba(255,255,255,0.02)' }}
                  >
                    <span className="mt-0.5 shrink-0" style={{ color }}>
                      {icon}
                    </span>
                    <div className="flex flex-col min-w-0 gap-0.5">
                      <div className="flex items-center gap-1">
                        <span
                          className="text-[10px] font-semibold gv-mono truncate"
                          style={{ color }}
                          title={event.source}
                        >
                          {event.source}
                        </span>
                        <span className="text-[9px] shrink-0" style={{ color: 'var(--gv-text-dim)' }}>
                          {formatRelativeTime(event.timestamp, new Date())}
                        </span>
                      </div>
                      <div className="flex items-center gap-1 min-w-0">
                        {link && (
                          <IssueAnchor
                            {...link}
                            className="text-[9px] px-1 py-0.5 rounded shrink-0 gv-mono"
                            style={{
                              color: 'var(--gv-text-secondary)',
                              background: 'rgba(255,255,255,0.04)',
                            }}
                          />
                        )}
                        <span
                          className="text-[10px] truncate leading-tight"
                          style={{ color: 'var(--gv-text-secondary)' }}
                          title={event.message}
                        >
                          {link ? <IssueAnchor {...link} className="block w-fit max-w-full truncate">{event.message}</IssueAnchor> : event.message}
                        </span>
                      </div>
                    </div>
                  </m.div>
                );
              })}
            </AnimatePresence>
          </LazyMotion>
        )}
      </div>
      {hovered && <FeedTooltip event={hovered.event} anchor={hovered.anchor} />}
    </div>
  );
}
