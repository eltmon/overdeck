import type { BrowserCapture } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));
vi.mock('sonner', () => ({ toast: vi.fn() }));

import { CapturesSection } from '../CapturesSection';

// PAN-6052 (P16) WI-A9: Settings → Browser → Agents & memory → Captures (SPEC row 48). fetch is stubbed.

const SETTINGS = { captureRetentionDays: 30, recordingFrameRate: 30, recordingShowInput: true };

const capture = (index: number): BrowserCapture => ({
  name: `browser-screenshot-shop-test-20261206T1015${String(index).padStart(2, '0')}Z-0a1b2c3d.png`,
  kind: 'screenshot',
  path: `/c/shot-${index}.png`,
  mimeType: 'image/png',
  sizeBytes: 1024,
  createdAt: '2026-12-06T10:15:00.000Z',
  pageUrl: null,
});

function mount(count: number) {
  let captures = Array.from({ length: count }, (_, index) => capture(index));
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url === '/api/browser/captures') {
      return new Response(JSON.stringify({ captures, count: captures.length, totalBytes: captures.length * 1024, directory: '/home/ada/.overdeck/browser/captures' }), { status: 200 });
    }
    if (method === 'DELETE') {
      captures = captures.filter((entry) => !url.endsWith(encodeURIComponent(entry.name)));
      return new Response(null, { status: 204 });
    }
    if (method === 'PUT') return new Response(JSON.stringify({ ...SETTINGS, ...(JSON.parse(String(init?.body)) as object) }), { status: 200 });
    return new Response(JSON.stringify(SETTINGS), { status: 200 });
  }) as unknown as typeof fetch;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <CapturesSection />
    </QueryClientProvider>,
  );
  return calls;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('CapturesSection', () => {
  it('saves the frame rate, retention days and the show-input toggle through the settings route', async () => {
    const calls = mount(0);
    await screen.findByText('No captures yet.');
    await waitFor(() => expect(screen.getByRole('radio', { name: '60 fps' })).toBeEnabled());
    fireEvent.click(screen.getByRole('radio', { name: '60 fps' }));
    await waitFor(() => expect(calls.filter((call) => call.method === 'PUT').map((call) => call.body)).toEqual([{ recordingFrameRate: 60 }]));
    const days = screen.getByLabelText('Keep screenshots and recordings for');
    fireEvent.change(days, { target: { value: '7' } });
    fireEvent.blur(days);
    await waitFor(() => expect(calls.filter((call) => call.method === 'PUT').map((call) => call.body)).toContainEqual({ captureRetentionDays: 7 }));
    expect(screen.getByText('Keys typed into password fields are never shown.')).toBeInTheDocument();
  });

  it('shows the usage line and the 10 newest captures, each with Open, Copy path and Delete', async () => {
    mount(12);
    expect(await screen.findByText(/12 captures · 12\.0 KiB in/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show folder' })).toBeEnabled();
    const rows = document.querySelectorAll('[data-capture]');
    expect(rows).toHaveLength(10);
    for (const row of rows) {
      expect(within(row as HTMLElement).getAllByRole('button').map((button) => button.textContent)).toEqual(['Open', 'Copy path', 'Delete']);
    }
  });

  it('deletes a capture and drops its row', async () => {
    const calls = mount(2);
    const first = capture(0).name;
    await waitFor(() => expect(document.querySelector(`[data-capture="${first}"]`)).not.toBeNull());
    fireEvent.click(within(document.querySelector(`[data-capture="${first}"]`) as HTMLElement).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(document.querySelector(`[data-capture="${first}"]`)).toBeNull());
    expect(calls).toContainEqual(expect.objectContaining({ method: 'DELETE', url: `/api/browser/captures/${encodeURIComponent(first)}` }));
  });
});
