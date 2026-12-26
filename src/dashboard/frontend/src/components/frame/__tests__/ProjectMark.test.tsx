import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { PROJECT_MARK_COLORS, ProjectMark, projectMarkColor } from '../ProjectMark';

describe('projectMarkColor (PAN-5335 WI-9/D-8)', () => {
  it('is pinned for the keys the PRD names', () => {
    expect(projectMarkColor('overdeck')).toBe('#4d7c0f');
    expect(projectMarkColor('mind-your-now')).toBe('#be185d');
    expect(projectMarkColor('dfai')).toBe('#92400e');
    expect(projectMarkColor('krux')).toBe('#0369a1');
  });

  it('is always one of the eight palette colors, and stable across calls', () => {
    const color = projectMarkColor('x');
    expect(PROJECT_MARK_COLORS).toContain(color);
    expect(projectMarkColor('x')).toBe(color);
  });
});

describe('ProjectMark (PAN-5335 WI-9/D-8)', () => {
  it('renders a glyph on the muted background instead of initials (PAN-5343 H-D2)', () => {
    render(<ProjectMark name="All projects" muted glyph="✱" />);
    const mark = screen.getByText('✱');
    expect(mark).toHaveAttribute('aria-hidden', 'true');
    expect(mark).toHaveClass('bg-muted');
    expect(screen.queryByText('AP')).not.toBeInTheDocument();
  });

  it('shows the colored initials with an inline background', () => {
    render(<ProjectMark name="mind-your-now" projectKey="mind-your-now" />);
    const mark = screen.getByText('MY');
    expect(mark).toHaveAttribute('aria-hidden', 'true');
    expect(mark).toHaveStyle({ backgroundColor: '#be185d' });
  });

  it('falls back to the name for the color hash when no projectKey is given', () => {
    render(<ProjectMark name="krux" />);
    expect(screen.getByText('KR')).toHaveStyle({ backgroundColor: '#0369a1' });
  });

  it('renders muted with no inline background', () => {
    render(<ProjectMark name="No project" muted />);
    const mark = screen.getByText('–');
    expect(mark.style.backgroundColor).toBe('');
  });

  it('carries data-mark="project" on the colored mark and data-mark="muted" on the muted mark', () => {
    const { unmount } = render(<ProjectMark name="krux" />);
    expect(screen.getByText('KR')).toHaveAttribute('data-mark', 'project');
    unmount();
    render(<ProjectMark name="No project" muted />);
    expect(screen.getByText('–')).toHaveAttribute('data-mark', 'muted');
  });

  it('renders the No project mark as a dashed neutral outline, never bg-muted (PAN-6990)', () => {
    render(<ProjectMark size="sm" name="No project" noProject />);
    const mark = screen.getByText('–');
    expect(mark).toHaveAttribute('data-mark', 'no-project');
    expect(mark).toHaveAttribute('aria-hidden', 'true');
    expect(mark).toHaveClass('border-dashed');
    expect(mark).toHaveClass('border-muted-foreground');
    expect(mark).not.toHaveClass('bg-muted');
  });

  it.each([
    [undefined, 'h-7 w-7 rounded-md text-[11px]'],
    ['md', 'h-7 w-7 rounded-md text-[11px]'],
    ['sm', 'h-[18px] w-[18px] rounded-[5px] text-[9.5px]'],
    ['fill', 'h-full w-full rounded-[10px] text-[1em]'],
  ] as const)('sizes the mark for %s (PAN-6898)', (size, classes) => {
    render(<ProjectMark name="krux" size={size} />);
    expect(screen.getByText('KR')).toHaveClass(
      `flex shrink-0 items-center justify-center font-mono font-semibold text-white ${classes}`,
      { exact: true },
    );
  });
});
