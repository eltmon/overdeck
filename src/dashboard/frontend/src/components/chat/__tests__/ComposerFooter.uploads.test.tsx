/**
 * PAN-7160: Send while an attachment uploads. The prompt editor is the real
 * one, so the lock, the saved draft and a remounted editor are real too.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadDraft } from '../../../lib/composerDraft';
import { getComposerRestoreTarget, getConversationAttachments, resetComposerStore } from '../../../lib/composerStore';
import { FakeUploadXhr } from '../../../test-utils/fakeUploadXhr';
import { ComposerFooter } from '../ComposerFooter';
import { EditFromHereDialog } from '../EditFromHereDialog';
import { cancelUploadWait, UPLOAD_FAILED_TOAST } from '../uploadsBeforeSend';

const { toastError, voice } = vi.hoisted(() => ({
  toastError: vi.fn(),
  voice: { onSendDirect: null as null | ((text: string) => void) },
}));

vi.mock('../ModelPicker', () => ({
  ModelPicker: () => <div />,
  MODEL_EFFORT_SUPPORT: {},
  loadStoredHarness: () => 'claude-code',
  saveStoredHarness: vi.fn(),
  saveStoredModel: vi.fn(),
}));
vi.mock('../defaultConversationModel', () => ({ getDefaultConversationModel: () => 'claude-sonnet-4-6' }));
vi.mock('../EffortPicker', () => ({ EffortPicker: () => <div />, loadStoredEffort: () => 'medium' }));
vi.mock('../VoiceWidget', () => ({
  VoiceWidget: ({ onSendDirect }: { onSendDirect: (text: string) => void }) => {
    voice.onSendDirect = onSendDirect;
    return null;
  },
}));
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn(), warning: vi.fn() } }));
vi.mock('../../Settings/modelCatalog', () => ({
  modelSupportsImages: () => true,
  findModelDef: () => ({ name: 'Claude Sonnet 4.6' }),
}));

const conversationA = {
  id: 1,
  name: 'conv-a',
  tmuxSession: 'conv-conv-a',
  status: 'active' as const,
  cwd: '/tmp/project',
  issueId: null,
  createdAt: '2026-12-23T00:00:00Z',
  endedAt: null,
  lastAttachedAt: null,
  sessionAlive: true,
  title: 'A',
  model: 'claude-sonnet-4-6',
  effort: 'medium',
};
const conversationB = { ...conversationA, id: 2, name: 'conv-b', tmuxSession: 'conv-conv-b', title: 'B' };

const editorElement = () => document.querySelector<HTMLElement>('[data-composer-editor] [contenteditable]')!;
const editorText = () => editorElement().textContent;
const locked = () => editorElement().getAttribute('contenteditable') === 'false';

async function write(conversationName: string, text: string): Promise<void> {
  await act(async () => getComposerRestoreTarget(conversationName)!.setText(text));
}
async function pressEnter(): Promise<void> {
  await act(async () => { fireEvent.keyDown(editorElement(), { key: 'Enter' }); });
}
async function clickSend(): Promise<void> {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Send message/ })); });
}
async function attach(name = 'notes.md'): Promise<FakeUploadXhr> {
  await act(async () => {
    fireEvent.change(screen.getByTestId('composer-attach-input'), {
      target: { files: [new File(['# x'], name, { type: 'text/markdown' })] },
    });
  });
  return FakeUploadXhr.instances.at(-1)!;
}
const answer = (xhr: FakeUploadXhr, status: number, body: unknown) => act(async () => xhr.respond(status, JSON.stringify(body)));
const upload = (xhr: FakeUploadXhr) => answer(xhr, 200, { path: '/tmp/notes.md' });
const refuse = (xhr: FakeUploadXhr) => answer(xhr, 400, { error: 'File content does not match declared MIME type' });

/** `[url, message]` of every message POST. */
const posts = () => vi.mocked(fetch).mock.calls
  .filter(([url]) => String(url).endsWith('/message'))
  .map(([url, init]) => [String(url), (JSON.parse(String(init!.body)) as { message: string }).message]);

beforeEach(() => {
  resetComposerStore();
  toastError.mockClear();
  localStorage.clear();
  FakeUploadXhr.instances = [];
  vi.stubGlobal('XMLHttpRequest', FakeUploadXhr);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
});

afterEach(() => {
  cancelUploadWait('conv-a');
  cleanup();
  resetComposerStore();
  vi.unstubAllGlobals();
});

describe('Send while an attachment uploads', () => {
  it('waits, keeps the text, and sends one message when the upload is done', async () => {
    render(<ComposerFooter conversation={conversationA} />);
    const xhr = await attach();
    await write('conv-a', 'hello');
    await pressEnter();
    await pressEnter();

    expect(posts()).toEqual([]);
    expect(screen.getByRole('status')).toHaveTextContent('Waiting for 1 upload, then sending');
    expect(editorText()).toBe('hello');
    expect(locked()).toBe(true);

    await upload(xhr);
    await waitFor(() => expect(posts()).toEqual([['/api/conversations/conv-a/message', '@/tmp/notes.md\nhello']]));
    expect(editorText()).toBe('');
    expect(locked()).toBe(false);
    expect(loadDraft('conv-a')).toBe('');
    expect(getConversationAttachments('conv-a')).toEqual([]);
    expect(toastError).not.toHaveBeenCalled();
  });

  it('sends nothing when the upload fails, and "Send without it" sends the text alone', async () => {
    render(<ComposerFooter conversation={conversationA} />);
    const xhr = await attach();
    await write('conv-a', 'hello');
    await pressEnter();
    await refuse(xhr);

    expect(toastError).toHaveBeenCalledWith(UPLOAD_FAILED_TOAST);
    expect(posts()).toEqual([]);
    expect(editorText()).toBe('hello');
    expect(locked()).toBe(false);

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send without it' })); });
    await waitFor(() => expect(posts()).toEqual([['/api/conversations/conv-a/message', 'hello']]));
    expect(getConversationAttachments('conv-a')).toEqual([]);
  });

  it('Cancel keeps the text and the upload', async () => {
    render(<ComposerFooter conversation={conversationA} />);
    const xhr = await attach();
    await write('conv-a', 'hello');
    await pressEnter();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel sending' })); });

    expect(editorText()).toBe('hello');
    expect(locked()).toBe(false);
    expect(xhr.aborted).toBe(false);
    await upload(xhr);
    expect(screen.getByText('Uploaded')).toBeInTheDocument();
    expect(posts()).toEqual([]);
    expect(toastError).not.toHaveBeenCalled();
  });

  it('sends what is left when the last unfinished card is removed', async () => {
    render(<ComposerFooter conversation={conversationA} />);
    const xhr = await attach();
    await write('conv-a', 'hello');
    await pressEnter();
    await act(async () => { fireEvent.click(screen.getByTitle('Remove notes.md')); });
    expect(xhr.aborted).toBe(true);
    await waitFor(() => expect(posts()).toEqual([['/api/conversations/conv-a/message', 'hello']]));
  });

  it('sends an attachment without text once it has uploaded', async () => {
    render(<ComposerFooter conversation={conversationA} />);
    const xhr = await attach();
    await clickSend();
    expect(screen.getByRole('status')).toHaveTextContent('Waiting for 1 upload, then sending');
    await upload(xhr);
    await waitFor(() => expect(posts()).toEqual([['/api/conversations/conv-a/message', '@/tmp/notes.md']]));
  });
});

describe('leaving the conversation during the wait', () => {
  it('sends to the first conversation and leaves the second one alone', async () => {
    const onSend = vi.fn();
    const { rerender } = render(<ComposerFooter conversation={conversationA} onSend={onSend} />);
    const xhr = await attach();
    await write('conv-a', 'for A');
    await pressEnter();

    const onSendB = vi.fn();
    rerender(<ComposerFooter conversation={conversationB} onSend={onSendB} />);
    expect(loadDraft('conv-a')).toBe('for A');
    expect(locked()).toBe(false);
    await write('conv-b', 'for B');

    await upload(xhr);
    await waitFor(() => expect(posts()).toEqual([['/api/conversations/conv-a/message', '@/tmp/notes.md\nfor A']]));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSendB).not.toHaveBeenCalled();
    expect(editorText()).toBe('for B');
    expect(loadDraft('conv-a')).toBe('');

    rerender(<ComposerFooter conversation={conversationA} onSend={onSend} />);
    expect(editorText()).toBe('');
  });

  it('still sends after an unmount, and empties a composer mounted since', async () => {
    const { unmount } = render(<ComposerFooter conversation={conversationA} />);
    const xhr = await attach();
    await write('conv-a', 'hello');
    await pressEnter();
    unmount();

    render(<ComposerFooter conversation={conversationA} />);
    expect(editorText()).toBe('hello');
    expect(locked()).toBe(true);
    await upload(xhr);
    await waitFor(() => expect(posts()).toEqual([['/api/conversations/conv-a/message', '@/tmp/notes.md\nhello']]));
    await waitFor(() => expect(editorText()).toBe(''));
    expect(locked()).toBe(false);
  });
});

describe('text that reaches the box during the wait', () => {
  it.each([['the same composer', false], ['a composer mounted since', true]])(
    'Edit from here ends the wait and keeps the restored prompt in %s', async (_label, remount) => {
      vi.mocked(fetch).mockImplementation(async (input) => (String(input).includes('/rewind/options')
        ? Response.json({
            conversation: { ok: true }, files: { available: true, headMoved: false },
            restore: { prompt: 'rewound prompt', attachments: [] }, lastRowId: 'r1',
          })
        : Response.json({ filesRestored: false })));
      const { unmount } = render(<ComposerFooter conversation={conversationA} />);
      const xhr = await attach();
      await write('conv-a', 'hello');
      await pressEnter();
      if (remount) {
        unmount();
        render(<ComposerFooter conversation={conversationA} />);
      }
      await act(async () => { render(<EditFromHereDialog conversationName="conv-a" messageId="u1" onClose={vi.fn()} />); });
      await act(async () => { fireEvent.click(screen.getByTestId('edit-from-here-keep')); });
      expect(locked()).toBe(false);

      await upload(xhr);
      expect(posts()).toEqual([]);
      expect(editorText()).toContain('hello');
      expect(editorText()).toContain('rewound prompt');
      expect(getConversationAttachments('conv-a')).toHaveLength(1);
    });

  it('is sent, not lost, when it was added to a composer mounted since', async () => {
    const { unmount } = render(<ComposerFooter conversation={conversationA} />);
    const xhr = await attach();
    await write('conv-a', 'hello');
    await pressEnter();
    unmount();
    render(<ComposerFooter conversation={conversationA} />);
    await write('conv-a', 'hello\nadded');
    await upload(xhr);
    await waitFor(() => expect(posts()).toEqual([['/api/conversations/conv-a/message', '@/tmp/notes.md\nhello\nadded']]));
    await waitFor(() => expect(editorText()).toBe(''));
  });
});

describe('what does not wait', () => {
  it('sends a /pan command at once while an upload runs, and with a failed card', async () => {
    render(<ComposerFooter conversation={conversationA} />);
    const xhr = await attach();
    await write('conv-a', '/pan status');
    await clickSend();
    await waitFor(() => expect(posts()).toEqual([['/api/conversations/conv-a/message', '/pan status']]));
    expect(getConversationAttachments('conv-a')).toHaveLength(1);

    await refuse(xhr);
    await write('conv-a', '/pan status');
    await clickSend();
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(getConversationAttachments('conv-a')).toHaveLength(1);
    expect(toastError).not.toHaveBeenCalled();
  });
});

describe('voice text', () => {
  async function openVoice(): Promise<void> {
    await act(async () => {
      fireEvent.keyDown(window, { key: 'm', ctrlKey: true, shiftKey: true });
    });
    expect(voice.onSendDirect).not.toBeNull();
  }

  it('ends up in the editor when the upload it waited for fails', async () => {
    render(<ComposerFooter conversation={conversationA} />);
    await openVoice();
    const xhr = await attach();
    await act(async () => voice.onSendDirect!('spoken words'));
    expect(screen.getByRole('status')).toHaveTextContent('Waiting for 1 upload');
    await refuse(xhr);
    expect(posts()).toEqual([]);
    expect(editorText()).toBe('spoken words');
  });

  it('is sent with the text that was in the box', async () => {
    render(<ComposerFooter conversation={conversationA} />);
    await openVoice();
    const xhr = await attach();
    await write('conv-a', 'typed');
    await act(async () => voice.onSendDirect!('spoken'));
    expect(editorText()).toBe('typedspoken'); // two paragraphs
    await upload(xhr);
    await waitFor(() => expect(posts()).toEqual([['/api/conversations/conv-a/message', '@/tmp/notes.md\ntyped\nspoken']]));
  });

  it('joins the message that already waits', async () => {
    render(<ComposerFooter conversation={conversationA} />);
    await openVoice();
    const xhr = await attach();
    await write('conv-a', 'typed');
    await pressEnter();
    await act(async () => voice.onSendDirect!('spoken'));
    await upload(xhr);
    await waitFor(() => expect(posts()).toEqual([['/api/conversations/conv-a/message', '@/tmp/notes.md\ntyped\nspoken']]));
    expect(editorText()).toBe('');
  });
});
