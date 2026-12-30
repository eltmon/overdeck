/** PAN-8103: the one line of the first start, on every page. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SetupChecklistBanner } from '../../SetupChecklistBanner';
import { firstStartText } from '../FirstStartLine';
import type { SetupInstallJob, SetupInstallTargets } from '../useSetupInstalls';

const AT = '2026-12-30T10:00:00.000Z';
const running = (names: string[], bytes: number, trigger: 'boot' | 'button' = 'boot'): SetupInstallJob =>
  ({ state: 'running', trigger, startedAt: AT, detail: null, missing: { names, bytes } });
const waiting = (names: string[], bytes: number, reason: 'offline' | 'low-data' = 'offline'): SetupInstallJob =>
  ({ state: 'waiting', trigger: 'boot', startedAt: AT, reason, retryAt: AT, missing: { names, bytes } });

function targets(jobs: Partial<Record<keyof SetupInstallTargets, SetupInstallJob>>): SetupInstallTargets {
  const status = (job: SetupInstallJob = { state: 'idle' }) => ({ block: null, job });
  const names = ['tools', 'herdr', 'tmux', 'gh', 'socat', 'claude', 'codex', 'pi', 'opencode'] as const;
  return Object.fromEntries(names.map((name) => [name, status(jobs[name])])) as unknown as SetupInstallTargets;
}

const ALL = { tools: running(['Node.js', 'Git', 'jq', 'tmux'], 79_163_762), herdr: running(['Herdr'], 30_285_672) };

describe('firstStartText', () => {
  it('names what the start downloads, and its size', () => {
    expect(firstStartText(targets(ALL), 'linux')?.text).toBe(
      'Overdeck is getting Node.js, Git, jq, tmux and Herdr (109 MB). Agents can start when this is done.');
    expect(firstStartText(targets({ tools: running(['jq'], 855_272) }), 'linux')?.text).toBe(
      'Overdeck is getting jq (1 MB). Agents can start when this is done.');
  });

  it('promises no agents on Windows, nor before the platform is known (PAN-8131)', () => {
    const windows = { tools: running(['Node.js', 'Git'], 107_434_438), herdr: running(['Herdr'], 10_037_141) };
    for (const platform of ['win32', undefined]) {
      expect(firstStartText(targets(windows), platform)?.text).toBe('Overdeck is getting Node.js, Git and Herdr (117 MB).');
    }
  });

  it('says that there is no network, or that the connection is metered', () => {
    expect(firstStartText(targets({ tools: waiting(['Git', 'jq'], 19_470_817) }), 'linux')).toEqual({
      waiting: true, text: 'No network. Overdeck still needs Git and jq (19 MB) and tries again by itself.' });
    expect(firstStartText(targets({ tools: waiting(['jq'], 2_255_816, 'low-data') }), 'linux')?.text).toBe(
      'This connection is metered. Overdeck still needs jq (2 MB) and gets it by itself on another one.');
  });

  it('is silent for a button, a check that found everything, and an unknown status', () => {
    expect(firstStartText(targets({ gh: running(['GitHub CLI'], 1, 'button') }), 'linux')).toBeNull();
    expect(firstStartText(targets({ tools: { state: 'running', trigger: 'boot', startedAt: AT, detail: null, missing: null } }), 'linux')).toBeNull();
    expect(firstStartText(null, 'linux')).toBeNull();
  });
});

describe('SetupChecklistBanner during the first start', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['home', 'command-deck'] as const)('shows the line instead of the missing-tools banner on %s', async (activeTab) => {
    let installs = { starting: false, targets: targets(ALL) };
    const report = {
      platform: 'linux', allRequiredFound: false,
      checks: [{ id: 'git', name: 'git', required: true, purpose: '', found: false, version: null, install: { linux: '', mac: '', win: '' } }],
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ ok: true, json: async () => (url === '/api/prereqs/installs' ? installs : report) })));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><SetupChecklistBanner activeTab={activeTab} /></QueryClientProvider>);

    expect(await screen.findByRole('status')).toHaveTextContent('Node.js, Git, jq, tmux and Herdr (109 MB)');
    expect(client.getQueryData(['prerequisites'])).toBeDefined();
    expect(screen.queryByText(/missing required/)).not.toBeInTheDocument();

    installs = { starting: false, targets: targets({}) };
    await client.invalidateQueries({ queryKey: ['setup-installs'] });
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
    if (activeTab === 'command-deck') expect(await screen.findByText(/missing required/)).toBeInTheDocument();
  });
});
