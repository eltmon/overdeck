/**
 * PAN-2908 · C-DETAIL — SpecialistStrip + deriveSpecialists tests.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SessionNode } from '@overdeck/contracts';
import { SpecialistStrip, type SpecialistChip } from './SpecialistStrip';
import { deriveSpecialistChips, REVIEW_SPECIALIST_ROLES } from './deriveSpecialists';

const reviewer = (role: string, overrides: Partial<SessionNode> = {}): SessionNode => ({
  type: 'reviewer',
  role,
  sessionId: `agent-pan-1-review-${role}`,
  model: 'sonnet-5',
  status: 'running',
  presence: 'active',
  startedAt: '2026-07-19T00:00:00Z',
  ...overrides,
} as SessionNode);

/** The review agent's own session (`type: 'review'`), live by default. */
const reviewParent = (presence: SessionNode['presence'] = 'active'): SessionNode => ({
  type: 'review',
  sessionId: 'agent-pan-1-review',
  model: 'sonnet-5',
  status: presence === 'ended' ? 'stopped' : 'running',
  presence,
  startedAt: '2026-07-19T00:00:00Z',
} as SessionNode);

describe('deriveSpecialistChips', () => {
  it('emits the four canonical roles in order while the review runs, session verdicts winning', () => {
    const chips = deriveSpecialistChips(
      [
        reviewParent(),
        reviewer('correctness', { presence: 'active' }),
        reviewer('security', { presence: 'ended', status: 'stopped', roundMetadata: { roundCount: 1, latestRound: 1, latestReviewResult: 'APPROVED', history: [] } }),
      ],
    );
    expect(chips.map((c) => c.id)).toEqual([...REVIEW_SPECIALIST_ROLES]);
    const [security, correctness, performance, requirements] = chips;
    expect(security.verdict).toBe('APPROVED');
    expect(security.lastLine).toContain('approved');
    expect(correctness.status).toBe('running');
    expect(correctness.hasConversation).toBe(true);
    expect(performance.status).toBe('queued');
    expect(performance.hasConversation).toBe(false);
    expect(requirements.status).toBe('queued');
  });

  it('marks failed reviewer sessions', () => {
    const chips = deriveSpecialistChips([
      reviewer('security', { status: 'error', presence: 'ended', roundMetadata: { roundCount: 1, latestRound: 1, latestStatus: 'failed', latestReviewResult: 'CHANGES_REQUESTED', history: [] } }),
    ]);
    expect(chips[0].status).toBe('failed');
    expect(chips[0].verdict).toBe('CHANGES_REQUESTED');
  });

  it('a quick-mode review (no per-role reviewer session) yields no chips, never phantom queued lanes', () => {
    expect(deriveSpecialistChips([])).toEqual([]);
    // MIN-1176: the lone quick-mode review agent is running (warm) after it approved.
    expect(deriveSpecialistChips([reviewParent()])).toEqual([]);
  });

  it('once the review agent has ended, a lane that never started gets no queued chip', () => {
    const chips = deriveSpecialistChips([
      reviewParent('ended'),
      reviewer('security', { presence: 'ended', status: 'stopped' }),
    ]);
    expect(chips.map((chip) => chip.id)).toEqual(['security']);
    expect(chips.some((chip) => chip.status === 'queued')).toBe(false);
  });
});

describe('SpecialistStrip', () => {
  const chips: SpecialistChip[] = [
    { id: 'security', name: 'review.security', status: 'done', verdict: 'APPROVED', lastLine: 'approved · round 1', hasConversation: true },
    { id: 'correctness', name: 'review.correctness', status: 'running', lastLine: 'reviewing now…', hasConversation: true },
    { id: 'requirements', name: 'review.requirements', status: 'queued', lastLine: 'starts when the convoy slot frees', hasConversation: false },
  ];

  it('renders chips with verdict badges and status dots', () => {
    render(<SpecialistStrip specialists={chips} />);
    expect(screen.getByText('review.security')).toBeInTheDocument();
    expect(screen.getByText('Approved')).toBeInTheDocument();
    expect(screen.getByText('Running')).toBeInTheDocument();
    expect(screen.getByText('Queued')).toBeInTheDocument();
  });

  it('fires onSelect for conversation-backed chips, never for queued', () => {
    const onSelect = vi.fn();
    const { container } = render(<SpecialistStrip specialists={chips} onSelect={onSelect} />);
    fireEvent.click(container.querySelector('[data-specialist="security"]')!);
    expect(onSelect).toHaveBeenCalledWith(chips[0]);
    expect((container.querySelector('[data-specialist="requirements"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('highlights the active chip', () => {
    const { container } = render(<SpecialistStrip specialists={chips} activeId="correctness" onSelect={() => {}} />);
    expect(container.querySelector('[data-specialist="correctness"]')?.className).toContain('border-primary/45');
  });
});
