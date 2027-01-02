import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import IssueRow, { type IssueRowPriority } from './IssueRow';
import VerbBadge from './VerbBadge';

const PRIORITY_CLASSES = {
  urgent: 'before:bg-destructive',
  high: 'before:bg-warning',
  medium: 'before:bg-[rgb(255_255_255_/_22%)]',
  low: 'before:bg-transparent',
} satisfies Record<IssueRowPriority, string>;

function renderIssueRow({ priority = 'high', onContextMenu }: { priority?: IssueRowPriority; onContextMenu?: () => void } = {}) {
  const onOpen = vi.fn();
  render(
    <IssueRow
      issueId="PAN-123"
      phase="ship"
      priority={priority}
      title="Ship dashboard redesign"
      project={{ name: 'Overdeck', markClassName: 'bg-primary' }}
      labels={['frontend', 'design']}
      verbBadge={<VerbBadge variant="WORK RUNNING" />}
      agent={{ name: 'agent-pan-123', sub: 'opus · 18m' }}
      ledger={{ runtime: '18m', cost: '$1.42' }}
      assignee={{ name: 'Jane Doe' }}
      onOpen={onOpen}
      onContextMenu={onContextMenu}
    />,
  );
  return { onOpen, row: screen.getByText('PAN-123').closest('[data-component="issue-row"]') as HTMLElement };
}

describe('IssueRow', () => {
  it('shows the state line before the project and the labels (PAN-7616)', () => {
    render(<IssueRow issueId="PAN-9" phase="review" priority="low" title="T" project={{ name: 'Overdeck' }} labels={['bug']} stateLine={<i>Approved</i>} />);
    const line = screen.getByText('Approved');
    expect(line.parentElement).toHaveTextContent(/^Approved\s*Overdeck\s*bug$/);
  });

  it('renders the pipeline layout with phase glyph, verb badge, taxonomy labels, ledger, and avatar', () => {
    const { onOpen, row } = renderIssueRow();

    expect(row).toHaveAttribute('data-issue-id', 'PAN-123');
    expect(row).toHaveAttribute('data-phase', 'ship');
    expect(row).toHaveAttribute('data-priority', 'high');
    expect(row).toHaveAttribute('data-variant', 'pipeline');
    expect(row).toHaveClass('@[1100px]:grid', '@[1100px]:gap-[14px]', 'py-[10px]', 'pl-[18px]', 'pr-[22px]', 'before:bg-warning');
    expect(row.getAttribute('style')).toContain('grid-template-columns: 14px 92px 14px 1fr 220px 84px 26px;');

    expect(row.querySelector('[data-component="phase-glyph"]')).toHaveAttribute('data-phase', 'ship');
    expect(row.querySelector('[data-component="verb-badge"]')).toHaveAttribute('data-variant', 'WORK RUNNING');

    const frontendLabel = screen.getByText('frontend');
    const designLabel = screen.getByText('design');
    expect(frontendLabel).toHaveClass('bg-muted', 'text-muted-foreground');
    expect(designLabel).toHaveClass('bg-muted', 'text-muted-foreground');

    const ledger = row.querySelector('[data-component="issue-row-ledger"]') as HTMLElement;
    expect(within(ledger).getByText('18m')).toHaveClass('text-muted-foreground');
    expect(within(ledger).getByText('$1.42')).toHaveClass('text-signal-cost-foreground');

    expect(row.querySelector('[data-component="issue-row-avatar"]')).toHaveTextContent('JD');

    fireEvent.click(row);
    expect(onOpen).toHaveBeenCalledWith('PAN-123');
  });

  it('opens the issue from its ID, and the tracker from a button beside it (PAN-8027)', () => {
    const { onOpen } = renderIssueRow();
    fireEvent.click(screen.getByText('PAN-123'));
    expect(onOpen).toHaveBeenCalledTimes(1);
    const tracker = screen.getByRole('link', { name: 'Open PAN-123 on its tracker' });
    expect(tracker).toHaveAttribute('target', '_blank');
    fireEvent.click(tracker);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('is a plain box: the title link is its Tab stop, named and described (PAN-8429)', () => {
    const { row } = renderIssueRow();
    expect(row).not.toHaveAttribute('role');
    expect(row).not.toHaveAttribute('tabindex');
    const title = screen.getByRole('link', { name: 'PAN-123 Ship dashboard redesign' });
    expect(title).not.toHaveAttribute('tabindex');
    expect(title).toHaveAccessibleDescription(/Overdeck.*frontend.*design/);
    const stops = [...row.querySelectorAll('a[href], button, [tabindex]')].filter((element) => element.getAttribute('tabindex') !== '-1');
    expect(stops).toEqual([screen.getByRole('link', { name: 'Open PAN-123 on its tracker' }), title]);
  });

  it.each(['{Enter}', ' '])('%j on the title opens the issue once', async (key) => {
    const { onOpen } = renderIssueRow();
    screen.getByRole('link', { name: 'PAN-123 Ship dashboard redesign' }).focus();
    await userEvent.setup().keyboard(key);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith('PAN-123');
  });

  it('the ID and the title are links to the issue; only the title has the row menu (PAN-8072)', () => {
    const onContextMenu = vi.fn();
    const { onOpen } = renderIssueRow({ onContextMenu });
    const links = ['PAN-123', 'PAN-123 Ship dashboard redesign'].map((name) => screen.getByRole('link', { name }));
    expect(links[0]).toHaveAttribute('tabindex', '-1');
    for (const link of links) {
      expect(link).toHaveAttribute('href', '/issues/PAN-123');
      fireEvent.click(link, { ctrlKey: true });
    }
    expect(onOpen).not.toHaveBeenCalled();
    links.forEach((link) => fireEvent.click(link));
    expect(onOpen).toHaveBeenCalledTimes(2);

    expect(fireEvent.contextMenu(links[0]!)).toBe(true);
    expect(onContextMenu).not.toHaveBeenCalled();
    expect(fireEvent.contextMenu(links[1]!)).toBe(false);
    expect(onContextMenu).toHaveBeenCalledTimes(1);
  });

  it('renders command-deck density and empty ledger state', () => {
    render(
      <IssueRow
        issueId="PAN-456"
        phase="work"
        priority="low"
        title="Queued dashboard work"
        variant="command-deck"
      />,
    );

    const row = screen.getByText('PAN-456').closest('[data-component="issue-row"]') as HTMLElement;
    const ledger = row.querySelector('[data-component="issue-row-ledger"]') as HTMLElement;

    expect(row).toHaveAttribute('data-variant', 'command-deck');
    expect(row).toHaveClass('@[1100px]:gap-[12px]', 'py-[9px]', 'pl-[18px]', 'pr-[22px]', 'before:bg-transparent');
    expect(row.getAttribute('style')).toContain('grid-template-columns: 14px 92px 14px 1fr 220px 84px 26px;');
    expect(ledger).toHaveClass('opacity-55');
    expect(within(ledger).getAllByText('—')).toHaveLength(2);
    expect(screen.getByText('Unassigned')).toHaveClass('italic', 'text-muted-foreground');
  });

  it('maps every priority to the expected pseudo-border token class', () => {
    render(
      <div>
        {Object.keys(PRIORITY_CLASSES).map((priority) => (
          <IssueRow
            key={priority}
            issueId={`PAN-${priority}`}
            phase="todo"
            priority={priority as IssueRowPriority}
            title={`${priority} issue`}
          />
        ))}
      </div>,
    );

    for (const [priority, className] of Object.entries(PRIORITY_CLASSES)) {
      const row = screen.getByText(`${priority} issue`).closest('[data-component="issue-row"]');
      expect(row).toHaveClass(className);
    }
  });
});
