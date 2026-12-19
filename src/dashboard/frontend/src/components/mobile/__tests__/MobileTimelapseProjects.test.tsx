/**
 * PAN-6709 WI-5: the timelapse project list (fetch stubbed) and the issue-prefix
 * rule the issue sheet uses to find an issue's project.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { projectKeyForIssue, type MobileProject } from '../mobileProjects';
import { MobileTimelapseProjects } from '../timelapse/MobileTimelapseProjects';

function renderWithQuery(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

function respond(status: number, body: unknown): void {
  vi.mocked(globalThis.fetch).mockResolvedValue(new Response(JSON.stringify(body), { status }));
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('projectKeyForIssue', () => {
  const projects: MobileProject[] = [
    { key: 'overdeck', name: 'Overdeck', path: '/p/overdeck', linearTeam: 'PAN' },
    { key: 'myn', name: 'Mind Your Now', path: '/p/myn', linearTeam: 'MIN' },
  ];

  it('matches the issue prefix to a project, ignoring case', () => {
    expect(projectKeyForIssue('pan-12', projects)).toBe('overdeck');
    expect(projectKeyForIssue('MIN-841', projects)).toBe('myn');
  });

  it('returns null for an id with no number or an unknown prefix', () => {
    expect(projectKeyForIssue('PAN', projects)).toBeNull();
    expect(projectKeyForIssue('LEX-1', projects)).toBeNull();
  });
});

describe('MobileTimelapseProjects', () => {
  it('lists each registered project and opens the tapped one', async () => {
    respond(200, [
      { key: 'alpha', name: 'Alpha', path: '/p/alpha' },
      { key: 'beta', path: '/p/beta' },
    ]);
    const onOpen = vi.fn();
    renderWithQuery(<MobileTimelapseProjects onOpen={onOpen} />);
    const alpha = await screen.findByRole('button', { name: /Alpha/ });
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByRole('button', { name: /beta/ })).toBeTruthy();
    fireEvent.click(alpha);
    expect(onOpen).toHaveBeenCalledWith('alpha');
  });

  it('says so when the projects cannot load', async () => {
    respond(500, { error: 'boom' });
    renderWithQuery(<MobileTimelapseProjects onOpen={vi.fn()} />);
    expect(await screen.findByText("Couldn't load projects.")).toBeTruthy();
  });

  it('says so when no project is registered', async () => {
    respond(200, []);
    renderWithQuery(<MobileTimelapseProjects onOpen={vi.fn()} />);
    expect(await screen.findByText('No projects registered.')).toBeTruthy();
  });
});
