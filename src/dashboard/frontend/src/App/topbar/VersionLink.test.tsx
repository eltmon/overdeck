import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { UpdateSnapshot } from '@overdeck/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useBuildDrift } from '../../lib/buildDrift';
import { VersionLink } from './VersionLink';

const COMMIT = '876a3c4afe0d11223344556677889900aabbccdd';

function renderLink(answer?: { version: string; isDev?: boolean; newerVersion?: string | null }, onOpenUpdater = vi.fn()) {
  const client = new QueryClient();
  if (answer) client.setQueryData(['backend-health'], answer);
  return render(
    <QueryClientProvider client={client}>
      <VersionLink onOpenUpdater={onOpenUpdater} />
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

    const link = screen.getByRole('link', { name: 'Version v0.102.0, open the changelog' });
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
    expect(screen.getByRole('link', { name: 'Version v0.101.0, open the changelog' })).toHaveTextContent('v0.101.0');
  });

  it('offers the newer version the server knows of, which opens the updater', () => {
    useBuildDrift.setState({ serverCommit: COMMIT });
    const onOpenUpdater = vi.fn();
    renderLink({ version: '0.102.0', newerVersion: '0.103.0' }, onOpenUpdater);

    expect(screen.queryByRole('link')).toBeNull();
    const button = screen.getByRole('button', { name: 'Update: v0.103.0 available, open the updater' });
    expect(button).toHaveAttribute('title', 'You run 0.102.0 · build 876a3c4a');
    expect(screen.getByText('v0.103.0 available')).toHaveClass('max-[1439px]:hidden');
    expect(screen.getByText('Update')).toHaveClass('min-[1440px]:hidden');
    fireEvent.click(button);
    expect(onOpenUpdater).toHaveBeenCalledTimes(1);
  });

  it('keeps the link with a server that knows of no newer version or is too old to say', () => {
    renderLink({ version: '0.102.0', newerVersion: null });
    renderLink({ version: '0.102.0' });

    expect(screen.getAllByRole('link', { name: 'Version v0.102.0, open the changelog' })).toHaveLength(2);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('asks the desktop app for the newer version and follows its updater', async () => {
    const snapshot = (targetVersion: string | null) => ({ phase: 'available', currentVersion: '0.102.0', targetVersion }) as UpdateSnapshot;
    let listener: (status: UpdateSnapshot) => void = () => {};
    const unsubscribe = vi.fn();
    vi.stubGlobal('overdeckBridge', {
      getUpdateStatus: async () => snapshot('0.103.0'),
      onUpdateStatus: (next: (status: UpdateSnapshot) => void) => { listener = next; return unsubscribe; },
    });
    // The app's own updater is the source, not the server's answer.
    const view = renderLink({ version: '0.102.0', newerVersion: '0.999.0' });

    expect(await screen.findByRole('button', { name: 'Update: v0.103.0 available, open the updater' })).toBeInTheDocument();
    act(() => listener(snapshot('0.102.0')));
    expect(screen.getByRole('link', { name: 'Version v0.102.0, open the changelog' })).toBeInTheDocument();
    view.unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
