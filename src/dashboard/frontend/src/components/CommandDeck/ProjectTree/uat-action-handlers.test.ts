import { beforeEach, describe, expect, it, vi } from 'vitest';

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));

vi.mock('sonner', () => ({
  toast: { error: toastError, success: vi.fn(), info: vi.fn() },
}));

vi.mock('../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: async () => ({ 'content-type': 'application/json' }),
}));

import { useDashboardStore } from '../../../lib/store';
import { createUatActionHandler, removeWorkspaceQuestion } from './uat-action-handlers';

describe('UAT action prerequisite gate', () => {
  const open = vi.fn();
  const queryClient = { invalidateQueries: vi.fn() } as any;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('open', open);
  });

  it('opens UAT only after Docker, Traefik, and HTTPS prerequisites are ready', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ ready: true }), { status: 200 })));
    const handler = createUatActionHandler({
      issueId: 'PAN-1',
      workspace: { frontendUrl: 'https://web-feature-pan-1.overdeck.localhost' } as any,
      queryClient,
    });

    await handler({ id: 'open-uat', label: 'Open UAT' } as any);

    expect(fetch).toHaveBeenCalledWith('/api/prereqs/enableHttps', expect.any(Object));
    expect(open).toHaveBeenCalledWith('https://web-feature-pan-1.overdeck.localhost', '_blank', 'noopener,noreferrer');
  });

  it('shows actionable setup guidance instead of opening a dead UAT URL', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ready: false,
      missing: ['docker', 'traefik'],
    }), { status: 200 })));
    const handler = createUatActionHandler({
      issueId: 'PAN-1',
      workspace: { frontendUrl: 'https://web-feature-pan-1.overdeck.localhost' } as any,
      queryClient,
    });

    await handler({ id: 'open-uat', label: 'Open UAT' } as any);

    expect(open).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining('install/start Docker first'));
  });
});

describe('Remove workspace', () => {
  beforeEach(() => vi.clearAllMocks());

  it('names what it removes in its question, and sends nothing when the person refuses', async () => {
    const fetchMock = vi.fn();
    const confirmMock = vi.fn(() => false);
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('confirm', confirmMock);

    await createUatActionHandler({ issueId: 'PAN-1', queryClient: { invalidateQueries: vi.fn() } as any })({ id: 'reap', label: 'Remove workspace' } as any);

    expect(confirmMock).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Remove workspace for PAN-1?'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('says that the folder goes, that unsaved work is looked for first and once more, and what is kept', () => {
    useDashboardStore.setState({ agentsById: {} });
    const question = removeWorkspaceQuestion('PAN-1', '/w/feature-pan-1');
    expect(question).toContain('The folder /w/feature-pan-1 and its containers are deleted');
    expect(question).toContain('An agent that runs on this issue stops.');
    expect(question).toContain('Overdeck looks for unsaved work first: changes that are not committed or not pushed. If there is any, nothing stops and nothing is deleted, and you see which files it is.');
    expect(question).toContain('It looks once more after the agents stopped. If one of them wrote something in that moment, the folder stays, and Activity says why.');
    expect(question).toContain('The issue, its branch, its pull request and its conversations stay.');
    expect(question).not.toMatch(/teardown|deep-wipe|Running now|in any case/);
  });

  it('names each agent that runs on the issue, and no other', () => {
    const agent = (id: string, issueId: string, role: string, status: string) => ({ id, issueId, role, status });
    useDashboardStore.setState({ agentsById: Object.fromEntries([
      agent('agent-pan-1-review-security', 'PAN-1', 'review', 'running'),
      agent('agent-pan-1', 'PAN-1', 'work', 'running'),
      agent('planning-pan-1', 'PAN-1', 'plan', 'stopped'),
      agent('agent-pan-2-test', 'PAN-2', 'test', 'running'),
    ].map((one) => [one.id, one])) } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    expect(removeWorkspaceQuestion('PAN-1', '/w')).toContain('Running now: Work agent, Security reviewer. They stop.');
  });

  const removeAfterYes = (answer: () => Promise<Response>) => {
    vi.stubGlobal('fetch', vi.fn(answer));
    vi.stubGlobal('confirm', vi.fn(() => true));
    return createUatActionHandler({ issueId: 'PAN-1', queryClient: { invalidateQueries: vi.fn() } as any })({ id: 'reap', label: 'Remove workspace' } as any);
  };

  it('shows why the workspace stays until the person closes it', async () => {
    const error = 'Kept the workspace: uncommitted changes in /w/feature-pan-1: draft.ts. No agent was stopped and nothing was deleted.';

    await removeAfterYes(async () => new Response(JSON.stringify({ error }), { status: 409 }));

    expect(toastError).toHaveBeenCalledExactlyOnceWith('The workspace of PAN-1 was not removed', {
      description: error, duration: Infinity, closeButton: true,
    });
  });

  it('keeps the plain error when the server does not answer', async () => {
    await removeAfterYes(() => Promise.reject(new TypeError('Failed to fetch')));

    expect(toastError).toHaveBeenCalledExactlyOnceWith('Failed to fetch');
  });
});
