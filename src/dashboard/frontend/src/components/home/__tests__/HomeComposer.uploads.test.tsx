/** PAN-7160: Send on Home while an attachment uploads, with the real prompt editor. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyDefaultConversationModel } from '../../chat/defaultConversationModel';
import { UPLOAD_FAILED_TOAST } from '../../chat/uploadsBeforeSend';
import { resetComposerStore } from '../../../lib/composerStore';
import { resetFirstMessages } from '../../../lib/firstMessage';
import { takePendingTerminal } from '../pendingTerminal';
import { FakeUploadXhr } from '../../../test-utils/fakeUploadXhr';
import { HomeComposer } from '../HomeComposer';
import { useHomeComposerSeed } from '../homeComposerSeed';

const { toastMock, voice } = vi.hoisted(() => ({
  toastMock: { error: vi.fn(), warning: vi.fn(), success: vi.fn() },
  voice: { onSendDirect: null as null | ((text: string) => void) },
}));
vi.mock('sonner', () => ({ toast: toastMock }));
vi.mock('../../chat/VoiceWidget', () => ({
  VoiceWidget: ({ onSendDirect }: { onSendDirect: (text: string) => void }) => {
    voice.onSendDirect = onSendDirect;
    return null;
  },
}));

const PATH = '/h/.overdeck/conversation-attachments/draft-x/a1.png';
const assignMock = vi.fn();
const editor = () => screen.getByTestId('home-composer-input');
const locked = () => editor().getAttribute('contenteditable') === 'false';

const creates = () => vi.mocked(fetch).mock.calls
  .filter(([url, init]) => String(url) === '/api/conversations' && init?.method === 'POST')
  .map(([, init]) => JSON.parse(String(init!.body)) as Record<string, unknown>);

async function renderHome() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><HomeComposer mode="advanced" /></QueryClientProvider>);
  await waitFor(() => expect(client.isFetching()).toBe(0));
  return view;
}
async function write(text: string): Promise<void> {
  await act(async () => useHomeComposerSeed.getState().request(text));
}
async function press(init: KeyboardEventInit = {}): Promise<void> {
  await act(async () => { fireEvent.keyDown(editor(), { key: 'Enter', ...init }); });
}
async function attach(): Promise<FakeUploadXhr> {
  await act(async () => {
    fireEvent.change(screen.getByTestId('home-composer-attach-input'), {
      target: { files: [new File(['x'], 'shot.png', { type: 'image/png' })] },
    });
  });
  return FakeUploadXhr.instances.at(-1)!;
}
const upload = (xhr: FakeUploadXhr) => act(async () => xhr.respond(200, JSON.stringify({ path: PATH })));
const refuse = (xhr: FakeUploadXhr) => act(async () => xhr.respond(400, '{"error":"no"}'));

beforeEach(() => {
  resetComposerStore();
  FakeUploadXhr.instances = [];
  localStorage.clear();
  sessionStorage.clear();
  assignMock.mockClear();
  toastMock.error.mockClear();
  Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, assign: assignMock } });
  applyDefaultConversationModel('claude-opus-4-6');
  vi.stubGlobal('XMLHttpRequest', FakeUploadXhr);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/registered-projects') return Response.json([]);
    if (url === '/api/settings') return Response.json({ models: { default_conversation_model: 'claude-opus-4-6' } });
    if (url === '/api/conversations' && init?.method === 'POST') return Response.json({ name: 'conv-e2e' });
    return Response.json({});
  }));
});

afterEach(() => {
  cleanup();
  resetComposerStore();
  resetFirstMessages();
  vi.unstubAllGlobals();
});

describe('Send on Home while an attachment uploads', () => {
  it('waits, then creates one conversation with the uploaded path', async () => {
    await renderHome();
    const xhr = await attach();
    await write('what is this?');
    await press();
    await press();
    expect(creates()).toEqual([]);
    expect(screen.getByText('Waiting for 1 upload, then sending')).toBeInTheDocument();
    expect(editor()).toHaveTextContent('what is this?');
    expect(locked()).toBe(true);

    await upload(xhr);
    await waitFor(() => expect(assignMock).toHaveBeenCalledWith('/conv/conv-e2e'));
    const draftId = xhr.url.split('/')[3];
    expect(creates()).toEqual([expect.objectContaining({ message: 'what is this?', draftId, attachments: [PATH] })]);
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it('creates nothing when the upload fails; "Send without it" leaves the attachment out', async () => {
    await renderHome();
    const xhr = await attach();
    await write('hello');
    await press();
    await refuse(xhr);
    expect(toastMock.error).toHaveBeenCalledWith(UPLOAD_FAILED_TOAST);
    expect(creates()).toEqual([]);
    expect(editor()).toHaveTextContent('hello');
    expect(locked()).toBe(false);

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send without it' })); });
    await waitFor(() => expect(creates()).toHaveLength(1));
    expect(creates()[0]).toMatchObject({ message: 'hello' });
    expect(creates()[0]).not.toHaveProperty('attachments');
  });

  it('Cancel creates nothing and keeps the text', async () => {
    await renderHome();
    const xhr = await attach();
    await write('hello');
    await press();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel sending' })); });
    await upload(xhr);
    expect(creates()).toEqual([]);
    expect(editor()).toHaveTextContent('hello');
    expect(locked()).toBe(false);
  });

  it('creates nothing and does not navigate once the page is left', async () => {
    const { unmount } = await renderHome();
    const xhr = await attach();
    await write('hello');
    await press();
    unmount();
    await upload(xhr);
    expect(creates()).toEqual([]);
    expect(assignMock).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it('opens the terminal at once', async () => {
    await renderHome();
    await attach();
    await write('ls');
    await press({ ctrlKey: true });
    expect(takePendingTerminal('__no-project__')).toBe('ls');
    expect(creates()).toEqual([]);
  });

  it('takes no typed key into the locked box', async () => {
    await renderHome();
    await attach();
    await write('hello');
    await press();
    await act(async () => { fireEvent.keyDown(document.body, { key: 'x' }); });
    expect(editor()).toHaveTextContent('hello');
    expect(locked()).toBe(true);
  });

  it('a "Things to try" chip ends the wait and replaces the text', async () => {
    await renderHome();
    const xhr = await attach();
    await write('hello');
    await press();
    await write('a new idea');
    expect(locked()).toBe(false);
    await upload(xhr);
    expect(creates()).toEqual([]);
    expect(editor()).toHaveTextContent('a new idea');
  });

  it('keeps voice text in the box while its upload runs', async () => {
    await renderHome();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Voice input' })); });
    const xhr = await attach();
    await act(async () => voice.onSendDirect!('spoken words'));
    expect(editor()).toHaveTextContent('spoken words');
    await upload(xhr);
    await waitFor(() => expect(creates()).toEqual([expect.objectContaining({ message: 'spoken words', attachments: [PATH] })]));
  });
});
