import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FORWARDS_UNAVAILABLE, ForwardedPortsList } from '../ForwardedPortsList';

// PAN-6050 WI-19 (D-13, T3-39): Settings → Browser → Desktop app → Forwarded ports.

const FORWARDS = [
  { id: 'env-desk:5173', environmentId: 'env-desk', remotePort: 5173, localPort: 5173 },
  { id: 'env-desk:3000', environmentId: 'env-desk', remotePort: 3000, localPort: 49152 },
];

function remoteDesktop() {
  let changed: (list: typeof FORWARDS) => void = () => undefined;
  const tunnel = {
    available: true,
    open: vi.fn(),
    listForwards: vi.fn(async () => FORWARDS),
    forward: vi.fn(async (port: number) => (port === 8080 ? { ok: false as const, message: "This machine shares your computer's localhost; open the page directly." } : { ok: true as const, forward: FORWARDS[0]! })),
    stopForward: vi.fn(),
    onForwardsChanged: vi.fn((listener: (list: typeof FORWARDS) => void) => {
      changed = listener;
      return () => undefined;
    }),
  };
  vi.stubGlobal('overdeckBridge', { isDesktopApp: () => true, previewTunnel: tunnel });
  return { tunnel, change: (list: typeof FORWARDS) => changed(list) };
}

afterEach(() => vi.unstubAllGlobals());

describe('ForwardedPortsList', () => {
  it('lists both forwards and Stop calls the bridge with that forward id (ac4)', async () => {
    const { tunnel, change } = remoteDesktop();
    render(<ForwardedPortsList />);
    expect(await screen.findByText(':5173 → localhost:5173')).toBeTruthy();
    expect(screen.getByText(':3000 → localhost:49152')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Stop' })[1]!);
    expect(tunnel.stopForward).toHaveBeenCalledWith('env-desk:3000');
    act(() => change([FORWARDS[0]!]));
    expect(screen.queryByText(':3000 → localhost:49152')).toBeNull();
  });

  it("forwards a typed port and shows the desktop's refusal", async () => {
    const { tunnel } = remoteDesktop();
    render(<ForwardedPortsList />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Remote port to forward' }), { target: { value: '8080' } });
    fireEvent.click(screen.getByRole('button', { name: 'Forward a port' }));
    await waitFor(() => expect(tunnel.forward).toHaveBeenCalledWith(8080));
    expect(await screen.findByText("This machine shares your computer's localhost; open the page directly.")).toBeTruthy();
  });

  it('says where forwarding works outside a remote desktop dashboard', () => {
    render(<ForwardedPortsList />);
    expect(screen.getByText(FORWARDS_UNAVAILABLE)).toBeTruthy();
  });
});
