import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TtsControl } from './TtsControl';
import { TTS_CONTROL_CHANGED_EVENT, type TtsControlSnapshot } from './ttsControlModel';

const mocks = vi.hoisted(() => ({
  openSettingsSection: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('../../lib/settingsSection', () => ({
  openSettingsSection: mocks.openSettingsSection,
}));

vi.mock('sonner', () => ({
  toast: { error: (message: string) => mocks.toastError(message) },
}));

function snapshot(overrides: Partial<TtsControlSnapshot> = {}): TtsControlSnapshot {
  return {
    enabled: true,
    muted: false,
    volume: 0.8,
    speaking: false,
    mutedIssueCount: 0,
    daemon: { phase: 'healthy', pid: 4321, model: 'qwen3-tts', queueDepth: 0 },
    ...overrides,
  };
}

interface PutCall {
  body: unknown;
}

function stubControlApi(options: {
  get?: () => Response;
  put?: (body: unknown) => Promise<Response>;
}): PutCall[] {
  const puts: PutCall[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input.toString();
    if (url === '/api/tts/control' && (init?.method ?? 'GET') === 'GET') {
      return options.get ? options.get() : new Response(JSON.stringify(snapshot()), { status: 200 });
    }
    if (url === '/api/tts/control' && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body));
      puts.push({ body });
      return options.put ? options.put(body) : new Response(JSON.stringify({ ...snapshot(), ...body }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }));
  return puts;
}

function renderControl() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <TtsControl />
    </QueryClientProvider>,
  );
  return { queryClient, ...utils };
}

async function waitForState(state: string) {
  await waitFor(() => expect(screen.getByTestId('topbar-tts').getAttribute('data-tts-state')).toBe(state));
}

beforeEach(() => {
  mocks.openSettingsSection.mockReset();
  mocks.toastError.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('TtsControl', () => {
  it('mutes optimistically with one click', async () => {
    const puts = stubControlApi({ put: () => new Promise<Response>(() => undefined) });
    renderControl();
    await waitForState('idle');

    const mute = screen.getByTestId('topbar-tts-mute');
    expect(mute.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(mute);

    await waitFor(() => expect(mute.getAttribute('aria-pressed')).toBe('true'));
    expect(puts).toEqual([{ body: { muted: true } }]);
    expect(screen.getByTestId('topbar-tts').getAttribute('data-tts-state')).toBe('muted');
  });

  it('reverts a failed mute and shows a toast', async () => {
    stubControlApi({
      put: async () => new Response(JSON.stringify({ error: 'database is locked' }), { status: 500 }),
    });
    renderControl();
    await waitForState('idle');

    fireEvent.click(screen.getByTestId('topbar-tts-mute'));

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Could not mute text-to-speech: database is locked'));
    expect(screen.getByTestId('topbar-tts-mute').getAttribute('aria-pressed')).toBe('false');
  });

  it('opens a Text-to-speech dialog focused on the volume slider and closes on Escape', async () => {
    stubControlApi({});
    renderControl();
    await waitForState('idle');

    const menu = screen.getByTestId('topbar-tts-menu');
    fireEvent.click(menu);

    const dialog = await screen.findByRole('dialog', { name: 'Text-to-speech' });
    const slider = screen.getByTestId('topbar-tts-volume');
    await waitFor(() => expect(document.activeElement).toBe(slider));
    expect(menu.getAttribute('aria-expanded')).toBe('true');
    expect(slider.getAttribute('aria-valuetext')).toBe('80%');
    expect(screen.getByTestId('topbar-tts-daemon-details').textContent).toBe('model qwen3-tts · queue 0 · pid 4321');

    fireEvent.keyDown(dialog, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Text-to-speech' })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(menu));
  });

  it('debounces slider changes into one PUT and announces the new volume', async () => {
    const puts = stubControlApi({});
    const { queryClient } = renderControl();
    queryClient.setQueryData(['settings'], { tts: { enabled: true, volume: 0.8, voice: 'v1' } });
    await waitForState('idle');
    fireEvent.click(screen.getByTestId('topbar-tts-menu'));
    const slider = await screen.findByTestId('topbar-tts-volume');
    const events: unknown[] = [];
    const onChanged = (event: Event) => events.push((event as CustomEvent).detail);
    window.addEventListener(TTS_CONTROL_CHANGED_EVENT, onChanged);

    try {
      vi.useFakeTimers();
      fireEvent.change(slider, { target: { value: '50' } });
      await vi.advanceTimersByTimeAsync(100);
      fireEvent.change(slider, { target: { value: '40' } });
      expect(slider.getAttribute('aria-valuetext')).toBe('40%');
      await vi.advanceTimersByTimeAsync(200);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(puts).toEqual([{ body: { volume: 0.4 } }]);
      expect(events).toEqual([{ volume: 0.4 }]);
      expect(queryClient.getQueryData(['settings'])).toEqual({ tts: { enabled: true, volume: 0.4, voice: 'v1' } });
    } finally {
      window.removeEventListener(TTS_CONTROL_CHANGED_EVENT, onChanged);
    }
  });

  it('renders nothing when the credential may not read TTS control', async () => {
    stubControlApi({ get: () => new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 }) });
    renderControl();

    await waitFor(() => expect(screen.queryByTestId('topbar-tts')).toBeNull());
  });

  it('shows the warning state when the status cannot be read', async () => {
    stubControlApi({ get: () => new Response('boom', { status: 500 }) });
    renderControl();

    await waitFor(() => expect(screen.getByTestId('topbar-tts-mute').getAttribute('title')).toBe('Could not read the TTS status.'));
    expect(screen.getByTestId('topbar-tts').getAttribute('data-tts-state')).toBe('unavailable');
    expect(screen.getByTestId('topbar-tts-mute').className).toContain('text-warning');
  });

  it('shows the warning state instead of crashing when the server answers another shape', async () => {
    stubControlApi({ get: () => new Response(JSON.stringify({}), { status: 200 }) });
    renderControl();

    await waitFor(() => expect(screen.getByTestId('topbar-tts-mute').getAttribute('title')).toBe('Could not read the TTS status.'));
    expect(screen.getByTestId('topbar-tts').getAttribute('data-tts-state')).toBe('unavailable');
  });

  it('collapses to one button when TTS is off and links to TTS settings', async () => {
    stubControlApi({ get: () => new Response(JSON.stringify(snapshot({ enabled: false })), { status: 200 }) });
    renderControl();
    await waitForState('off');

    expect(screen.queryByTestId('topbar-tts-mute')).toBeNull();
    fireEvent.click(screen.getByTestId('topbar-tts-menu'));
    await screen.findByRole('dialog', { name: 'Text-to-speech' });
    expect(screen.queryByTestId('topbar-tts-volume')).toBeNull();

    fireEvent.click(screen.getByTestId('topbar-tts-settings'));

    expect(mocks.openSettingsSection).toHaveBeenCalledWith('tts');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Text-to-speech' })).toBeNull());
  });

  it('notes per-issue mutes in the dialog', async () => {
    stubControlApi({ get: () => new Response(JSON.stringify(snapshot({ mutedIssueCount: 2 })), { status: 200 }) });
    renderControl();
    await waitForState('idle');

    fireEvent.click(screen.getByTestId('topbar-tts-menu'));

    expect(await screen.findByText('2 issues are muted on their own. They stay muted when you unmute here.')).toBeTruthy();
  });
});
