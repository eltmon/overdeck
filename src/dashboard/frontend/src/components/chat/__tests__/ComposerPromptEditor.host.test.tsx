/** PAN-7493: the prompt editor inside a host that has its own form, label and suggestion list. */
import type { ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { $createParagraphNode, $createTextNode, $getRoot, type LexicalEditor } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComposerPromptEditor } from '../ComposerPromptEditor';

vi.mock('../useFileMentionItems', () => ({
  useFileMentionItems: () => ({
    items: [{ id: 'file-src/App.tsx', label: 'App.tsx', description: 'src', insert: '@src/App.tsx ', category: 'Files' }],
  }),
}));
vi.mock('../skillSlashCommands', async (importOriginal) => ({
  ...await importOriginal<typeof import('../skillSlashCommands')>(),
  useSkillSlashCommands: () => [],
  useSkillMentionCommands: () => [
    { id: 'skill-docx', label: '/docx', description: 'Write docx', insert: '/docx ', category: 'Skills' },
  ],
}));

const editorRef: { current: LexicalEditor | null } = { current: null };

function editor(props: Partial<ComponentProps<typeof ComposerPromptEditor>> = {}) {
  return (
    <ComposerPromptEditor
      conversationName="host"
      fileRootId="project:demo"
      skillContext={{ projectKey: 'demo' }}
      onCommandKeyDown={() => {}}
      editorRef={editorRef}
      contentEditableTestId="editor"
      {...props}
    />
  );
}

const text = () => editorRef.current!.getEditorState().read(() => $getRoot().getTextContent());

async function write(value: string): Promise<void> {
  await act(async () => editorRef.current!.update(() => {
    const paragraph = $createParagraphNode().append($createTextNode(value));
    $getRoot().clear().append(paragraph);
    paragraph.selectEnd();
  }, { discrete: true }));
}

async function openMenu(char: string): Promise<HTMLElement> {
  if (char === '/') fireEvent.keyDown(screen.getByTestId('editor'), { key: '/' });
  await write(char);
  return screen.getByRole('listbox');
}

beforeEach(() => localStorage.clear());
afterEach(cleanup);

describe('ComposerPromptEditor inside a host', () => {
  it.each(['@', '$', '/'])('opens the %s menu in the body, and a row click inserts without submitting the form', async (char) => {
    const onSubmit = vi.fn((event: Event) => event.preventDefault());
    const { container } = render(<form>{editor()}</form>);
    container.querySelector('form')!.addEventListener('submit', onSubmit);

    const menu = await openMenu(char);
    expect(menu.parentElement).toBe(document.body);
    await act(async () => { fireEvent.click(screen.getAllByRole('option')[0]!); });

    expect(text().length).toBeGreaterThan(1);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('gives the editable element the ARIA attributes of the host', () => {
    render(editor({ aria: { label: 'Message', labelledBy: 'title', autoComplete: 'list', controls: 'rows', activeDescendant: 'row-2' } }));
    const editable = screen.getByTestId('editor');
    expect(editable).toHaveAttribute('aria-label', 'Message');
    expect(editable).toHaveAttribute('aria-labelledby', 'title');
    expect(editable).toHaveAttribute('aria-autocomplete', 'list');
    expect(editable).toHaveAttribute('aria-controls', 'rows');
    expect(editable).toHaveAttribute('aria-activedescendant', 'row-2');
  });

  it('adds no ARIA attribute without the prop', () => {
    render(editor());
    const aria = screen.getByTestId('editor').getAttributeNames().filter((name) => name.startsWith('aria-'));
    expect(aria).toEqual(['aria-placeholder']);
  });

  it.each(['@', '$', '/'])('reports the %s menu as open, and as closed on Escape', async (char) => {
    const onMenuOpenChange = vi.fn();
    render(editor({ onMenuOpenChange }));
    expect(onMenuOpenChange).not.toHaveBeenCalledWith(true);
    await openMenu(char);
    expect(onMenuOpenChange).toHaveBeenLastCalledWith(true);
    fireEvent.keyDown(screen.getByTestId('editor'), { key: 'Escape' });
    expect(onMenuOpenChange).toHaveBeenLastCalledWith(false);
  });

  it('marks the placeholder for the host', () => {
    render(editor({ placeholder: 'Say it' }));
    expect(document.querySelector('[data-composer-placeholder]')).toHaveTextContent('Say it');
  });
});
