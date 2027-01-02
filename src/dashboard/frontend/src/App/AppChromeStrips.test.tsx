/**
 * PAN-8159: a new user's first screen has no strip above the top bar. The strips are real here, and
 * only what stands in the bar is a marker. Each strip has a row in STRIPS with what makes it appear,
 * so an empty screen is no blind test. A new strip gets a row here (docs/DASHBOARD-ARCHITECTURE.md).
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Tab } from '../components/Header';

const nothing = () => null;
vi.mock('../components/project/new/AddProjectDialog', () => ({ AddProjectDialogHost: nothing }));
vi.mock('./topbar/AgentsMenu', () => ({ AgentsMenu: nothing }));
vi.mock('./topbar/Breadcrumb', () => ({ Breadcrumb: nothing }));
vi.mock('./topbar/ResumeOfferButton', () => ({ ResumeOfferButton: nothing }));
vi.mock('./topbar/VersionLink', () => ({ VersionLink: nothing }));
vi.mock('../hooks/useOverdeckBusy', () => ({ useOverdeckBusy: () => false }));
vi.mock('../components/flywheel/NeedsYouIndicator', () => ({ NeedsYouIndicator: nothing }));
vi.mock('../components/toApprove/ToApproveIndicator', () => ({ ToApproveIndicator: nothing }));
vi.mock('../components/DeaconPauseToggle', () => ({ DeaconFrozenChip: nothing, DeaconPauseToggle: nothing }));
vi.mock('../components/StoppedAgentsBanner', () => ({ StoppedAgentsBanner: nothing }));
vi.mock('../components/ClaudeAccountBanner', () => ({ ClaudeAccountBanner: nothing }));
vi.mock('../components/LowCostModePill', () => ({ LowCostModePill: nothing }));
vi.mock('../components/NetworkStatusChip', () => ({ NetworkStatusChip: nothing, NetworkMenuNotice: nothing }));
vi.mock('../components/StaleBuildChip', () => ({ StaleBuildChip: nothing }));
vi.mock('../components/conversation-search-indexing/ConversationSearchIndexingIndicator', () => ({ ConversationSearchIndexingIndicator: nothing }));
vi.mock('../components/GitHubQuotaPill', () => ({ GitHubQuotaSection: nothing }));
vi.mock('../components/CloisterStatusBar', () => ({ CloisterStatusBar: nothing }));
vi.mock('../components/ShutdownDialog', () => ({ ShutdownSystemControl: nothing }));
vi.mock('../components/tts/TtsControl', () => ({ TtsControl: nothing }));
vi.mock('./AppHealthHosts', async (importOriginal) => ({ ...(await importOriginal<typeof import('./AppHealthHosts')>()), TopBarHealth: nothing }));

const { AppChrome } = await import('./AppChrome');
const { useDashboardStore } = await import('../lib/store');
const { useBuildDrift } = await import('../lib/buildDrift');
const { unavailableSystemHealthSnapshot } = await import('../hooks/useSystemHealth');

const health = unavailableSystemHealthSnapshot();
const NO_REASONS = { ...health, host: { ...health.host, reasons: [] } };
const AT = '2026-12-30T12:00:00.000Z';
const LATER = '2099-01-01T00:00:00.000Z';
const NO_SEARCH_KEY = {
  enabled: true, available: false, unavailableKind: 'no-key', unavailableReason: 'OpenAI API key not found.',
  dbPath: '', chunkCount: 0, indexedFileCount: 0, lastIndexedAt: null,
  health: { lastErrorAt: null, lastErrorReason: null, lastSuccessAt: null, lastEmbedSuccessAt: null, watcher: null },
};
const IDLE = { block: null, job: { state: 'idle' } };
const INSTALLS = { tools: IDLE, herdr: IDLE, tmux: IDLE, gh: IDLE, socat: IDLE, claude: IDLE, codex: IDLE, pi: IDLE, opencode: IDLE };
const NETWORK = { dataMode: { setting: 'auto', low: false, reason: null }, outages: [], gitHub: null, held: null };

/** What the strips' routes answer on a new machine without agents, accounts, projects and keys. */
const FRESH_HOME: Record<string, unknown> = {
  '/api/network/status': NETWORK,
  '/api/prerequisites': { platform: 'linux', allRequiredFound: false, checks: [{ id: 'tmux', name: 'tmux', required: true, purpose: 'Runs agents', found: false, version: null, install: { linux: '', mac: '', win: '' } }] },
  '/api/prereqs/installs': { starting: false, targets: INSTALLS },
  '/api/claude-code/status': { found: false, outdated: false, binaryPath: null, version: null, requirements: [], upgrade: null, checkedAt: AT },
  '/api/sync-status': { needed: true, reason: 'never synced', banner: false, summary: null, details: [], autoSync: { enabled: true, state: 'pending', lastError: null, lastRunAt: null } },
  '/api/settings/codex-auth': { status: 'missing' },
  '/api/settings/conversation-search/status': NO_SEARCH_KEY,
  '/api/system/health': NO_REASONS,
  '/api/linear-mcp-auth': { status: 'none', authUrl: null, authUrlAgentId: null, authUrlExpiresAt: null, declaredAt: null, blockedAgents: [] },
  '/api/tracker-status': { primary: 'github', configured: [] },
  '/api/cliproxy/status': { running: false, needed: false, pid: null, checkedAt: AT },
};

type StoreState = Partial<ReturnType<typeof useDashboardStore.getState>>;
interface Strip { says: string; answers?: Record<string, unknown>; store?: StoreState; secureUrl?: string; tab?: Tab }

const STRIPS: Record<string, Strip> = {
  ShutdownBanner: {
    says: 'Overdeck is shut down. It is safe to reboot.',
    store: { shutdown: { phase: 'complete', startedAt: AT, deadlineAt: AT, overdue: false, reboot: false, force: 'never', pending: [], writers: [], stoppedCount: 0, warnings: [] } },
  },
  RestartApprovalBanner: {
    says: 'Restarts on hold',
    store: { restartGate: { status: 'idle', pending: [], restartHold: { reason: 'a demo', who: 'operator', setAt: AT } } },
  },
  HeldStartBanner: {
    says: '1 thing did not start by itself',
    answers: { '/api/network/status': { ...NETWORK, held: { since: 1, reason: 'iPhone hotspot', items: [{ kind: 'download', id: 'cliproxy', label: 'CLIProxy download', issueId: null }] } } },
  },
  GitHubRateLimitBanner: {
    says: 'GitHub rate limit for octo-login',
    store: { githubQuota: {
      generatedAt: AT, login: 'octo-login', callers: [], samples: [], ownUsageLow: false, unattributed: 0, refusals: { primary: 1, secondary: 0 },
      pauses: [{ pool: 'user', bucket: 'graphql', kind: 'primary', caller: 'pr-sync', since: AT, until: LATER }],
    } },
  },
  // The tool is missing in FRESH_HOME already: Home has a card for it, every other page the strip.
  SetupChecklistBanner: { says: 'Finish setting up Overdeck', tab: 'settings' },
  // What the dashboard gets by itself after its first start. It stands on every page, Home included (PAN-8103).
  FirstStartLine: {
    says: 'Overdeck is getting tmux (1 MB)',
    answers: { '/api/prereqs/installs': { starting: false, targets: {
      ...INSTALLS, tmux: { block: null, job: { state: 'running', trigger: 'boot', startedAt: AT, detail: null, missing: { names: ['tmux'], bytes: 1_000_000 } } },
    } } },
  },
  ClaudeCodeUpgradeBanner: {
    says: 'Claude Code 2.1.0 is older than',
    answers: { '/api/claude-code/status': {
      found: true, outdated: true, binaryPath: '/usr/bin/claude', version: '2.1.0', upgrade: null, checkedAt: AT,
      requirements: [{ model: 'claude-opus-5-6', displayName: 'Claude Opus 5.6', minVersion: '2.2.0', sources: [], satisfied: false }],
    } },
  },
  SyncRequiredBanner: { says: 'Setup changed', answers: { '/api/sync-status': { needed: true, reason: 'changed', banner: true, summary: 'sync hooks' } } },
  CodexAuthBanner: { says: 'Codex authentication expired', answers: { '/api/settings/codex-auth': { status: 'expired', source: 'native' } } },
  ConversationSearchBanner: {
    says: 'Conversation search: OpenAI API key expired',
    answers: { '/api/settings/conversation-search/status': {
      ...NO_SEARCH_KEY, available: true, unavailableKind: undefined, unavailableReason: undefined, chunkCount: 10, apiKeySource: { kind: 'settings' },
      health: { lastErrorAt: AT, lastErrorReason: 'Your API key has expired.', lastSuccessAt: null, lastEmbedSuccessAt: null, watcher: null },
    } },
  },
  InotifyPressureBanner: {
    says: 'File watchers running low',
    answers: { '/api/system/health': { ...NO_REASONS, host: { ...NO_REASONS.host, reasons: [
      { code: 'host.linux.inotify_watches.warning', domain: 'host', severity: 'warning', message: 'File watchers are running low.' },
    ] } } },
  },
  LinearMcpAuthBanner: {
    says: 'Linear authentication required',
    answers: { '/api/linear-mcp-auth': {
      status: 'active', authUrl: null, authUrlAgentId: null, authUrlExpiresAt: null, declaredAt: AT,
      blockedAgents: [{ agentId: 'agent-pan-12', issueId: 'PAN-12', declaredAt: AT, expiresAt: LATER, notifiedAt: null }],
    } },
  },
  HttpsAddressBanner: { says: 'Overdeck is faster at overdeck.localhost', secureUrl: 'https://overdeck.localhost' },
  MissingTrackerKeysBanner: {
    says: 'Linear has no API key. Add the key',
    answers: { '/api/tracker-status': { primary: 'linear', configured: [{ type: 'linear', name: 'Linear', envVar: 'LINEAR_API_KEY', hasKey: false, isPrimary: true }] } },
  },
  CliproxyDownBanner: { says: 'CLIProxy is down', answers: { '/api/cliproxy/status': { running: false, needed: true, pid: null, checkedAt: AT } } },
};

let client: QueryClient;
/** Renders the chrome and waits until each route of a strip has answered. */
async function open({ answers = {}, store = {}, secureUrl, tab = 'home' }: Partial<Strip> = {}): Promise<Element[]> {
  const all = { ...FRESH_HOME, ...answers };
  const asked = new Set<string>();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.add(url);
    if (url === `${secureUrl}/api/health`) return new Response(null);
    return url in all ? Response.json(all[url]) : new Response('{}', { status: 404 });
  }));
  useDashboardStore.setState(store);
  useBuildDrift.setState({ secureUrl: secureUrl ?? null });
  client = new QueryClient();
  const { container } = render(
    <QueryClientProvider client={client}>
      <AppChrome
        activeTab={tab} selectedProjectKey={null} isSessionFeedSidebarOpen={false} onToggleSessionFeedSidebar={vi.fn()} onPaletteOpen={vi.fn()}
        onOpenSettings={vi.fn()} onProjectCreated={vi.fn()} onGoHome={vi.fn()} onOpenUpdater={vi.fn()}
      />
    </QueryClientProvider>,
  );
  await waitFor(() => {
    expect([...asked].filter((url) => url in FRESH_HOME).sort()).toEqual(Object.keys(FRESH_HOME).sort());
    expect(client.isFetching()).toBe(0);
  });
  // The last answer is on the page.
  await act(() => new Promise((resolve) => { setTimeout(resolve, 20); }));
  // Every answer was read: a strip is not away because its answer failed.
  expect(client.getQueryCache().getAll().filter((query) => query.state.status !== 'success').map((query) => query.queryKey)).toEqual(
    // Two queries that wait for a reason to ask: the window of the file-watcher limit, and the HTTPS address.
    [['setup-terminal-watch', undefined, undefined], ...(secureUrl ? [] : [['https-address', null]])],
  );

  // Everything before the bar, in the row of notices and outside it.
  const row = container.querySelector('[data-component="system-notices-row"]')!;
  const bar = screen.getByTestId('topbar');
  const banner = screen.getByRole('banner');
  expect(bar.parentElement).toBe(banner);
  expect([...container.children]).toEqual([banner]);
  const above = [...banner.children].slice(0, [...banner.children].indexOf(bar));
  return above.flatMap((element) => (element === row ? [...row.children] : [element]));
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  client.clear();
  useDashboardStore.setState({ shutdown: null, restartGate: null, githubQuota: null });
  useBuildDrift.setState({ secureUrl: null });
  vi.unstubAllGlobals();
});

describe('the strips above the top bar (PAN-8159)', () => {
  it('shows none on the first screen of a fresh home', async () => {
    expect((await open()).map((strip) => strip.textContent)).toEqual([]);
  });

  it('knows the 15 strips', () => {
    expect(Object.keys(STRIPS)).toHaveLength(15);
  });

  it.each(Object.entries(STRIPS))('shows %s, and only it, when there is a reason', async (_, strip) => {
    const shown = await open(strip);
    expect(shown.map((element) => element.textContent)).toEqual([expect.stringContaining(strip.says)]);
  });
});
