import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SkillOffWarning, type SkillOffWarningProps } from '../SkillOffWarning';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' }),
}));

function renderWarning(props: Partial<SkillOffWarningProps>) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <SkillOffWarning skills={['myn-release']} states={[{ name: 'myn-release', enabled: false }]} projectKey="botland" form="slash" {...props} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ skills: [] })));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SkillOffWarning (PAN-6034 FR-11)', () => {
  it('names the skill and the project', () => {
    renderWarning({});
    expect(screen.getByTestId('home-skill-off-warning')).toHaveTextContent('/myn-release is turned off in botland, so the agent gets it as plain text.');
  });

  it('turns the skill on for the project', async () => {
    renderWarning({});
    fireEvent.click(screen.getByRole('button', { name: 'Turn it on' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const [url, init] = vi.mocked(fetch).mock.calls[0]!;
    expect(url).toBe('/api/skills/overrides');
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toEqual({ level: 'project', skill: 'myn-release', enabled: true, projectKey: 'botland' });
  });

  it('shows nothing for an enabled or absent skill', () => {
    const { container } = renderWarning({ states: [{ name: 'myn-release', enabled: true }] });
    expect(container).toBeEmptyDOMElement();
    renderWarning({ states: [{ name: 'other', enabled: false }] });
    expect(screen.queryByTestId('home-skill-off-warning')).toBeNull();
  });

  it('links to the Skills page with no project, and sends nothing', () => {
    renderWarning({ projectKey: undefined });
    expect(screen.getByTestId('home-skill-off-warning')).toHaveTextContent('/myn-release is turned off everywhere, so the agent gets it as plain text.');
    expect(screen.getByRole('link', { name: 'Turn it on' })).toHaveAttribute('href', '/skills');
    expect(fetch).not.toHaveBeenCalled();
  });
});
