import type { BrowserStreamInput, BrowserTabSnapshot } from '@overdeck/contracts';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BrowserStreamControl } from '../../../lib/browserStream';
import { MobileBrowserPrompts, type PhonePromptState } from '../browser/MobileBrowserPrompts';

// PAN-6051 WI-12: page prompts, select sheets and permission asks on the phone.

vi.mock('../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn().mockResolvedValue(undefined),
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json' }),
}));

const NONE: PhonePromptState = { fileChooser: null, externalApp: null, dashboardHandoff: null, selectMenu: null };

const control = (dialog: BrowserStreamControl['dialog'] = null): BrowserStreamControl => ({
  type: 'control', canOperate: true, controller: 'you', agent: null, generation: 1, dialog,
});

const snapshot = (extra: Partial<BrowserTabSnapshot> = {}): BrowserTabSnapshot => ({
  tabId: 't1',
  owner: { kind: 'floating' },
  profileId: 'default',
  executionHost: { kind: 'local' },
  navStatus: { _tag: 'Success', url: 'https://example.com/', title: 'Example' },
  lifecycle: { _tag: 'Live' } as BrowserTabSnapshot['lifecycle'],
  canGoBack: false,
  canGoForward: false,
  viewport: { width: 390, height: 700 },
  hidden: false,
  agent: null,
  createdAt: '2026-12-07T10:00:00.000Z',
  updatedAt: '2026-12-07T10:00:00.000Z',
  ...extra,
});

function renderPrompts(props: Partial<Parameters<typeof MobileBrowserPrompts>[0]>) {
  const sent: BrowserStreamInput[] = [];
  const done = vi.fn();
  render(
    <MobileBrowserPrompts
      tabId="t1"
      control={control()}
      snapshot={snapshot()}
      state={NONE}
      done={done}
      send={(input) => (sent.push(input), true)}
      {...props}
    />,
  );
  return { sent, done };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('MobileBrowserPrompts', () => {
  it('asks "<origin> says" for a confirm dialog and sends accept on OK', () => {
    const { sent } = renderPrompts({
      control: control({ type: 'confirm', message: 'Delete it?', defaultValue: '', origin: 'https://example.com' }),
    });
    expect(screen.getByRole('dialog', { name: 'example.com says' })).toBeInTheDocument();
    expect(screen.getByText('Delete it?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(sent).toEqual([{ type: 'dialog', accept: true }]);
  });

  it('shows a select popup as a sheet and sends the tapped index', () => {
    const { sent, done } = renderPrompts({
      state: {
        ...NONE,
        selectMenu: { id: 'menu-1', options: [{ label: 'One', disabled: false }, { label: 'Two', disabled: false }], selectedIndex: 0, x: 0, y: 0, width: 10, height: 10 },
      },
    });
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Two' }));
    expect(sent).toEqual([{ type: 'selectMenu', id: 'menu-1', index: 1 }]);
    expect(done).toHaveBeenCalledWith('selectMenu');
  });

  it('asks about an external-app link on this device', () => {
    renderPrompts({ state: { ...NONE, externalApp: { id: 'app-1', url: 'mailto:ada@example.com', scheme: 'mailto', origin: 'https://example.com' } } });
    expect(screen.getByRole('dialog', { name: 'Open this mailto link on this device?' })).toBeInTheDocument();
  });

  it('answers a permission request with Allow, remembered', async () => {
    const fetchMock = vi.fn(async () => Response.json({}));
    vi.stubGlobal('fetch', fetchMock);
    renderPrompts({
      snapshot: snapshot({
        permissionRequest: { requestId: 'req-1', origin: 'https://meet.example', permission: 'camera', requestedAt: '2026-12-07T10:00:00.000Z', platformNote: null },
      }),
    });
    expect(screen.getByRole('dialog', { name: 'meet.example wants to use the camera' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/browser/tabs/t1/permission');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ requestId: 'req-1', decision: 'allow', remember: true });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /wants to use the camera/ })).toBeNull());
  });

  it('shows the page context menu after a long press and opens a link from it', () => {
    const { sent, done } = renderPrompts({
      state: {
        ...NONE,
        contextMenu: { id: 'menu-1', x: 10, y: 10, linkUrl: 'https://example.com/next', imageUrl: null, selectionText: '', editable: false },
      },
    });
    expect(screen.getByRole('menu', { name: 'Page actions' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy link address' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open link' }));
    expect(sent).toEqual([{ type: 'navigate', url: 'https://example.com/next' }]);
    expect(done).toHaveBeenCalledWith('contextMenu');
  });
});
