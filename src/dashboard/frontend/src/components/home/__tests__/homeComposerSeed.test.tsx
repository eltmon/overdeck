/** PAN-6033 WI-8 — a starter chip's text lands in the Home composer input. */
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HomeComposer } from '../HomeComposer';
import { useHomeComposerSeed } from '../homeComposerSeed';

beforeEach(() => {
  useHomeComposerSeed.setState({ seed: null });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/registered-projects') return Response.json([]);
    if (url === '/api/prerequisites') return Response.json({ platform: 'linux', allRequiredFound: true, checks: [] });
    if (url === '/api/settings/openrouter/models') return Response.json({ models: [], favorites: [] });
    if (url === '/api/issues/resource-allocated') return Response.json([]);
    return Response.json({});
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useHomeComposerSeed', () => {
  it('request stores the text with a new nonce; clear resets it', () => {
    useHomeComposerSeed.getState().request('Find and fix a failing test');
    const first = useHomeComposerSeed.getState().seed;
    expect(first?.text).toBe('Find and fix a failing test');
    useHomeComposerSeed.getState().request('Find and fix a failing test');
    expect(useHomeComposerSeed.getState().seed?.nonce).toBe((first?.nonce ?? 0) + 1);
    useHomeComposerSeed.getState().clear();
    expect(useHomeComposerSeed.getState().seed).toBeNull();
  });

  it('puts the requested text in the mounted composer input', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <HomeComposer mode="simple" />
      </QueryClientProvider>,
    );
    act(() => useHomeComposerSeed.getState().request('Find and fix a failing test'));
    await waitFor(() => expect(screen.getByTestId('home-composer-input')).toHaveValue('Find and fix a failing test'));
    expect(useHomeComposerSeed.getState().seed).toBeNull();
    // React saw the text as typing: the Simple talk row only renders for typed text.
    expect(await screen.findByText('Talk it through first:')).toBeInTheDocument();
  });
});
