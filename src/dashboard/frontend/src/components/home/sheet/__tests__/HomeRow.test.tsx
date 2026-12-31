/** PAN-8034 — the cells for the agent and the cost of a Home row. */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { HomeRow } from '../HomeRow';

afterEach(cleanup);

describe('HomeRow', () => {
  it('has no cell for an agent or a cost in the plain form', () => {
    render(<HomeRow title="Wire up analytics" actions={<button type="button">Start work</button>} />);
    expect(screen.queryByTestId('home-row-agent')).toBeNull();
    expect(screen.queryByTestId('home-row-cost')).toBeNull();
  });

  it('names both cells for a screen reader, and leaves the title and the button as they are', () => {
    render(<HomeRow title="Wire up analytics" facts={{ agent: 'work · claude-code', cost: '—' }} actions={<button type="button">Start work</button>} />);
    expect(screen.getByTestId('home-row-agent')).toHaveTextContent('Agent work · claude-code');
    expect(screen.getByTestId('home-row-cost')).toHaveTextContent('Cost —');
    for (const label of ['Agent', 'Cost']) expect(screen.getByText(label)).toHaveClass('sr-only');
    expect(screen.getByText('Wire up analytics')).toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  it('puts a block below the row after its button', () => {
    const { container } = render(<HomeRow title="Which one?" below={<input aria-label="Your answer" />} />);
    expect(container.firstElementChild!.lastElementChild).toContainElement(screen.getByLabelText('Your answer'));
  });

  it('names the row and its title for the keys (PAN-8037)', () => {
    const { container } = render(<HomeRow rowKey="ready:PAN-1" title="Wire up analytics" onOpen={() => {}} />);
    expect(container.firstElementChild).toHaveAttribute('data-key-row', 'ready:PAN-1');
    expect(screen.getByRole('button', { name: 'Wire up analytics' })).toHaveAttribute('data-key', 'open');
    // Only a key selects a row, and React renders neither of the two.
    expect(container.firstElementChild).not.toHaveAttribute('data-selected');
    expect(container.firstElementChild).not.toHaveAttribute('tabindex');
  });
});
