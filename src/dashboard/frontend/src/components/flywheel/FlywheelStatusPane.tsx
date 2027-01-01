/**
 * Status tab of the Flywheel rail (PAN-3964 FR-9, PAN-5283 WI-16). Renders
 * the derived status only, top to bottom: the health strip, the last tick the
 * loop printed and its freshness, the Needs-you action cards, how many issues are
 * in flight with the link to their steps in Work (PAN-8035), and the shipped-today timeline.
 */
import type { FlywheelDerivedStatus, FlywheelFreshness } from '@overdeck/contracts';
import { needsYouTick, shippedIssueCount } from '@overdeck/contracts';
import { useState } from 'react';

import type { AgentQuestionFeed } from '../../lib/agentQuestions';
import { formatAge } from '../../lib/flywheelApi';
import { workLink } from '../../lib/work/workRoute';
import { AppLink } from '../analytics/AppLink';
import { Tooltip, TooltipBody, TooltipProvider } from '../shared/Tooltip';
import { clockTime, FlywheelHealthStrip } from './FlywheelHealthStrip';
import { FlywheelNeedsYouCards, type NeedsYouJump } from './FlywheelNeedsYouCards';
import type { NeedsYouCard } from '../../lib/flywheelNeedsYou';
import { FlywheelShippedToday } from './FlywheelShippedToday';
import { EmptyState, StatusBadge } from './primitives';

export function freshnessLabel(freshness: FlywheelFreshness, at: string, nowMs: number): string {
  const lastTick = `last tick ${formatAge(at, nowMs)}`;
  // Past the loop's 20-minute sweep contract: the words say something is wrong.
  return freshness === 'stalled' ? `stalled — ${lastTick}` : lastTick;
}

/**
 * The age of the last tick: quiet text while the loop runs normally, a red
 * badge once it stalled (PAN-7926). Hover, focus or a tap explains the terms.
 */
export function FreshnessBadge({ freshness, at, nowMs }: { freshness: FlywheelFreshness; at: string; nowMs: number }) {
  const [open, setOpen] = useState(false);
  const label = freshnessLabel(freshness, at, nowMs);
  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip
        side="bottom"
        open={open}
        onOpenChange={setOpen}
        content={(
          <TooltipBody
            title={`Last tick at ${clockTime(at)}`}
            body="The loop ends each round of work with a tick."
            options={[
              ['Last tick', 'when the last round ended. Up to 20 minutes between ticks is normal.'],
              ['Live', 'the last tick is at most 1 minute old.'],
              ['Stalled', 'no tick for more than 20 minutes. The loop is stuck, or one step takes very long. Look at its conversation.'],
            ]}
          />
        )}
      >
        <button
          type="button"
          data-testid="flywheel-freshness"
          data-freshness={freshness}
          // The pseudo-element widens the tap area without moving the layout.
          className="relative inline-flex cursor-help items-center after:absolute after:-inset-2 focus:outline-none focus-visible:ring-1 focus-visible:ring-primary"
          // A tap opens it: without preventDefault, Radix closes on click.
          onClick={(event) => { event.preventDefault(); setOpen(true); }}
        >
          {freshness === 'stalled'
            ? <StatusBadge tone="destructive">{label}</StatusBadge>
            : <span className="text-[11px] text-muted-foreground">{label}</span>}
        </button>
      </Tooltip>
    </TooltipProvider>
  );
}

/**
 * The heading of this section and the page header (D17): every in-flight card, then the
 * issues shipped today (PAN-7629), which are fewer than the Deploy and Done-today cards
 * when one issue merged twice. The owner chip on each card says which ones the loop drives.
 */
export function inFlightCountLabel(status: Pick<FlywheelDerivedStatus, 'inFlight' | 'shipped'>): string {
  return `${status.inFlight.length} in flight · ${shippedIssueCount(status)} shipped today`;
}

interface FlywheelStatusPaneProps {
  status: FlywheelDerivedStatus | undefined;
  unreachable: boolean;
  nowMs: number;
  onNavigateIssue?: (issueId: string) => void;
  onNeedsYouClick?: (card: NeedsYouCard) => void;
  needsYouJump?: NeedsYouJump | null;
  questions?: AgentQuestionFeed;
}

export function FlywheelStatusPane({ status, unreachable, nowMs, onNavigateIssue, onNeedsYouClick, needsYouJump, questions }: FlywheelStatusPaneProps) {
  if (unreachable && !status) {
    return <EmptyState title="Can't reach the server — retrying" detail="The flywheel's state is unknown, not gone. This pane retries every few seconds." />;
  }
  if (!status) {
    return <div className="py-6 text-center text-sm text-muted-foreground">Loading flywheel status…</div>;
  }

  const conv = status.conversation;
  const tick = status.lastTick;

  return (
    <div className="space-y-4" data-testid="flywheel-status-pane">
      {unreachable && (
        <p className="text-xs text-destructive" role="status">Can&apos;t reach the server — retrying. Showing the last status.</p>
      )}

      {status.health && <FlywheelHealthStrip health={status.health} nowMs={nowMs} />}

      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs">
        <dt className="text-muted-foreground">Run</dt>
        <dd className="text-foreground" data-testid="flywheel-run-state">{status.run}</dd>
        {conv && (
          <>
            <dt className="text-muted-foreground">Conversation</dt>
            <dd className="font-mono text-foreground">{conv.name} · {conv.harness ?? '—'} · {conv.model ?? '—'}</dd>
          </>
        )}
        <dt className="text-muted-foreground">Project</dt>
        <dd className="truncate font-mono text-foreground" title={status.projectRoot}>{status.projectRoot}</dd>
        {status.orderBook && (
          <>
            <dt className="text-muted-foreground">Order book</dt>
            <dd className="text-foreground" data-testid="flywheel-status-order-book">
              {status.orderBook.name} <span className="font-mono text-muted-foreground">({status.orderBook.id})</span> · {status.orderBook.landed}/{status.orderBook.total} landed
            </dd>
          </>
        )}
      </dl>

      {status.run === 'idle' ? (
        <EmptyState
          title={<>No flywheel running — Start it from the conversation pane&apos;s toolbar, or run <code className="rounded-sm bg-muted px-1.5 py-0.5 font-mono text-xs">pan flywheel start</code></>}
          detail="Nothing is stored between runs: this pane fills in from the loop's tick markers once it starts."
        />
      ) : status.run === 'paused' ? (
        <EmptyState
          title="Paused — Resume to continue"
          detail="The conversation and its transcript are kept. Resume respawns it and re-sends /pan-flywheel."
        />
      ) : !tick ? (
        <EmptyState title="Running — waiting for the first tick" detail="The loop prints a flywheel-tick line at the end of every tick." />
      ) : null}

      {tick && (
        <section aria-label="Last tick" className="space-y-2">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-foreground" data-testid="flywheel-last-tick">
              tick {tick.tick} · {tick.phase} · {tick.pick ? <span className="font-mono">{tick.pick}</span> : 'no pick'}
            </span>
            {/* The freshness carries the age; without it the bare age does. */}
            {status.freshness && status.run === 'running'
              ? <FreshnessBadge freshness={status.freshness} at={tick.at} nowMs={nowMs} />
              : <span className="text-xs text-muted-foreground" title={tick.at}>{formatAge(tick.at, nowMs)}</span>}
          </div>
        </section>
      )}

      {!tick && status.previousRun && (
        <p className="text-xs text-muted-foreground" data-testid="flywheel-previous-run">
          Previous run ended at tick {status.previousRun.lastTick.tick}
          {status.previousRun.stoppedCleanly ? ' after a clean stop' : ' without a clean stop'} ({formatAge(status.previousRun.lastTick.at, nowMs)}).
          {' '}Its open needs-you items stay listed until this run&apos;s first tick.
        </p>
      )}

      <FlywheelNeedsYouCards
        tick={needsYouTick(status)}
        inFlight={status.inFlight}
        nowMs={nowMs}
        onNavigateIssue={onNavigateIssue}
        onNeedsYouClick={onNeedsYouClick}
        jump={needsYouJump}
        feed={questions}
      />

      <section aria-label="In-flight issues">
        <h3 className="mb-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground" data-testid="flywheel-board-count">
          {inFlightCountLabel(status)}
        </h3>
        {status.inFlight.length === 0 && !status.shipped?.merges.length && (
          <p className="mb-2 text-xs text-muted-foreground">No feature workspaces in this project.</p>
        )}
        <AppLink href={workLink('board', { show: 'flywheel' })} data-testid="flywheel-work-link" className="text-xs font-medium text-foreground underline decoration-muted-foreground/60 underline-offset-2 hover:decoration-foreground">
          Show the steps in Work
        </AppLink>
      </section>

      {status.shipped && <FlywheelShippedToday events={status.shipped.events} />}
    </div>
  );
}
