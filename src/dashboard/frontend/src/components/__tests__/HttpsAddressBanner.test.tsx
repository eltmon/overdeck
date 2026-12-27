import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useBuildDrift } from '../../lib/buildDrift';
import { HttpsAddressBanner } from '../HttpsAddressBanner';

const HTTPS = 'https://overdeck.localhost';
let reachable: boolean;
let secureUrl: string | null;
const fetchMock = vi.fn(async (_input: RequestInfo | URL) => {
  if (!reachable) throw new TypeError('Failed to fetch');
  return new Response(null);
});

function show(href = 'http://localhost:3011/conv/7?tab=diff') {
  vi.stubGlobal('location', new URL(href));
  useBuildDrift.setState({ secureUrl });
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <HttpsAddressBanner />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  reachable = true;
  secureUrl = HTTPS;
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  window.localStorage.removeItem('overdeck:https-address-dismissed');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('HttpsAddressBanner', () => {
  it('takes the address from the health read of the page, and only tests whether this browser reaches it (PAN-7515)', async () => {
    secureUrl = null;
    show();
    expect(fetchMock).not.toHaveBeenCalled();
    act(() => useBuildDrift.setState({ secureUrl: HTTPS }));
    expect(await screen.findByTestId('https-address-banner')).toBeTruthy();
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([`${HTTPS}/api/health`]);
  });

  it('links to the same page at the HTTPS address, and stays away once dismissed', async () => {
    show();
    expect((await screen.findByRole('link', { name: 'Open it there' })).getAttribute('href')).toBe(`${HTTPS}/conv/7?tab=diff`);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('https-address-banner')).toBeNull();
    cleanup();
    fetchMock.mockClear();
    show();
    expect(screen.queryByTestId('https-address-banner')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('says nothing when the address is not set up, or this browser cannot open it', async () => {
    secureUrl = null;
    show();
    expect(screen.queryByTestId('https-address-banner')).toBeNull();
    cleanup();
    secureUrl = HTTPS;
    reachable = false;
    show();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('https-address-banner')).toBeNull();
  });

  it.each(['https://overdeck.localhost/', 'http://192.168.1.20:3011/'])('asks nothing at %s', (href) => {
    show(href);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
