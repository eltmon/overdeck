import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSetupInstaller, SETUP_INSTALL_TARGETS } from '../../../../../../lib/setup-installer.js';
import { GetSetUpCard, hasRequiredFailing, useGetSetUpReport } from '../GetSetUpCard';
import type { GetSetUpReport } from '../setUpReport';
import {
  CODING_AGENT_CASE_INSTALLED,
  CODING_AGENT_CASES,
  codingAgentChecks,
} from './codingAgentFixtures';
import type { SetupInstallStatus, SetupInstallTarget, SetupInstallTargets } from '../useSetupInstalls';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: async () => ({ 'x-overdeck-csrf-token': 'csrf' }),
}));

const { popoutTerminal } = vi.hoisted(() => ({ popoutTerminal: vi.fn() }));
vi.mock('../../../lib/popoutTerminal', () => ({ popoutTerminal }));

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
  return { ...(Object.fromEntries(SETUP_INSTALL_TARGETS.map((target) => [target, IDLE])) as unknown as SetupInstallTargets), ...overrides };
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
  queryClient.setQueryData(['setup-installs'], { starting: false, targets, ranThisVisit: false });
  render(
    <QueryClientProvider client={queryClient}>
      <GetSetUpCard />
    </QueryClientProvider>,
  );
  const posted = (target: SetupInstallTarget) =>
    fetchMock.mock.calls.filter(([url, init]) => url === `/api/prereqs/installs/${target}` && init?.method === 'POST').length;
  return { fetchMock, posted };
}

/** The rows' own words must stay free of commands and of the `pan` CLI. */
function expectNoCommand(): void {
  const card = document.querySelector('[data-component="get-set-up-card"]')!;
  expect(card.querySelector('code')).toBeNull();
  expect(card.textContent).not.toMatch(/\b(?:pan|brew|sudo|curl|npm)\b/);
}

async function findRow(label: string | RegExp): Promise<HTMLElement> {
  return (await screen.findByText(label)).closest<HTMLElement>('[data-setup-row]')!;
}

describe('GetSetUpCard', () => {
  beforeEach(() => {
    localStorage.clear();
    popoutTerminal.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders the "Connect GitHub" to-do with a Sign in button', async () => {
    renderCard(baseReport({ auth: { claude: { ok: true, detail: 'Signed in' }, gh: { installed: true, ok: false } } }));
    expect(within(await findRow('Connect GitHub')).getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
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

    it('case C: Claude installed but signed out fails setup with the Claude sign-in row', async () => {
      const report = caseReport('C');
      renderCard(report);
      expect(within(await findRow('Sign in to Claude')).getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
      expect(hasRequiredFailing(asReport(report))).toBe(true);
    });

    it('case A: Codex ready with a Claude default is not failing and names the missing default agent', async () => {
      const report = caseReport('A');
      renderCard(report);
      const row = within(await findRow('Your default model needs Claude. Ready now: Codex'));
      expect(row.getByRole('button', { name: 'Install' })).toBeInTheDocument();
      expect(screen.queryByText(/Sign in to/)).not.toBeInTheDocument();
      expect(hasRequiredFailing(asReport(report))).toBe(false);
    });

    it.each([
      ['Use ChatGPT', 'Signed in with ChatGPT'],
      ['Use Codex', 'Signed in'],
    ])('offers the account that is signed in before the install: %s (PAN-8322)', async (button, signInDetail) => {
      const report = caseReport('A');
      const agents = report.codingAgents.agents.map((agent) => (agent.harness === 'codex' ? { ...agent, signInDetail } : agent));
      const fetchMock = renderCard({
        ...report,
        codingAgents: { ...report.codingAgents, agents },
        startAccount: { account: 'chatgpt', signedIn: true, asks: false, offered: ['claude', 'chatgpt'] },
      });
      const row = within(await findRow('Your default model needs Claude. Ready now: Codex'));
      expect(row.getAllByRole('button').map((element) => element.textContent)).toEqual([button, 'Install']);
      fireEvent.click(row.getByRole('button', { name: button }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/start-account', expect.objectContaining({
        method: 'POST', body: JSON.stringify({ account: 'chatgpt' }),
      })));
    });

    it('says when the account could not become the default (PAN-8322)', async () => {
      const report = { ...caseReport('A'), startAccount: { account: 'chatgpt', signedIn: true, asks: false, offered: ['chatgpt'] } };
      const fetchMock = renderCard(report);
      const button = await screen.findByRole('button', { name: 'Use Codex' });
      fetchMock.mockImplementation(async (url: string) => (url === '/api/start-account' ? new Response('{}', { status: 500 }) : Response.json(report)));
      fireEvent.click(button);
      expect(await screen.findByText('That did not work. Try again.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Use Codex' })).toBeEnabled();
    });

    it('case B: no coding agent is a note with one Install button for each program, never a failure', async () => {
      const report = caseReport('B');
      const { posted } = renderWithInstalls(report, installTargets());
      const note = await findRow(/^Agents need a coding agent/);
      expect(note.querySelector('[aria-label="note"]')).not.toBeNull();
      expect(within(note).queryByRole('button')).not.toBeInTheDocument();
      for (const [label, target] of [['Claude', 'claude'], ['Codex', 'codex'], ['Pi', 'pi'], ['OpenCode', 'opencode']] as const) {
        expect(posted(target)).toBe(0);
        fireEvent.click(within(await findRow(label)).getByRole('button', { name: 'Install' }));
        await waitFor(() => expect(posted(target)).toBe(1));
      }
      expectNoCommand();
      expect(hasRequiredFailing(asReport(report))).toBe(false);
    });

    it('offers Continue with Google with its condition (PAN-8321)', async () => {
      const { posted } = renderWithInstalls(caseReport('B'), installTargets());
      const row = await findRow('Continue with Google');
      expect(row).toHaveTextContent('May also work without paying. 18 or older, not in every country');
      expect(row.previousElementSibling).toHaveTextContent('Codex');
      expect(within(row).getAllByRole('button')).toHaveLength(1);
      fireEvent.click(within(row).getByRole('button', { name: 'Set up' }));
      await waitFor(() => expect(posted('agy')).toBe(1));
      expect(document.body).not.toHaveTextContent('Antigravity');
    });

    it('says when Overdeck cannot install the Google program here, without a button', async () => {
      renderWithInstalls(caseReport('B'), installTargets({ agy: { block: 'unsupported-platform', job: { state: 'idle' } } }));
      const row = await findRow('Continue with Google');
      expect(row).toHaveTextContent('Overdeck cannot install this on this operating system.');
      expect(within(row).queryByRole('button')).not.toBeInTheDocument();
    });

    it('keeps that name for the sign-in, and says when it is done', async () => {
      const report = caseReport('G');
      const { fetchMock } = renderWithInstalls(report, installTargets());
      const row = await findRow('Continue with Google');
      expect(row).toHaveTextContent('18 or older, not in every country');
      fireEvent.click(within(row).getByRole('button', { name: 'Sign in' }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/prereqs/terminals/agy', expect.objectContaining({ method: 'POST' })));
      cleanup();

      const signedIn = (signInDetail: string) => ({
        ...report,
        codingAgents: {
          ...report.codingAgents,
          state: 'ready',
          // As the server answers while the default model runs on Claude.
          signInHarness: signInDetail === 'Signed in with Google' ? null : 'antigravity',
          agents: report.codingAgents.agents.map((agent) => (agent.prerequisiteId === 'agy' ? { ...agent, signIn: 'ok', signInDetail, signInCommands: [], ready: true } : agent)),
        },
      });
      renderCard(signedIn('Signed in with Google'));
      expect(await findRow('Signed in with Google')).not.toHaveTextContent('18 or older');
      cleanup();
      renderCard(signedIn('Gemini API key'));
      expect(await screen.findByText('Google Antigravity is signed in')).toBeInTheDocument();
      expect(screen.queryByText('Signed in with Google')).not.toBeInTheDocument();
    });

    describe('the ChatGPT account (PAN-8322)', () => {
      /** Case D after the sign-in, as the server answers while the default model runs on `signInHarness` or on Claude. */
      const signedIn = (platform: string, signInDetail: string, signInHarness: string | null) => {
        const report = caseReport('D', { platform });
        return {
          ...report,
          codingAgents: {
            ...report.codingAgents, state: 'ready', signInHarness,
            agents: report.codingAgents.agents.map((agent) => (agent.prerequisiteId === 'codex' ? { ...agent, signIn: 'ok', signInDetail, signInCommands: [], ready: true } : agent)),
          },
        };
      };

      it('offers Continue with ChatGPT on Windows', async () => {
        const { posted } = renderWithInstalls(caseReport('B', { platform: 'win32' }), installTargets());
        const offer = await findRow('Continue with ChatGPT');
        expect(offer).toHaveTextContent('The account you use for ChatGPT');
        fireEvent.click(within(offer).getByRole('button', { name: 'Set up' }));
        await waitFor(() => expect(posted('codex')).toBe(1));
        expect(document.body).not.toHaveTextContent('Codex');
        cleanup();

        const { fetchMock } = renderWithInstalls(caseReport('D', { platform: 'win32' }), installTargets());
        const signIn = await findRow('Continue with ChatGPT');
        expect(signIn).toHaveTextContent('The account you use for ChatGPT');
        fireEvent.click(within(signIn).getByRole('button', { name: 'Sign in' }));
        await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/prereqs/terminals/codex', expect.objectContaining({ method: 'POST' })));
      });

      it.each([null, 'codex'])('says when it is done (sign-in program %s)', async (signInHarness) => {
        renderCard(signedIn('win32', 'Signed in with ChatGPT', signInHarness));
        const row = await findRow('You are signed in with ChatGPT');
        expect(row).not.toHaveTextContent('The account you use for ChatGPT');
        expect(within(row).queryByRole('button')).not.toBeInTheDocument();
      });

      it('an API key is no ChatGPT account', async () => {
        renderCard(signedIn('win32', 'Signed in', 'codex'));
        expect(await screen.findByText('Codex is signed in')).toBeInTheDocument();
        expect(screen.queryByText(/ChatGPT/)).not.toBeInTheDocument();
      });

      it('has no button when Overdeck cannot install it', async () => {
        renderWithInstalls(caseReport('B', { platform: 'win32' }), installTargets({ codex: { block: 'unsupported-platform', job: { state: 'idle' } } }));
        const row = await findRow('Continue with ChatGPT');
        expect(row).toHaveTextContent('Overdeck cannot install this on this operating system.');
        expect(within(row).queryByRole('button')).not.toBeInTheDocument();
      });

      it.each(['darwin', 'linux'])('keeps Codex on macOS and Linux (%s)', async (platform) => {
        renderWithInstalls(caseReport('B', { platform }), installTargets());
        expect(within(await findRow('Codex')).getByRole('button', { name: 'Install' })).toBeInTheDocument();
        cleanup();
        renderCard(caseReport('D', { platform }));
        expect(within(await findRow('Sign in to Codex')).getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
        cleanup();
        renderCard(signedIn(platform, 'Signed in with ChatGPT', 'codex'));
        expect(await screen.findByText('Codex is signed in')).toBeInTheDocument();
        cleanup();
        renderCard(signedIn(platform, 'Signed in with ChatGPT', null));
        expect(await screen.findByText('Your default model needs Claude. Ready now: Codex')).toBeInTheDocument();
        expect(document.body).not.toHaveTextContent('ChatGPT');
      });
    });

    it('a default model without an API key opens Settings', async () => {
      const report = caseReport('C');
      const agents = report.codingAgents.agents.map((agent) =>
        (agent.prerequisiteId === 'claude' ? { ...agent, signInCommands: [], signInHint: 'Add your Z.AI API key in Settings → Providers' } : agent));
      renderCard({ ...report, codingAgents: { ...report.codingAgents, agents } });
      const row = within(await findRow('Add your Z.AI API key in Settings → Providers'));
      expect(row.getByRole('button', { name: 'Open settings' })).toBeInTheDocument();
    });

    it('case D: Codex installed but signed out shows the Codex sign-in row', async () => {
      const report = caseReport('D');
      renderCard(report);
      expect(within(await findRow('Sign in to Codex')).getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
      expect(hasRequiredFailing(asReport(report))).toBe(true);
    });

    it('case E: a signed-out Claude default is a to-do but not failing while Codex is ready', async () => {
      const report = caseReport('E');
      renderCard(report);
      expect(await screen.findByText('Sign in to Claude')).toBeInTheDocument();
      expect(screen.getByText('Coding agent ready: Codex')).toBeInTheDocument();
      expect(hasRequiredFailing(asReport(report))).toBe(false);
    });

    it('case F: Claude signed in shows both rows done', async () => {
      renderCard(caseReport('F'));
      expect(await screen.findByText('Claude is signed in')).toBeInTheDocument();
      expect(screen.getByText('Coding agent ready: Claude')).toBeInTheDocument();
    });

    it('a report without codingAgents never fails on the Claude login and shows no sign-in row', async () => {
      const report = baseReport({ auth: { claude: { ok: false, detail: 'Not signed in' }, gh: { installed: true, ok: true } } });
      renderCard(report);
      await screen.findByText('Get set up');
      expect(screen.queryByText(/Sign in to/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Coding agent/)).not.toBeInTheDocument();
      expect(hasRequiredFailing(asReport(report))).toBe(false);
    });
  });

  describe('installs (PAN-6557)', () => {
    it('Set up on macOS installs Herdr and tmux on the server and shows no command', async () => {
      const { posted } = renderWithInstalls(missingReport(['herdr', 'tmux'], { platform: 'darwin' }), installTargets());
      for (const [label, target, button] of [['Finish setup so agents can start', 'herdr', 'Set up'], ['Install the terminal helper', 'tmux', 'Install']] as const) {
        const row = within(await findRow(label));
        fireEvent.click(row.getByRole('button', { name: button }));
        await waitFor(() => expect(posted(target)).toBe(1));
      }
      expectNoCommand();
    });

    it('a running job shows the spinner, the text and the latest line, and no button', async () => {
      const job = { state: 'running', trigger: 'button', startedAt: STARTED, detail: '==> Pouring tmux', missing: null } as const;
      renderWithInstalls(missingReport(['tmux'], { platform: 'darwin' }), installTargets({ tmux: { block: null, job } }));
      await screen.findByText('==> Pouring tmux');
      const row = within(await findRow('Install the terminal helper'));
      expect(row.getByLabelText('installing')).toBeInTheDocument();
      expect(row.getByText('Installing…')).toBeInTheDocument();
      expect(row.queryByRole('button')).not.toBeInTheDocument();
    });

    it('a failed job shows its message and Try again', async () => {
      const job = { state: 'failed', trigger: 'button', startedAt: STARTED, finishedAt: STARTED, message: 'Error: no bottle' } as const;
      const { posted } = renderWithInstalls(
        missingReport(['tmux'], { platform: 'darwin' }),
        installTargets({ tmux: { block: null, job } }),
      );
      await screen.findByText('The install did not finish: Error: no bottle');
      const row = within(await findRow('Install the terminal helper'));
      expectNoCommand();
      fireEvent.click(row.getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(posted('tmux')).toBe(1));
    });

    it('a refused request shows like a failed job', async () => {
      const { fetchMock } = renderWithInstalls(missingReport(['tmux'], { platform: 'darwin' }), installTargets());
      const answer = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url, init) =>
        init?.method === 'POST' ? { ok: false, status: 401, json: async () => IDLE } : answer(url, init));
      const row = within(await findRow('Install the terminal helper'));
      fireEvent.click(row.getByRole('button', { name: 'Install' }));
      expect(await row.findByText('The install did not finish: Overdeck could not start it (HTTP 401).')).toBeInTheDocument();
      expect(row.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    });

    it('renders a waiting job and a failed job of the real installer (PAN-8103)', async () => {
      const failures: Record<string, Error> = {
        tools: Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }),
        gh: new Error('HTTP 404 from https://example.invalid/gh'),
      };
      let ended = 0;
      const installer = createSetupInstaller({
        platform: 'linux',
        run: Object.fromEntries(SETUP_INSTALL_TARGETS.map((target) => [target, async () => { throw failures[target]!; }])) as never,
        missing: async (target) => (target === 'tools' ? { names: ['Git', 'tmux'], bytes: 18_000_000 } : null),
        isLowData: () => false,
        onSettled: () => { ended += 1; },
        now: Date.now,
        warn: () => undefined,
      });
      installer.start('tools', 'boot');
      installer.start('gh', 'button');
      await waitFor(() => expect(ended).toBe(2));

      const auth = { claude: { ok: true, detail: '' }, gh: { installed: false, ok: false } };
      const { posted } = renderWithInstalls(
        missingReport(['git', 'tmux', 'gh'], { auth }),
        JSON.parse(JSON.stringify(installer.report().targets)) as SetupInstallTargets,
      );
      for (const label of ['Get the tools Overdeck needs: git', 'Install the terminal helper']) {
        expect(within(await findRow(label)).getByText('No network. Overdeck tries again by itself.')).toBeInTheDocument();
      }
      const gh = within(await findRow('Connect GitHub'));
      expect(gh.getByText('The install did not finish: HTTP 404 from https://example.invalid/gh')).toBeInTheDocument();
      fireEvent.click(within(await findRow(/^Get the tools/)).getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(posted('tools')).toBe(1));
    });

    it('says so when this operating system has no build', async () => {
      renderWithInstalls(missingReport(['tmux']), installTargets({ tmux: { block: 'unsupported-platform', job: { state: 'idle' } } }));
      const row = within(await findRow('Install the terminal helper'));
      expect(await row.findByText('Overdeck cannot install this on this operating system.')).toBeInTheDocument();
      expect(row.queryByRole('button')).not.toBeInTheDocument();
    });

    it('offers Claude Code on Windows, and no tmux (PAN-8132)', async () => {
      // The server leaves tmux out of its report on Windows.
      const report = caseReport('B', { platform: 'win32' });
      const { posted } = renderWithInstalls(
        { ...report, checks: report.checks.filter(({ id }) => id !== 'tmux') },
        installTargets({ pi: { block: 'unsupported-platform', job: { state: 'idle' } } }),
      );
      fireEvent.click(within(await findRow('Claude')).getByRole('button', { name: 'Install' }));
      await waitFor(() => expect(posted('claude')).toBe(1));
      expect(within(await findRow('Pi')).getByText('Overdeck cannot install this on this operating system.')).toBeInTheDocument();
      expect(screen.queryByText(/terminal helper/)).not.toBeInTheDocument();
    });

    it("Docker opens Docker's own page", async () => {
      renderCard(baseReport());
      const link = within(await findRow('Docker (optional)')).getByRole('link', { name: "Open Docker's page" });
      expect(link).toHaveAttribute('href', 'https://docs.docker.com/get-docker/');
      expect(link).toHaveAttribute('target', '_blank');
      expectNoCommand();
    });
  });

  describe('windows for a sign-in or a password (PAN-8103)', () => {
    /** Answers the terminal route with `answer`; the report changes when `report.current` does. */
    function renderWithTerminals(report: { current: unknown }, answer: { ok: boolean; status: number; body: unknown }) {
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') return { ok: answer.ok, status: answer.status, json: async () => answer.body };
        return { ok: true, status: 200, json: async () => (url === '/api/prereqs/installs' ? { targets: installTargets() } : report.current) };
      });
      vi.stubGlobal('fetch', fetchMock);
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      queryClient.setQueryData(['prerequisites'], report.current);
      render(<QueryClientProvider client={queryClient}><GetSetUpCard /></QueryClientProvider>);
      const refreshes = () => fetchMock.mock.calls.filter(([url]) => url === '/api/prerequisites?refresh=1').length;
      return { fetchMock, refreshes };
    }

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

    it('Sign in opens the window, and the row turns done by itself within 10 seconds', async () => {
      const report: { current: unknown } = { current: caseReport('C') };
      const { fetchMock, refreshes } = renderWithTerminals(report, { ok: true, status: 200, body: { sessionName: 'reauth-1' } });
      const row = within(screen.getByText('Sign in to Claude').closest<HTMLElement>('[data-setup-row]')!);
      fireEvent.click(row.getByRole('button', { name: 'Sign in' }));
      await advance(100);
      expect(fetchMock).toHaveBeenCalledWith('/api/prereqs/terminals/claude', { method: 'POST', headers: { 'x-overdeck-csrf-token': 'csrf' } });
      expect(popoutTerminal).toHaveBeenCalledWith('reauth-1', 'Sign in to Claude');

      await advance(20_000);
      expect(screen.getByText('Sign in to Claude')).toBeInTheDocument();
      report.current = caseReport('F');
      await advance(10_000);
      expect(screen.getByText('Claude is signed in')).toBeInTheDocument();
      const reads = refreshes();
      await advance(60_000);
      expect(refreshes()).toBe(reads);
    });

    it('stops asking after 10 minutes', async () => {
      const report = { current: caseReport('C') };
      const { refreshes } = renderWithTerminals(report, { ok: true, status: 200, body: { sessionName: 'reauth-1' } });
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
      await advance(11 * 60_000);
      const reads = refreshes();
      expect(reads).toBeGreaterThan(100);
      await advance(60_000);
      expect(refreshes()).toBe(reads);
    });

    it('bubblewrap says that it asks for a password, and shows why its window did not open', async () => {
      const isolation = { inUse: true, ready: false, bubblewrap: { found: false, command: 'x' }, socat: { ready: true, command: null } };
      renderWithTerminals({ current: baseReport({ isolation }) }, { ok: false, status: 409, body: { error: 'no package manager' } });
      const row = within(screen.getByText('Install the agent sandbox (bubblewrap)').closest<HTMLElement>('[data-setup-row]')!);
      expect(row.getByText("This opens a window that asks for your computer's password.")).toBeInTheDocument();
      fireEvent.click(row.getByRole('button', { name: 'Set up' }));
      await advance(100);
      expect(row.getByText('The window did not open: no package manager')).toBeInTheDocument();
      expect(popoutTerminal).not.toHaveBeenCalled();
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
      expect(screen.queryByText(/agent sandbox/)).not.toBeInTheDocument();
      expect(screen.queryByText(/network helper/)).not.toBeInTheDocument();
      expect(hasRequiredFailing(report as unknown as GetSetUpReport)).toBe(false);
    });

    it('shows each missing tool with one button while agent isolation will be used', async () => {
      const report = baseReport({ isolation: { inUse: true, ...missing } });
      renderCard(report);
      expect(within(await findRow('Install the agent sandbox (bubblewrap)')).getByRole('button', { name: 'Set up' })).toBeInTheDocument();
      expect(within(await findRow('Install the sandbox network helper (socat)')).getByRole('button', { name: 'Install' })).toBeInTheDocument();
      expectNoCommand();
      expect(hasRequiredFailing(report as unknown as GetSetUpReport)).toBe(true);
    });

    it('marks both done, and nothing required, once they are installed', async () => {
      const report = baseReport({
        isolation: { inUse: true, ready: true, bubblewrap: { found: true, command: null }, socat: { ready: true, command: null } },
      });
      renderCard(report);
      expect(await screen.findByText('The agent sandbox is installed')).toBeInTheDocument();
      expect(screen.getByText('The sandbox network helper is installed')).toBeInTheDocument();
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
    expect(await screen.findByText('Agents can start')).toBeInTheDocument();
    expect(screen.getByTestId('probe')).toHaveTextContent('showCard:true requiredFailing:false');
  });

  it('case C: a signed-out Claude shows the card and fails setup', async () => {
    expect(await probe(caseReport('C'))).toBe('showCard:true requiredFailing:true');
  });
});
