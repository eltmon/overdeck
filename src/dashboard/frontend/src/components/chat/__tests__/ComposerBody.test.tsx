/** PAN-7493: the card that the conversation, the start page and the first-message boxes share. */
import { useRef, useState, type ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { $getRoot, type LexicalEditor } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getConversationAttachments, resetComposerStore, useComposerStore, type PendingAttachment } from '../../../lib/composerStore';
import { ComposerBody } from '../ComposerBody';
import { waitForUploads } from '../uploadsBeforeSend';
import { useComposerBody } from '../useComposerBody';

vi.mock('../VoiceWidget', () => ({
  VoiceWidget: ({ onInsert, onSendDirect }: { onInsert: (text: string) => void; onSendDirect: (text: string) => void }) => (
    <div data-testid="voice">
      <button type="button" onClick={() => onInsert(' spoken ')}>Insert</button>
      <button type="button" onClick={() => onSendDirect('direct')}>Direct</button>
    </div>
  ),
}));

const KEY = 'home-draft:body';
let editor: LexicalEditor | null = null;

const attachment = (over: Partial<PendingAttachment>): PendingAttachment => ({
  id: 'a1',
  file: new File(['x'], 'notes.txt', { type: 'text/plain' }),
  previewUrl: null,
  serverPath: '/draft/notes.txt',
  error: null,
  kind: 'file',
  conversationName: KEY,
  ...over,
});

function setAttachments(...attachments: PendingAttachment[]): void {
  act(() => {
    useComposerStore.getState().setSending(KEY, true); // makes the slice
    useComposerStore.setState(({ byConversation }) => ({
      byConversation: { ...byConversation, [KEY]: { ...byConversation[KEY]!, sending: false, attachments } },
    }));
  });
}

type BodyProps = Partial<ComponentProps<typeof ComposerBody>>;

function Host(props: BodyProps) {
  const editorRef = useRef<LexicalEditor | null>(null);
  const [text, setText] = useState('');
  const body = useComposerBody({ storeKey: KEY, model: 'claude-opus-5-6', pasteBlocked: false, dropBlocked: false, editorRef, setText });
  return (
    <>
      <p data-testid="text">{text}</p>
      <ComposerBody
        body={body}
        className="card"
        testId="card"
        editor={{
          conversationName: 'body-test',
          slashCommandsEnabled: false,
          onCommandKeyDown: () => {},
          editorRef,
          onChange: (next) => { editor = editorRef.current; setText(next); },
          contentEditableTestId: 'editor',
        }}
        toolbar={<button type="button" data-testid="toolbar" onClick={() => body.setVoiceOpen(true)}>Mic</button>}
        canSendWithout
        onSendWithout={() => {}}
        voice={{ onSendDirect: () => {} }}
        attachInputTestId="attach"
        {...props}
      />
    </>
  );
}

beforeEach(() => {
  localStorage.clear();
  resetComposerStore();
});
afterEach(cleanup);

/** The slot markers in document order. */
function order(): string[] {
  const markers: Array<[string, Element]> = [
    ['above', screen.getByText('Above')],
    ['strip', screen.getByText('notes.txt')],
    ['upload notice', screen.getByText("1 attachment didn't upload.")],
    ['notice', screen.getByText('Notice')],
    ['editor', screen.getByTestId('editor')],
    ['toolbar', screen.getByTestId('toolbar')],
    ['voice', screen.getByTestId('voice')],
    ['below', screen.getByText('Below')],
  ];
  return markers
    .sort(([, a], [, b]) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
    .map(([name]) => name);
}

describe('ComposerBody', () => {
  it('renders its slots in order inside the card', () => {
    // The editor's own markup must not decide the order: the host passes the slots in another one.
    render(<Host below={<p>Below</p>} notice={<p>Notice</p>} above={<p>Above</p>} />);
    setAttachments(attachment({ serverPath: null, error: 'too large' }));
    fireEvent.click(screen.getByTestId('toolbar'));
    expect(order()).toEqual(['above', 'strip', 'upload notice', 'notice', 'editor', 'toolbar', 'voice', 'below']);
    expect(screen.getByTestId('card')).toContainElement(screen.getByText('Below'));
  });

  it('removes the failed files before it sends without them', () => {
    const left: string[][] = [];
    render(<Host onSendWithout={() => left.push(getConversationAttachments(KEY).map((a) => a.id))} />);
    setAttachments(attachment({ id: 'ok' }), attachment({ id: 'bad', serverPath: null, error: 'too large' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send without it' }));
    expect(left).toEqual([['ok']]);
  });

  it('shows that a send waits, and cancels the wait', async () => {
    render(<Host />);
    setAttachments(attachment({ serverPath: null }));
    act(() => useComposerStore.getState().setWaitingForUploads(KEY, true));
    expect(screen.getByRole('status')).toHaveTextContent('Waiting for 1 upload, then sending');
    act(() => useComposerStore.getState().setWaitingForUploads(KEY, false));
    let outcome = '';
    act(() => { void waitForUploads(KEY).then((settled) => { outcome = settled; }); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel sending' })); });
    expect(outcome).toBe('cancelled');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('adds spoken text on a new line after the typed text', async () => {
    render(<Host />);
    fireEvent.click(screen.getByTestId('toolbar'));
    await act(async () => { fireEvent.click(screen.getByText('Insert')); });
    await act(async () => { fireEvent.click(screen.getByText('Insert')); });
    expect(editor!.getEditorState().read(() => $getRoot().getTextContent())).toBe('spoken\nspoken');
    expect(screen.getByTestId('text')).toHaveTextContent('spoken spoken');
  });

  it('adds no element around the editor without editorFrame, and exactly one div with it', () => {
    const { rerender } = render(<Host />);
    const outermost = () => screen.getByTestId('editor').closest('[data-composer-editor]')!.parentElement!.parentElement!;
    expect(outermost()).toBe(screen.getByTestId('card'));
    rerender(<Host editorFrame={{ className: 'frame' }} />);
    expect(outermost()).toHaveClass('frame');
    expect(outermost().parentElement).toBe(screen.getByTestId('card'));
  });
});
