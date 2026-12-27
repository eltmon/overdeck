/** PAN-4650 WI-13: linked rows show their machine, offline state and a short menu; hidden machines come back from the footer. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConversationRow } from '../ConversationRow';
import { threadRowOf } from './threadRowFixture';
import type { Conversation } from '../ConversationList';
import { HiddenMachinesFooter } from '../LinkedConversationRow';
import css from '../styles/conversation-thread.module.css';
import { useConversationMutations, type ConversationMutations } from '../useConversationMutations';

const setMachineHidden = vi.fn(async () => ({ status: 200, body: {} }));
const loadMachines = vi.fn(async () => ({
  self: {}, inbound: [], links: [{ id: 'link-desk', label: 'desk', hidden: true, state: 'online' }, { id: 'link-mini', label: 'mini', hidden: false, state: 'online' }],
}));

vi.mock('../../Settings/anywhere/machinesApi', () => ({
  MACHINES_QUERY_KEY: ['anywhere-machines'],
  loadMachines: () => loadMachines(),
  setMachineHidden: (id: string, hidden: boolean) => setMachineHidden(id, hidden),
}));
vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const { confirm } = vi.hoisted(() => ({ confirm: vi.fn(async (_options: { title: string; message: string }) => true) }));
vi.mock('../../DialogProvider', () => ({ useConfirm: () => confirm }));

const linked: Conversation = {
  id: -4,
  name: '@env-desk/conv-x',
  tmuxSession: 'conv-x',
  status: 'active',
  cwd: '/w',
  issueId: null,
  createdAt: '2026-11-01T10:00:00.000Z',
  endedAt: null,
  lastAttachedAt: null,
  sessionAlive: true,
  title: 'Desk conversation',
  model: 'claude-opus-5-5',
  origin: 'linked',
  environmentId: 'env-desk',
  remoteName: 'conv-x',
  machineLabel: 'desk',
  machineState: 'online',
  machineLastSeenAt: null,
  savedCopyName: null,
  releasedTo: null,
};

const mutations = new Proxy({}, { get: (_target, key) => (String(key).startsWith('is') ? () => false : key === 'forkTarget' ? null : vi.fn()) }) as ConversationMutations;

function renderWithClient(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

function renderRow(overrides: Partial<Conversation> = {}) {
  return renderWithClient(<ConversationRow row={threadRowOf({ ...linked, ...overrides })} isSelected={false} onSelect={vi.fn()} mutations={mutations} />);
}

describe('linked conversation rows (PAN-4650 WI-13)', () => {
  it('ac1: an online row shows its machine chip and activity, and no offline note', () => {
    renderRow();
    expect(screen.getByTestId('linked-machine-chip').textContent).toBe('desk');
    expect(screen.getByTestId('linked-machine-chip')).toHaveClass(css.chip!, css.chipOnline!);
    expect(document.querySelector('[data-note="offline"]')).toBeNull();
  });

  // PAN-7110: a linked row's meta line is its machine chip and activity; the offline state is a note.
  it('ac1: an offline row without a saved copy says so in a note, and keeps its known model', () => {
    renderRow({ machineState: 'offline', model: 'claude-opus-5-5' });
    expect(document.querySelector('[data-note="offline"]')!.textContent).toBe('Offline, no saved copy');
    expect(screen.getByTestId('conversation-provider-tag')).toHaveTextContent('Opus 5.5');
    expect(screen.getByTestId('linked-machine-chip')).toHaveClass(css.chip!);
    expect(screen.getByTestId('linked-machine-chip')).not.toHaveClass(css.chipOnline!);
  });

  it('an offline row with a saved copy names when it was saved', () => {
    renderRow({ machineState: 'offline', savedCopyName: 'vault-1', savedCopyAt: '2026-11-01T14:02:00.000Z' });
    expect(document.querySelector('[data-note="offline"]')!.textContent).toMatch(/^Offline, saved \d{2}:\d{2}$/);
  });

  it('ac2 (PAN-4918 D-13): the menu offers Copy link, Archive and Hide this machine, and no Rename or Move', async () => {
    renderRow();
    fireEvent.click(screen.getByLabelText('More actions for Desk conversation'));
    const menu = screen.getByRole('menu', { name: 'Actions for Desk conversation' });
    expect(Array.from(menu.querySelectorAll('[role="menuitem"]')).map((item) => item.textContent)).toEqual(['Copy link', 'Archive', 'Hide this machine']);
    expect(screen.getByRole('menuitem', { name: 'Archive' })).toBeEnabled();
    expect(menu.textContent).not.toContain('Rename');
    expect(menu.textContent).not.toContain('Move');
    fireEvent.click(screen.getByText('Hide this machine'));
    await waitFor(() => expect(setMachineHidden).toHaveBeenCalledWith('env-desk', true));
  });

  it('PAN-6985: hides Link to ticket… on a linked row and shows it on a local row', async () => {
    renderRow();
    fireEvent.click(screen.getByLabelText('More actions for Desk conversation'));
    expect(screen.queryByTestId('conversation-menu-link-ticket')).toBeNull();

    renderRow({ origin: 'local', name: 'conv-x', environmentId: null, remoteName: null, machineLabel: null, machineState: null });
    fireEvent.click(screen.getAllByLabelText('More actions for Desk conversation')[1]);
    expect(screen.getAllByTestId('conversation-menu-link-ticket')[0]).toBeInTheDocument();
  });

  it('ac4: the footer lists each hidden machine with a Show action', async () => {
    renderWithClient(<HiddenMachinesFooter />);
    const footer = await screen.findByTestId('hidden-machines-footer');
    expect(footer.textContent).toBe('desk conversations hidden · Show');
    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    await waitFor(() => expect(setMachineHidden).toHaveBeenCalledWith('link-desk', false));
  });

  describe('Archive on the owner machine (PAN-4918 D-13)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      confirm.mockClear();
    });

    function RowWithRealMutations() {
      const real = useConversationMutations(null, vi.fn());
      return <ConversationRow row={threadRowOf({ ...linked, machineLabel: 'Edwards-MacBook-Air.local' })} isSelected={false} onSelect={vi.fn()} mutations={real} />;
    }

    it('confirming Archive names the machine and posts to the linked name', async () => {
      const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true }) }));
      vi.stubGlobal('fetch', fetchMock);
      renderWithClient(<RowWithRealMutations />);
      fireEvent.click(screen.getByLabelText('More actions for Desk conversation'));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/conversations/%40env-desk%2Fconv-x/archive', { method: 'POST' }));
      expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Archive conversation on Edwards-MacBook-Air',
        message: 'Archive "Desk conversation" on Edwards-MacBook-Air? This ends the session on Edwards-MacBook-Air and moves it to that machine\'s archive.',
        variant: 'destructive',
      }));
    });

    it('an offline row offers Archive disabled, with the reason in its title', () => {
      renderRow({ machineState: 'offline', machineLabel: 'Edwards-MacBook-Air.local' });
      fireEvent.click(screen.getByLabelText('More actions for Desk conversation'));
      const archive = screen.getByRole('menuitem', { name: 'Archive' });
      expect(archive).toBeDisabled();
      expect(archive).toHaveAttribute('title', 'Edwards-MacBook-Air is offline');
    });
  });
});
