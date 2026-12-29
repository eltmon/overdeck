// PAN-7869: a file over the page, for a conversation with no pane beside it.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PanRpcError, WS_METHODS } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

const outsideFiles = vi.hoisted(() => ({ fetchOutsideFile: vi.fn(), allowFileOnce: vi.fn(), allowFolder: vi.fn() }));
vi.mock('../explorer/outside/outsideFiles', () => outsideFiles);

import { useFileOverlayStore } from '../../lib/fileOverlayStore';
import { MarkdownFileLink } from '../chat/MarkdownFileLink';
import { DialogProvider } from '../DialogProvider';
import { installPathForwarder } from '../Stage/paneWindows/pathForwarder';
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
  useFileOverlayStore.setState({ target: null, historyToken: null });
  window.history.replaceState(null, '', '/popout/conversation/1');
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

  it('gives focus back to the link when the file was opened from its menu', async () => {
    renderPage();
    chip().focus();
    fireEvent.contextMenu(chip());
    const item = await screen.findByRole('menuitem', { name: 'Open in internal editor' });
    // A browser focuses the button that is pressed, and drops the focus when the menu goes away.
    item.focus();
    fireEvent.click(item);
    await textarea();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(chip()).toHaveFocus();
  });

  it('sends the dashboard nothing when a file link is clicked in a pane window', async () => {
    const forward = vi.fn();
    const uninstall = installPathForwarder(forward);
    try {
      renderPage();
      expect(await openFromChip()).toHaveValue(`text of ${PATH}`);
      expect(forward).not.toHaveBeenCalled();
    } finally {
      uninstall();
    }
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
    rpc.read.mockRejectedValue(new PanRpcError({ message: 'Path is a directory', code: 'NOT_A_FILE' }));
    renderPage();
    fireEvent.click(chip());

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Path is a directory');
    expect(alert).toHaveTextContent(PATH);
    const button = await screen.findByRole('button', { name: 'Open in Cursor' });
    expect(rpc.open).not.toHaveBeenCalled();
    fireEvent.click(button);
    await waitFor(() => expect(rpc.open).toHaveBeenCalledWith({ cwd: PATH, editor: 'cursor' }));
  });

  it('asks for a file outside of the projects, and shows it read only after the yes (PAN-7858)', async () => {
    rpc.read.mockRejectedValueOnce(new PanRpcError({ message: 'outside', code: 'PATH_NOT_ALLOWED' }));
    rpc.read.mockResolvedValue({ text: 'outside body', mtimeMs: 100, writable: false });
    const state = { state: 'ask', place: 'outside', path: PATH, rootId: 'outside:%2Frepo%2Fdocs', name: 'plan.md', identity: '1:2:3', mayAllow: true };
    outsideFiles.fetchOutsideFile.mockResolvedValue(state);
    outsideFiles.allowFileOnce.mockResolvedValue({ changed: false, state: { ...state, state: 'allowed' } });
    renderPage();
    fireEvent.click(chip());

    fireEvent.click(await screen.findByRole('button', { name: 'Open anyway' }));
    expect(await textarea()).toHaveValue('outside body');
    expect(screen.getByTestId('editor-pane-readonly-note')).toBeInTheDocument();
    expect(rpc.open).not.toHaveBeenCalled();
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

  it('adds no history entry outside the phone', async () => {
    const before = window.history.length;
    renderPage();
    await openFromChip();
    expect(window.history.length).toBe(before);
  });
});

describe('Back on the phone', () => {
  const token = () => (window.history.state as { fileOverlay?: number } | null)?.fileOverlay;
  // happy-dom changes neither the entry nor the state on back(), so the test plays the browser.
  let entries: unknown[];
  function pressBack() {
    entries.pop();
    window.history.replaceState(entries.at(-1), '', '/m?conversation=1');
    act(() => { window.dispatchEvent(new PopStateEvent('popstate')); });
  }

  beforeEach(() => {
    window.history.replaceState({ page: 'conversation' }, '', '/m?conversation=1');
    entries = [window.history.state];
    const push = window.history.pushState.bind(window.history);
    vi.spyOn(window.history, 'pushState').mockImplementation((state, unused, url) => { entries.push(state); push(state, unused, url); });
    vi.spyOn(window.history, 'back').mockImplementation(pressBack);
  });
  afterEach(() => vi.restoreAllMocks());

  it('closes the file and stays in the conversation', async () => {
    renderPage();
    await openFromChip();
    expect(token()).toBe(useFileOverlayStore.getState().historyToken);
    expect(entries).toHaveLength(2);

    pressBack();
    await waitFor(() => expect(dialog()).toBeNull());
    expect(window.location.search).toBe('?conversation=1');
    expect(entries).toEqual([{ page: 'conversation' }]);
  });

  it('asks first with unsaved text: Cancel keeps the file and its entry, Discard closes it', async () => {
    renderPage();
    await openFromChip();
    await type('mine');

    pressBack();
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(await textarea()).toHaveValue('mine');
    expect(entries).toHaveLength(2);

    pressBack();
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(entries).toEqual([{ page: 'conversation' }]);
  });

  it('takes its entry away when the file is closed with the button', async () => {
    renderPage();
    await openFromChip();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(entries).toEqual([{ page: 'conversation' }]);
  });

  it('shows a file it cannot open with the path and a copy button, and no program', async () => {
    renderPage();
    act(() => useFileOverlayStore.getState().open({ path: '/repo/a.ts', label: 'a.ts', problem: { message: 'No.' } }));
    expect(await screen.findByRole('alert')).toHaveTextContent('/repo/a.ts');
    await act(async () => {});
    expect(screen.queryByRole('button', { name: /^Open in/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Copy path' })).toBeInTheDocument();
    expect(rpc.editors).not.toHaveBeenCalled();
  });
});
