/** PAN-6057 WI-30: the meter's auto-compact tick and line. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ContextWindowSnapshot } from '../../../lib/contextWindow';

const threshold = vi.hoisted(() => ({ value: null as number | null }));
vi.mock('../../../lib/contextWindow', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/contextWindow')>()),
  autoCompactThresholdTokens: () => threshold.value,
}));

const { ContextWindowMeter } = await import('../ContextWindowMeter');

const usage: ContextWindowSnapshot = {
  usedTokens: 123_000, maxTokens: 400_000, usedPercentage: 30.75, remainingTokens: 277_000, remainingPercentage: 69.25, activeBytes: 0,
};

function openPopover() {
  render(<ContextWindowMeter usage={usage} harness="claude-code" />);
  fireEvent.click(screen.getByTestId('context-window-meter'));
}

afterEach(() => { threshold.value = null; });

describe('ContextWindowMeter auto-compact (PAN-6057)', () => {
  it('says compaction happens when needed and draws no tick without a threshold (autocompact-tick.ac1)', () => {
    openPopover();
    expect(screen.getByTestId('context-window-meter-autocompact')).toHaveTextContent('Context compacts automatically when needed.');
    expect(screen.queryByTestId('context-window-meter-autocompact-tick')).toBeNull();
  });

  it('draws a tick at threshold / max and names the threshold (autocompact-tick.ac2)', () => {
    threshold.value = 300_000;
    openPopover();
    expect(screen.getByTestId('context-window-meter-autocompact')).toHaveTextContent('Compacts automatically at about 300k tokens.');
    const tick = screen.getByTestId('context-window-meter-autocompact-tick');
    // 3/4 of the way round from the top: the left edge of the ring.
    expect(Number(tick.getAttribute('cx'))).toBeCloseTo(12 - 9.75, 5);
    expect(Number(tick.getAttribute('cy'))).toBeCloseTo(12, 5);
  });
});
