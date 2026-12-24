/**
 * PAN-6327 · the pickup panel: the full pickup controls for ONE issue.
 *
 * It says in one sentence whether the Flywheel will pick the issue up
 * (`pickupStatus`), then lists what pickup needs ("It needs all three": Ready,
 * Planned, Released), the operator's own calls ("Your call": Its turn, Park),
 * and how the issue merges ("When it merges": Blocks main). Release and Recall
 * are offered only before pickup (D-12). There is no planning-mode control:
 * nothing read it (D-7).
 *
 * Presentational over `usePickupState`: the caller owns the one copy of the
 * pickup state and passes it in, so the header chip, the Overview section and
 * the backlog side panel render the same panel.
 */
import type { ReactNode } from 'react';
import { Check, ExternalLink, Undo2 } from 'lucide-react';

import { isEndedAgent } from '../../lib/agentConversation';
import { selectAgents, useDashboardStore } from '../../lib/store';
import { cn } from '../../lib/utils';
import { pickupStatus, type PickupStage } from './pickupStatus';
import type { PickupStateHook } from './usePickupState';

export interface PickupPanelProps {
  issueId: string;
  pickup: PickupStateHook;
  stage: PickupStage;
  /** 'issue': the issue header owns the filled button, so Release is outlined. 'backlog': Release is the filled button. */
  host: 'issue' | 'backlog';
  /** Open the plan. Issue host: switch to the Plan tab. Omitted: the "Read the plan" link is not rendered. */
  onReadPlan?: () => void;
  /** Open the issue on its tracker (the objection write-up). Omitted: the link is not rendered. */
  onOpenIssueBrowser?: (issueId: string) => void;
}

const HEADING_CLASS = 'mb-[4px] mt-[14px] text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground';
const SENTENCE_CLASS = 'text-[12px] leading-[1.45] text-muted-foreground';
const BUTTON_BASE = 'inline-flex h-[26px] items-center gap-[6px] whitespace-nowrap rounded-[var(--radius)] px-[9px] text-[12px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60';
const OUTLINE_CLASS = cn(BUTTON_BASE, 'border border-border text-body-foreground hover:bg-accent hover:text-foreground');
const FILL_CLASS = cn(BUTTON_BASE, 'bg-primary text-primary-foreground hover:opacity-90');
const GHOST_CLASS = cn(BUTTON_BASE, 'px-[6px] text-muted-foreground hover:bg-accent hover:text-foreground');
const LINK_CLASS = 'text-[12px] text-muted-foreground underline underline-offset-2 transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60';

/** A switch without a chip: the track and the thumb (markup from the old strip's SwitchChip). */
function PanelSwitch({ label, on, trackOn, disabled, onToggle }: {
  label: string; on: boolean; trackOn: string; disabled: boolean; onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={onToggle}
      className="inline-flex shrink-0 items-center p-[2px] disabled:cursor-not-allowed disabled:opacity-60"
    >
      <span aria-hidden className={cn('relative block h-[14px] w-[24px] rounded-full border', on ? cn(trackOn, 'border-transparent') : 'border-border bg-muted')}>
        <span className={cn('absolute top-[2px] h-[8px] w-[8px] rounded-full transition-[left] duration-150 motion-reduce:transition-none', on ? 'left-[12px] bg-background' : 'left-[2px] bg-muted-foreground')} />
      </span>
    </button>
  );
}

function Row({ name, sentence, met, below, control }: {
  name: string; sentence: ReactNode; met?: boolean; below?: ReactNode; control?: ReactNode;
}) {
  return (
    <div className="flex items-start gap-[10px] py-[6px]" data-pickup-row={name}>
      {met !== undefined ? (
        <span aria-hidden className="mt-[2px] flex h-[14px] w-[14px] shrink-0 items-center justify-center">
          {met
            ? <Check className="h-[14px] w-[14px] text-success-foreground" />
            : <span className="h-2 w-2 rounded-full border-[1.5px] border-current text-muted-foreground" />}
        </span>
      ) : null}
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-foreground">{name}</div>
        <div className={SENTENCE_CLASS}>{sentence}</div>
        {below}
      </div>
      {control ? <div className="shrink-0 pt-[1px]">{control}</div> : null}
    </div>
  );
}

function usePlanningLive(issueId: string): boolean {
  const id = issueId.toUpperCase();
  return useDashboardStore((s) => selectAgents(s).some((agent) =>
    agent.issueId?.toUpperCase() === id && agent.role === 'plan' && !isEndedAgent(agent)));
}

const TURN_OPTIONS = [
  { value: 'auto', label: 'In order' },
  { value: 'promote', label: 'First' },
  { value: 'vetoed', label: 'Never' },
] as const;

function turnHint(gate: 'auto' | 'promote' | 'vetoed', inSequence: boolean, rank: number | null): string {
  if (!inSequence) return 'Not ranked yet. You can set its turn after the next sequencer pass.';
  if (gate === 'promote') return 'First: picked up ahead of its rank.';
  if (gate === 'vetoed') return 'Never: the Flywheel does not plan or start it.';
  return typeof rank === 'number' ? `In order: picked up when rank ${rank} comes up.` : 'In order.';
}

export function PickupPanel({ issueId, pickup, stage, host, onReadPlan, onOpenIssueBrowser }: PickupPanelProps) {
  const planningLive = usePlanningLive(issueId);
  const { facts, busy, inSequence, rank, autoPickupBacklog, activeBookMember, constraint } = pickup;
  const status = pickupStatus(facts, { stage, rank, autoPickupBacklog, activeBookMember, constraint });

  const verdict = (
    <div>
      <p data-testid="pickup-verdict" className="text-[13px] font-medium leading-[1.4] text-foreground">{status.verdict}</p>
      {stage === 'open' && status.key !== 'pickable' && status.key !== 'vetoed' ? (
        <p className={cn(SENTENCE_CLASS, 'mt-[2px]')}>Starting it by hand skips this list.</p>
      ) : null}
    </div>
  );

  const whenItMerges = (
    <>
      <h4 className={HEADING_CLASS}>When it merges</h4>
      <Row
        name="Blocks main"
        sentence="Its pull request merges on its own. It does not wait for a merge batch."
        control={<PanelSwitch label="Blocks main" on={facts.blocksMain} trackOn="bg-destructive" disabled={busy} onToggle={() => void pickup.toggleLabel('blocksMain', !facts.blocksMain)} />}
      />
    </>
  );

  const root = (children: ReactNode) => (
    <div data-component="pickup-panel" data-testid="pickup-panel" data-status={status.key} className="text-foreground">
      {children}
    </div>
  );

  if (stage === 'finished') return root(verdict);
  if (stage === 'picked-up') {
    return root(
      <>
        {verdict}
        <p className={cn(SENTENCE_CLASS, 'mt-[6px]')}>Ready, planned and released no longer apply.</p>
        {whenItMerges}
      </>,
    );
  }

  const releasedMet = facts.released || autoPickupBacklog || activeBookMember;
  let releasedSentence: string;
  if (facts.released) releasedSentence = 'You let the plan go.';
  else if (autoPickupBacklog) releasedSentence = 'Auto-pickup is on, so every plan counts as released.';
  else if (activeBookMember) releasedSentence = 'It is in an active order book, which counts as released.';
  else if (facts.planned) releasedSentence = 'You have not released the plan yet.';
  else releasedSentence = 'You release the plan after you read it.';

  let plannedSentence: string;
  if (facts.planned) plannedSentence = 'It has a plan.';
  else if (planningLive) plannedSentence = 'The planner is writing the plan now.';
  else if (facts.objection) plannedSentence = 'No plan. The planner objected instead.';
  else plannedSentence = 'No plan yet.';

  let plannedBelow: ReactNode = null;
  if (facts.planned) {
    plannedBelow = (
      <div className="mt-[3px] flex flex-wrap gap-x-[12px]">
        {onReadPlan ? <button type="button" className={LINK_CLASS} onClick={onReadPlan}>Read the plan</button> : null}
        <button type="button" className={LINK_CLASS} disabled={busy} onClick={() => void pickup.startPlanning('auto')}>Plan again</button>
      </div>
    );
  } else if (!planningLive && !facts.objection) {
    plannedBelow = (
      <div className="mt-[6px] flex flex-wrap gap-[6px]">
        <button type="button" className={OUTLINE_CLASS} disabled={busy} onClick={() => void pickup.startPlanning('auto')}>Plan automatically</button>
        <button type="button" className={OUTLINE_CLASS} disabled={busy} onClick={() => void pickup.startPlanning('interactive')}>Plan with me</button>
      </div>
    );
  }

  const releaseControl = facts.released ? (
    <button type="button" className={GHOST_CLASS} disabled={busy} onClick={() => void pickup.toggleLabel('released', false)}>
      <Undo2 aria-hidden className="h-3 w-3" />Recall
    </button>
  ) : (
    <button
      type="button"
      className={host === 'backlog' && facts.planned ? FILL_CLASS : OUTLINE_CLASS}
      disabled={busy || !facts.planned}
      onClick={() => void pickup.toggleLabel('released', true)}
    >
      Release
    </button>
  );

  return root(
    <>
      {verdict}

      {facts.objection ? (
        <div data-testid="pickup-objection" className="mt-[10px] rounded-[var(--radius)] border p-[10px] badge-bg-warning badge-border-warning">
          <p className="text-[12px] leading-[1.45] text-warning-foreground">
            The planner thinks this work should not be done as written. It wrote why on the issue.
          </p>
          <div className="mt-[8px] flex flex-wrap gap-[6px]">
            {onOpenIssueBrowser ? (
              <button type="button" className={OUTLINE_CLASS} onClick={() => onOpenIssueBrowser(issueId)}>
                Read the objection<ExternalLink aria-hidden className="h-3 w-3" />
              </button>
            ) : null}
            <button type="button" className={OUTLINE_CLASS} disabled={busy} onClick={() => void pickup.dismissObjection()}>Dismiss it</button>
            <button type="button" className={OUTLINE_CLASS} disabled={busy} onClick={() => void pickup.parkOnObjection()}>Park the issue</button>
          </div>
        </div>
      ) : null}

      <h4 className={HEADING_CLASS}>It needs all three</h4>
      <Row
        name="Ready"
        met={facts.ready}
        sentence={facts.ready ? 'You marked it workable.' : 'Not marked workable. The Flywheel leaves it alone.'}
        control={<PanelSwitch label="Ready" on={facts.ready} trackOn="switch-track-on" disabled={busy} onToggle={() => void pickup.toggleLabel('ready', !facts.ready)} />}
      />
      <Row name="Planned" met={facts.planned} sentence={plannedSentence} below={plannedBelow} />
      <Row name="Released" met={releasedMet} sentence={releasedSentence} control={releaseControl} />

      <h4 className={HEADING_CLASS}>Your call</h4>
      <div className="py-[6px]">
        <div className="mb-[6px] text-[13px] font-medium text-foreground">Its turn</div>
        <div role="group" aria-label="Its turn" className="flex w-full overflow-hidden rounded-[var(--radius)] border border-border">
          {TURN_OPTIONS.map((option) => {
            const selected = facts.gate === option.value;
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={selected}
                disabled={busy || !inSequence}
                onClick={() => void pickup.setGate(option.value)}
                className={cn(
                  'h-[26px] flex-1 whitespace-nowrap px-[8px] text-[12px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60 [&:not(:first-child)]:border-l [&:not(:first-child)]:border-border',
                  selected ? 'chip-selected text-foreground' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {option.label}
              </button>
            );
          })}
        </div>
        <p data-testid="pickup-turn-hint" className={cn(SENTENCE_CLASS, 'mt-[4px]')}>{turnHint(facts.gate, inSequence, rank)}</p>
      </div>
      <Row
        name="Park"
        sentence="Set aside until you decide. The Flywheel skips it and it keeps its rank."
        control={<PanelSwitch label="Park" on={facts.parked} trackOn="bg-warning" disabled={busy} onToggle={() => void pickup.toggleLabel('parked', !facts.parked)} />}
      />

      {whenItMerges}
    </>,
  );
}
