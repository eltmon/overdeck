/** PAN-6033 WI-10e — the fresh-install blocks of Simple Home. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAddProjectDialog } from '../project/new/addProjectDialogStore';
import { useHomeComposerSeed } from '../home/homeComposerSeed';
import { SimpleFreshInstall } from './SimpleFreshInstall';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('SimpleFreshInstall', () => {
  it('hides the first-project card when showFirstProject is false', () => {
    render(<SimpleFreshInstall showFirstProject={false} />);
    expect(screen.queryByText('Add your first project')).not.toBeInTheDocument();
    expect(screen.getByText('Things to try')).toBeInTheDocument();
    expect(screen.getByText(/Work you start shows up here/)).toBeInTheDocument();
  });

  it('opens the add-project dialog in new and clone modes', () => {
    const show = vi.fn();
    vi.spyOn(useAddProjectDialog, 'getState').mockReturnValue({ ...useAddProjectDialog.getState(), show });
    render(<SimpleFreshInstall showFirstProject />);
    fireEvent.click(screen.getByRole('button', { name: 'Add a project' }));
    expect(show).toHaveBeenCalledWith('new');
    fireEvent.click(screen.getByRole('button', { name: 'Clone from GitHub' }));
    expect(show).toHaveBeenCalledWith('clone');
  });

  it('a starter chip seeds the composer with its text', () => {
    const request = vi.fn();
    vi.spyOn(useHomeComposerSeed, 'getState').mockReturnValue({ ...useHomeComposerSeed.getState(), request });
    render(<SimpleFreshInstall showFirstProject={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Find and fix a failing test' }));
    expect(request).toHaveBeenCalledWith('Find and fix a failing test');
  });
});
