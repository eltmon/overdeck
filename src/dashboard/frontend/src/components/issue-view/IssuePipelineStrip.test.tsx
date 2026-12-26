import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { Phase, PhaseRailState, PhaseStepState } from '../../lib/simple/phases';
import type { Agent } from '../../types';
import { PipelineStripView, pipelineStepKind, waitingPhasesFor, type PipelineStepKind } from './IssuePipelineStrip';

const RAIL: PhaseRailState = {
  plan: 'done',
  work: 'current',
  review: 'pending',
  test: 'pending',
  ship: 'pending',
  done: 'pending',
};

function phaseButton(phase: Phase) {
  const button = screen.getByTestId('drawer-pipeline-strip').querySelector(`button[data-phase="${phase}"]`);
  if (!(button instanceof HTMLButtonElement)) throw new Error(`no button for ${phase}`);
  return button;
}

describe('pipelineStepKind', () => {
  it.each<[Phase, PhaseStepState, boolean, boolean, PipelineStepKind]>([
    ['work', 'current', true, true, 'paused'],
    ['work', 'current', true, false, 'live'],
    ['review', 'attention', false, false, 'attention'],
    ['plan', 'done', false, false, 'done'],
    ['done', 'current', false, false, 'done'],
    ['work', 'current', false, false, 'next'],
    ['test', 'pending', false, false, 'pending'],
    ['plan', 'skipped', false, false, 'skipped'],
    ['plan', 'skipped', true, false, 'live'],
    ['plan', 'skipped', false, true, 'paused'],
  ])('pipelineStepKind follows the D-6 table: (%s, %s, live=%s, paused=%s) -> %s', (phase, state, live, paused, kind) => {
    expect(pipelineStepKind(phase, state, live, paused)).toBe(kind);
  });

  it('paused wins over waiting, waiting wins over live', () => {
    expect(pipelineStepKind('work', 'current', true, true, true)).toBe('paused');
    expect(pipelineStepKind('work', 'current', true, false, true)).toBe('waiting');
    expect(pipelineStepKind('review', 'attention', false, false, true)).toBe('waiting');
  });
});

describe('waitingPhasesFor', () => {
  function agent(overrides: Partial<Agent>): Agent {
    return {
      id: 'agent-pan-1', issueId: 'PAN-1', runtime: 'claude-code', model: 'claude-opus-5', status: 'running',
      startedAt: '2026-12-07T00:00:00.000Z', consecutiveFailures: 0, killCount: 0, role: 'work',
      ...overrides,
    };
  }

  it('collects the phase of each live agent that waits for an answer', () => {
    const phases = waitingPhasesFor([
      agent({ id: 'a', role: 'work', hasPendingQuestion: true }),
      agent({ id: 'b', role: 'review', hasPendingQuestion: false }),
      agent({ id: 'c', role: 'plan', hasPendingQuestion: true, status: 'stopped' }),
    ]);
    expect([...phases]).toEqual(['work']);
  });
});

describe('PipelineStripView', () => {
  it('renders six phase buttons in pipeline order with their labels', () => {
    render(<PipelineStripView rail={RAIL} />);
    const group = screen.getByRole('group', { name: 'Pipeline' });
    const buttons = within(group).getAllByRole('button');
    expect(buttons.map((button) => button.getAttribute('data-phase'))).toEqual(['plan', 'work', 'review', 'test', 'ship', 'done']);
    expect(buttons.map((button) => button.textContent)).toEqual(['Plan', 'Work', 'Review', 'Test', 'Ship', 'Done']);
  });

  it('a skipped Plan has no check mark and says why', () => {
    render(<PipelineStripView rail={{ ...RAIL, plan: 'skipped' }} meta={{ plan: '05/18' }} skippedReason="Started without a plan" />);
    const plan = phaseButton('plan');
    expect(plan).toHaveAttribute('title', 'Started without a plan');
    expect(plan.querySelector('.lucide-check')).toBeNull();
    expect(plan.querySelector('.lucide-minus')).not.toBeNull();
  });

  it('a done Plan keeps its check mark', () => {
    render(<PipelineStripView rail={RAIL} />);
    expect(phaseButton('plan').querySelector('.lucide-check')).not.toBeNull();
  });

  it('a live phase carries the pulse dot and data-kind="live"', () => {
    render(<PipelineStripView rail={RAIL} agents={{ work: { name: 'agent-pan-1', live: true, hasConversation: true } }} />);
    const work = phaseButton('work');
    expect(work).toHaveAttribute('data-kind', 'live');
    expect(within(work).getByTestId('pipeline-step-pulse')).toBeInTheDocument();
  });

  it('a phase with a live pane and no agent is live and disabled', () => {
    render(<PipelineStripView rail={RAIL} livePhases={new Set<Phase>(['review'])} />);
    const review = phaseButton('review');
    expect(review).toHaveAttribute('data-kind', 'live');
    expect(review).toBeDisabled();
    expect(review.title).toBe('Review is running');
  });

  it('a paused phase wins over live', () => {
    render(
      <PipelineStripView
        rail={RAIL}
        agents={{ work: { name: 'agent-pan-1', live: true, hasConversation: true } }}
        pausedPhases={new Set<Phase>(['work'])}
      />,
    );
    const work = phaseButton('work');
    expect(work).toHaveAttribute('data-kind', 'paused');
    expect(within(work).queryByTestId('pipeline-step-pulse')).toBeNull();
    expect(work.title).toContain('Work agent is paused');
  });

  it('marks a phase whose agent waits for an answer as waiting', () => {
    render(
      <PipelineStripView
        rail={RAIL}
        agents={{ work: { name: 'agent-pan-1', live: true, hasConversation: true } }}
        waitingPhases={waitingPhasesFor([{
          id: 'agent-pan-1', issueId: 'PAN-1', runtime: 'claude-code', model: 'claude-opus-5', status: 'running',
          startedAt: '2026-12-07T00:00:00.000Z', consecutiveFailures: 0, killCount: 0, role: 'work', hasPendingQuestion: true,
        }])}
      />,
    );
    const work = phaseButton('work');
    expect(work).toHaveAttribute('data-kind', 'waiting');
    expect(work).toHaveClass('text-warning-foreground');
    expect(work).not.toHaveClass('text-destructive-foreground');
    expect(within(work).queryByTestId('pipeline-step-pulse')).toBeNull();
    expect(work.title).toContain('Work agent is waiting for your answer');
  });

  it('a finished phase puts its date in the title', () => {
    render(<PipelineStripView rail={RAIL} meta={{ plan: '05/18' }} />);
    expect(phaseButton('plan').title).toContain('05/18');
  });

  it('a phase without an agent is disabled; a phase with one calls onSelectPhase', () => {
    const onSelectPhase = vi.fn();
    render(
      <PipelineStripView
        rail={RAIL}
        agents={{ work: { name: 'agent-pan-1', live: true, hasConversation: true } }}
        onSelectPhase={onSelectPhase}
      />,
    );
    expect(phaseButton('review')).toBeDisabled();
    expect(phaseButton('done')).toBeDisabled();
    const work = phaseButton('work');
    expect(work).toBeEnabled();
    expect(work.title).toContain('Open its conversation.');
    fireEvent.click(work);
    expect(onSelectPhase).toHaveBeenCalledWith('work');
  });

  it('the active phase is aria-pressed', () => {
    render(<PipelineStripView rail={RAIL} activePhase="work" />);
    expect(phaseButton('work')).toHaveAttribute('aria-pressed', 'true');
    expect(phaseButton('work')).toHaveClass('chip-selected');
    expect(phaseButton('plan')).toHaveAttribute('aria-pressed', 'false');
    expect(phaseButton('plan')).toHaveClass('border-transparent');
  });

  it('Review shows the reviewer count', () => {
    render(<PipelineStripView rail={RAIL} reviewCount={{ done: 2, total: 4 }} />);
    expect(within(phaseButton('review')).getByTestId('pipeline-review-count')).toHaveTextContent('2/4');
  });

  it('shows no count when reviewCount is null', () => {
    render(<PipelineStripView rail={RAIL} reviewCount={null} />);
    expect(screen.queryByTestId('pipeline-review-count')).toBeNull();
  });

  it('renders the narrative between the steps and the chips', () => {
    render(
      <PipelineStripView rail={RAIL} narrative={<span>The crew is writing code</span>}>
        <span data-testid="chip">Checks</span>
      </PipelineStripView>,
    );
    const narrative = screen.getByTestId('pipeline-narrative');
    expect(narrative).toHaveTextContent('The crew is writing code');
    expect(narrative).toHaveClass('truncate');
    const steps = screen.getByRole('group', { name: 'Pipeline' });
    expect(steps.compareDocumentPosition(narrative) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(narrative.compareDocumentPosition(screen.getByTestId('chip')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The narrative takes the free space, so the chips drop ml-auto.
    expect(screen.getByTestId('chip').parentElement).not.toHaveClass('ml-auto');
  });

  it('renders children in the right-hand cluster', () => {
    render(
      <PipelineStripView rail={RAIL}>
        <span data-testid="strip-child">checks</span>
      </PipelineStripView>,
    );
    const child = screen.getByTestId('strip-child');
    expect(child.parentElement).toHaveClass('ml-auto');
    expect(screen.getByRole('group', { name: 'Pipeline' })).not.toContainElement(child);
  });
});
