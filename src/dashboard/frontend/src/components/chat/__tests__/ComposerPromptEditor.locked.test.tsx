/** PAN-7160: the lock on the real Lexical editor. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { $createParagraphNode, $createTextNode, $getRoot, type LexicalEditor } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComposerPromptEditor } from '../ComposerPromptEditor';

const editorRef: { current: LexicalEditor | null } = { current: null };

function composer(locked: boolean, conversationName = 'conv-a') {
  return (
    <ComposerPromptEditor
      conversationName={conversationName}
      slashCommandsEnabled={false}
      onCommandKeyDown={() => {}}
      editorRef={editorRef}
      contentEditableTestId="editor"
      locked={locked}
    />
  );
}

const text = () => editorRef.current!.getEditorState().read(() => $getRoot().getTextContent());

function write(value: string): void {
  act(() => editorRef.current!.update(() => {
    const paragraph = $createParagraphNode().append($createTextNode(value));
    $getRoot().clear().append(paragraph);
    paragraph.selectEnd();
  }, { discrete: true }));
}

/** User input. happy-dom types no characters itself, so paste one: it takes the same gate as keys. */
async function type(data: string): Promise<void> {
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', data);
  await act(async () => {
    screen.getByTestId('editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  });
}

beforeEach(() => localStorage.clear());
afterEach(cleanup);

describe('ComposerPromptEditor locked', () => {
  it('takes no typing while locked, keeps the text, and types again once unlocked', async () => {
    const { rerender } = render(composer(false));
    write('hello');
    await type('!');
    expect(text()).toBe('hello!');

    rerender(composer(true));
    expect(screen.getByTestId('editor')).toHaveAttribute('contenteditable', 'false');
    await type('?');
    expect(text()).toBe('hello!');

    write('written by code');
    expect(text()).toBe('written by code');

    rerender(composer(false));
    expect(screen.getByTestId('editor')).toHaveAttribute('contenteditable', 'true');
    await type('.');
    expect(text()).toBe('written by code.');
  });

  it('keeps its role, hint and tab stop while locked, and has no tab stop after the lock (PAN-7816)', () => {
    const { rerender } = render(composer(false));
    const editor = screen.getByTestId('editor');
    const hint = editor.getAttribute('aria-placeholder');
    expect(hint).toBeTruthy();

    rerender(composer(true));
    expect(editor).toHaveAttribute('role', 'textbox');
    expect(editor).toHaveAttribute('aria-readonly', 'true');
    expect(editor).toHaveAttribute('aria-placeholder', hint);
    expect(editor).toHaveAttribute('tabindex', '0');

    rerender(composer(false));
    expect(editor).not.toHaveAttribute('tabindex');
  });

  it("follows the new conversation's lock after a switch", () => {
    const { rerender } = render(composer(true, 'conv-a'));
    rerender(composer(false, 'conv-b'));
    expect(screen.getByTestId('editor')).toHaveAttribute('contenteditable', 'true');
    rerender(composer(true, 'conv-a'));
    expect(screen.getByTestId('editor')).toHaveAttribute('contenteditable', 'false');
  });

  it('keeps typed letters from the app shortcuts while locked, and lets chords through', () => {
    const appShortcut = vi.fn();
    window.addEventListener('keydown', appShortcut);
    const { rerender } = render(composer(false));
    screen.getByTestId('editor').focus();
    rerender(composer(true));
    expect(document.activeElement).toBe(screen.getByTestId('editor'));
    fireEvent.keyDown(screen.getByTestId('editor'), { key: 'g' });
    expect(appShortcut).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByTestId('editor'), { key: 'k', ctrlKey: true });
    expect(appShortcut).toHaveBeenCalledTimes(1);

    rerender(composer(false));
    expect(screen.getByTestId('editor')).not.toHaveAttribute('tabindex');
    fireEvent.keyDown(screen.getByTestId('editor'), { key: 'g' });
    expect(appShortcut).toHaveBeenCalledTimes(2);
    window.removeEventListener('keydown', appShortcut);
  });

  it('is editable again before it stops being focusable without that', () => {
    const { rerender } = render(composer(true));
    const editor = screen.getByTestId('editor');
    let editableWhenTabindexGoes: string | null = null;
    const removeAttribute = editor.removeAttribute.bind(editor);
    editor.removeAttribute = (name) => {
      if (name === 'tabindex') editableWhenTabindexGoes = editor.getAttribute('contenteditable');
      removeAttribute(name);
    };
    rerender(composer(false));
    expect(editableWhenTabindexGoes).toBe('true');
  });

  it('gives the focus back only when the editor held it', () => {
    const { rerender } = render(composer(false));
    const editor = screen.getByTestId('editor');
    editor.focus();
    expect(document.activeElement).toBe(editor);
    rerender(composer(true));
    editor.blur();
    let focusCalls = 0;
    const focus = editorRef.current!.focus.bind(editorRef.current);
    editorRef.current!.focus = (...args) => { focusCalls += 1; focus(...args); };
    rerender(composer(false));
    expect(focusCalls).toBe(1);

    editor.blur();
    rerender(composer(true));
    rerender(composer(false));
    expect(focusCalls).toBe(1);
  });
});
