/** PAN-6033 WI-17b — the Projects grid, busiest first. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectData } from '../../../CommandDeck/projectsData';
import { useAddProjectDialog } from '../../../project/new/addProjectDialogStore';
import { ProjectsGrid } from '../ProjectsGrid';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function project(name: string, features = 0, specOnly = 0): ProjectData {
  return {
    key: name,
    name,
    path: `/p/${name}`,
    features: [
      ...Array.from({ length: features }, (_, i) => ({ issueId: `${name}-${i}`, specOnlyPlanned: false })),
      ...Array.from({ length: specOnly }, (_, i) => ({ issueId: `${name}-s${i}`, specOnlyPlanned: true })),
    ],
  } as unknown as ProjectData;
}

function renderGrid(props: Partial<Parameters<typeof ProjectsGrid>[0]>) {
  return render(<ProjectsGrid projects={[]} isLoading={false} isError={false} showPlannedBacklog {...props} />);
}

const tileNames = () => screen.getAllByTestId(/^home-project-(?!active)/).filter((el) => el.tagName === 'BUTTON').map((el) => el.getAttribute('data-testid'));

describe('ProjectsGrid', () => {
  it('orders projects busiest first, then by name', () => {
    renderGrid({ projects: [project('alpha', 1), project('bravo', 23), project('charlie', 3)] });
    expect(tileNames()).toEqual(['home-project-bravo', 'home-project-charlie', 'home-project-alpha']);
  });

  it('says from when a number is that is older than the server\'s start (PAN-7251)', () => {
    const keptAt = new Date(new Date().setHours(6, 12, 0, 0)).toISOString();
    renderGrid({ projects: [{ ...project('alpha', 2), scan: 'waiting', keptAt }, project('bravo', 1)] });
    expect(screen.getAllByTestId('home-project-active-count').map((el) => el.textContent)).toEqual(['2 at 06:12', '1']);
    expect(screen.getByTestId('home-project-alpha')).toHaveAttribute('title', '/p/alpha · as of 06:12, being checked');
  });

  it('opens a project deck when its tile is clicked', () => {
    const onSelectProject = vi.fn();
    renderGrid({ projects: [project('overdeck')], onSelectProject });
    fireEvent.click(screen.getByTestId('home-project-overdeck'));
    expect(onSelectProject).toHaveBeenCalledWith('overdeck');
  });

  it('shows nine tiles and Show 3 more for twelve projects', () => {
    renderGrid({ projects: Array.from({ length: 12 }, (_, i) => project(`p${String(i).padStart(2, '0')}`)) });
    expect(tileNames()).toHaveLength(9);
    expect(screen.getByRole('button', { name: 'Show 3 more' })).toBeInTheDocument();
  });

  it('counts spec-only planned rows only when the planned backlog is shown', () => {
    const { rerender } = renderGrid({ projects: [project('overdeck', 0, 1)] });
    expect(screen.getByTestId('home-project-active-count')).toHaveTextContent('1');
    rerender(<ProjectsGrid projects={[project('overdeck', 0, 1)]} isLoading={false} isError={false} showPlannedBacklog={false} />);
    expect(screen.queryByTestId('home-project-active-count')).not.toBeInTheDocument();
  });

  it('shows the empty state with a New project button', () => {
    const onNewProject = vi.fn();
    renderGrid({ onNewProject });
    expect(screen.getByTestId('home-projects-empty')).toHaveTextContent('No projects yet.');
    fireEvent.click(screen.getByTestId('home-new-project-empty'));
    expect(onNewProject).toHaveBeenCalled();
  });

  it('keeps the loading error inside the section', () => {
    renderGrid({ isError: true });
    expect(screen.getByRole('alert')).toHaveTextContent('Projects could not be loaded. The rest of Home is still available.');
  });

  it('Clone from GitHub opens the add-project dialog in clone mode', () => {
    const show = vi.fn();
    vi.spyOn(useAddProjectDialog, 'getState').mockReturnValue({ ...useAddProjectDialog.getState(), show });
    renderGrid({});
    fireEvent.click(screen.getByRole('button', { name: 'Clone from GitHub' }));
    expect(show).toHaveBeenCalledWith('clone');
  });
});
