// PAN-7869: a file over the page, for a conversation with no pane beside it.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PanRpcError, WS_METHODS } from '@overdeck/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn(), editors: vi.fn(), open: vi.fn() }));
const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: toastMock }));
vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: async () => ({}),
  getTransport: () => ({
    request: async (connect: (client: Record<string, unknown>) => unknown) =>
      connect({
        [WS_METHODS.readFileAtPath]: rpc.read,
        [WS_METHODS.writeFileAtPath]: rpc.write,
        [WS_METHODS.getAvailableEditors]: rpc.editors,
        [WS_METHODS.shellOpenInEditor]: rpc.open,
      }),
  }),
}));
vi.mock('../CommandDeck/ZoneCOverviewTabs/MarkdownTab', () => ({ MarkdownTab: ({ body }: { body: string }) => <div>{body}</div> }));
vi.mock('../explorer/rootForConversation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../explorer/rootForConversation')>()),
  useRootContext: () => ({ projects: [], workspaces: [] }),
}));

import { useFileOverlayStore } from '../../lib/fileOverlayStore';
import { MarkdownFileLink } from '../chat/MarkdownFileLink';
import { DialogProvider } from '../DialogProvider';
import { FileOverlayHost } from './FileOverlayHost';

// Load the lazy chunk up front, so the first test does not wait for it on a busy machine.
await import('./FileOverlay');

const PATH = '/repo/docs/plan.md';
const link = (path: string) => ({ filePath: path, targetPath: `${path}:3`, displayPath: path.slice(1), basename: path.split('/').at(-1)! });

function renderPage() {
  return render(
    <DialogProvider>
      <MarkdownFileLink {...link(PATH)} />
      <textarea aria-label="Composer" defaultValue="half a prompt" />
      <FileOverlayHost />
    </DialogProvider>,
  );
}
const chip = () => screen.getByRole('link', { name: 'repo/docs/plan.md', hidden: true });
const dialog = (name = 'plan.md') => screen.queryByRole('dialog', { name });
const textarea = () => screen.findByTestId('editor-pane-textarea');

async function openFromChip() {
  chip().focus();
  fireEvent.click(chip());
  return textarea();
}
async function type(value: string) {
  fireEvent.change(await textarea(), { target: { value } });
}

beforeEach(() => {
  localStorage.clear();
  useFileOverlayStore.setState({ target: null });
  for (const mock of [...Object.values(rpc), toastMock.success, toastMock.error]) mock.mockReset();
  rpc.read.mockImplementation(async ({ path }: { path: string }) => ({ text: `text of ${path}`, mtimeMs: 100, writable: true }));
  rpc.write.mockResolvedValue({ mtimeMs: 200 });
  rpc.editors.mockResolvedValue({ editors: ['cursor'] });
  rpc.open.mockResolvedValue(undefined);
});

describe('FileOverlay', () => {
  it('opens a file link over the page by its real path, saves, and gives focus back to the link', async () => {
    renderPage();
    expect(await openFromChip()).toHaveValue(`text of ${PATH}`);
    expect(dialog()).toBeInTheDocument();
    expect(rpc.read).toHaveBeenCalledWith({ path: PATH });

    await type('new text');
    fireEvent.click(screen.getByTestId('editor-pane-save'));
    await waitFor(() => expect(rpc.write).toHaveBeenCalledWith({ path: PATH, content: 'new text', expectedMtimeMs: 100 }));
    await waitFor(() => expect(screen.queryByTestId('editor-pane-dirty')).toBeNull());
    expect(toastMock.success).toHaveBeenCalledExactlyOnceWith('Saved');

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(chip()).toHaveFocus();
    expect(screen.getByLabelText('Composer')).toHaveValue('half a prompt');
    expect(rpc.open).not.toHaveBeenCalled();
  });

  it('asks before it closes over unsaved text, also when the window closes', async () => {
    renderPage();
    await openFromChip();
    const unload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    expect(unload()).toBe(true);
    await type('mine');
    expect(unload()).toBe(false);

    fireEvent.keyDown(await textarea(), { key: 'Escape' });
    expect(await screen.findByRole('alertdialog', { name: 'Discard your changes?' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(await textarea()).toHaveValue('mine');

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(rpc.write).not.toHaveBeenCalled();
    expect(unload()).toBe(true);
  });

  it('refuses another file over unsaved text, and opens it with its own text otherwise', async () => {
    renderPage();
    await openFromChip();
    await type('mine');
    const other = { path: '/repo/other.md', label: 'other.md' };
    act(() => useFileOverlayStore.getState().open(other));
    expect(toastMock.error).toHaveBeenCalledWith('Save or discard your changes to plan.md first.');
    expect(await textarea()).toHaveValue('mine');
    act(() => useFileOverlayStore.getState().open({ path: PATH, label: 'plan.md' }));
    expect(await textarea()).toHaveValue('mine');

    await type(`text of ${PATH}`);
    act(() => useFileOverlayStore.getState().open(other));
    await waitFor(() => expect(screen.getByTestId('editor-pane-textarea')).toHaveValue('text of /repo/other.md'));
    expect(dialog('other.md')).toBeInTheDocument();
    // The dialog stayed, so closing the second file still returns to the link of the first.
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(chip()).toHaveFocus());
  });

  it('says why the server refused the file and starts a program only from its button', async () => {
    rpc.read.mockRejectedValue(new PanRpcError({ message: 'Path is outside your home directory', code: 'PATH_NOT_ALLOWED' }));
    renderPage();
    fireEvent.click(chip());

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Path is outside your home directory');
    expect(alert).toHaveTextContent(PATH);
    const button = await screen.findByRole('button', { name: 'Open in Cursor' });
    expect(rpc.open).not.toHaveBeenCalled();
    fireEvent.click(button);
    await waitFor(() => expect(rpc.open).toHaveBeenCalledWith({ cwd: PATH, editor: 'cursor' }));
  });

  it('offers no program for a file that is gone, and says when the path cannot be copied', async () => {
    rpc.read.mockRejectedValue(new PanRpcError({ message: 'File not found', code: 'FILE_NOT_FOUND' }));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    renderPage();
    fireEvent.click(chip());

    expect(await screen.findByRole('alert')).toHaveTextContent('File not found');
    await act(async () => {});
    expect(screen.queryByRole('button', { name: /^Open in/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Copy path' }));
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(expect.stringContaining('Select the path')));
  });

  it('shows a given problem without reading the file', async () => {
    renderPage();
    act(() => useFileOverlayStore.getState().open({ path: '/tmp/a.png', label: 'a.png', problem: { message: 'No picture.' } }));
    expect(await screen.findByRole('alert')).toHaveTextContent('No picture.');
    expect(rpc.read).not.toHaveBeenCalled();
  });
});
