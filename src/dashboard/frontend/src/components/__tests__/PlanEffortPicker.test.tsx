import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { EFFORT_LEVELS } from '@overdeck/contracts';
import { PlanEffortPicker } from '../PlanEffortPicker';

describe('PlanEffortPicker', () => {
  it('puts the effort buttons into a group named by the caption', () => {
    const onChange = vi.fn();
    render(<PlanEffortPicker effort="high" onChange={onChange} />);

    const group = screen.getByRole('group', { name: 'Effort' });
    expect(within(group).getAllByRole('button').map((button) => button.textContent)).toEqual([...EFFORT_LEVELS]);
    fireEvent.click(within(group).getByRole('button', { name: 'low' }));
    expect(onChange).toHaveBeenCalledWith('low');
  });
});
