import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

import { HomeComposerProjectChip } from '../HomeComposerProjectChip';
import { useAddProjectDialog } from '../../project/new/addProjectDialogStore';

const PROJECTS = [
  { key: 'overdeck', name: 'Overdeck', path: '/home/user/Projects/overdeck' },
  { key: 'myn', name: 'MYN', path: '/home/user/Projects/myn' },
];

describe('HomeComposerProjectChip', () => {
  it('lists every project, the no-project choice, and Add a project', () => {
    render(<HomeComposerProjectChip projects={PROJECTS} value={undefined} onChange={() => {}} />);
    fireEvent.click(screen.getByTestId('home-composer-project'));

    const items = screen.getAllByRole('menuitem');
    expect(items.map((i) => i.textContent)).toEqual([
      'Overdeck',
      'MYN',
      "Not in a projectGood for questions that don't touch code",
      'Add a project…',
    ]);
  });

  it('renders the menu outside the chip so overflow cannot clip it, and pointerdown inside keeps it open', () => {
    const onChange = vi.fn();
    const { container } = render(
      <HomeComposerProjectChip projects={PROJECTS} value={undefined} onChange={onChange} />,
    );
    fireEvent.click(screen.getByTestId('home-composer-project'));

    const menu = screen.getByRole('menu');
    expect(container.contains(menu)).toBe(false);
    expect(menu.style.position).toBe('fixed');

    const item = screen.getByRole('menuitem', { name: 'MYN' });
    fireEvent.pointerDown(item);
    fireEvent.click(item);
    expect(onChange).toHaveBeenCalledWith('myn');
  });

  it('pointerdown outside closes the menu', () => {
    render(<HomeComposerProjectChip projects={PROJECTS} value={undefined} onChange={() => {}} />);
    fireEvent.click(screen.getByTestId('home-composer-project'));
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('choosing no project reports undefined', () => {
    const onChange = vi.fn();
    render(<HomeComposerProjectChip projects={PROJECTS} value="overdeck" onChange={onChange} />);
    fireEvent.click(screen.getByTestId('home-composer-project'));
    fireEvent.click(screen.getByRole('menuitem', { name: /Not in a project/ }));
    expect(onChange).toHaveBeenCalledWith(undefined);
  });

  it('both modes use the catalog copy', () => {
    render(<HomeComposerProjectChip projects={[]} value={undefined} onChange={() => {}} />);
    expect(screen.getByTestId('home-composer-project')).toHaveTextContent('Not in a project');
    fireEvent.click(screen.getByTestId('home-composer-project'));
    expect(screen.getByRole('menuitem', { name: 'Add a project…' })).toBeTruthy();
  });

  it('Add a project opens the Add-project dialog without leaving Home (PAN-4281)', () => {
    useAddProjectDialog.getState().hide();
    const pushStateSpy = vi.spyOn(window.history, 'pushState');
    render(<HomeComposerProjectChip projects={PROJECTS} value={undefined} onChange={() => {}} />);
    fireEvent.click(screen.getByTestId('home-composer-project'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add a project…' }));

    expect(useAddProjectDialog.getState().open).toBe(true);
    expect(pushStateSpy).not.toHaveBeenCalled();
    pushStateSpy.mockRestore();
    useAddProjectDialog.getState().hide();
  });

  it('reads "In <project>" when a project is chosen, and avoids pickerBtn classes (PAN-6032)', () => {
    render(<HomeComposerProjectChip projects={PROJECTS} value="myn" onChange={() => {}} />);
    const chip = screen.getByTestId('home-composer-project');
    expect(chip).toHaveTextContent('In MYN');
    expect(chip.className).not.toContain('pickerBtn');
  });

  it('search filters rows by key and name, case-insensitive (PAN-6032)', () => {
    render(
      <HomeComposerProjectChip
        projects={[
          { key: 'alpha', path: '/p/alpha' },
          { key: 'beta', path: '/p/beta' },
        ]}
        value={undefined}
        onChange={() => {}}
      />,
    );
    fireEvent.click(screen.getByTestId('home-composer-project'));
    const search = screen.getByRole('textbox', { name: 'Find a project' });
    expect(search).toHaveFocus();
    expect(search).toHaveAttribute('placeholder', 'Find a project…');
    fireEvent.change(search, { target: { value: 'BET' } });
    expect(screen.queryByRole('menuitem', { name: 'alpha' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'beta' })).toBeTruthy();
  });

  it('shows eight Recent rows and "Show all 10 projects", which expands to all ten (PAN-6032)', () => {
    const ten = Array.from({ length: 10 }, (_, i) => ({ key: `p${i}`, path: `/p/${i}` }));
    render(<HomeComposerProjectChip projects={ten} value={undefined} onChange={() => {}} />);
    fireEvent.click(screen.getByTestId('home-composer-project'));
    expect(screen.getByText('Recent')).toBeTruthy();
    expect(screen.getAllByRole('menuitem', { name: /^p\d$/ })).toHaveLength(8);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Show all 10 projects' }));
    expect(screen.getAllByRole('menuitem', { name: /^p\d$/ })).toHaveLength(10);
    expect(screen.queryByRole('menuitem', { name: /Show all/ })).toBeNull();
  });

  it('sorts projects with working agents first and shows "<n> active" (PAN-6032)', () => {
    render(
      <HomeComposerProjectChip
        projects={[
          { key: 'alpha', path: '/p/alpha' },
          { key: 'beta', path: '/p/beta' },
        ]}
        value={undefined}
        onChange={() => {}}
        activeCounts={{ beta: 2 }}
      />,
    );
    fireEvent.click(screen.getByTestId('home-composer-project'));
    const rows = screen.getAllByRole('menuitem');
    expect(rows[0]).toHaveTextContent('beta2 active');
    expect(rows[1]).toHaveTextContent('alpha');
  });

  it('the selected project keeps its active count next to the check (PAN-6032)', () => {
    render(
      <HomeComposerProjectChip
        projects={[{ key: 'beta', path: '/p/beta' }]}
        value="beta"
        onChange={() => {}}
        activeCounts={{ beta: 2 }}
      />,
    );
    fireEvent.click(screen.getByTestId('home-composer-project'));
    const row = screen.getByRole('menuitem', { name: /^beta/ });
    expect(row).toHaveTextContent('2 active');
    expect(row.querySelector('svg.lucide-check')).not.toBeNull();
  });
});
