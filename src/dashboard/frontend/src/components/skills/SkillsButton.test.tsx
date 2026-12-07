/** PAN-6239 WI-12: the Skills header button shows the on count, opens the panel, and hides for an unknown agent. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SkillsButton } from './SkillsButton';
import { useSkillsPanelStore, type SkillsTarget } from './sessionSkills';

function stubFetch(status: number, body: unknown) {
  const fetchMock = vi.fn(async () => ({ ok: status < 300, status, json: async () => body }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderButton(target: SkillsTarget) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SkillsButton target={target} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  useSkillsPanelStore.getState().close();
});

describe('SkillsButton', () => {
  it('shows the on count and opens the panel for its conversation', async () => {
    stubFetch(200, { harness: 'claude-code', running: true, effective: { count: 42, skills: [], packs: [] } });
    const target = { kind: 'conversation' as const, name: 'lead', label: 'lead' };
    renderButton(target);
    const button = await screen.findByRole('button', { name: 'Skills: 42 on' });
    expect(button.textContent).toBe('Skills 42');
    fireEvent.click(button);
    expect(useSkillsPanelStore.getState().target).toEqual(target);
  });

  it('renders nothing for an agent the server does not know', async () => {
    const fetchMock = stubFetch(404, { error: 'Agent not found' });
    const { container } = renderButton({ kind: 'agent', id: 'agent-gone', label: 'work agent' });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/agents/agent-gone/skills'));
    await waitFor(() => expect(container.querySelector('button')).toBeNull());
  });

  it('renders plain Skills when the server answers with something other than a skill set', async () => {
    stubFetch(200, []);
    renderButton({ kind: 'conversation', name: 'lead', label: 'lead' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Skills' }).textContent).toBe('Skills'));
  });

  it('still opens the panel after another error, without a count', async () => {
    stubFetch(500, { error: 'boom' });
    renderButton({ kind: 'agent', id: 'agent-pan-1', label: 'work agent' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Skills' }).textContent).toBe('Skills'));
    fireEvent.click(screen.getByRole('button', { name: 'Skills' }));
    expect(useSkillsPanelStore.getState().target).toMatchObject({ kind: 'agent', id: 'agent-pan-1' });
  });
});
