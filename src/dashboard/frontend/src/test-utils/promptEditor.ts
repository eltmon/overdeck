/** Drive a mounted ComposerPromptEditor the way `fireEvent.change` drives a textarea. */
import { act } from '@testing-library/react';
import { $createParagraphNode, $createTextNode, $getRoot, type LexicalEditor } from 'lexical';

/** Replaces the text of the prompt editor whose editable element is `element`; the caret goes to its end. */
export function writeInEditor(element: HTMLElement, text: string): void {
  const editor = (element as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor;
  if (!editor) throw new Error('not a mounted prompt editor');
  act(() => editor.update(() => {
    const paragraph = $createParagraphNode();
    if (text) paragraph.append($createTextNode(text));
    $getRoot().clear().append(paragraph);
    paragraph.selectEnd();
  }, { discrete: true }));
}
