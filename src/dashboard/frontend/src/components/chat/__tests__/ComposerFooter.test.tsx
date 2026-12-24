import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import { ComposerFooter } from '../ComposerFooter';
import { resetComposerStore, useComposerStore } from '../../../lib/composerStore';
import { modelSupportsImages, findModelDef } from '../../Settings/modelCatalog';
import { useImageLightboxStore } from '../ImageLightbox';

const { editorState, mockFocus, mockToastError, mockToastWarning, mockSaveStoredModel, storedEffort, voiceWidgetRenders } = vi.hoisted(() => ({
  editorState: { text: '', onCommandKeyDown: null as null | ((key: 'Enter' | 'SteerEnter') => void) },
  mockFocus: vi.fn(),
  mockToastError: vi.fn(),
  mockToastWarning: vi.fn(),
  mockSaveStoredModel: vi.fn(),
  storedEffort: { value: 'medium' },
  voiceWidgetRenders: [] as Array<{ autoStartToken?: number }>,
}));

vi.mock('lexical', () => ({
  $getRoot: () => ({
    getTextContent: () => editorState.text,
    clear: () => {
      editorState.text = '';
    },
  }),
}));

vi.mock('../ComposerPromptEditor', () => ({
  loadDraft: () => '',
  ComposerPromptEditor: ({ editorRef, onChange, disabled, onPaste, onCommandKeyDown }: { editorRef: { current: unknown }; onChange: (value: string) => void; disabled: boolean; onPaste?: (event: React.ClipboardEvent<HTMLTextAreaElement>) => void; onCommandKeyDown: (key: 'Enter' | 'SteerEnter') => void }) => {
    editorState.onCommandKeyDown = onCommandKeyDown;
    editorRef.current = {
      read: (callback: () => void) => callback(),
      update: (callback: () => void) => callback(),
      focus: mockFocus,
    };

    return (
      <textarea
        aria-label="Composer editor"
        data-testid="composer-editor"
        disabled={disabled}
        onChange={(event) => {
          editorState.text = event.target.value;
          onChange(event.target.value);
        }}
        onPaste={onPaste}
      />
    );
  },
}));

vi.mock('../ModelPicker', () => ({
  ModelPicker: ({ value }: { value: string }) => <div data-testid="model-picker">{value}</div>,
  MODEL_EFFORT_SUPPORT: { 'claude-sonnet-4-6': ['low', 'medium', 'high'] },
  loadStoredHarness: () => 'claude-code',
  saveStoredHarness: vi.fn(),
  saveStoredModel: (...args: unknown[]) => mockSaveStoredModel(...args),
}));

vi.mock('../defaultConversationModel', () => ({
  getDefaultConversationModel: () => 'claude-sonnet-4-6',
}));

vi.mock('../EffortPicker', () => ({
  EffortPicker: ({ value, onChange, chip }: { value: string; onChange: (value: string) => void; chip?: { level: string; source: string | null } | null }) => (
    <button type="button" data-testid="effort-picker" onClick={() => onChange('high')}>{chip ? `${chip.level} · ${chip.source ?? ''}` : value}</button>
  ),
  loadStoredEffort: () => storedEffort.value,
}));

vi.mock('../VoiceWidget', () => ({
  VoiceWidget: (props: { autoStartToken?: number }) => {
    voiceWidgetRenders.push(props);
    return <div data-testid="voice-widget" data-auto-start-token={props.autoStartToken ?? 0} />;
  },
}));

vi.mock('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => mockToastError(...args),
    success: vi.fn(),
    warning: (...args: unknown[]) => mockToastWarning(...args),
  },
}));

vi.mock('../../Settings/modelCatalog', () => ({
  modelSupportsImages: vi.fn(() => true),
  findModelDef: vi.fn(() => ({ name: 'Claude Sonnet 4.6' })),
}));

vi.mock('../../CommandDeck/styles/command-deck.module.css', () => ({
  default: new Proxy({}, { get: (_target, prop) => String(prop) }),
}));

/** PAN-5295 WI-7: the Send menu replaced the delivery-mode select. */
const sendModeButton = (): HTMLElement => screen.getByRole('button', { name: /^Send:/ });
const sendModeItem = (label: string): HTMLElement => screen.getByRole('menuitemradio', { name: new RegExp(`^${label}`) });
function chooseSendMode(label: string): void {
  fireEvent.click(sendModeButton());
  fireEvent.click(sendModeItem(label));
}
/** The Send menu's item labels, in order (opens and closes the menu). */
function sendModeLabels(): string[] {
  fireEvent.click(sendModeButton());
  const labels = screen.getAllByRole('menuitemradio').map((item) => item.querySelector('.font-medium')?.textContent ?? '');
  fireEvent.click(sendModeButton());
  return labels;
}

const conversation = {
  id: 1,
  name: 'test-conv',
  tmuxSession: 'conv-test-conv',
  status: 'active' as const,
  cwd: '/tmp/project',
  issueId: null,
  createdAt: '2026-04-18T00:00:00Z',
  endedAt: null,
  lastAttachedAt: null,
  sessionAlive: true,
  title: 'Test Conversation',
  model: 'claude-sonnet-4-6',
  effort: 'medium',
};

const secondConversation = {
  ...conversation,
  id: 2,
  name: 'other-conv',
  tmuxSession: 'conv-other-conv',
  title: 'Other Conversation',
};

describe('ComposerFooter attachments', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetComposerStore();
    storedEffort.value = 'medium';
    voiceWidgetRenders.length = 0;
    editorState.text = '';
    vi.spyOn(globalThis.crypto, 'randomUUID').mockReturnValue('image-1');
    vi.stubGlobal('fetch', vi.fn());
    vi.stubGlobal('btoa', (value: string) => Buffer.from(value, 'binary').toString('base64'));
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:preview-url'),
      revokeObjectURL: vi.fn(),
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    act(() => useImageLightboxStore.getState().close());
  });

  it('opens the lightbox with the preview URL when an image thumbnail is clicked', () => {
    const file = new File(['png-bytes'], 'paste.png', { type: 'image/png' });
    act(() => {
      useComposerStore.getState().enqueueAttachments(conversation.name, [file]);
    });
    render(<ComposerFooter conversation={conversation} />);

    fireEvent.click(screen.getByTitle('View paste.png'));

    expect(useImageLightboxStore.getState().image).toEqual({ src: 'blob:preview-url', alt: 'paste.png' });
  });

  it('closes the lightbox when the attachment it was opened from is removed', () => {
    const file = new File(['png-bytes'], 'paste.png', { type: 'image/png' });
    act(() => {
      useComposerStore.getState().enqueueAttachments(conversation.name, [file]);
    });
    render(<ComposerFooter conversation={conversation} />);

    fireEvent.click(screen.getByTitle('View paste.png'));
    expect(useImageLightboxStore.getState().image).not.toBeNull();

    act(() => {
      useComposerStore.getState().removeAttachment(conversation.name, 'image-1');
    });

    expect(useImageLightboxStore.getState().image).toBeNull();
  });

  it('does not close a lightbox opened elsewhere when an unrelated attachment is removed', () => {
    const file = new File(['png-bytes'], 'paste.png', { type: 'image/png' });
    act(() => {
      useComposerStore.getState().enqueueAttachments(conversation.name, [file]);
    });
    render(<ComposerFooter conversation={conversation} />);

    // Opened by something other than this composer's own click handler.
    act(() => {
      useImageLightboxStore.getState().open('/elsewhere.png', 'elsewhere.png');
    });

    act(() => {
      useComposerStore.getState().removeAttachment(conversation.name, 'image-1');
    });

    expect(useImageLightboxStore.getState().image).toEqual({ src: '/elsewhere.png', alt: 'elsewhere.png' });
  });

  it('shows and tracks the conversation effort instead of the browser default', () => {
    storedEffort.value = 'max';
    const view = render(<ComposerFooter conversation={{ ...conversation, effort: 'high' }} />);

    expect(screen.getByTestId('effort-picker')).toHaveTextContent('high');

    view.rerender(<ComposerFooter conversation={{ ...conversation, effort: 'low' }} />);
    expect(screen.getByTestId('effort-picker')).toHaveTextContent('low');
  });

  it('renders a pi off effort as low (PAN-4254)', () => {
    storedEffort.value = 'max';
    render(<ComposerFooter conversation={{ ...conversation, harness: 'ohmypi', effort: 'off' }} />);

    expect(screen.getByTestId('effort-picker')).toHaveTextContent('low');
  });

  it('shows the default-chain effort and its source for an existing session with no persisted effort (PAN-4255)', async () => {
    storedEffort.value = 'max';
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('/api/effort/default?')) {
        return new Response(JSON.stringify({ effort: 'high', source: 'default', requested: 'high', clamped: false }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    render(<ComposerFooter conversation={{ ...conversation, effort: null }} />);

    await waitFor(() => expect(screen.getByTestId('effort-picker')).toHaveTextContent('high · default'));
    expect(screen.queryByText(/Effort\s+unverified/)).toBeNull();
  });

  it('uses the browser default only before a conversation session exists', () => {
    storedEffort.value = 'max';
    render(<ComposerFooter conversation={{
      ...conversation,
      sessionAlive: false,
      claudeSessionId: null,
      effort: null,
    }} />);

    expect(screen.getByTestId('effort-picker')).toHaveTextContent('max');
  });

  it.each([
    '/handoff make it fast',
    '/pan-handoff make it fast',
    '/pan handoff make it fast',
  ])('opens the handoff dialog locally for %s', message => {
    const openModal = vi.fn();
    window.addEventListener('overdeck:open-fork-modal', openModal);
    const onSend = vi.fn();

    render(<ComposerFooter conversation={conversation} onSend={onSend} />);
    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: message } });
    fireEvent.click(screen.getByTitle('Send message (Enter)'));

    expect(openModal).toHaveBeenCalledOnce();
    expect((openModal.mock.calls[0][0] as CustomEvent).detail).toEqual({
      conversation,
      mode: 'handoff',
      focus: 'make it fast',
    });
    // PAN-4499 / PAN-4641: the held-kickoff and scheduled-messages polls fire on every
    // mount regardless of the slash command; only a send-type fetch would be a bug here.
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => !/\/(kickoff|scheduled-messages)$/.test(String(url)))).toEqual([]);
    expect(onSend).not.toHaveBeenCalled();
    window.removeEventListener('overdeck:open-fork-modal', openModal);
  });

  it('holds the message as a waiting bubble on 409 permission-pending (PAN-4278)', async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({
      error: 'Waiting: the agent needs a permission answer first', code: 'permission-pending', deliveryUnknown: false, retryable: true,
    }), { status: 409 }));
    const { useComposerStore } = await import('../../../lib/composerStore');
    const onSend = vi.fn((text: string, clientMessageId?: string) => {
      useComposerStore.getState().addOptimistic(conversation.name, text, 0, { clientMessageId });
    });
    const onSendFailed = vi.fn();

    render(<ComposerFooter conversation={conversation} onSend={onSend} onSendFailed={onSendFailed} />);
    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: 'BTW How can I launch Orca?' } });
    fireEvent.click(screen.getByTitle('Send message (Enter)'));

    await waitFor(() => expect(useComposerStore.getState().byConversation[conversation.name]?.optimistic[0]?.deliveryState).toBe('held'));
    expect(onSendFailed).not.toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();
    expect(editorState.text).toBe('');
  });

  it('opens the server-requested fork dialog without rendering a chat message', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/message')) {
        return new Response(JSON.stringify({
          kind: 'ui',
          status: 'requires_ui',
          action: 'fork',
          args: { focus: 'make it fast' },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/settings/claude-auth')) {
        return new Response(JSON.stringify({ loggedIn: true, hasAnthropicApiKey: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const openModal = vi.fn();
    window.addEventListener('overdeck:open-fork-modal', openModal);
    const onSend = vi.fn();
    const onSendAcknowledged = vi.fn();

    render(
      <ComposerFooter
        conversation={conversation}
        onSend={onSend}
        onSendAcknowledged={onSendAcknowledged}
      />,
    );
    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: '/pan fork make it fast' } });
    fireEvent.click(screen.getByTitle('Send message (Enter)'));

    await waitFor(() => expect(openModal).toHaveBeenCalledOnce());
    expect((openModal.mock.calls[0][0] as CustomEvent).detail).toEqual({
      conversation,
      mode: 'summary',
      focus: 'make it fast',
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(onSendAcknowledged).not.toHaveBeenCalled();
    window.removeEventListener('overdeck:open-fork-modal', openModal);
  });

  it('uploads pasted images and sends their server paths with the message', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/upload-image')) {
        return new Response(JSON.stringify({ path: '/tmp/overdeck-paste-uploaded.png' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/message')) {
        return new Response('{}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/settings/claude-auth')) {
        return Promise.resolve(new Response(JSON.stringify({ loggedIn: true, hasAnthropicApiKey: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const onSend = vi.fn();
    render(<ComposerFooter conversation={conversation} onSend={onSend} />);

    const file = new File(['png-bytes'], 'paste.png', { type: 'image/png' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: vi.fn().mockResolvedValue(Uint8Array.from([1, 2, 3, 4]).buffer),
    });

    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: 'hello world' } });
    fireEvent.paste(screen.getByTestId('composer-editor'), {
      clipboardData: {
        items: [
          {
            kind: 'file',
            type: 'image/png',
            getAsFile: () => file,
          },
        ],
      },
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/conversations/test-conv/upload-image',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    await waitFor(() => {
      expect(screen.getByText('Uploaded')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTitle('Send message (Enter)'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/conversations/test-conv/message',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ message: '@/tmp/overdeck-paste-uploaded.png\nhello world', clientMessageId: 'image-1' }),
        }),
      );
    });
    expect(onSend).toHaveBeenCalledWith('@/tmp/overdeck-paste-uploaded.png\nhello world', 'image-1');
    expect(screen.queryByText('paste.png')).not.toBeInTheDocument();
  });

  it('keeps attachments pending and submits only typed text for portable commands', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/upload-image')) {
        return new Response(JSON.stringify({ path: '/tmp/overdeck-paste-command.png' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/message')) {
        return new Response(JSON.stringify({
          kind: 'captured',
          status: 'completed',
          command: '/pan status',
          output: 'status output',
          truncated: false,
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/settings/claude-auth')) {
        return new Response(JSON.stringify({ loggedIn: true, hasAnthropicApiKey: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const onSend = vi.fn();
    render(<ComposerFooter conversation={conversation} onSend={onSend} />);
    const file = new File(['png-bytes'], 'command.png', { type: 'image/png' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: vi.fn().mockResolvedValue(Uint8Array.from([1, 2, 3, 4]).buffer),
    });

    fireEvent.paste(screen.getByTestId('composer-editor'), {
      clipboardData: {
        items: [{
          kind: 'file',
          type: 'image/png',
          getAsFile: () => file,
        }],
      },
    });
    await screen.findByText('Uploaded');

    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: '/pan status' } });
    fireEvent.click(screen.getByTitle('Send message (Enter)'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/conversations/test-conv/message',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ message: '/pan status', clientMessageId: 'image-1' }),
      }),
    ));
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText('command.png')).toBeInTheDocument();
  });

  it('opens voice input and starts recording with Ctrl+Shift+M', async () => {
    render(<ComposerFooter conversation={conversation} />);

    fireEvent.keyDown(window, { key: 'M', ctrlKey: true, shiftKey: true });

    const widget = await screen.findByTestId('voice-widget');
    expect(widget).toHaveAttribute('data-auto-start-token', '1');
    expect(voiceWidgetRenders.at(-1)?.autoStartToken).toBe(1);
  });

  it('uploads dropped images through the same endpoint', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ path: '/tmp/overdeck-paste-dropped.png' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    render(<ComposerFooter conversation={conversation} />);

    const file = new File(['png-bytes'], 'drop.png', { type: 'image/png' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: vi.fn().mockResolvedValue(Uint8Array.from([5, 6, 7, 8]).buffer),
    });

    fireEvent.drop(screen.getByTestId('composer-editor'), {
      dataTransfer: {
        files: [file],
        items: [{ type: 'image/png' }],
      },
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/conversations/test-conv/upload-image',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    expect(await screen.findByText('drop.png')).toBeInTheDocument();
  });

  it('deletes uploaded images when the user removes them before sending', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/upload-image')) {
        return new Response(JSON.stringify({ path: '/tmp/overdeck-paste-uploaded.png' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/delete-image')) {
        return new Response('{}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/settings/claude-auth')) {
        return Promise.resolve(new Response(JSON.stringify({ loggedIn: true, hasAnthropicApiKey: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<ComposerFooter conversation={conversation} />);

    const file = new File(['png-bytes'], 'remove-me.png', { type: 'image/png' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: vi.fn().mockResolvedValue(Uint8Array.from([1, 2, 3, 4]).buffer),
    });

    fireEvent.paste(screen.getByTestId('composer-editor'), {
      clipboardData: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
      },
    });

    expect(await screen.findByText('remove-me.png')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText('Uploaded')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTitle('Remove remove-me.png'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/conversations/test-conv/delete-image',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ path: '/tmp/overdeck-paste-uploaded.png' }),
        }),
      );
    });
    expect(screen.queryByText('remove-me.png')).not.toBeInTheDocument();
  });

  it('persists pasted images per-conversation across switches without remounting', async () => {
    // Images are keyed per-conversation (like drafts). Switching away must
    // hide — not discard — the pasted image: no delete-image call fires, and
    // switching back reveals it again. ComposerFooter is reused across
    // conversation switches (no remount), so this exercises the persistence
    // contract directly.
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/upload-image')) {
        return new Response(JSON.stringify({ path: '/tmp/overdeck-paste-switched.png' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/delete-image')) {
        return new Response('{}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/settings/claude-auth')) {
        return Promise.resolve(new Response(JSON.stringify({ loggedIn: true, hasAnthropicApiKey: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const view = render(<ComposerFooter conversation={conversation} />);

    const file = new File(['png-bytes'], 'switch-me.png', { type: 'image/png' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: vi.fn().mockResolvedValue(Uint8Array.from([5, 6, 7, 8]).buffer),
    });

    fireEvent.paste(screen.getByTestId('composer-editor'), {
      clipboardData: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
      },
    });

    expect(await screen.findByText('switch-me.png')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText('Uploaded')).toBeInTheDocument();
    });

    // Switch to another conversation — the image is hidden, not deleted.
    view.rerender(<ComposerFooter conversation={secondConversation} />);
    expect(screen.queryByText('switch-me.png')).not.toBeInTheDocument();

    // Switch back — the image is still there, having survived the round-trip.
    view.rerender(<ComposerFooter conversation={conversation} />);
    expect(await screen.findByText('switch-me.png')).toBeInTheDocument();

    // No delete-image request was ever made for either conversation.
    const deleteCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes('/delete-image'));
    expect(deleteCalls).toHaveLength(0);
  });

  it('preserves the editor draft when the conversation prop changes without remounting (deck reuse)', () => {
    // Regression: drafts vanished on navigate-away-and-back. The project-scoped
    // deck reuses ComposerFooter across conversation switches, so the
    // conversation-change effect fires after the keyed LexicalComposer has
    // remounted and reloaded the new conversation's draft. Calling
    // $getRoot().clear() in that effect wiped the just-loaded draft AND the
    // resulting onChange('') deleted it from localStorage. The effect must not
    // touch the editor content on a switch.
    const view = render(<ComposerFooter conversation={conversation} />);

    fireEvent.change(screen.getByTestId('composer-editor'), {
      target: { value: 'half-written message' },
    });
    expect(editorState.text).toBe('half-written message');

    view.rerender(<ComposerFooter conversation={secondConversation} />);

    expect(editorState.text).toBe('half-written message');
  });

  it('keeps pasted images (and their server upload) across a full unmount/remount', async () => {
    // PAN-1591's pane splits unmount the composer on every conversation switch.
    // Pasted images live in the module-level composerStore, so unmounting must
    // NOT delete the server upload, and remounting the same conversation must
    // show the image again — the durability contract that makes images behave
    // like drafts.
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/upload-image')) {
        return new Response(JSON.stringify({ path: '/tmp/overdeck-paste-abandoned.png' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/delete-image')) {
        return new Response('{}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/settings/claude-auth')) {
        return Promise.resolve(new Response(JSON.stringify({ loggedIn: true, hasAnthropicApiKey: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const view = render(<ComposerFooter conversation={conversation} />);

    const file = new File(['png-bytes'], 'abandon.png', { type: 'image/png' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: vi.fn().mockResolvedValue(Uint8Array.from([5, 6, 7, 8]).buffer),
    });

    fireEvent.paste(screen.getByTestId('composer-editor'), {
      clipboardData: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
      },
    });

    expect(await screen.findByText('abandon.png')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText('Uploaded')).toBeInTheDocument();
    });

    // Unmount == switching to another pane. The image must survive, not delete.
    view.unmount();

    // Remount the same conversation == switching back. The image is still there.
    render(<ComposerFooter conversation={conversation} />);
    expect(await screen.findByText('abandon.png')).toBeInTheDocument();

    const deleteCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes('/delete-image'));
    expect(deleteCalls).toHaveLength(0);
  });

  it("keeps a /pan command's Sending state across unmount/remount and never leaks it to another conversation", async () => {
    // The user's report: send a message, switch away and back, and "Sending…"
    // is gone. PAN-1591 unmounts the composer on switch, so a component-local
    // flag could not survive. Sourcing it from the per-conversation composerStore
    // makes it survive a remount of the same conversation — and stay isolated
    // from any other conversation. PAN-5184: a prompt Send no longer sets
    // `sending` (the composer stays editable while its POST is queued), so this
    // now exercises the `/pan` command lane, which still blocks round-trip-first.
    const fetchMock = vi.mocked(fetch);
    let resolveSend: (() => void) | null = null;
    fetchMock.mockImplementation((input) => {
      const url = String(input);
      if (url.includes('/message')) {
        return new Promise<Response>((resolve) => {
          resolveSend = () => resolve(new Response('{}', { status: 200 }));
        });
      }
      if (url.includes('/api/settings/claude-auth')) {
        return Promise.resolve(new Response(JSON.stringify({ loggedIn: true, hasAnthropicApiKey: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const view = render(<ComposerFooter conversation={conversation} />);
    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: '/pan status' } });
    fireEvent.click(screen.getByTitle('Send message (Enter)'));

    // Send is in flight → the composer is disabled.
    await waitFor(() => {
      expect(screen.getByTestId('composer-editor')).toBeDisabled();
    });

    // Switch away and back (full unmount/remount): still sending.
    view.unmount();
    const back = render(<ComposerFooter conversation={conversation} />);
    expect(screen.getByTestId('composer-editor')).toBeDisabled();
    back.unmount();

    // A different conversation must NOT inherit the sending state.
    render(<ComposerFooter conversation={secondConversation} />);
    expect(screen.getByTestId('composer-editor')).not.toBeDisabled();

    // Let the in-flight send settle so it doesn't leak into the next test.
    resolveSend?.();
    await waitFor(() => {
      expect(screen.getByTestId('composer-editor')).not.toBeDisabled();
    });
  });

  it('includes the selected pi delivery mode in message sends', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const onSendAcknowledged = vi.fn();
    const piConversation = { ...conversation, harness: 'pi' as const };

    render(<ComposerFooter conversation={piConversation} onSendAcknowledged={onSendAcknowledged} />);

    chooseSendMode('after this turn');
    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: 'hello pi' } });
    fireEvent.click(screen.getByTitle('Send message (Enter)'));

    await waitFor(() => expect(onSendAcknowledged).toHaveBeenCalledWith('hello pi', 'image-1'));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/conversations/test-conv/message',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ message: 'hello pi', clientMessageId: 'image-1', deliverAs: 'follow_up' }),
      }),
    );
  });

  it('omits pi delivery mode for idle sends so the server uses prompt delivery', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const onSendAcknowledged = vi.fn();
    const piConversation = { ...conversation, harness: 'pi' as const };

    render(<ComposerFooter conversation={piConversation} onSendAcknowledged={onSendAcknowledged} />);

    expect(sendModeButton()).toHaveTextContent('Send: normally');
    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: 'hello pi' } });
    fireEvent.click(screen.getByTitle('Send message (Enter)'));

    await waitFor(() => expect(onSendAcknowledged).toHaveBeenCalledWith('hello pi', 'image-1'));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/conversations/test-conv/message',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ message: 'hello pi', clientMessageId: 'image-1' }),
      }),
    );
  });

  it('orders the toolbar attach, model, Thinking, Send, context, mic, send (PAN-5295)', () => {
    const usage = { usedTokens: 12_500, maxTokens: 200_000, usedPercentage: 6.25, remainingTokens: 187_500, remainingPercentage: 93.75 };
    const { container } = render(<ComposerFooter conversation={{ ...conversation, harness: 'claude-code' as const }} contextWindowUsage={usage} />);

    const ordered = [
      screen.getByRole('button', { name: 'Attach files' }),
      screen.getByTestId('model-picker'),
      screen.getByTestId('effort-picker'),
      screen.getByRole('button', { name: /^Send:/ }),
      screen.getByTestId('context-window-meter'),
      screen.getByTitle('Toggle voice input (Ctrl+Shift+M)'),
      screen.getByTitle('Send message (Enter)'),
    ];
    for (let i = 1; i < ordered.length; i++) {
      expect(ordered[i - 1].compareDocumentPosition(ordered[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(container.querySelector('.composerToolbarDivider')).toBeNull();
    expect(screen.getByRole('button', { name: 'Attach files' })).toHaveAttribute('title', 'Attach files');
    expect(screen.getByRole('button', { name: 'Attach files' }).querySelector('svg.lucide-plus')).not.toBeNull();
  });

  it('wraps the toolbar in a size container with slots and an end group (PAN-6714)', () => {
    const usage = { usedTokens: 12_500, maxTokens: 200_000, usedPercentage: 6.25, remainingTokens: 187_500, remainingPercentage: 93.75 };
    const { container } = render(<ComposerFooter conversation={{ ...conversation, harness: 'claude-code' as const }} contextWindowUsage={usage} />);

    expect(screen.getByTestId('conversation-composer-card')).toBeInTheDocument();

    const toolbarContainer = screen.getByTestId('composer-toolbar-container');
    expect(toolbarContainer).toHaveClass('composerToolbarContainer');
    const toolbar = container.querySelector('.composerToolbar');
    expect(toolbar).not.toBeNull();
    expect(toolbarContainer.contains(toolbar)).toBe(true);

    const modelSlot = screen.getByTestId('composer-model-slot');
    expect(modelSlot).toContainElement(screen.getByTestId('model-picker'));
    const effortSlot = screen.getByTestId('composer-effort-slot');
    expect(effortSlot).toContainElement(screen.getByTestId('effort-picker'));
    const sendSlot = screen.getByTestId('composer-send-slot');
    expect(sendSlot).toContainElement(screen.getByRole('button', { name: /^Send:/ }));

    const toolbarEnd = screen.getByTestId('composer-toolbar-end');
    expect(toolbarEnd).toContainElement(screen.getByTestId('context-window-meter'));
    expect(toolbarEnd).toContainElement(screen.getByTitle('Toggle voice input (Ctrl+Shift+M)'));
    expect(toolbarEnd).toContainElement(screen.getByTitle('Send message (Enter)'));
    const readoutSlot = screen.getByTestId('composer-readout-slot');
    expect(toolbarEnd.contains(readoutSlot)).toBe(true);
  });

  it("gives the Send button an aria-label naming its mode (thinking-send-compact.ac1)", () => {
    render(<ComposerFooter conversation={{ ...conversation, harness: 'claude-code' as const }} />);

    const send = sendModeButton();
    expect(send).toHaveAttribute('aria-label', 'Send: normally');
    expect(send.getAttribute('title')).toMatch(/^Send: normally · /);
  });

  it("titles the overflow button with Thinking's and Send's values (overflow-menu.ac4)", () => {
    render(<ComposerFooter conversation={{ ...conversation, harness: 'claude-code' as const }} />);

    const overflowButton = screen.getByTestId('composer-overflow-button');
    const title = overflowButton.getAttribute('title') ?? '';
    expect(title.startsWith('More options: Thinking: ')).toBe(true);
    expect(title.endsWith(' · Send: normally')).toBe(true);
  });

  it('keeps the Pi Compact button after the Send button (PAN-5295)', () => {
    render(<ComposerFooter conversation={{ ...conversation, harness: 'pi' as const }} />);

    const send = screen.getByRole('button', { name: /^Send:/ });
    const compact = screen.getByRole('button', { name: 'Compact context' });
    expect(send.compareDocumentPosition(compact) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('offers Auto and Steer for a Claude Code conversation (PAN-4292)', () => {
    render(<ComposerFooter conversation={{ ...conversation, harness: 'claude-code' as const }} />);

    expect(sendModeLabels()).toEqual(['normally', 'interrupt now']);
  });

  it('offers the delivery selector on a Claude Code agent session (PAN-4292)', () => {
    render(<ComposerFooter conversation={{ ...conversation, harness: 'claude-code' as const }} agentId="agent-pan-4292" />);

    expect(sendModeButton()).toBeInTheDocument();
  });

  it('keeps Auto, Steer and Follow-up for a Pi conversation (PAN-4292)', () => {
    render(<ComposerFooter conversation={{ ...conversation, harness: 'ohmypi' as const }} />);

    expect(sendModeLabels()).toEqual(['normally', 'interrupt now', 'after this turn']);
  });

  it('renders no delivery selector for a Codex conversation (PAN-4292)', () => {
    render(<ComposerFooter conversation={{ ...conversation, harness: 'codex' as const }} />);

    expect(screen.queryByRole('button', { name: /^Send:/ })).toBeNull();
  });

  it('posts deliverAs steer when Steer is chosen on a Claude Code conversation (PAN-4292)', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const onSendAcknowledged = vi.fn();

    render(<ComposerFooter conversation={{ ...conversation, harness: 'claude-code' as const }} onSendAcknowledged={onSendAcknowledged} />);

    chooseSendMode('interrupt now');
    expect(sendModeButton()).toHaveTextContent('Send: interrupt now');
    fireEvent.click(sendModeButton());
    expect(sendModeItem('interrupt now')).toHaveAttribute('title', expect.stringContaining('interrupt the current turn'));
    fireEvent.click(sendModeButton());
    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: 'change course' } });
    fireEvent.click(screen.getByTitle('Send message (Enter)'));

    await waitFor(() => expect(onSendAcknowledged).toHaveBeenCalledWith('change course', 'image-1'));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/conversations/test-conv/message',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ message: 'change course', clientMessageId: 'image-1', deliverAs: 'steer' }),
      }),
    );
  });

  it('posts deliverAs steer to the agent route for a Claude Code agent (PAN-4292)', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const onSendAcknowledged = vi.fn();

    render(<ComposerFooter conversation={{ ...conversation, harness: 'claude-code' as const }} agentId="agent-pan-4292" onSendAcknowledged={onSendAcknowledged} />);

    chooseSendMode('interrupt now');
    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: 'change course' } });
    fireEvent.click(screen.getByTitle('Send message (Enter)'));

    await waitFor(() => expect(onSendAcknowledged).toHaveBeenCalledWith('change course', 'image-1'));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/agents/agent-pan-4292/message',
      expect.objectContaining({
        body: JSON.stringify({ message: 'change course', clientMessageId: 'image-1', deliverAs: 'steer' }),
      }),
    );
  });

  it('Ctrl+Enter posts deliverAs steer on a Claude Code conversation with the selector on Auto (PAN-4292)', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const onSendAcknowledged = vi.fn();

    render(<ComposerFooter conversation={{ ...conversation, harness: 'claude-code' as const }} onSendAcknowledged={onSendAcknowledged} />);

    expect(sendModeButton()).toHaveTextContent('Send: normally');
    fireEvent.click(sendModeButton());
    expect(sendModeItem('interrupt now')).toHaveTextContent(/(Ctrl|⌘) Enter/);
    fireEvent.click(sendModeButton());
    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: 'change course' } });
    editorState.onCommandKeyDown?.('SteerEnter');

    await waitFor(() => expect(onSendAcknowledged).toHaveBeenCalledWith('change course', 'image-1'));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/conversations/test-conv/message',
      expect.objectContaining({
        body: JSON.stringify({ message: 'change course', clientMessageId: 'image-1', deliverAs: 'steer' }),
      }),
    );
  });

  it('Ctrl+Enter on a Codex conversation sends like Enter, with no deliverAs (PAN-4292)', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const onSendAcknowledged = vi.fn();

    render(<ComposerFooter conversation={{ ...conversation, harness: 'codex' as const }} onSendAcknowledged={onSendAcknowledged} />);

    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: 'keep going' } });
    editorState.onCommandKeyDown?.('SteerEnter');

    await waitFor(() => expect(onSendAcknowledged).toHaveBeenCalledWith('keep going', 'image-1'));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/conversations/test-conv/message',
      expect.objectContaining({
        body: JSON.stringify({ message: 'keep going', clientMessageId: 'image-1' }),
      }),
    );
  });

  it('resets the delivery mode when a reused composer switches conversations (PAN-4292)', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const onSendAcknowledged = vi.fn();

    const view = render(<ComposerFooter conversation={{ ...conversation, harness: 'ohmypi' as const }} onSendAcknowledged={onSendAcknowledged} />);
    chooseSendMode('after this turn');

    view.rerender(<ComposerFooter conversation={{ ...secondConversation, harness: 'claude-code' as const }} onSendAcknowledged={onSendAcknowledged} />);

    await waitFor(() => expect(sendModeButton()).toHaveTextContent('Send: normally'));
    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: 'plain message' } });
    fireEvent.click(screen.getByTitle('Send message (Enter)'));

    await waitFor(() => expect(onSendAcknowledged).toHaveBeenCalledWith('plain message', 'image-1'));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/conversations/other-conv/message',
      expect.objectContaining({ body: JSON.stringify({ message: 'plain message', clientMessageId: 'image-1' }) }),
    );
  });

  it('warns when the server delivered a steer as a normal submit (PAN-4292)', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response(
      JSON.stringify({ ok: true, steerDegraded: 'supervisor predates steer; delivered as a normal submit' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    const onSendAcknowledged = vi.fn();

    render(<ComposerFooter conversation={{ ...conversation, harness: 'claude-code' as const }} onSendAcknowledged={onSendAcknowledged} />);
    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: 'change course' } });
    editorState.onCommandKeyDown?.('SteerEnter');

    await waitFor(() => expect(onSendAcknowledged).toHaveBeenCalled());
    expect(mockToastWarning).toHaveBeenCalledWith('Sent without interrupting: supervisor predates steer; delivered as a normal submit');
  });

  it('posts live thinking-level changes for Codex conversations', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const piConversation = { ...conversation, harness: 'codex' as const };

    render(<ComposerFooter conversation={piConversation} />);

    fireEvent.click(screen.getByTestId('effort-picker'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/conversations/test-conv/thinking-level',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ level: 'high' }),
        }),
      );
    });
  });

  it('posts live thinking-level changes for pi conversations', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const piConversation = { ...conversation, harness: 'ohmypi' as const };

    render(<ComposerFooter conversation={piConversation} />);

    fireEvent.click(screen.getByTestId('effort-picker'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/conversations/test-conv/thinking-level',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ level: 'high' }),
        }),
      );
    });
  });

  it('posts compact requests for pi conversations', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const piConversation = { ...conversation, harness: 'pi' as const };

    render(<ComposerFooter conversation={piConversation} />);

    fireEvent.click(screen.getByRole('button', { name: 'Compact context' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/conversations/test-conv/compact',
        expect.objectContaining({ method: 'POST' }),
      );
    });
  });

  it('waits with the send while image uploads are still in progress', async () => {
    const fetchMock = vi.mocked(fetch);
    let uploadSignal: AbortSignal | null | undefined;
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      if (url.includes('/upload-image')) {
        uploadSignal = init?.signal;
        return new Promise<Response>(() => {});
      }
      if (url.includes('/message')) {
        return Promise.resolve(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      if (url.includes('/api/settings/claude-auth')) {
        return Promise.resolve(new Response(JSON.stringify({ loggedIn: true, hasAnthropicApiKey: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const onSend = vi.fn();
    render(<ComposerFooter conversation={conversation} onSend={onSend} />);

    const file = new File(['png-bytes'], 'slow.png', { type: 'image/png' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: vi.fn().mockResolvedValue(Uint8Array.from([1, 2, 3, 4]).buffer),
    });

    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: 'hello world' } });
    fireEvent.paste(screen.getByTestId('composer-editor'), {
      clipboardData: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
      },
    });

    expect(await screen.findByText('slow.png')).toBeInTheDocument();
    expect(screen.getByText('Uploading…')).toBeInTheDocument();

    fireEvent.click(screen.getByTitle('Send message (Enter)'));

    expect(screen.getByText('Waiting for 1 upload, then sending')).toBeInTheDocument();
    expect(mockToastError).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalledWith(
      '/api/conversations/test-conv/message',
      expect.anything(),
    );
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel sending' }));
    expect(uploadSignal?.aborted).toBe(false);
    fireEvent.click(screen.getByTitle('Remove slow.png'));
    expect(uploadSignal?.aborted).toBe(true);
    expect(screen.queryByText('slow.png')).not.toBeInTheDocument();
  });

  it('only enqueues one image when Chromium surfaces it in both .files and .items', async () => {
    // Regression for the "Ctrl+V pastes two copies" bug: Chromium often
    // populates BOTH clipboardData.files AND clipboardData.items (kind:'file')
    // for a single image paste. The two File objects can have differing
    // `lastModified` values (microsecond-apart synth), so name|size|lastModified
    // dedup is unreliable. The handler must prefer .files and ignore .items
    // when .files already has entries.
    const fetchMock = vi.mocked(fetch);
    let uploadCalls = 0;
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/upload-image')) {
        uploadCalls += 1;
        return new Response(JSON.stringify({ path: `/tmp/overdeck-paste-${uploadCalls}.png` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/settings/claude-auth')) {
        return Promise.resolve(new Response(JSON.stringify({ loggedIn: true, hasAnthropicApiKey: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<ComposerFooter conversation={conversation} />);

    // Two File objects with same content/name but a different lastModified —
    // the previous dedup key would treat these as distinct images.
    const fileA = new File(['png-bytes'], 'image.png', { type: 'image/png', lastModified: 1_700_000_000_000 });
    const fileB = new File(['png-bytes'], 'image.png', { type: 'image/png', lastModified: 1_700_000_000_001 });

    fireEvent.paste(screen.getByTestId('composer-editor'), {
      clipboardData: {
        files: [fileA],
        items: [
          { kind: 'file', type: 'image/png', getAsFile: () => fileB },
        ],
        types: ['Files', 'image/png'],
      },
    });

    await waitFor(() => {
      expect(uploadCalls).toBe(1);
    });
    // Exactly one image card should be visible.
    expect(screen.getAllByText('image.png')).toHaveLength(1);
  });

  it('falls back to .items when .files is empty (Wayland screenshot-tool paste)', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ path: '/tmp/overdeck-paste-wayland.png' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    render(<ComposerFooter conversation={conversation} />);

    const file = new File(['png-bytes'], 'wayland.png', { type: 'image/png' });

    fireEvent.paste(screen.getByTestId('composer-editor'), {
      clipboardData: {
        files: [],
        items: [
          { kind: 'file', type: 'image/png', getAsFile: () => file },
        ],
        types: ['image/png'],
      },
    });

    expect(await screen.findByText('wayland.png')).toBeInTheDocument();
  });

  it('blocks send when any pending image upload has failed', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/upload-image')) {
        return new Response('upload failed', { status: 500 });
      }
      if (url.includes('/message')) {
        return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/api/settings/claude-auth')) {
        return Promise.resolve(new Response(JSON.stringify({ loggedIn: true, hasAnthropicApiKey: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const onSend = vi.fn();
    render(<ComposerFooter conversation={conversation} onSend={onSend} />);

    const file = new File(['png-bytes'], 'broken.png', { type: 'image/png' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: vi.fn().mockResolvedValue(Uint8Array.from([9, 9, 9, 9]).buffer),
    });

    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: 'hello world' } });
    fireEvent.paste(screen.getByTestId('composer-editor'), {
      clipboardData: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
      },
    });

    expect(await screen.findByText('broken.png')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText('Upload failed')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTitle('Send message (Enter)'));

    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith("Not sent: an attachment didn't upload. Retry it, or choose Send without it."));
    expect(screen.getByRole('button', { name: 'Send without it' })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith(
      '/api/conversations/test-conv/message',
      expect.anything(),
    );
    expect(onSend).not.toHaveBeenCalled();
  });

  it('sends a failed upload again when Retry is pressed (PAN-7160)', async () => {
    let uploads = 0;
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/upload-image')) {
        uploads += 1;
        return uploads === 1 ? new Response('', { status: 500 }) : Response.json({ path: '/tmp/again.md' });
      }
      return Response.json({});
    });
    render(<ComposerFooter conversation={conversation} />);
    fireEvent.change(screen.getByTestId('composer-attach-input'), { target: { files: [new File(['# x'], 'notes.md', { type: 'text/markdown' })] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Retry upload of notes.md' }));
    expect(await screen.findByText('Uploaded')).toBeInTheDocument();
    expect(uploads).toBe(2);
  });

  it('uploads files selected through the paperclip attach button', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ path: '/tmp/overdeck-attached.md' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    render(<ComposerFooter conversation={conversation} />);

    const file = new File(['# notes'], 'notes.md', { type: 'text/markdown' });
    const input = screen.getByTestId('composer-attach-input');

    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/conversations/test-conv/upload-image',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    expect(await screen.findByText('notes.md')).toBeInTheDocument();
  });

  it('warns when the attach button selects unsupported files', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));

    render(<ComposerFooter conversation={conversation} />);

    const file = new File(['binary'], 'app.exe', { type: 'application/octet-stream' });
    const input = screen.getByTestId('composer-attach-input');

    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      expect(mockToastWarning).toHaveBeenCalledWith('app.exe not supported.');
    });
  });

  it('warns when dotfiles such as .env are selected', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));

    render(<ComposerFooter conversation={conversation} />);

    const file = new File(['SECRET=1'], '.env', { type: '' });
    const input = screen.getByTestId('composer-attach-input');

    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      expect(mockToastWarning).toHaveBeenCalledWith('.env not supported (dotfile).');
    });
  });

  it('warns when extensionless files such as Makefile are selected', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));

    render(<ComposerFooter conversation={conversation} />);

    const file = new File(['all:'], 'Makefile', { type: '' });
    const input = screen.getByTestId('composer-attach-input');

    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      expect(mockToastWarning).toHaveBeenCalledWith('Makefile not supported (extensionless file).');
    });
  });

  it('rejects dotfiles masquerading as images', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));

    render(<ComposerFooter conversation={conversation} />);

    const file = new File(['png-bytes'], '.env', { type: 'image/png' });
    const input = screen.getByTestId('composer-attach-input');

    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      expect(mockToastWarning).toHaveBeenCalledWith('.env not supported (dotfile).');
    });
  });

  it('rejects extensionless files masquerading as images', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));

    render(<ComposerFooter conversation={conversation} />);

    const file = new File(['png-bytes'], 'Makefile', { type: 'image/png' });
    const input = screen.getByTestId('composer-attach-input');

    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      expect(mockToastWarning).toHaveBeenCalledWith('Makefile not supported (extensionless file).');
    });
  });

  it('renders file chips with name, size, and status for non-image attachments', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ path: '/tmp/overdeck-attached.md' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    render(<ComposerFooter conversation={conversation} />);

    const file = new File(['# notes content'], 'notes.md', { type: 'text/markdown' });
    const input = screen.getByTestId('composer-attach-input');

    fireEvent.change(input, { target: { files: [file] } });

    expect(await screen.findByText('notes.md')).toBeInTheDocument();
    expect(screen.getByText(/Uploaded/)).toBeInTheDocument();
    expect(screen.getByText('· 15 B')).toBeInTheDocument();
  });

  it('drops images on non-vision models while still allowing text attachments', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/upload-image')) {
        return new Response(JSON.stringify({ path: '/tmp/overdeck-dropped.md' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/settings/claude-auth')) {
        return Promise.resolve(new Response(JSON.stringify({ loggedIn: true, hasAnthropicApiKey: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    vi.mocked(modelSupportsImages).mockReturnValue(false);
    vi.mocked(findModelDef).mockReturnValue({ name: 'GLM-5.3' } as ReturnType<typeof findModelDef>);

    render(<ComposerFooter conversation={conversation} />);

    const image = new File(['png-bytes'], 'drop-image.png', { type: 'image/png' });
    const text = new File(['# notes'], 'drop-notes.md', { type: 'text/markdown' });

    fireEvent.drop(screen.getByTestId('composer-editor'), {
      dataTransfer: { files: [image, text], items: [{ kind: 'file', type: image.type }, { kind: 'file', type: text.type }] },
    });

    await waitFor(() => {
      expect(mockToastWarning).toHaveBeenCalledWith(
        "GLM-5.3 can't read images — image not attached. Switch to a vision-capable model to send images.",
      );
    });

    expect(await screen.findByText('drop-notes.md')).toBeInTheDocument();
    expect(screen.queryByText('drop-image.png')).not.toBeInTheDocument();
  });

  it('drops images with empty MIME type on non-vision models', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/upload-image')) {
        return new Response(JSON.stringify({ path: '/tmp/overdeck-dropped.md' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/settings/claude-auth')) {
        return Promise.resolve(new Response(JSON.stringify({ loggedIn: true, hasAnthropicApiKey: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    vi.mocked(modelSupportsImages).mockReturnValue(false);
    vi.mocked(findModelDef).mockReturnValue({ name: 'GLM-5.3' } as ReturnType<typeof findModelDef>);

    render(<ComposerFooter conversation={conversation} />);

    const image = new File(['png-bytes'], 'drop-image.png', { type: '' });

    fireEvent.drop(screen.getByTestId('composer-editor'), {
      dataTransfer: { files: [image], items: [{ kind: 'file', type: image.type }] },
    });

    await waitFor(() => {
      expect(mockToastWarning).toHaveBeenCalledWith(
        "GLM-5.3 can't read images — image not attached. Switch to a vision-capable model to send images.",
      );
    });

    expect(screen.queryByText('drop-image.png')).not.toBeInTheDocument();
  });

  it('accepts all allowed file kinds on vision models', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/upload-image')) {
        return new Response(JSON.stringify({ path: '/tmp/overdeck-mixed.png' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/settings/claude-auth')) {
        return Promise.resolve(new Response(JSON.stringify({ loggedIn: true, hasAnthropicApiKey: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    vi.mocked(modelSupportsImages).mockReturnValue(true);

    render(<ComposerFooter conversation={conversation} />);

    const image = new File(['png-bytes'], 'drop-image.png', { type: 'image/png' });

    fireEvent.drop(screen.getByTestId('composer-editor'), {
      dataTransfer: { files: [image], items: [{ kind: 'file', type: image.type }] },
    });

    expect(await screen.findByText('drop-image.png')).toBeInTheDocument();
  });
});

describe('ComposerFooter input-target notice (PAN-4268)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetComposerStore();
    storedEffort.value = 'medium';
    editorState.text = '';
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('names the subagent receiving typed input', () => {
    render(<ComposerFooter conversation={conversation} subagentNotice={{ description: 'Counter run' }} />);

    expect(screen.getByText('Typed messages are going to subagent "Counter run", not the main agent.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send to main' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send anyway' })).not.toBeInTheDocument();
  });

  it('sends the typed draft once through the normal send path when Send to main is clicked', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));

    render(<ComposerFooter conversation={conversation} subagentNotice={{ description: 'Counter run' }} />);

    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send to main' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/conversations/test-conv/message',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/message'))).toHaveLength(1);
  });

  it('disables Send to main with an empty draft', () => {
    render(<ComposerFooter conversation={conversation} subagentNotice={{ description: 'Counter run' }} />);

    expect(screen.getByRole('button', { name: 'Send to main' })).toBeDisabled();
  });

  it('renders no notice without a subagent input target', () => {
    const { container } = render(<ComposerFooter conversation={conversation} subagentNotice={null} />);

    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(container.textContent ?? '').not.toMatch(/may\s+route/);
    expect(screen.queryByRole('button', { name: 'Send to main' })).not.toBeInTheDocument();
  });
});

// PAN-6057 WI-32: compact-and-send on an idle conversation with an expired prompt cache.
describe('ComposerFooter compact and send', () => {
  const idleLargeUsage = {
    usedTokens: 250_000, maxTokens: 1_000_000, usedPercentage: 25, remainingTokens: 750_000, remainingPercentage: 75, activeBytes: 0,
    lastTurnAt: new Date(Date.now() - 90 * 60_000).toISOString(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetComposerStore();
    editorState.text = '';
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/message')) return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (url.includes('/compact-and-send')) return new Response(JSON.stringify({ accepted: true }), { status: 202, headers: { 'Content-Type': 'application/json' } });
      if (url.includes('/api/settings/claude-auth')) return new Response(JSON.stringify({ loggedIn: true, hasAnthropicApiKey: false }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      throw new Error(`Unexpected fetch: ${url}`);
    }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('offers the toggle on Keep and labels the send Compact and send once Compact is chosen (compact-send-ui.ac1)', () => {
    render(<ComposerFooter conversation={{ ...conversation, harness: 'claude-code' }} contextWindowUsage={idleLargeUsage} />);
    expect(screen.getByRole('button', { name: 'Keep 250k' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByTestId('compact-send-label')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Compact 250k' }));
    expect(screen.getByTestId('compact-send-label')).toHaveTextContent('Compact and send');
  });

  it('sends through the normal message route on Keep (compact-send-ui.ac3)', async () => {
    render(<ComposerFooter conversation={{ ...conversation, harness: 'claude-code' }} contextWindowUsage={idleLargeUsage} />);
    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: 'next step' } });
    fireEvent.click(screen.getByTitle('Send message (Enter)'));
    const fetchMock = vi.mocked(fetch);
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/message'))).toBe(true));
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('compact-and-send'))).toBe(false);
  });

  it('posts to compact-and-send when Compact is chosen', async () => {
    render(<ComposerFooter conversation={{ ...conversation, harness: 'claude-code' }} contextWindowUsage={idleLargeUsage} />);
    fireEvent.click(screen.getByRole('button', { name: 'Compact 250k' }));
    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: 'next step' } });
    fireEvent.click(screen.getByTitle('Compact and send'));
    const fetchMock = vi.mocked(fetch);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/conversations/test-conv/compact-and-send',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ message: 'next step' }) }),
    ));
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/message'))).toBe(false);
  });
});
