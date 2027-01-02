/** PAN-8471: the button that raises the file-watcher limit, with fetch mocked. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { unavailableSystemHealthSnapshot } from '../../hooks/useSystemHealth';
import { popoutTerminal } from '../../lib/popoutTerminal';
import { InotifyPressureBanner } from '../InotifyPressureBanner';

vi.mock('../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: async () => ({}) }));
vi.mock('../../lib/popoutTerminal', () => ({ popoutTerminal: vi.fn() }));

const snapshot = unavailableSystemHealthSnapshot();
const health = (reasons: unknown[]) => ({ ...snapshot, host: { ...snapshot.host, reasons } });
const LOW = health([{ code: 'host.linux.inotify_watches.warning', domain: 'host', severity: 'warning', message: 'Low.', observed: 85 }]);

let answer: () => Response;
let terminal: () => Response;
let current: unknown;
const fetchMock = vi.fn();
const posts = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST').map(([url]) => url);
const healthReads = () => fetchMock.mock.calls.filter(([url]) => url === '/api/system/health').length;

beforeEach(() => {
  current = LOW;
  terminal = () => Response.json({ sessionName: 'reauth-1' });
  fetchMock.mockReset().mockImplementation(async (url: string) => {
    if (url === '/api/system/health') return Response.json(current);
    if (url === '/api/prereqs/file-watchers') return answer();
    if (url === '/api/prereqs/terminals/file-watchers') return terminal();
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.mocked(popoutTerminal).mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function press() {
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><InotifyPressureBanner /></QueryClientProvider>);
  const button = await screen.findByRole('button', { name: 'Raise the limit' });
  expect(button).toHaveAttribute('title', 'Your computer asks for your password');
  expect(posts()).toEqual([]);
  fireEvent.click(button);
}
/** No state offers a command to copy. */
const expectNoCommand = () => expect(screen.getByTestId('inotify-pressure-banner').outerHTML).not.toMatch(/sudo|sysctl|Copy/);

describe('InotifyPressureBanner (PAN-8471)', () => {
  it('reports the new limit, also when the warning is over, until it is closed', async () => {
    answer = () => {
      current = health([]);
      return Response.json({ status: 'done', limit: 2_097_152, persisted: true });
    };
    await press();
    expect((await screen.findByRole('status')).textContent).toBe('The limit is now 2,097,152.');
    expectNoCommand();
    await waitFor(() => expect(healthReads()).toBe(2));
    expect(screen.getByRole('status')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByTestId('inotify-pressure-banner')).toBeNull());
  });

  it('says when another file sets it back', async () => {
    answer = () => Response.json({ status: 'done', limit: 2_097_152, persisted: false });
    await press();
    expect((await screen.findByRole('status')).textContent).toBe(
      'The limit is now 2,097,152. It goes back at the next restart, because another file sets it.',
    );
  });

  it.each([
    ['cancelled', { status: 'cancelled', message: 'You cancelled the password dialog. Nothing was changed.' }, 200],
    ['failed', { status: 'failed', message: 'cannot create /etc/x: Read-only file system' }, 200],
    ['refused', { error: 'Only Linux has this limit.' }, 409],
  ])('shows why it was %s, and can be pressed again', async (_, body, status) => {
    answer = () => Response.json(body, { status });
    await press();
    expect((await screen.findByRole('status')).textContent).toBe('message' in body ? body.message : body.error);
    expectNoCommand();
    expect(screen.getByRole('button', { name: 'Raise the limit' })).toBeEnabled();
    expect(popoutTerminal).not.toHaveBeenCalled();
  });

  it('opens the terminal window when the computer cannot show a dialog', async () => {
    answer = () => Response.json({ status: 'terminal' });
    await press();
    expect((await screen.findByRole('status')).textContent).toBe('Enter your password in the window that opened.');
    await waitFor(() => expect(popoutTerminal).toHaveBeenCalledWith('reauth-1', 'Raise the file-watcher limit'));
    expect(posts()).toEqual(['/api/prereqs/file-watchers', '/api/prereqs/terminals/file-watchers']);
    expectNoCommand();
  });

  it('says when the window did not open', async () => {
    answer = () => Response.json({ status: 'terminal' });
    terminal = () => Response.json({ error: 'No terminal here.' }, { status: 409 });
    await press();
    expect(await screen.findByText('No terminal here.')).toBeInTheDocument();
    expect(popoutTerminal).not.toHaveBeenCalled();
  });
});
