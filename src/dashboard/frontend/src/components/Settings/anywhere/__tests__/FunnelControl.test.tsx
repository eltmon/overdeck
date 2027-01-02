/** PAN-8471: the buttons of the public address, against every state and every refusal of `POST /api/tailscale/funnel`. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DialogProvider } from '../../../DialogProvider';
import { useAnywhereDialogStore } from '../anywhereDialogStore';
import { FunnelControl } from '../FunnelControl';
import type { FunnelFailure, FunnelFailureReason, FunnelStatus, FunnelSurface } from '../tailscaleApi';

vi.mock('../../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json' }) }));

const HOST = 'desk.tailnet.ts.net';
const CLOSED: FunnelStatus = { host: HOST, surfaces: { bots: 'closed', triggers: 'closed' }, foreign: null, problem: null };
const PRIVATE = 'The rest of the dashboard stays private. A new browser then has to sign in to this dashboard.';

let funnel: FunnelStatus;
let viewer: string;
let publicMcp: boolean;
let relay: boolean;
/** What the POST answers; a change of `funnel` when it is null. */
let refusal: { status: number; body: unknown } | null;
let posts: unknown[];
let client: QueryClient;

beforeEach(() => {
  funnel = CLOSED;
  viewer = 'root-session';
  publicMcp = relay = false;
  refusal = null;
  posts = [];
  useAnywhereDialogStore.getState().close();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/tailscale/funnel' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { surface: FunnelSurface; open: boolean };
      posts.push(body);
      if (refusal) return Response.json(refusal.body, { status: refusal.status });
      funnel = { ...funnel, surfaces: { ...funnel.surfaces, [body.surface]: body.open ? 'open' : 'closed' } };
      if (body.surface === 'bots') publicMcp = body.open || relay;
      return Response.json({ ok: true, changed: true, status: funnel });
    }
    if (url === '/api/tailscale/funnel') return Response.json(funnel);
    if (url === '/api/mcp/public') return Response.json({ enabled: publicMcp });
    if (url === '/api/mcp/relay') return Response.json({ enabled: relay });
    if (url === '/api/anywhere/status') return Response.json({ viewer: { kind: viewer } });
    return Response.json({ error: `unexpected ${url}` }, { status: 404 });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderControl(surface: FunnelSurface) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><DialogProvider><FunnelControl surface={surface} /></DialogProvider></QueryClientProvider>);
}
const openButton = () => screen.findByRole('button', { name: 'Open to the internet' });
async function pressOpen(answer: 'Open to the internet' | 'Cancel') {
  const user = userEvent.setup();
  await user.click(await openButton());
  const dialog = await screen.findByRole('alertdialog');
  expect(posts).toEqual([]);
  const text = dialog.textContent;
  await user.click(within(dialog).getByRole('button', { name: answer }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  return text;
}

describe('FunnelControl (PAN-8471)', () => {
  it.each<[FunnelSurface, string, string, string]>([
    ['bots', 'Open the address for bots?', `Anyone on the internet can then reach the sign-in page of this Overdeck at https://${HOST}:8443. Only sign-ins you approve in this dashboard get access. ${PRIVATE}`, `https://${HOST}:8443/mcp`],
    ['triggers', 'Open the address for triggers?', `Anyone on the internet can then send events to https://${HOST}:8443/hooks. Only a request with the secret URL of one of your triggers does something. ${PRIVATE}`, `https://${HOST}:8443/hooks`],
  ])('opens %s after a yes, with one request, and then shows the address', async (surface, title, text, address) => {
    renderControl(surface);
    const dialog = await pressOpen('Open to the internet');
    expect(dialog).toContain(title);
    expect(dialog).toContain(text);
    expect(await screen.findByText('Reachable from the internet')).toBeInTheDocument();
    expect(screen.getByText(address)).toBeInTheDocument();
    expect(screen.getByText('A new address can take some minutes to answer.')).toBeInTheDocument();
    expect(posts).toEqual([{ surface, open: true }]);
  });

  it('sends nothing after Cancel', async () => {
    renderControl('bots');
    await pressOpen('Cancel');
    expect(posts).toEqual([]);
    expect(await openButton()).toBeEnabled();
  });

  it('names no address when Tailscale has none yet', async () => {
    funnel = { ...CLOSED, host: null, problem: 'not-running' };
    renderControl('triggers');
    expect(await pressOpen('Cancel')).toContain('send events to a public address of this computer. Only');
  });

  it('closes only its own surface', async () => {
    funnel = { ...CLOSED, surfaces: { bots: 'open', triggers: 'open' } };
    renderControl('triggers');
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Close' }));
    expect(await openButton()).toBeInTheDocument();
    expect(posts).toEqual([{ surface: 'triggers', open: false }]);
    expect(screen.queryByText(/can take some minutes/)).toBeNull();
  });

  it('offers both buttons when a part is published', async () => {
    funnel = { ...CLOSED, surfaces: { bots: 'partly', triggers: 'closed' } };
    renderControl('bots');
    expect(await screen.findByText('Not all paths are published.')).toBeInTheDocument();
    expect(await openButton()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  it('offers Close when only the switch is on', async () => {
    publicMcp = true;
    renderControl('bots');
    expect(await screen.findByText('Public MCP is on, but no path is published.')).toBeInTheDocument();
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Close' })).toBeNull());
    expect(posts).toEqual([{ surface: 'bots', open: false }]);
  });

  it('says that the overdeck.ai address stays open', async () => {
    publicMcp = relay = true;
    renderControl('bots');
    expect(await screen.findByText('Open through overdeck.ai. Turn that off below.')).toBeInTheDocument();
    expect(await openButton()).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
  });

  const LINK = 'https://login.tailscale.com/f/funnel?node=x';
  it.each<[FunnelFailureReason, string | null, boolean]>([
    ['not-running', null, true],
    ['https-disabled', 'https://login.tailscale.com/admin/dns', true],
    ['access-denied', null, true],
    ['funnel-disabled', LINK, false],
    ['foreign-handler', null, false],
    ['old-version', null, false],
    ['unreadable', null, false],
    ['failed', null, false],
  ])('shows the refusal %s with what helps', async (reason, adminUrl, setUp) => {
    const failure: FunnelFailure = { ok: false, reason, message: `Why: ${reason}.`, ...(adminUrl ? { adminUrl } : {}) };
    refusal = { status: 409, body: failure };
    renderControl('bots');
    await pressOpen('Open to the internet');
    expect((await screen.findByRole('alert')).textContent).toBe(`Why: ${reason}.`);
    expect(screen.queryByRole('link', { name: "Open Tailscale's settings" })?.getAttribute('href') ?? null).toBe(adminUrl);
    const button = screen.queryByRole('button', { name: 'Set up Tailscale' });
    expect(button !== null).toBe(setUp);
    if (button) {
      await userEvent.setup().click(button);
      expect(useAnywhereDialogStore.getState().dialog).toBe('tailscale-setup');
    }
    expect(await openButton()).toBeEnabled();
  });

  it('shows the text of any other error', async () => {
    refusal = { status: 500, body: { error: 'Cannot update trusted-origins.json' } };
    renderControl('triggers');
    await pressOpen('Open to the internet');
    expect((await screen.findByRole('alert')).textContent).toContain('Cannot update trusted-origins.json');
  });

  it.each(['device', 'token', 'machine'])('shows a %s the state and no button', async (kind) => {
    viewer = kind;
    funnel = { ...CLOSED, surfaces: { bots: 'open', triggers: 'closed' } };
    renderControl('bots');
    expect(await screen.findByText('Open or close it in a browser on this machine.')).toBeInTheDocument();
    expect(screen.getByText('Reachable from the internet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(Open to the internet|Close)$/ })).toBeNull();
  });
});
