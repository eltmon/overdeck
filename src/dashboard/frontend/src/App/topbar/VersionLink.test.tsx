import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useBuildDrift } from '../../lib/buildDrift';
import { VersionLink } from './VersionLink';

const COMMIT = '876a3c4afe0d11223344556677889900aabbccdd';

function renderLink(answer?: { version: string; isDev?: boolean }) {
  const client = new QueryClient();
  if (answer) client.setQueryData(['backend-health'], answer);
  return render(
    <QueryClientProvider client={client}>
      <VersionLink />
    </QueryClientProvider>,
  );
}

describe('VersionLink (PAN-7787)', () => {
  afterEach(() => {
    useBuildDrift.setState({ serverCommit: null });
    vi.unstubAllGlobals();
  });

  it('shows a release and opens its changelog entry in a new tab', () => {
    useBuildDrift.setState({ serverCommit: COMMIT });
    renderLink({ version: '0.102.0' });

    const link = screen.getByRole('link', { name: 'Version 0.102.0, open the changelog' });
    expect(link).toHaveTextContent('v0.102.0');
    expect(link).toHaveAttribute('href', 'https://docs.overdeck.ai/changelog#v0-102-0');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noreferrer');
    expect(link).toHaveAttribute('title', 'Version 0.102.0 · build 876a3c4a');
  });

  it('says in the tooltip that a source checkout runs', () => {
    useBuildDrift.setState({ serverCommit: COMMIT });
    renderLink({ version: '0.102.0', isDev: true });

    expect(screen.getByRole('link')).toHaveAttribute('title', 'Version 0.102.0 · source checkout · build 876a3c4a');
  });

  it('leaves the build out of the tooltip while the commit is unknown', () => {
    renderLink({ version: '0.102.0' });

    expect(screen.getByRole('link')).toHaveAttribute('title', 'Version 0.102.0');
  });

  it('shows the bundle version before the server answers, and nothing when there is none', () => {
    const { container } = renderLink();
    expect(container).toBeEmptyDOMElement();

    vi.stubGlobal('__OVERDECK_FRONTEND_VERSION__', '0.101.0');
    renderLink();
    expect(screen.getByRole('link', { name: 'Version 0.101.0, open the changelog' })).toHaveTextContent('v0.101.0');
  });
});
