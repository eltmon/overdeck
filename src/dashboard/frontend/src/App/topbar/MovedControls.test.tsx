/**
 * PAN-8332 — the health menu's section for the controls the bar does not show.
 * Every control is mocked, so the test pins which rows the store brings.
 */
import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { shows } = vi.hoisted(() => ({ shows: { sound: true, build: true } }));

vi.mock('../../components/tts/TtsControl', () => ({ TtsControl: () => (shows.sound ? <span data-testid="mock-sound" /> : null) }));
vi.mock('../../components/LowCostModePill', () => ({
  LowCostModePill: ({ variant }: { variant?: string }) => <span data-testid={`mock-low-cost-${variant}`} />,
}));
vi.mock('../../components/StaleBuildChip', () => ({ StaleBuildChip: () => (shows.build ? <span data-testid="mock-build" /> : null) }));
vi.mock('../../components/conversation-search-indexing/ConversationSearchIndexingIndicator', () => ({
  ConversationSearchIndexingIndicator: () => <span data-testid="mock-indexing" />,
}));

const { MovedControls } = await import('./MovedControls');
const { useBarOut } = await import('./barFit');

function renderSection(onToggleFeed = vi.fn()) {
  return render(<MovedControls feedOpen={false} onToggleFeed={onToggleFeed} onOpenSettings={vi.fn()} />);
}

const section = () => screen.queryByRole('region', { name: 'More from the top bar' });
const row = (name: string) => screen.getByText(name).parentElement!;
const controlOf = (name: string) => screen.getByText(name).nextElementSibling!;

describe('MovedControls (PAN-8332)', () => {
  beforeEach(() => {
    useBarOut.setState({ quiet: false, feed: false, chips: false });
    shows.sound = true;
    shows.build = true;
  });

  it('shows nothing while the bar has all', () => {
    const { container } = renderSection();
    expect(container).toBeEmptyDOMElement();
  });

  it('lists only what left the bar', () => {
    renderSection();

    act(() => useBarOut.setState({ quiet: true }));
    expect(controlOf('Sound')).toContainElement(screen.getByTestId('mock-sound'));
    expect(controlOf('Light or dark')).toContainElement(screen.getByTestId('topbar-theme'));
    expect(screen.queryByText('Activity feed')).toBeNull();
    expect(screen.queryByText('Background AI')).toBeNull();

    act(() => useBarOut.setState({ quiet: false, feed: true }));
    expect(screen.queryByText('Sound')).toBeNull();
    expect(controlOf('Activity feed')).toContainElement(screen.getByRole('button', { name: 'Toggle activity feed' }));
    expect(controlOf('Activity feed')).toHaveAttribute('data-closes-menu');

    act(() => useBarOut.setState({ feed: false, chips: true }));
    expect(screen.queryByText('Activity feed')).toBeNull();
    expect(controlOf('Background AI')).toContainElement(screen.getByTestId('mock-low-cost-section'));
    expect(controlOf('Dashboard build')).toContainElement(screen.getByTestId('mock-build'));
    expect(controlOf('Conversation search')).toContainElement(screen.getByTestId('mock-indexing'));
    expect(controlOf('Background AI')).not.toHaveAttribute('data-closes-menu');
  });

  it('hides the row of a control that renders nothing', () => {
    shows.sound = false;
    shows.build = false;
    useBarOut.setState({ quiet: true, chips: true });
    renderSection();

    for (const name of ['Sound', 'Dashboard build']) {
      expect(controlOf(name)).toBeEmptyDOMElement();
      expect(row(name)).toHaveClass('has-[>div:empty]:hidden');
    }
    expect(controlOf('Light or dark')).not.toBeEmptyDOMElement();
    expect(section()).toHaveClass('hidden', 'has-[>div>div:not(:empty)]:block');
  });
});
