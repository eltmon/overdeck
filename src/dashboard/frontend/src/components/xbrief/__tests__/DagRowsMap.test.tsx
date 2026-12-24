import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DagRenderer } from '../DagRenderer';

describe('DagRenderer, wrapped view (rows)', () => {
  const view = {
    levels: [{ ids: ['a'] }, { ids: ['b', 'c'], group: 'g' }],
    width: 700,
    label: 'Map of b',
    renderBox: (id: string) => <button type="button">{id}</button>,
    groupOf: () => ({ kind: 'band' as const, label: 'Shared' }),
    activeId: 'c',
  };

  it('draws the caller\'s boxes, the group label and one line per edge, dashed when unconfirmed', () => {
    const onSoft = vi.fn();
    const { container } = render(
      <DagRenderer nodes={[]} edges={[{ from: 'a', to: 'b' }, { from: 'a', to: 'c', soft: true }]} rows={{ ...view, renderSoftLabel: (edge) => <button type="button" onClick={() => onSoft(edge.to)}>Guess</button> }} />,
    );
    expect(screen.getByRole('group', { name: 'Map of b' })).toHaveTextContent('Shared');
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['a', 'b', 'c', 'Guess']);
    const lines = [...container.querySelectorAll('[data-edge]')];
    expect(lines.map((line) => [line.getAttribute('data-edge'), line.getAttribute('stroke-dasharray')])).toEqual([['a->b', null], ['a->c', '4 4']]);
    fireEvent.click(screen.getByText('Guess'));
    expect(onSoft).toHaveBeenCalledWith('c');
  });

  it('draws nothing before it knows its width', () => {
    const { container } = render(<DagRenderer nodes={[]} edges={[]} rows={{ ...view, width: 0 }} />);
    expect(container).toBeEmptyDOMElement();
  });
});
