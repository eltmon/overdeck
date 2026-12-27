import { beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SessionTable } from '../SessionTable';

// happy-dom lays nothing out: each test sets the list width it needs. 0 means not measured yet.
let hostWidth = 0;
vi.mock('../../frame/sidePanelFit', () => ({ useHostWidth: () => ({ hostRef: () => undefined, hostWidth, panelRef: { current: null } }) }));

// One object for every render, as the real hook returns.
const virtualizer = vi.hoisted(() => ({ measure: vi.fn() }));
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, estimateSize }: { count: number; estimateSize?: (index: number) => number }) => Object.assign(virtualizer, {
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({
      index,
      key: index,
      start: index * 36,
      size: estimateSize?.(index) ?? 36,
    })),
    getTotalSize: () => count * 36,
  }),
}));

const BASE_SESSION = {
  id: 1,
  source: 'discovered' as const,
  harness: 'claude-code',
  workspacePath: '/home/user/Projects/alpha',
  jsonlPath: '/fake/1.jsonl',
  primaryModel: 'claude-sonnet-4-6',
  messageCount: 5,
  lastTs: '2025-01-01T01:00:00Z',
  estimatedCost: 0,
  tags: [],
  summary: null,
  conversationTitle: null,
  enrichmentLevel: 0 as const,
  enrichmentFailed: false,
  overdeckManaged: false,
  panIssueId: null,
};

beforeEach(() => {
  hostWidth = 0;
  virtualizer.measure.mockClear();
});

describe('SessionTable row layout', () => {
  const table = () => <SessionTable selectedId={null} onSelect={vi.fn()} sessions={[{ ...BASE_SESSION, summary: 'A summary' }]} />;
  const row = () => document.querySelector<HTMLElement>('[data-session-key]')!;

  it('renders two-line rows 54 px high without the table header in an 899 px list', () => {
    hostWidth = 899;
    render(table());

    expect(row().style.height).toBe('54px');
    expect(screen.queryByText('Last Active')).not.toBeInTheDocument();
    expect(screen.queryByText('A summary')).not.toBeInTheDocument();
    expect(screen.getByTestId('session-title')).toHaveAttribute('title', 'Projects/alpha — A summary');
    expect(row()).toHaveTextContent('4-6');
    expect(row()).toHaveTextContent('5 msgs');
    expect(row()).toHaveTextContent('2025-01-01');
  });

  it.each([900, 0])('renders the table header and 36 px rows at a list width of %i px (0: not measured yet)', (width) => {
    hostWidth = width;
    render(table());

    expect(row().style.height).toBe('36px');
    expect(screen.getByText('Last Active')).toBeInTheDocument();
    expect(screen.getByText('A summary')).toBeInTheDocument();
  });

  it('measures the rows again only when the list crosses 900 px', () => {
    hostWidth = 1200;
    const { rerender } = render(table());
    virtualizer.measure.mockClear();

    hostWidth = 900;
    rerender(table());
    expect(virtualizer.measure).not.toHaveBeenCalled();
    hostWidth = 899;
    rerender(table());
    expect(virtualizer.measure).toHaveBeenCalledTimes(1);
  });
});

describe('SessionTable harness badge', () => {
  it('badges non-Claude harness rows without showing a Claude badge', () => {
    render(
      <SessionTable
        selectedId={null}
        onSelect={vi.fn()}
        sessions={[
          { ...BASE_SESSION, id: 1 },
          { ...BASE_SESSION, id: 2, harness: 'codex', workspacePath: '/home/user/Projects/codex' },
        ]}
      />,
    );

    expect(screen.getByText('codex')).toBeInTheDocument();
    expect(screen.queryByText('claude-code')).not.toBeInTheDocument();
  });
});
