import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { BotTaskControls } from '../BotTaskControls';
import type { McpSignIn } from '../../Settings/anywhere/anywhereApi';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' }),
}));

const clientId = 'odc_' + 'b'.repeat(32);
const path = '/api/bot-tasks/grok-pickup/' + clientId;

function mount(clientName = 'Cursor', scopes = ['read:state', 'tell']) {
  const signIn: McpSignIn = {
    clientId, clientName, scopes, familyId: 'family', level: 'message', lastUsedAt: null,
    createdAt: '', accessExpiresAt: null, refreshExpiresAt: '', headless: false, sharedAddress: false,
  };
  return render(<QueryClientProvider client={new QueryClient()}>
    <BotTaskControls signIn={signIn} state={{
      dialogClientId: null, openLists: new Set(), openDialog: vi.fn(), closeDialog: vi.fn(), toggleList: vi.fn(), sent: vi.fn(),
    }} />
  </QueryClientProvider>);
}

afterEach(() => vi.unstubAllGlobals());

it('only offers automatic pickup for a Grok client with message permission', () => {
  const other = mount('Claude');
  expect(screen.queryByText('Automatic pickup')).toBeNull();
  other.unmount();
  mount('Cursor', ['read:state']);
  expect(screen.queryByText('Automatic pickup')).toBeNull();
});

it('links a routine, distinguishes notification from claim, retries and unlinks', async () => {
  const user = userEvent.setup();
  let linked = false;
  const request = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe(path);
    if (init.method === 'PUT') linked = true;
    if (init.method === 'DELETE') linked = false;
    return Response.json({ connected: linked, result: linked ? 'accepted' : undefined });
  });
  vi.stubGlobal('fetch', request);
  mount();
  expect(request).not.toHaveBeenCalled();
  await user.click(screen.getByText('Automatic pickup'));
  await user.click(await screen.findByText('Copy instructions'));
  expect(await navigator.clipboard.readText()).toContain('claim_bot_task');
  await user.type(screen.getByLabelText('Webhook URL'), 'https://api.grok.com/hooks/1');
  await user.type(screen.getByLabelText('Key or Authorization header'), 'private');
  await user.click(screen.getByText('Link routine'));
  expect(await screen.findByRole('status')).toHaveTextContent('Check Tasks');
  expect(request).toHaveBeenCalledWith(path, expect.objectContaining({
    method: 'PUT', body: JSON.stringify({ url: 'https://api.grok.com/hooks/1', key: 'private' }),
    headers: expect.objectContaining({ 'x-overdeck-csrf-token': 'test' }),
  }));
  expect(screen.queryByDisplayValue('private')).toBeNull();
  await user.click(screen.getByText('Retry queued tasks'));
  await waitFor(() => expect(request).toHaveBeenCalledWith(path, expect.objectContaining({ method: 'POST' })));
  await waitFor(() => expect(screen.getByText('Unlink routine')).toBeEnabled());
  await user.click(screen.getByText('Unlink routine'));
  expect(await screen.findByLabelText('Webhook URL')).toHaveValue('');
});

it('shows a rejected trigger without changing the Tasks button', async () => {
  const user = userEvent.setup();
  vi.stubGlobal('fetch', async () => Response.json({ connected: true, result: 'failed', httpStatus: 401 }));
  mount();
  await user.click(screen.getByText('Automatic pickup'));
  expect(await screen.findByRole('status')).toHaveTextContent('HTTP 401');
  expect(screen.getByText('Tasks')).toHaveAttribute('aria-expanded', 'false');
});
