/**
 * PAN-2908 · C-CONVO — the peek (level 1 · glance).
 *
 * Hover any row/card (350ms intent delay) and a quick-look pops up: phase
 * dots, the word, headline and sentence of the state, how long it took so far, the last thing the agent said, and
 * action hints — without navigating or losing your place. Hovering the peek pins it;
 * Esc or leaving closes. Same data as every other surface (the store), no
 * new fetches. A click closes it, because it opens the issue itself, and a touch
 * screen has no hover, so nothing pops up there (PAN-8027).
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useDashboardStore, selectBackendPanes, selectMemoryObservations, selectDerivedIssueState } from '../../lib/store';
import type { Issue } from '../../types';
import type { AgentSnapshot } from '@overdeck/contracts';
import { derivePipelineState } from '../../lib/issuePipelineState';
import { phaseRailState, planSkippedReason } from '../../lib/simple/phases';
import { useIssueStanding } from '../CommandDeck/useIssueStanding';
import { IssueTimes } from '../issue-times/IssueTimes';
import { useIssueTimes } from '../issue-times/useIssueTimes';
import { PhaseDots } from '../issue-detail/PhaseDots';
import { cn } from '../../lib/utils';

const INTENT_DELAY_MS = 350;
/** Room that the card needs below the pointer; with less it opens above. */
const CARD_ROOM = 320;

function lastSaid(observations: { narrative?: string; summary?: string; timestamp: string }[]): string | null {
  const latest = [...observations].sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0];
  const text = latest?.narrative || latest?.summary;
  return text ? text.slice(0, 140) : null;
}

function PeekCard({ issueId, x, y, onPin, pinned, onDock }: {
  issueId: string;
  x: number;
  y: number;
  onPin: (pinned: boolean) => void;
  pinned: boolean;
  onDock?: (issueId: string) => void;
}) {
  const issuesRaw = useDashboardStore((s) => s.issuesRaw);
  const agentsById = useDashboardStore((s) => s.agentsById);
  const derived = useDashboardStore(selectDerivedIssueState(issueId));
  const panes = useDashboardStore(selectBackendPanes(issueId));
  const observations = useDashboardStore(selectMemoryObservations(issueId));
  // The row's own words, so the card never says something else than the row it belongs to.
  const times = useIssueTimes(issueId, useIssueStanding(issueId));

  const model = useMemo(() => {
    const issue = ((issuesRaw as Issue[]) ?? []).find((i) => i.identifier.toLowerCase() === issueId.toLowerCase());
    if (!issue) return null;
    const agents = (Object.values(agentsById ?? {}) as AgentSnapshot[]).filter(
      (a) => a.issueId?.toLowerCase() === issue.identifier.toLowerCase(),
    );
    const primary = agents.find((a) => a.status === 'running' || a.status === 'starting') ?? agents[0];
    const pipelineState = derivePipelineState({
      derived: derived ?? null,
      panes,
      issueCanonicalState: issue.state ?? issue.status ?? null,
    });
    const rail = phaseRailState(pipelineState, derived?.plan);
    return { issue, primary, rail };
  }, [issuesRaw, agentsById, issueId, derived, panes]);

  if (!model) return null;
  const { text, headline, sentence, needsYou } = times.words;
  const said = lastSaid(observations ?? []);

  return (
    <div
      data-component="issue-peek"
      // Above a dialog (100), because a list of issues can stand in one.
      className="fixed z-[110] w-[380px] overflow-hidden rounded-2xl border border-input bg-popover font-body text-popover-foreground shadow-2xl"
      // Wholly below the pointer or wholly above it: a card over the pointer would take the click on the row (PAN-8027).
      style={{
        left: Math.max(8, Math.min(x + 14, window.innerWidth - 400)),
        ...(y + CARD_ROOM > window.innerHeight ? { bottom: window.innerHeight - y + 12 } : { top: y + 12 }),
      }}
      onMouseEnter={() => onPin(true)}
      onMouseLeave={() => onPin(false)}
      // For React the card is inside the row: a press on it is not one on the row.
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        event.preventDefault();
      }}
    >
      <div className="flex items-center gap-2 border-b border-border px-3.5 py-2.5">
        <span className="font-mono text-[11px] text-muted-foreground">{issueId}</span>
        <span className="truncate text-xs font-medium">{model.issue.title}</span>
        <span className="ml-auto flex-none text-[10px] text-muted-foreground">{pinned ? 'pinned' : 'peek'}</span>
      </div>
      <div className="space-y-2 px-3.5 py-3">
        <div className="flex items-center gap-2.5">
          <PhaseDots rail={model.rail} skippedReason={planSkippedReason(derived?.plan)} />
          <span data-testid="issue-peek-state" className={cn('min-w-0 text-[12px] font-medium', needsYou && 'text-state-needs-you')}>{text}</span>
        </div>
        {headline !== text && <div data-testid="issue-peek-headline" className="text-[12px] leading-snug">{headline}</div>}
        <div data-testid="issue-peek-sentence" className="text-[12px] leading-snug text-muted-foreground">{sentence}</div>
        <IssueTimes model={times} />
        {said && (
          <div className="rounded-lg border border-border bg-card px-2.5 py-2 text-[11.5px] leading-snug">
            <span className="mb-0.5 block text-[9.5px] uppercase tracking-wide text-muted-foreground">last said</span>
            {said}
          </div>
        )}
      </div>
      <div className="flex items-center gap-3 border-t border-border bg-muted/40 px-3.5 py-2 text-[10.5px] text-muted-foreground">
        <span><b className="font-medium text-foreground">click</b> open</span>
        {onDock && (
          <button
            type="button"
            className="text-info-foreground hover:underline"
            onClick={() => onDock(issueId)}
            data-peek-dock={issueId}
          >
            pop into dock
          </button>
        )}
        <span className="ml-auto">esc closes</span>
      </div>
    </div>
  );
}

export function IssuePeek({ issueId, children, onDock, className }: {
  issueId: string;
  children: ReactNode;
  onDock?: (issueId: string) => void;
  /** The box around the children; without it there is none (`display: contents`). */
  className?: string;
}) {
  const [visible, setVisible] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setVisible(false); setPinned(false); }
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, []);

  const show = visible || pinned;
  return (
    <div
      className={className ?? 'contents'}
      // Capture: the control inside may stop its click from coming up here.
      // For React the card is in here too, and hiding it now would lose the click on its own button.
      onClickCapture={(event) => {
        if (!event.currentTarget.contains(event.target as Node)) return;
        if (timer.current) clearTimeout(timer.current);
        setVisible(false);
        setPinned(false);
      }}
      onMouseEnter={(event) => {
        if (!window.matchMedia?.('(hover: hover)').matches) return; // a tap sends mouseenter too
        const { clientX, clientY } = event;
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => {
          setPos({ x: clientX, y: clientY });
          setVisible(true);
        }, INTENT_DELAY_MS);
      }}
      onMouseLeave={() => {
        if (timer.current) clearTimeout(timer.current);
        // brief grace so the pointer can travel into the peek to pin it
        setTimeout(() => { if (!pinned) setVisible(false); }, 140);
      }}
    >
      {children}
      {/* In the body: a list that moves its rows with a transform would place and cover a fixed child wrongly. */}
      {show && createPortal(
        <PeekCard
          issueId={issueId}
          x={pos.x}
          y={pos.y}
          pinned={pinned}
          onPin={(value) => { setPinned(value); if (!value) setVisible(false); }}
          onDock={onDock}
        />,
        document.body,
      )}
    </div>
  );
}
