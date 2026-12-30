import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GetSetUpCard, type GetSetUpReport } from './home/GetSetUpCard';
import { SetupStrip } from './home/SetupStrip';
import { SetupChecklistBanner } from './SetupChecklistBanner';

/** PAN-8129: a Windows server can't start agents, so the dashboard says so instead of offering setup. */

const LINE =
  "Overdeck can't start agents on Windows yet. To work with agents, open the dashboard of a computer that runs " +
  'Overdeck on Linux or macOS: in the desktop app, choose Connect to a Machine… in the Overdeck menu.';

function report(platform: string): GetSetUpReport {
  return {
    platform,
    allRequiredFound: false,
    checks: ['herdr', 'git', 'node'].map((id) => ({
      id,
      name: id,
      required: true,
      purpose: 'Runs agents',
      found: false,
      version: null,
      install: { linux: `install ${id}`, mac: `install ${id}`, win: `install ${id}` },
    })),
    backend: { name: 'herdr', available: false, reason: null },
  };
}

/** The report is in the cache before the first render, so "renders nothing" is never just "still loading". */
function renderWith(platform: string, element: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['prerequisites'], report(platform));
  return render(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
}

describe('the Windows line', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['home', 'command-deck'] as const)('replaces the missing-tools banner on %s', (tab) => {
    renderWith('win32', <SetupChecklistBanner activeTab={tab} />);

    expect(screen.getByRole('note')).toHaveTextContent(LINE);
    expect(screen.queryByText(/missing required/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('stays when the missing set was dismissed before', () => {
    localStorage.setItem('overdeck-setup-checklist-dismissed', 'git,herdr,node');

    renderWith('win32', <SetupChecklistBanner activeTab="command-deck" />);

    expect(screen.getByRole('note')).toHaveTextContent(LINE);
  });

  it('does not show for a Linux server', () => {
    renderWith('linux', <SetupChecklistBanner activeTab="command-deck" />);

    expect(screen.getByText(/missing required tools/)).toBeInTheDocument();
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });

  it.each([
    ['the Get set up card', <GetSetUpCard />],
    ['the Set up strip', <SetupStrip showMemory />],
  ])('leaves out %s on a Windows server', (_name, element) => {
    const { container } = renderWith('win32', element);

    expect(container).toBeEmptyDOMElement();
  });
});
