/**
 * PAN-6709 WI-3: the phone timelapse screen with a fake player (happy-dom has
 * no WebGL2) and a stubbed fetch: build status, mount options, the workspace
 * fork point, color by, error texts, Retry, PR track clicks, Back and teardown.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import MobileTimelapseScreen, { NO_WEBGL_MESSAGE, type MobileTimelapseTarget } from '../timelapse/MobileTimelapseScreen';

const player = vi.hoisted(() => {
  const controller = {
    play: vi.fn(),
    pause: vi.fn(),
    seek: vi.fn(),
    setSpeed: vi.fn(),
    focus: vi.fn(),
    setColorBy: vi.fn(),
    appendEvents: vi.fn(),
    destroy: vi.fn(),
    getStats: vi.fn(() => ({ frames: 0, elapsedMs: 0, p95FrameMs: 0, playing: false, t: 0, endT: 0 })),
    getLegend: vi.fn(() => []),
  };
  return { controller, mount: vi.fn((..._args: unknown[]) => controller) };
});

vi.mock('@overdeck/timelapse', () => ({ mount: player.mount }));

// The player's theme as the screen reads it; a test changes `current` to simulate an appearance switch.
const theme = vi.hoisted(() => ({ current: { background: 'rgba(255,255,255,1)' } as Record<string, string> }));
vi.mock('../../timelapse/timelapseTheme', () => ({ timelapseTheme: () => ({ ...theme.current }) }));

const DATA = {
  format: 'overdeck-timelapse-packed',
  schemaVersion: 1,
  paths: ['src/a.ts'],
  authors: ['Ann'],
  commits: [[100, 0, 'c1', [0]]],
};

const PROJECT: MobileTimelapseTarget = { kind: 'project', projectKey: 'alpha' };
const WORKSPACE: MobileTimelapseTarget = { kind: 'workspace', workspaceId: 'w-1' };

function respond(status: number, body: unknown): void {
  vi.mocked(globalThis.fetch).mockResolvedValue(new Response(JSON.stringify(body), { status }));
}

function renderScreen(target: MobileTimelapseTarget = PROJECT, onBack = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return render(<MobileTimelapseScreen target={target} issueId={null} onBack={onBack} />, { wrapper });
}

type MountOptions = {
  autoplay: boolean;
  wheelZoom: string;
  messages?: { noWebGL?: string };
  onSelectFile?: unknown;
  onTrackClick(point: { t: number; href?: string }): void;
};

function mountOptions(): MountOptions {
  return player.mount.mock.calls[0]?.[2] as MountOptions;
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn());
  player.mount.mockClear();
  for (const fn of Object.values(player.controller)) fn.mockClear();
  window.history.replaceState({}, '', '/m/timelapse?project=alpha');
  theme.current = { background: 'rgba(255,255,255,1)' };
});
afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute('style');
  document.documentElement.removeAttribute('data-theme');
  vi.unstubAllGlobals();
});

describe('MobileTimelapseScreen', () => {
  it('shows the build phase while the server builds and does not mount', async () => {
    respond(202, { status: 'building', phase: 'attribution', startedAt: 1 });
    renderScreen();
    expect(await screen.findByText('Building timelapse: matching agents and models')).toBeTruthy();
    expect(player.mount).not.toHaveBeenCalled();
  });

  it('mounts a ready project once with the touch options and autoplay', async () => {
    respond(200, { status: 'ready', headSha: 'h1', forkT: null, data: DATA });
    renderScreen();
    await waitFor(() => expect(player.mount).toHaveBeenCalledTimes(1));
    expect(player.mount.mock.calls[0][0]).toBe(screen.getByTestId('mobile-timelapse-host'));
    expect(player.mount.mock.calls[0][1]).toEqual(DATA);
    const options = mountOptions();
    expect(options.wheelZoom).toBe('always');
    expect(options.autoplay).toBe(true);
    expect(options.messages?.noWebGL).toBe(NO_WEBGL_MESSAGE);
    expect(options.onSelectFile).toBeUndefined();
    expect(player.controller.seek).not.toHaveBeenCalled();
  });

  it('opens a workspace at its fork point and plays', async () => {
    respond(200, { status: 'ready', headSha: 'h1', forkT: 1700000000, data: DATA });
    renderScreen(WORKSPACE);
    await waitFor(() => expect(player.controller.play).toHaveBeenCalled());
    expect(mountOptions().autoplay).toBe(false);
    expect(player.controller.seek).toHaveBeenCalledWith(1700000000);
    expect(player.controller.seek.mock.invocationCallOrder[0]).toBeLessThan(player.controller.play.mock.invocationCallOrder[0]);
  });

  it('sets the color-by key on the player', async () => {
    respond(200, { status: 'ready', headSha: 'h1', forkT: null, data: DATA });
    renderScreen();
    await waitFor(() => expect(player.mount).toHaveBeenCalled());
    fireEvent.change(screen.getByRole('combobox', { name: 'Color by' }), { target: { value: 'model' } });
    expect(player.controller.setColorBy).toHaveBeenCalledWith('model');
  });

  it('explains a target that is not a git repository', async () => {
    respond(409, { error: 'not-a-git-repo' });
    renderScreen();
    expect(await screen.findByText('Timelapse needs a git repository.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('explains a workspace that is gone', async () => {
    respond(404, { error: 'unknown-workspace' });
    renderScreen(WORKSPACE);
    expect(await screen.findByText('This workspace no longer exists.')).toBeTruthy();
  });

  it('offers Retry after a failed build and refetches on tap', async () => {
    respond(500, { status: 'failed', error: 'boom' });
    renderScreen();
    expect(await screen.findByText("Couldn't load the timelapse.")).toBeTruthy();
    const calls = vi.mocked(globalThis.fetch).mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(vi.mocked(globalThis.fetch).mock.calls.length).toBe(calls + 1));
  });

  it('opens the issue sheet for a PR marker and seeks for other track points', async () => {
    respond(200, { status: 'ready', headSha: 'h1', forkT: null, data: DATA });
    renderScreen();
    await waitFor(() => expect(player.mount).toHaveBeenCalled());
    mountOptions().onTrackClick({ t: 5, href: '/issues/PAN-12' });
    expect(`${window.location.pathname}${window.location.search}`).toBe('/m/pipeline?issue=PAN-12');
    mountOptions().onTrackClick({ t: 5 });
    expect(player.controller.seek).toHaveBeenCalledWith(5);
  });

  it('calls onBack and destroys the player on unmount', async () => {
    respond(200, { status: 'ready', headSha: 'h1', forkT: null, data: DATA });
    const onBack = vi.fn();
    const view = renderScreen(PROJECT, onBack);
    await waitFor(() => expect(player.mount).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(onBack).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(player.controller.destroy).toHaveBeenCalledTimes(1);
  });
  it('keeps the player when a viewport-only style write leaves the theme unchanged', async () => {
    respond(200, { status: 'ready', headSha: 'h1', forkT: null, data: DATA });
    renderScreen();
    await waitFor(() => expect(player.mount).toHaveBeenCalledTimes(1));
    // The /m shell's useVisualViewportVars writes these on every visual-viewport resize.
    await act(async () => {
      document.documentElement.style.setProperty('--app-height', '700px');
      // Let the MutationObserver callback run, and React flush any state it sets.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(player.mount).toHaveBeenCalledTimes(1);
    expect(player.controller.destroy).not.toHaveBeenCalled();
  });

  it('remounts at the same time when the theme changes', async () => {
    respond(200, { status: 'ready', headSha: 'h1', forkT: null, data: DATA });
    player.controller.getStats.mockReturnValue({ frames: 0, elapsedMs: 0, p95FrameMs: 0, playing: true, t: 42, endT: 100 });
    renderScreen();
    await waitFor(() => expect(player.mount).toHaveBeenCalledTimes(1));
    theme.current = { background: 'rgba(0,0,0,1)' };
    document.documentElement.setAttribute('data-theme', 'dark');
    await waitFor(() => expect(player.mount).toHaveBeenCalledTimes(2));
    expect(player.controller.destroy).toHaveBeenCalledTimes(1);
    expect(player.controller.seek).toHaveBeenCalledWith(42);
    expect(player.controller.play).toHaveBeenCalled();
  });
});
