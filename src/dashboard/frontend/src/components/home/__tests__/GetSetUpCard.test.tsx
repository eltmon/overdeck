import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GetSetUpCard, hasRequiredFailing, useGetSetUpReport, type GetSetUpReport } from '../GetSetUpCard';
import { useUiMode } from '../../../lib/simple/uiMode';
import {
  CODING_AGENT_CASE_INSTALLED,
  CODING_AGENT_CASES,
  CODING_AGENT_INSTALL,
  codingAgentChecks,
} from './codingAgentFixtures';
import { SIMPLE_STRINGS } from '../../../lib/simple/strings';
import type { SetupInstallStatus, SetupInstallTarget, SetupInstallTargets } from '../useSetupInstalls';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: async () => ({ 'x-overdeck-csrf-token': 'csrf' }),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

function baseReport(overrides: Record<string, unknown> = {}) {
  return {
    platform: 'linux',
    allRequiredFound: true,
    checks: [
      { id: 'gh', name: 'GitHub CLI', required: false, purpose: 'p', found: true, version: '2.0', install: { linux: 'sudo apt install gh', mac: 'brew install gh', win: 'winget install GitHub.cli' } },
      { id: 'herdr', name: 'Herdr', required: true, purpose: 'p', found: true, version: '1.0', install: { linux: 'pan install', mac: 'pan install', win: 'pan install' } },
      { id: 'tmux', name: 'tmux', required: false, purpose: 'p', found: true, version: '3.3', install: { linux: 'sudo apt install tmux', mac: 'brew install tmux', win: 'wsl' } },
      { id: 'docker', name: 'Docker', required: false, purpose: 'p', found: false, version: null, install: { linux: 'https://docs.docker.com', mac: 'Install Docker Desktop', win: 'Install Docker Desktop' } },
      { id: 'git', name: 'git', required: true, purpose: 'p', found: true, version: '2.40', install: { linux: '', mac: '', win: '' } },
    ],
    auth: {
      claude: { ok: true, detail: 'Signed in (max)' },
      gh: { installed: true, ok: true },
    },
    backend: { name: 'herdr', available: true, reason: null },
    memory: { availableGb: 8, warnGb: 4, low: false },
    ...overrides,
  };
}

/** A report for a PRD §4 coding-agent case: its catalog checks plus its codingAgents. */
function caseReport(key: keyof typeof CODING_AGENT_CASES, overrides: Record<string, unknown> = {}) {
  const base = baseReport();
  return {
    ...base,
    checks: [...base.checks, ...codingAgentChecks(CODING_AGENT_CASE_INSTALLED[key])],
    codingAgents: CODING_AGENT_CASES[key],
    ...overrides,
  };
}

function renderCard(report: unknown) {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => report });
  vi.stubGlobal('fetch', fetchMock);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <GetSetUpCard />
    </QueryClientProvider>,
  );
  return fetchMock;
}

const IDLE: SetupInstallStatus = { block: null, job: { state: 'idle' } };
const STARTED = '2026-12-15T10:00:00.000Z';

function installTargets(overrides: Partial<SetupInstallTargets> = {}): SetupInstallTargets {
  return { herdr: IDLE, tmux: IDLE, gh: IDLE, socat: IDLE, ...overrides };
}

/** A report where the named catalog tools are missing. */
function missingReport(ids: string[], overrides: Record<string, unknown> = {}) {
  const base = baseReport();
  return {
    ...base,
    checks: base.checks.map((check) => (ids.includes(check.id) ? { ...check, found: false, version: null } : check)),
    ...(ids.includes('herdr') ? { backend: { name: 'herdr', available: false, reason: 'missing' } } : {}),
    ...overrides,
  };
}

/** Renders the card with each API answering its own body; the install status is known from the start. */
function renderWithInstalls(report: unknown, targets: SetupInstallTargets) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return { ok: true, status: 202, json: async () => IDLE };
    return { ok: true, status: 200, json: async () => (url === '/api/prereqs/installs' ? { targets } : report) };
  });
  vi.stubGlobal('fetch', fetchMock);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(['setup-installs'], { targets, ranThisVisit: false });
  render(
    <QueryClientProvider client={queryClient}>
      <GetSetUpCard />
    </QueryClientProvider>,
  );
  const posted = (target: SetupInstallTarget) =>
    fetchMock.mock.calls.filter(([url, init]) => url === `/api/prereqs/installs/${target}` && init?.method === 'POST').length;
  return { fetchMock, posted };
}

async function findRow(label: string | RegExp): Promise<HTMLElement> {
  return (await screen.findByText(label)).closest<HTMLElement>('[data-setup-row]')!;
}

describe('GetSetUpCard', () => {
  const originalClipboard = navigator.clipboard;

  beforeEach(() => {
    localStorage.clear();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useUiMode.setState({ mode: 'advanced' });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: originalClipboard,
    });
  });

  it('renders the "Connect GitHub" to-do in Simple mode and shows gh auth login on Set up', async () => {
    useUiMode.setState({ mode: 'simple' });
    renderCard(baseReport({ auth: { claude: { ok: true, detail: 'Signed in' }, gh: { installed: true, ok: false } } }));

    expect(await screen.findByText('Connect GitHub')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Set up' })[0]!);
    expect(screen.getByText('gh auth login')).toBeInTheDocument();
  });

  it('calls fetch with refresh=1 when Re-check is clicked', async () => {
    const fetchMock = renderCard(baseReport());
    await screen.findByText('Get set up');

    fireEvent.click(screen.getByRole('button', { name: /Re-check/ }));

    await waitFor(() => expect(fetchMock).toHaveBeenLastCalledWith('/api/prerequisites?refresh=1'));
  });

  it('renders no Hide (×) button (PAN-6033)', async () => {
    renderCard(baseReport());
    await screen.findByText('Get set up');
    expect(screen.queryByRole('button', { name: 'Hide' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button').map((b) => b.textContent?.trim())).not.toContain('');
  });

  describe('coding agent rows (PAN-6202)', () => {
    const asReport = (report: unknown) => report as GetSetUpReport;

    it('case C (Advanced): Claude installed but signed out fails setup with the Claude sign-in row', async () => {
      const report = caseReport('C');
      renderCard(report);
      expect(await screen.findByText('Log in to Claude Code')).toBeInTheDocument();
      fireEvent.click(screen.getAllByRole('button', { name: 'Set up' })[0]!);
      expect(screen.getByText('claude')).toBeInTheDocument();
      expect(screen.getByText('/login')).toBeInTheDocument();
      expect(hasRequiredFailing(asReport(report))).toBe(true);
    });

    it('case C (Simple): the sign-in row says "Sign in to Claude"', async () => {
      useUiMode.setState({ mode: 'simple' });
      renderCard(caseReport('C'));
      expect(await screen.findByText('Sign in to Claude')).toBeInTheDocument();
    });

    it('case A: Codex ready with a Claude default is not failing and names the missing default agent', async () => {
      const report = caseReport('A');
      renderCard(report);
      expect(await screen.findByText('Your default model needs Claude Code. Ready now: Codex')).toBeInTheDocument();
      expect(screen.queryByText(/Log in to/)).not.toBeInTheDocument();
      fireEvent.click(screen.getAllByRole('button', { name: 'Set up' })[0]!);
      expect(screen.getByText(CODING_AGENT_INSTALL.claude)).toBeInTheDocument();
      expect(hasRequiredFailing(asReport(report))).toBe(false);
    });

    it('case B: no coding agent is a note with install commands, never a failure', async () => {
      const report = caseReport('B');
      renderCard(report);
      const label = await screen.findByText(/^Agents need a coding agent/);
      const row = label.parentElement!;
      expect(row.querySelector('[aria-label="note"]')).not.toBeNull();
      expect(row.querySelector('[aria-label="to do"]')).toBeNull();
      fireEvent.click(screen.getAllByRole('button', { name: 'Set up' })[0]!);
      for (const command of Object.values(CODING_AGENT_INSTALL)) {
        expect(screen.getByText(command)).toBeInTheDocument();
      }
      expect(hasRequiredFailing(asReport(report))).toBe(false);
    });

    it('case D: Codex installed but signed out shows the Codex sign-in row', async () => {
      const report = caseReport('D');
      renderCard(report);
      expect(await screen.findByText('Log in to Codex')).toBeInTheDocument();
      fireEvent.click(screen.getAllByRole('button', { name: 'Set up' })[0]!);
      expect(screen.getByText('codex login')).toBeInTheDocument();
      expect(hasRequiredFailing(asReport(report))).toBe(true);
    });

    it('case E: a signed-out Claude default is a to-do but not failing while Codex is ready', async () => {
      const report = caseReport('E');
      renderCard(report);
      expect(await screen.findByText('Log in to Claude Code')).toBeInTheDocument();
      expect(screen.getByText('Coding agent ready: Codex')).toBeInTheDocument();
      expect(hasRequiredFailing(asReport(report))).toBe(false);
    });

    it('case F: Claude signed in shows both rows done', async () => {
      useUiMode.setState({ mode: 'simple' });
      renderCard(caseReport('F'));
      expect(await screen.findByText('Claude is signed in')).toBeInTheDocument();
      expect(screen.getByText('Coding agent ready: Claude')).toBeInTheDocument();
    });

    it('a report without codingAgents never fails on the Claude login and shows no sign-in row', async () => {
      const report = baseReport({ auth: { claude: { ok: false, detail: 'Not signed in' }, gh: { installed: true, ok: true } } });
      renderCard(report);
      await screen.findByText('Get set up');
      expect(screen.queryByText(/Log in to/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Coding agent/)).not.toBeInTheDocument();
      expect(hasRequiredFailing(asReport(report))).toBe(false);
    });
  });

  describe('installs (PAN-6557)', () => {
    const S = SIMPLE_STRINGS.setup;

    it('Set up on macOS installs Herdr and tmux on the server and shows no command', async () => {
      const { posted } = renderWithInstalls(missingReport(['herdr', 'tmux'], { platform: 'darwin' }), installTargets());
      for (const [label, target] of [['Herdr is not ready', 'herdr'], ['Install tmux (plain terminals)', 'tmux']] as const) {
        const row = within(await findRow(label));
        fireEvent.click(row.getByRole('button', { name: 'Set up' }));
        await waitFor(() => expect(posted(target)).toBe(1));
      }
      expect(screen.queryByText('pan install')).not.toBeInTheDocument();
      expect(screen.queryByText('brew install tmux')).not.toBeInTheDocument();
    });

    it('a running job shows the spinner, the text and the latest line, and no button', async () => {
      const job = { state: 'running', trigger: 'button', startedAt: STARTED, detail: '==> Pouring tmux' } as const;
      renderWithInstalls(missingReport(['tmux'], { platform: 'darwin' }), installTargets({ tmux: { block: null, job } }));
      await screen.findByText('==> Pouring tmux');
      const row = within(await findRow('Install tmux (plain terminals)'));
      expect(row.getByLabelText('installing')).toBeInTheDocument();
      expect(row.getByText('Installing…')).toBeInTheDocument();
      expect(row.queryByRole('button')).not.toBeInTheDocument();
    });

    it('a failed job shows its message, the command and Try again', async () => {
      const job = { state: 'failed', trigger: 'button', startedAt: STARTED, finishedAt: STARTED, message: 'Error: no bottle' } as const;
      const { posted } = renderWithInstalls(
        missingReport(['tmux'], { platform: 'darwin' }),
        installTargets({ tmux: { block: null, job } }),
      );
      await screen.findByText('The install did not finish: Error: no bottle');
      const row = within(await findRow('Install tmux (plain terminals)'));
      expect(row.getByText(S.runInstead)).toBeInTheDocument();
      expect(row.getByText('brew install tmux')).toBeInTheDocument();
      fireEvent.click(row.getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(posted('tmux')).toBe(1));
    });

    it('a refused request shows like a failed job', async () => {
      const { fetchMock } = renderWithInstalls(missingReport(['tmux'], { platform: 'darwin' }), installTargets());
      const answer = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url, init) =>
        init?.method === 'POST' ? { ok: false, status: 401, json: async () => IDLE } : answer(url, init));
      const row = within(await findRow('Install tmux (plain terminals)'));
      fireEvent.click(row.getByRole('button', { name: 'Set up' }));
      expect(await row.findByText('The install did not finish: Overdeck could not start it (HTTP 401).')).toBeInTheDocument();
      expect(row.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
      expect(row.getByText('brew install tmux')).toBeInTheDocument();
    });

    it('Linux without Homebrew shows the command and the administrator reason', async () => {
      const blocked: SetupInstallStatus = { block: 'needs-admin', job: { state: 'idle' } };
      const { posted } = renderWithInstalls(missingReport(['tmux']), installTargets({ tmux: blocked }));
      const row = within(await findRow('Install tmux (plain terminals)'));
      fireEvent.click(row.getByRole('button', { name: 'Set up' }));
      expect(row.getByText(S.reasonNeedsAdmin)).toBeInTheDocument();
      expect(row.getByText('sudo apt install tmux')).toBeInTheDocument();
      expect(posted('tmux')).toBe(0);
    });

    it('macOS without Homebrew shows the Homebrew install command first, and the Homebrew reason', async () => {
      const blocked: SetupInstallStatus = { block: 'needs-homebrew', job: { state: 'idle' } };
      renderWithInstalls(missingReport(['tmux'], { platform: 'darwin' }), installTargets({ tmux: blocked }));
      const rowElement = await findRow('Install tmux (plain terminals)');
      const row = within(rowElement);
      fireEvent.click(row.getByRole('button', { name: 'Set up' }));
      expect(row.getByText(S.reasonNeedsHomebrew)).toBeInTheDocument();
      expect([...rowElement.querySelectorAll('code')].map((code) => code.textContent)).toEqual([
        '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"',
        'brew install tmux',
      ]);
    });

    it('an unknown install status shows the command and says so', async () => {
      renderCard(missingReport(['tmux']));
      const row = within(await findRow('Install tmux (plain terminals)'));
      fireEvent.click(row.getByRole('button', { name: 'Set up' }));
      expect(row.getByText(S.reasonUnknown)).toBeInTheDocument();
      expect(row.getByText('sudo apt install tmux')).toBeInTheDocument();
    });

    it('a missing gh installs; an installed gh that is signed out shows the login command and reason', async () => {
      const auth = (installed: boolean) => ({ claude: { ok: true, detail: '' }, gh: { installed, ok: false } });
      const missing = renderWithInstalls(missingReport(['gh'], { platform: 'darwin', auth: auth(false) }), installTargets());
      const label = 'Log in to the GitHub CLI (gh)';
      const row = within(await findRow(label));
      fireEvent.click(row.getByRole('button', { name: 'Set up' }));
      await waitFor(() => expect(missing.posted('gh')).toBe(1));
      cleanup();

      renderWithInstalls(baseReport({ auth: auth(true) }), installTargets());
      const signedOut = within(await findRow(label));
      fireEvent.click(signedOut.getByRole('button', { name: 'Set up' }));
      expect(signedOut.getByText('gh auth login')).toBeInTheDocument();
      expect(signedOut.getByText(S.reasonSignIn)).toBeInTheDocument();
    });

    const BWRAP = 'sudo apt-get install -y bubblewrap';
    const isolation = { inUse: true, ready: false, bubblewrap: { found: false, command: BWRAP }, socat: { ready: true, command: null } };
    it.each([
      ['sign-in', caseReport('C'), 'Log in to Claude Code', 'claude', S.reasonSignIn],
      ['coding-agent (none)', caseReport('B'), /^Agents need a coding agent/, CODING_AGENT_INSTALL.claude, S.reasonChooseAgent],
      ['coding-agent (default)', caseReport('A'), /^Your default model needs/, CODING_AGENT_INSTALL.claude, S.reasonChooseAgent],
      ['bubblewrap', baseReport({ isolation }), 'Install bubblewrap (agent isolation)', BWRAP, S.reasonNeedsAdmin],
      ['docker on Linux', baseReport(), 'Docker (optional)', 'https://docs.docker.com', S.reasonNeedsAdmin],
      ['docker on macOS', baseReport({ platform: 'darwin' }), 'Docker (optional)', 'Install Docker Desktop', S.reasonDockerDesktop],
    ])('the %s row shows its command with the reason', async (_row, report, label, command, reason) => {
      renderWithInstalls(report, installTargets());
      const row = within(await findRow(label));
      expect(row.queryByText(reason)).not.toBeInTheDocument();
      fireEvent.click(row.getByRole('button', { name: 'Set up' }));
      expect(row.getByText(command)).toBeInTheDocument();
      expect(row.getByText(reason)).toBeInTheDocument();
    });
  });

  it('shows the low-memory sentence when memory is low', async () => {
    renderCard(baseReport({ memory: { availableGb: 3, warnGb: 4, low: true } }));
    expect(await screen.findByText('Free memory: 3 GB')).toBeInTheDocument();
    expect(screen.getByText('New agents may wait for memory to free up.')).toBeInTheDocument();
  });

  it('hides the memory row when memory is null', async () => {
    renderCard(baseReport({ memory: null }));
    await screen.findByText('Get set up');
    expect(screen.queryByText(/Free memory/)).not.toBeInTheDocument();
  });

  describe('agent isolation rows (PAN-6073)', () => {
    const APT = 'sudo apt-get update && sudo apt-get install -y bubblewrap';
    const missing = {
      ready: false,
      bubblewrap: { found: false, command: APT },
      socat: { ready: false, command: 'pan sync' },
    };

    it('shows no bubblewrap or socat row while agent isolation will not be used', async () => {
      const report = baseReport({ isolation: { inUse: false, ...missing } });
      renderCard(report);
      await screen.findByText('Get set up');
      expect(screen.queryByText(/bubblewrap/)).not.toBeInTheDocument();
      expect(screen.queryByText(/socat/)).not.toBeInTheDocument();
      expect(hasRequiredFailing(report as unknown as GetSetUpReport)).toBe(false);
    });

    it('shows each missing tool with its exact command while agent isolation will be used', async () => {
      const report = baseReport({ isolation: { inUse: true, ...missing } });
      renderCard(report);
      expect(await screen.findByText('Install bubblewrap (agent isolation)')).toBeInTheDocument();
      expect(screen.getByText('Install socat (agent isolation)')).toBeInTheDocument();
      for (const button of screen.getAllByRole('button', { name: 'Set up' })) fireEvent.click(button);
      expect(screen.getByText(APT)).toBeInTheDocument();
      expect(screen.getByText('pan sync')).toBeInTheDocument();
      expect(hasRequiredFailing(report as unknown as GetSetUpReport)).toBe(true);
    });

    it('marks both done, and nothing required, once they are installed', async () => {
      const report = baseReport({
        isolation: { inUse: true, ready: true, bubblewrap: { found: true, command: null }, socat: { ready: true, command: null } },
      });
      renderCard(report);
      expect(await screen.findByText('bubblewrap is installed (agent isolation)')).toBeInTheDocument();
      expect(screen.getByText('socat is installed (agent isolation)')).toBeInTheDocument();
      expect(hasRequiredFailing(report as unknown as GetSetUpReport)).toBe(false);
    });
  });
});

describe('useGetSetUpReport showCard (PAN-6202 D2)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function Probe() {
    const setup = useGetSetUpReport();
    if (!setup.valid) return null;
    return <span data-testid="probe">{`showCard:${setup.showCard} requiredFailing:${setup.requiredFailing}`}</span>;
  }

  async function probe(report: unknown): Promise<string> {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => report }));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <Probe />
      </QueryClientProvider>,
    );
    return (await screen.findByTestId('probe')).textContent ?? '';
  }

  it('case B: no coding agent shows the card without failing setup', async () => {
    expect(await probe(caseReport('B'))).toBe('showCard:true requiredFailing:false');
  });

  it('case A: a ready Codex keeps the strip', async () => {
    expect(await probe(caseReport('A'))).toBe('showCard:false requiredFailing:false');
  });

  it('an install that ran in this visit keeps the card and its finished rows once every check passes (PAN-6557)', async () => {
    const started = { state: 'running', trigger: 'boot', startedAt: STARTED, detail: null } as const;
    const ended = { state: 'succeeded', trigger: 'boot', startedAt: STARTED, finishedAt: STARTED } as const;
    let finished = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const targets = installTargets({ herdr: { block: null, job: finished ? ended : started } });
      const report = finished ? baseReport() : missingReport(['herdr']);
      return { ok: true, status: 200, json: async () => (url === '/api/prereqs/installs' ? { targets } : report) };
    }));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <Probe />
        <GetSetUpCard />
      </QueryClientProvider>,
    );
    expect(await screen.findByLabelText('installing')).toBeInTheDocument();
    finished = true;
    await act(() => queryClient.invalidateQueries({ queryKey: ['setup-installs'] }));
    expect(await screen.findByText('Herdr is ready')).toBeInTheDocument();
    expect(screen.getByTestId('probe')).toHaveTextContent('showCard:true requiredFailing:false');
  });

  it('case C: a signed-out Claude shows the card and fails setup', async () => {
    expect(await probe(caseReport('C'))).toBe('showCard:true requiredFailing:true');
  });
});
