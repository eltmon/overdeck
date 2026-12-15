/** PAN-6033 WI-9 — the quiet strip replaces Get set up once every required check passes. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SetupStrip } from '../SetupStrip';
import { openSettingsSection } from '../../../lib/settingsSection';
import { useUiMode } from '../../../lib/simple/uiMode';
import { CODING_AGENT_CASE_INSTALLED, CODING_AGENT_CASES, codingAgentChecks } from './codingAgentFixtures';

const anywhere = vi.hoisted(() => ({ needsSetUp: false }));
vi.mock('../AnywhereSetUpRow', () => ({
  useAnywhereNeedsSetUp: () => anywhere.needsSetUp,
  AnywhereSetUpRow: ({ onOpenSettings }: { onOpenSettings: () => void }) => (
    <button type="button" onClick={onOpenSettings}>Anywhere row</button>
  ),
}));
vi.mock('../../../lib/settingsSection', () => ({ openSettingsSection: vi.fn(), requestSettingsSection: vi.fn() }));

function report(dockerFound = true) {
  return {
    platform: 'linux',
    allRequiredFound: true,
    checks: [
      { id: 'git', name: 'git', required: true, purpose: 'p', found: true, version: '2.40', install: { linux: '', mac: '', win: '' } },
      { id: 'docker', name: 'Docker', required: false, purpose: 'p', found: dockerFound, version: null, install: { linux: 'https://docs.docker.com', mac: 'Install Docker Desktop', win: 'Install Docker Desktop' } },
    ],
    auth: { claude: { ok: true, detail: 'Signed in' }, gh: { installed: true, ok: true } },
    backend: { name: 'herdr', available: true, reason: null },
    memory: { availableGb: 31.2, warnGb: 4, low: false },
  };
}

function renderStrip(body: unknown, showMemory = true) {
  const fetchMock = vi.fn(async (..._args: unknown[]) => Response.json(body));
  vi.stubGlobal('fetch', fetchMock);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <SetupStrip showMemory={showMemory} />
    </QueryClientProvider>,
  );
  return fetchMock;
}

beforeEach(() => {
  anywhere.needsSetUp = false;
  useUiMode.setState({ mode: 'simple' });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('SetupStrip', () => {
  it('shows Set up and free memory, and Re-check refreshes the report', async () => {
    const fetchMock = renderStrip(report());
    const strip = await screen.findByTestId('home-setup-strip');
    expect(strip).toHaveTextContent('Set up');
    expect(strip).toHaveTextContent('Free memory: 31.2 GB');
    expect(screen.queryByText('Docker is not installed')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Re-check/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/prerequisites?refresh=1'));
  });

  it('leaves out free memory when showMemory is false', async () => {
    renderStrip(report(), false);
    expect(await screen.findByTestId('home-setup-strip')).not.toHaveTextContent('Free memory');
  });

  it('names a missing Docker and swaps in the card on Set up', async () => {
    renderStrip(report(false));
    expect(await screen.findByText('Docker is not installed')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Set up' }));
    expect(screen.queryByTestId('home-setup-strip')).not.toBeInTheDocument();
    expect(screen.getByText('Get set up')).toBeInTheDocument();
  });

  it.each([
    ['simple', 'The terminal helper is not installed'],
    ['advanced', 'tmux is not installed'],
  ] as const)('names a missing tmux in %s mode and swaps in the card on Set up (PAN-6557)', async (mode, text) => {
    useUiMode.setState({ mode });
    const base = report();
    const tmux = { id: 'tmux', name: 'tmux', required: false, purpose: 'p', found: false, version: null, install: { linux: 'sudo apt install tmux', mac: 'brew install tmux', win: 'wsl' } };
    renderStrip({ ...base, checks: [...base.checks, tmux] });
    expect(await screen.findByText(text)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Set up' }));
    expect(screen.queryByTestId('home-setup-strip')).not.toBeInTheDocument();
    expect(screen.getByText('Get set up')).toBeInTheDocument();
  });

  it('does not name tmux when it is installed', async () => {
    const base = report();
    const tmux = { id: 'tmux', name: 'tmux', required: false, purpose: 'p', found: true, version: '3.3', install: { linux: '', mac: '', win: '' } };
    renderStrip({ ...base, checks: [...base.checks, tmux] });
    expect(await screen.findByTestId('home-setup-strip')).not.toHaveTextContent('terminal helper');
  });

  it('offers Set up Anywhere only when Anywhere needs setting up', async () => {
    renderStrip(report());
    await screen.findByTestId('home-setup-strip');
    expect(screen.queryByRole('button', { name: 'Set up Anywhere' })).not.toBeInTheDocument();
    cleanup();

    anywhere.needsSetUp = true;
    renderStrip(report());
    fireEvent.click(await screen.findByRole('button', { name: 'Set up Anywhere' }));
    expect(openSettingsSection).toHaveBeenCalledWith('anywhere');
  });

  it('keeps Anywhere reachable from the card that Docker Set up opens', async () => {
    renderStrip(report(false));
    fireEvent.click(await screen.findByRole('button', { name: 'Set up' }));
    fireEvent.click(screen.getByRole('button', { name: 'Anywhere row' }));
    expect(openSettingsSection).toHaveBeenCalledWith('anywhere');
  });

  describe('default coding agent not ready (PAN-6202 FR-8)', () => {
    function caseReport(key: 'A' | 'F') {
      const base = report();
      return { ...base, checks: [...base.checks, ...codingAgentChecks(CODING_AGENT_CASE_INSTALLED[key])], codingAgents: CODING_AGENT_CASES[key] };
    }

    it('case A: names the default model\'s missing coding agent and Set up opens the card', async () => {
      renderStrip(caseReport('A'));
      const strip = await screen.findByTestId('home-setup-strip');
      expect(strip).toHaveTextContent('Default model needs Claude');
      fireEvent.click(screen.getByRole('button', { name: 'Set up' }));
      expect(screen.queryByTestId('home-setup-strip')).not.toBeInTheDocument();
      expect(screen.getByText('Get set up')).toBeInTheDocument();
    });

    it('case A (Advanced): uses the full coding agent name', async () => {
      useUiMode.setState({ mode: 'advanced' });
      renderStrip(caseReport('A'));
      expect(await screen.findByTestId('home-setup-strip')).toHaveTextContent('Default model needs Claude Code');
    });

    it('case F: a ready default names nothing', async () => {
      renderStrip(caseReport('F'));
      expect(await screen.findByTestId('home-setup-strip')).not.toHaveTextContent('Default model needs');
    });
  });
});
