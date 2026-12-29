// PAN-7869: labels and messages name the program, and a label never opens another one.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WS_METHODS } from '@overdeck/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => ({ editors: vi.fn(), open: vi.fn() }));
const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: toastMock }));
vi.mock('./wsTransport', () => ({
  getTransport: () => ({
    request: async (connect: (client: Record<string, unknown>) => unknown) =>
      connect({ [WS_METHODS.getAvailableEditors]: rpc.editors, [WS_METHODS.shellOpenInEditor]: rpc.open }),
  }),
}));

import { setPreferredEditor } from '../editorPreferences';
import { availableEditors, openInEditor, openInPreferredEditor, preferredEditorOf, usePreferredEditor } from './openInEditor';

beforeEach(() => {
  localStorage.clear();
  for (const mock of [rpc.editors, rpc.open, toastMock.success, toastMock.error]) mock.mockReset();
  rpc.editors.mockResolvedValue({ editors: ['cursor', 'vscode', 'file-manager'] });
  rpc.open.mockResolvedValue(undefined);
});

describe('preferredEditorOf', () => {
  it('takes the stored editor when it is installed, else the first installed one', () => {
    expect(preferredEditorOf(['cursor', 'vscode'])?.label).toBe('Cursor');
    setPreferredEditor('vscode');
    expect(preferredEditorOf(['cursor', 'vscode'])?.label).toBe('VS Code');
    expect(preferredEditorOf(['zed'])?.label).toBe('Zed');
  });

  it('is null without an editor, also when a file manager is there', () => {
    setPreferredEditor('file-manager');
    expect(preferredEditorOf(['file-manager'])).toBeNull();
    expect(preferredEditorOf([])).toBeNull();
  });
});

describe('usePreferredEditor', () => {
  function Item() {
    const editor = usePreferredEditor();
    return editor && <button onClick={() => openInEditor('/a.md', editor.id)}>Open in {editor.label}</button>;
  }

  it('asks again after a failure, then keeps the list; the program in the label opens the file', async () => {
    rpc.editors.mockRejectedValueOnce(new Error('offline'));
    expect(await availableEditors()).toEqual([]);

    render(<Item />);
    const button = await screen.findByRole('button', { name: 'Open in Cursor' });
    act(() => setPreferredEditor('vscode'));
    fireEvent.click(button);
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('Opened in Cursor'));
    expect(rpc.open).toHaveBeenCalledWith({ cwd: '/a.md', editor: 'cursor' });

    await availableEditors();
    expect(rpc.editors).toHaveBeenCalledTimes(2);
  });
});

describe('openInPreferredEditor', () => {
  it('names the program that failed, and says when there is none', async () => {
    rpc.open.mockRejectedValueOnce(new Error('boom'));
    openInPreferredEditor('/a.ts');
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith("Couldn't open the file in Cursor: boom"));

    rpc.editors.mockResolvedValueOnce({ editors: [] });
    openInPreferredEditor('/a.ts');
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith("Couldn't open the file: No external editor is installed."));
  });
});
