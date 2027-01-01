import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSetupInstalls, type SetupInstallJob, type SetupInstallTargets } from '../useSetupInstalls';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' }),
}));

const AT = '2026-12-15T10:00:00.000Z';
const RUNNING: SetupInstallJob = { state: 'running', trigger: 'button', startedAt: AT, detail: null, missing: null };
const BOOT: SetupInstallJob = { ...RUNNING, trigger: 'boot' };
const SUCCEEDED: SetupInstallJob = { state: 'succeeded', trigger: 'button', startedAt: AT, finishedAt: AT };
const FAILED: SetupInstallJob = { ...SUCCEEDED, state: 'failed', message: 'no network' };

function targets(jobs: Partial<Record<keyof SetupInstallTargets, SetupInstallJob>> = {}): SetupInstallTargets {
  const status = (job: SetupInstallJob = { state: 'idle' }) => ({ block: null, job });
  const names = ['tools', 'herdr', 'tmux', 'gh', 'socat', 'claude', 'codex', 'pi', 'opencode', 'agy'] as const;
  return Object.fromEntries(names.map((name) => [name, status(jobs[name])])) as unknown as SetupInstallTargets;
}

/** What each API answers; a test changes it between polls. */
let installs: unknown;
let report: unknown;
let post: () => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
let fetchMock: ReturnType<typeof vi.fn>;

const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });
const calls = (url: string, method = 'GET') =>
  fetchMock.mock.calls.filter(([path, init]) => path === url && (init?.method ?? 'GET') === method).length;
const statusReads = () => calls('/api/prereqs/installs');
const reportReads = () => calls('/api/prerequisites');
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

/** Mounts the hook `users` times beside one reader of the prerequisites report. */
function mount(users = 1, client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } })) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  renderHook(() => useQuery({ queryKey: ['prerequisites'], queryFn: () => fetch('/api/prerequisites').then((r) => r.json()) }), { wrapper });
  const hooks = Array.from({ length: users }, () => renderHook(() => useSetupInstalls(), { wrapper }));
  return hooks[0]!.result;
}

beforeEach(() => {
  vi.useFakeTimers();
  installs = { targets: targets() };
  report = { checks: [] };
  post = async () => answer({ block: null, job: RUNNING }, 202);
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return post();
    return answer(url === '/api/prereqs/installs' ? installs : report);
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('useSetupInstalls (PAN-6557)', () => {
  it('polls every 2 seconds only while a job runs', async () => {
    installs = { targets: targets({ tmux: RUNNING }) };
    const hook = mount();
    await advance(0);
    expect(hook.current.targets?.tmux.job).toEqual(RUNNING);
    expect(statusReads()).toBe(1);
    await advance(1999);
    expect(statusReads()).toBe(1);
    installs = { targets: targets({ tmux: SUCCEEDED }) };
    await advance(1);
    expect(statusReads()).toBe(2);
    await advance(60_000);
    expect(statusReads()).toBe(2);
  });

  it('never polls when no job runs', async () => {
    const hook = mount();
    await advance(60_000);
    expect(statusReads()).toBe(1);
    expect(hook.current.ranThisVisit).toBe(false);
    expect(reportReads()).toBe(1);
  });

  it('polls until the dashboard has decided what it installs by itself (PAN-8103)', async () => {
    installs = { starting: true, targets: targets() };
    mount();
    await advance(2000);
    expect(statusReads()).toBe(2);
    installs = { starting: false, targets: targets() };
    await advance(60_000);
    expect(statusReads()).toBe(3);
  });

  it('follows a waiting job, and counts a check of the start that found everything as nothing', async () => {
    installs = { targets: targets({ tools: BOOT }) };
    const hook = mount();
    await advance(2000);
    expect(statusReads()).toBe(2);
    expect(hook.current.ranThisVisit).toBe(false);
    installs = { targets: targets({ tools: { state: 'waiting', trigger: 'boot', startedAt: AT, reason: 'offline', retryAt: AT, missing: { names: ['tmux'], bytes: 1 } } }) };
    await advance(4001);
    expect(statusReads()).toBe(4);
    expect(hook.current.ranThisVisit).toBe(true);
  });

  it.each([
    ['succeeded', SUCCEEDED],
    ['failed', FAILED],
  ])('refetches the report once when a job %s, also with two users of the hook', async (_state, finished) => {
    installs = { targets: targets({ herdr: RUNNING }) };
    const hook = mount(2);
    await advance(0);
    expect(reportReads()).toBe(1);
    installs = { targets: targets({ herdr: finished }) };
    await advance(2000);
    await advance(1); // React Query hands the result to components on the next timer turn
    expect(hook.current.targets?.herdr.job).toEqual(finished);
    expect(reportReads()).toBe(2);
    await advance(60_000);
    expect(reportReads()).toBe(2);
    expect(hook.current.ranThisVisit).toBe(true);
  });

  it('replaces a pending first report once for two users when the boot install ends', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 300_000 } } });
    let releaseFirst!: (value: unknown) => void;
    report = new Promise((resolve) => { releaseFirst = resolve; });
    installs = { targets: targets({ herdr: { ...RUNNING, trigger: 'boot' } }) };
    const hook = mount(2, client);
    await advance(0);
    expect(reportReads()).toBe(1);
    expect(client.getQueryData(['prerequisites'])).toBeUndefined();

    report = { checks: [{ id: 'herdr', found: true }] };
    installs = { targets: targets({ herdr: { ...SUCCEEDED, trigger: 'boot' } }) };
    await advance(2001);
    expect(hook.current.targets?.herdr.job.state).toBe('succeeded');
    expect(client.getQueryData(['prerequisites'])).toEqual(report);
    releaseFirst({ checks: [{ id: 'herdr', found: false }] });
    await advance(60_000);
    expect(reportReads()).toBe(2);
    expect(client.getQueryData(['prerequisites'])).toEqual(report);
  });

  it('answers null targets and does not poll when the response has no targets', async () => {
    installs = { checks: [] };
    const hook = mount();
    await advance(60_000);
    expect(hook.current.targets).toBeNull();
    expect(hook.current.ranThisVisit).toBe(false);
    expect(statusReads()).toBe(1);
  });

  it('install posts with the mutation headers and then reads the job', async () => {
    const hook = mount();
    await advance(0);
    installs = { targets: targets({ tmux: RUNNING }) };
    act(() => hook.current.install('tmux'));
    await advance(0);
    expect(fetchMock).toHaveBeenCalledWith('/api/prereqs/installs/tmux', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' },
    });
    expect(hook.current.targets?.tmux.job).toEqual(RUNNING);
    expect(hook.current.requestErrors.tmux).toBeUndefined();
  });

  it('refetches the report for a job that ended before the first status read', async () => {
    const hook = mount();
    await advance(0);
    installs = { targets: targets({ tmux: SUCCEEDED }) };
    act(() => hook.current.install('tmux'));
    await advance(0);
    expect(hook.current.targets?.tmux.job).toEqual(SUCCEEDED);
    expect(hook.current.ranThisVisit).toBe(true);
    expect(reportReads()).toBe(2);
  });

  it('keeps a message for a refused and for a failed request, and clears it on the next try', async () => {
    const hook = mount();
    await advance(0);
    post = async () => answer({ error: 'not_installable', block: 'unsupported-platform' }, 409);
    act(() => hook.current.install('tmux'));
    await advance(0);
    expect(hook.current.requestErrors.tmux).toBe('Overdeck could not start it (HTTP 409).');

    post = async () => {
      throw new TypeError('Failed to fetch');
    };
    act(() => hook.current.install('tmux'));
    expect(hook.current.requestErrors.tmux).toBeUndefined();
    await advance(0);
    expect(hook.current.requestErrors.tmux).toBe('Failed to fetch');
  });
});
