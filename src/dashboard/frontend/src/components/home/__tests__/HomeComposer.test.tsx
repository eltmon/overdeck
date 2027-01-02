import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HomeComposer } from '../HomeComposer';
import { applyDefaultConversationModel } from '../../chat/defaultConversationModel';
import { takePendingTerminal } from '../pendingTerminal';
import { seedDiscussPrompt } from '../homeComposerIntents';
import styles from '../../CommandDeck/styles/command-deck.module.css';
import { installShortcutListener, resetShortcutsForTests, useShortcut } from '../../../lib/shortcuts/registry';
import { resetFirstMessages } from '../../../lib/firstMessage';

// PAN-6032 (D-10): the prompt editor is stubbed with a <textarea>, as in
// ComposerFooter.test.tsx; the stub records its props and keyboard callbacks.
const { editorState } = vi.hoisted(() => ({
  editorState: {
    text: '',
    update: vi.fn(),
    focus: vi.fn(),
    props: null as null | {
      slashCommandsEnabled?: boolean;
      excludeConversationOnlyCommands?: boolean;
      skillContext?: unknown;
      onSkillInserted?: (name: string) => void;
      fileRootId?: string | null;
      placeholder?: string;
      onCommandKeyDown: (key: 'Enter' | 'SteerEnter') => void;
      onShiftCommandEnter?: () => void;
    },
  },
}));

vi.mock('lexical', () => ({
  $getRoot: () => ({
    getTextContent: () => editorState.text,
    clear: () => {
      editorState.text = '';
    },
    selectEnd: () => {},
    append: (paragraph: { text: string }) => {
      editorState.text = paragraph.text;
    },
  }),
  $createParagraphNode: () => {
    const paragraph = { text: '', append: (node: { text: string }) => { paragraph.text = node.text; } };
    return paragraph;
  },
  $createTextNode: (text: string) => ({ text }),
  $getSelection: () => null,
  $isRangeSelection: () => false,
}));

vi.mock('../../chat/ComposerPromptEditor', () => ({
  ComposerPromptEditor: (props: {
    editorRef: { current: unknown };
    onChange: (value: string) => void;
    disabled: boolean;
    contentEditableTestId?: string;
    slashCommandsEnabled?: boolean;
    fileRootId?: string | null;
    placeholder?: string;
    onCommandKeyDown: (key: 'Enter' | 'SteerEnter') => void;
    onShiftCommandEnter?: () => void;
  }) => {
    editorState.props = props;
    props.editorRef.current = {
      read: (callback: () => void) => callback(),
      update: (callback: () => void) => {
        editorState.update();
        callback();
      },
      focus: editorState.focus,
    };
    return (
      <textarea
        data-testid={props.contentEditableTestId}
        disabled={props.disabled}
        placeholder={props.placeholder}
        onChange={(event) => {
          editorState.text = event.target.value;
          props.onChange(event.target.value);
        }}
      />
    );
  },
}));

// FR-12: VoiceWidget is mocked to expose its callbacks.
const { voiceWidget } = vi.hoisted(() => ({
  voiceWidget: { props: null as null | { onInsert: (t: string) => void; onSendDirect: (t: string) => void; conversation?: unknown } },
}));
vi.mock('../../chat/VoiceWidget', () => ({
  VoiceWidget: (props: { onInsert: (t: string) => void; onSendDirect: (t: string) => void; conversation?: unknown }) => {
    voiceWidget.props = props;
    return <div data-testid="voice-widget" />;
  },
}));

const { toastMock } = vi.hoisted(() => ({ toastMock: { error: vi.fn(), warning: vi.fn(), success: vi.fn() } }));
vi.mock('sonner', () => ({ toast: toastMock }));

vi.mock('../../../lib/selectors/agentsWorking', () => ({
  useAgentsWorking: () => ({ count: 0, byRole: {}, rows: [] }),
}));

const typeText = (value: string) => fireEvent.change(screen.getByTestId('home-composer-input'), { target: { value } });
const pressEnter = () => act(() => editorState.props!.onCommandKeyDown('Enter'));
const conversationPosts = () =>
  vi.mocked(fetch).mock.calls.filter(([url, init]) => String(url) === '/api/conversations' && init?.method === 'POST');

function renderWithProviders(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

function HomeWithActivityShortcut({ guards }: {
  guards: { paletteOpen: boolean; searchOpen: boolean };
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => installShortcutListener(), []);
  useShortcut({
    id: 'frame.activity-feed', keys: { mac: ']', other: ']' }, scope: 'not-editing',
    label: 'Toggle activity feed', group: 'General',
    when: () => !guards.paletteOpen && !guards.searchOpen,
    run: () => setOpen((wasOpen) => !wasOpen),
  });
  return <><output data-testid="activity-open">{String(open)}</output><HomeComposer /></>;
}

const assignMock = vi.fn();

beforeEach(() => {
  editorState.text = '';
  editorState.props = null;
  editorState.update.mockClear();
  editorState.focus.mockClear();
  sessionStorage.clear();
  localStorage.clear();
  assignMock.mockClear();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...window.location, assign: assignMock },
  });
  applyDefaultConversationModel('claude-opus-4-6');
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/registered-projects') return Response.json([]);
    if (url === '/api/prerequisites') return Response.json({ platform: 'linux', allRequiredFound: true, checks: [] });
    if (url === '/api/settings/available-models') return Response.json({});
    if (url === '/api/settings/openrouter/models') return Response.json({ models: [], favorites: [] });
    if (url === '/api/settings') return Response.json({ models: { default_conversation_model: 'claude-opus-4-6' } });
    if (url === '/api/issues/resource-allocated?scan=1&kept=1') return Response.json([]);
    if (url === '/api/conversations' && init?.method === 'POST') return Response.json({ name: 'conv-e2e' });
    return Response.json({});
  }));
});

afterEach(() => {
  resetShortcutsForTests();
  vi.unstubAllGlobals();
  resetFirstMessages();
});

/** PAN-7143: the stored first-message keys. */
const firstMessageKeys = () => Object.keys(localStorage).filter((key) => key.startsWith('overdeck:first-message:'));

describe('HomeComposer', () => {
  it('leaves the activity shortcut to the registry', async () => {
    const guards = { paletteOpen: false, searchOpen: false };
    renderWithProviders(<HomeWithActivityShortcut guards={guards} />);
    await act(async () => { await Promise.resolve(); });
    const pressBodyShortcut = () => fireEvent.keyDown(document.body, { key: ']', code: 'BracketRight' });
    editorState.update.mockClear();

    pressBodyShortcut();
    expect(screen.getByTestId('activity-open')).toHaveTextContent('true');
    expect(editorState.update).not.toHaveBeenCalled();
    expect(editorState.text).toBe('');

    guards.paletteOpen = true;
    pressBodyShortcut();
    expect(screen.getByTestId('activity-open')).toHaveTextContent('true');
    guards.paletteOpen = false;
    guards.searchOpen = true;
    pressBodyShortcut();
    expect(screen.getByTestId('activity-open')).toHaveTextContent('true');
    guards.searchOpen = false;

    const editor = screen.getByTestId('home-composer-input');
    editor.focus();
    fireEvent.keyDown(editor, { key: ']', code: 'BracketRight' });
    expect(screen.getByTestId('activity-open')).toHaveTextContent('true');
    fireEvent.change(editor, { target: { value: ']' } });
    expect(editorState.text).toBe(']');
  });

  // PAN-7374: the early search box can take the focus between the render that
  // decides on autofocus and the effect that applies it.
  it('leaves the focus in an input that took it in the same commit', () => {
    renderWithProviders(<><HomeComposer /><input aria-label="search" autoFocus /></>);

    expect(screen.getByRole('textbox', { name: 'search' })).toHaveFocus();
    expect(editorState.focus).not.toHaveBeenCalled();
  });

  it('Enter posts the raw message with no projectKey when no projects exist', async () => {
    renderWithProviders(<HomeComposer />);
    typeText('hello there');
    localStorage.setItem('conv-draft:home-composer', 'hello there');
    pressEnter();

    await waitFor(() => expect(assignMock).toHaveBeenCalledWith('/conv/conv-e2e'));
    const call = vi.mocked(fetch).mock.calls.find(([url]) => String(url) === '/api/conversations')!;
    const body = JSON.parse(String(call[1]!.body));
    expect(body.message).toBe('hello there');
    expect(body.projectKey).toBeUndefined();
    expect(body.effort).toBe('high');
    // FR-10: the editor was emptied and the draft removed before leaving Home.
    expect(editorState.update).toHaveBeenCalled();
    expect(editorState.text).toBe('');
    expect(localStorage.getItem('conv-draft:home-composer')).toBeNull();
  });

  it('stores the first message before it leaves Home (PAN-7143)', async () => {
    let storedAtAssign: string | null = null;
    assignMock.mockImplementationOnce(() => { storedAtAssign = localStorage.getItem('overdeck:first-message:conv-e2e'); });
    renderWithProviders(<HomeComposer />);
    typeText('line one\nline two');
    pressEnter();

    await waitFor(() => expect(assignMock).toHaveBeenCalledWith('/conv/conv-e2e'));
    expect(storedAtAssign).not.toBeNull();
    expect(JSON.parse(storedAtAssign!)).toMatchObject({ body: 'line one\nline two', attachments: [] });
  });

  it('sends the chosen effort level in the create payload (PAN-4254)', async () => {
    renderWithProviders(<HomeComposer />);
    fireEvent.click(screen.getByRole('button', { name: /Thinking: high/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Low' }));

    typeText('hello there');
    pressEnter();

    await waitFor(() => expect(assignMock).toHaveBeenCalledWith('/conv/conv-e2e'));
    const call = vi.mocked(fetch).mock.calls.find(([url]) => String(url) === '/api/conversations')!;
    const body = JSON.parse(String(call[1]!.body));
    expect(body.effort).toBe('low');
  });

  it('shows a hint instead of silently no-opping when no model resolves, but not before the models are read', async () => {
    applyDefaultConversationModel('');
    renderWithProviders(<HomeComposer />);
    typeText('hello there');
    pressEnter();

    expect(screen.queryByText('Choose a model to start the conversation.')).toBeNull();
    expect(await screen.findByText('Choose a model to start the conversation.')).toBeVisible();
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url) === '/api/conversations')).toBe(false);
  });

  it('the talk row posts the seeded prompt', async () => {
    renderWithProviders(<HomeComposer />);
    typeText('add dark mode');
    fireEvent.click(screen.getByRole('button', { name: 'Other ways to send' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Talk it through first/ }));

    await waitFor(() => expect(assignMock).toHaveBeenCalledWith('/conv/conv-e2e'));
    const call = vi.mocked(fetch).mock.calls.find(([url]) => String(url) === '/api/conversations')!;
    const body = JSON.parse(String(call[1]!.body));
    expect(body.message).toBe(seedDiscussPrompt('add dark mode'));
    expect(body.message).toContain('do not file anything yet');
    expect(body.message).toContain('add dark mode');
  });

  it('a server error shows and the typed text stays', async () => {
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/conversations' && init?.method === 'POST') {
        return Response.json({ error: 'Conversation service unavailable' }, { status: 503 });
      }
      if (url === '/api/registered-projects') return Response.json([]);
      if (url === '/api/prerequisites') return Response.json({ platform: 'linux', allRequiredFound: true, checks: [] });
      if (url === '/api/settings/available-models') return Response.json({});
      if (url === '/api/settings/openrouter/models') return Response.json({ models: [], favorites: [] });
      if (url === '/api/settings') return Response.json({ models: { default_conversation_model: 'claude-opus-4-6' } });
      if (url === '/api/issues/resource-allocated?scan=1&kept=1') return Response.json([]);
      return Response.json({});
    });
    renderWithProviders(<HomeComposer />);
    const input = screen.getByTestId('home-composer-input');
    typeText('keep this text');
    pressEnter();

    expect(await screen.findByRole('alert')).toHaveTextContent('Conversation service unavailable');
    expect(input).toHaveValue('keep this text');
    expect(editorState.text).toBe('keep this text');
    expect(editorState.update).not.toHaveBeenCalled();
  });

  it('Ctrl+Enter writes the hand-off and opens the no-project deck', async () => {
    renderWithProviders(<HomeComposer />);
    typeText('npm run dev');
    act(() => editorState.props!.onCommandKeyDown('SteerEnter'));

    expect(takePendingTerminal('__no-project__')).toBe('npm run dev');
    expect(assignMock).toHaveBeenCalledWith('/command-deck/__no-project__');
    expect(editorState.text).toBe('');
  });

  it('only spaces posts nothing and writes no terminal (D-6)', () => {
    renderWithProviders(<HomeComposer />);
    typeText('   ');
    pressEnter();
    act(() => editorState.props!.onCommandKeyDown('SteerEnter'));

    expect(conversationPosts()).toHaveLength(0);
    expect(takePendingTerminal('__no-project__')).toBeNull();
    expect(assignMock).not.toHaveBeenCalled();
  });

  it('the Codex chord posts harness codex when Codex is installed (FR-4)', async () => {
    const base = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/prerequisites') {
        return Response.json({ platform: 'linux', allRequiredFound: true, checks: [{ id: 'codex', found: true }] });
      }
      return base(input, init);
    });
    renderWithProviders(<HomeComposer />);
    await screen.findByRole('button', { name: 'Other ways to send' });
    fireEvent.click(screen.getByRole('button', { name: 'Other ways to send' }));
    await screen.findByRole('menuitem', { name: /Ask Codex/ });
    typeText('review this');
    act(() => editorState.props!.onShiftCommandEnter!());

    await waitFor(() => expect(assignMock).toHaveBeenCalledWith('/conv/conv-e2e'));
    const body = JSON.parse(String(conversationPosts()[0]![1]!.body));
    expect(body.harness).toBe('codex');
    expect(body.message).toBe('review this');
  });

  it('the Codex chord posts nothing when Codex is not installed (FR-4)', async () => {
    renderWithProviders(<HomeComposer />);
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url) === '/api/prerequisites')).toBe(true));
    typeText('review this');
    act(() => editorState.props!.onShiftCommandEnter!());

    expect(conversationPosts()).toHaveLength(0);
    expect(assignMock).not.toHaveBeenCalled();
  });

  it('runs the editor with / commands but without @ files when no project exists (FR-8, PAN-6034 FR-1)', () => {
    renderWithProviders(<HomeComposer />);
    expect(editorState.props!.slashCommandsEnabled).not.toBe(false);
    expect(editorState.props!.excludeConversationOnlyCommands).toBe(true);
    expect(editorState.props!.fileRootId).toBeNull();
    expect(editorState.props!.placeholder).toBe('Ask anything, or describe what to build. $ skills, / commands');
  });

  it('offers @ files inside a project (FR-8)', async () => {
    const base = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/registered-projects') return Response.json([{ key: 'alpha', name: 'Alpha', path: '/p/alpha' }]);
      return base(input, init);
    });
    renderWithProviders(<HomeComposer />);
    await waitFor(() => expect(editorState.props!.fileRootId).toBe('project:alpha'));
    expect(editorState.props!.placeholder).toBe('Ask anything, or describe what to build. @ files, $ skills, / commands');
    expect(screen.getByTestId('home-composer-project')).toHaveTextContent('In Alpha');
  });

  describe('hint line (FR-6)', () => {
    function withProject(key: string) {
      const base = vi.mocked(fetch).getMockImplementation()!;
      vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/registered-projects') return Response.json([{ key, path: `/p/${key}` }]);
        return base(input, init);
      });
    }

    it('names the project and lists the terminal chord', async () => {
      withProject('overdeck');
      renderWithProviders(<HomeComposer />);
      const hint = screen.getByTestId('home-composer-hint');
      await waitFor(() => expect(hint).toHaveTextContent('starts a conversation in overdeck'));
      expect(hint).toHaveTextContent('terminal');
    });

    it('names the home folder when no project is chosen', () => {
      renderWithProviders(<HomeComposer />);
      expect(screen.getByTestId('home-composer-hint')).toHaveTextContent('starts a conversation in your home folder');
    });

    it('shows the talk link beside the key hints, and it posts the seeded prompt', async () => {
      renderWithProviders(<HomeComposer />);
      const hint = screen.getByTestId('home-composer-hint');
      const link = within(hint).getByRole('button', { name: 'Not sure yet? Talk it through first' });
      expect(link).toBeDisabled();
      typeText('idea');
      fireEvent.click(link);

      await waitFor(() => expect(assignMock).toHaveBeenCalledWith('/conv/conv-e2e'));
      const body = JSON.parse(String(conversationPosts()[0]![1]!.body));
      expect(body.message).toBe(seedDiscussPrompt('idea'));
    });
  });

  describe('mic (FR-12)', () => {
    it('Voice input opens VoiceWidget inside the card, with no conversation', () => {
      voiceWidget.props = null;
      renderWithProviders(<HomeComposer />);
      expect(screen.queryByTestId('voice-widget')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Voice input' }));
      const card = screen.getByTestId('home-composer-card');
      expect(card).toContainElement(screen.getByTestId('voice-widget'));
      expect(voiceWidget.props!.conversation).toBeUndefined();
    });

    it('direct mode sends the transcript on the conversation route', async () => {
      renderWithProviders(<HomeComposer />);
      fireEvent.click(screen.getByRole('button', { name: 'Voice input' }));
      act(() => voiceWidget.props!.onSendDirect('hi'));

      await waitFor(() => expect(assignMock).toHaveBeenCalledWith('/conv/conv-e2e'));
      const body = JSON.parse(String(conversationPosts()[0]![1]!.body));
      expect(body.message).toBe('hi');
    });

    it('edit mode appends the transcript to the editor text', () => {
      renderWithProviders(<HomeComposer />);
      typeText('first line');
      fireEvent.click(screen.getByRole('button', { name: 'Voice input' }));
      act(() => voiceWidget.props!.onInsert('  spoken  '));
      expect(editorState.text).toBe('first line\nspoken');
      expect(screen.getByRole('button', { name: 'Start a conversation' })).toBeEnabled();
    });

    it('renders the Attach files button first in the toolbar (PAN-6034)', () => {
      renderWithProviders(<HomeComposer />);
      const attach = screen.getByRole('button', { name: 'Attach files' });
      expect(attach.parentElement?.firstElementChild).toBe(attach);
    });
  });

  it('keeps the text and shows an error when the terminal hand-off cannot be stored (PAN-6032)', () => {
    renderWithProviders(<HomeComposer />);
    typeText('npm run dev');
    const setItem = vi.spyOn(window.sessionStorage, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    try {
      act(() => editorState.props!.onCommandKeyDown('SteerEnter'));
    } finally {
      setItem.mockRestore();
    }

    expect(screen.getByRole('alert')).toHaveTextContent('Could not hand the command to a terminal');
    expect(assignMock).not.toHaveBeenCalled();
    expect(editorState.text).toBe('npm run dev');
    expect(editorState.update).not.toHaveBeenCalled();
  });

  // PAN-6034 WI-15: attachments upload to the draft routes before the conversation exists.
  describe('attachments (FR-3, FR-4, FR-17)', () => {
    const DRAFT_UPLOAD = /^\/api\/conversation-drafts\/[0-9a-f-]{36}\/upload-image$/;
    const draftUploads = () => vi.mocked(fetch).mock.calls.filter(([url]) => DRAFT_UPLOAD.test(String(url)));

    function withUploads(respond: (url: string) => Promise<Response>) {
      const base = vi.mocked(fetch).getMockImplementation()!;
      vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (DRAFT_UPLOAD.test(url)) return respond(url);
        return base(input, init);
      });
    }

    function attach(name = 'shot.png') {
      const file = new File([new Uint8Array([137, 80, 78, 71])], name, { type: 'image/png' });
      fireEvent.change(screen.getByTestId('home-composer-attach-input'), { target: { files: [file] } });
    }

    beforeEach(() => {
      toastMock.error.mockClear();
    });

    it('uploads a chosen file to the draft route', async () => {
      withUploads(async () => Response.json({ path: '/h/.overdeck/conversation-attachments/draft-x/a1.png' }));
      renderWithProviders(<HomeComposer />);
      attach();
      await waitFor(() => expect(draftUploads()).toHaveLength(1));
      expect(draftUploads()[0]![1]!.method).toBe('POST');
    });

    it('sends draftId and the uploaded path with the create', async () => {
      withUploads(async () => Response.json({ path: '/h/.overdeck/conversation-attachments/draft-x/a1.png' }));
      renderWithProviders(<HomeComposer />);
      attach();
      await screen.findByText('Uploaded');
      typeText('what is this?');
      pressEnter();

      await waitFor(() => expect(assignMock).toHaveBeenCalledWith('/conv/conv-e2e'));
      const body = JSON.parse(String(conversationPosts()[0]![1]!.body));
      const draftId = String(draftUploads()[0]![0]).split('/')[3];
      expect(body).toMatchObject({ message: 'what is this?', draftId, attachments: ['/h/.overdeck/conversation-attachments/draft-x/a1.png'] });
    });

    it('waits for an upload in flight: no toast and no create (PAN-7160)', async () => {
      withUploads(() => new Promise<Response>(() => {}));
      renderWithProviders(<HomeComposer />);
      attach();
      await waitFor(() => expect(draftUploads()).toHaveLength(1));
      typeText('hello');
      pressEnter();

      expect(screen.getByText('Waiting for 1 upload, then sending')).toBeInTheDocument();
      expect(toastMock.error).not.toHaveBeenCalled();
      expect(conversationPosts()).toHaveLength(0);
    });

    it('sends a failed upload again when Retry is pressed (PAN-7160)', async () => {
      let answers = 0;
      withUploads(async () => (++answers === 1
        ? new Response('', { status: 500 })
        : Response.json({ path: '/h/.overdeck/conversation-attachments/draft-x/a1.png' })));
      renderWithProviders(<HomeComposer />);
      attach();
      fireEvent.click(await screen.findByRole('button', { name: 'Retry upload of shot.png' }));
      expect(await screen.findByText('Uploaded')).toBeInTheDocument();
      expect(draftUploads()).toHaveLength(2);
    });

    it('the terminal route leaves attachments out and says so', async () => {
      withUploads(async () => Response.json({ path: '/h/.overdeck/conversation-attachments/draft-x/a1.png' }));
      renderWithProviders(<HomeComposer />);
      attach();
      await screen.findByText('Uploaded');
      fireEvent.click(screen.getByRole('button', { name: 'Other ways to send' }));
      expect(screen.getByRole('menuitem', { name: /Run in a terminal/ })).toHaveTextContent("A terminal can't read attachments, so they are left out");

      typeText('ls');
      act(() => editorState.props!.onCommandKeyDown('SteerEnter'));
      expect(takePendingTerminal('__no-project__')).toBe('ls');
      expect(conversationPosts()).toHaveLength(0);
    });
  });

  // PAN-6034 WI-16: / commands on Home; a /pan command runs in the new conversation.
  describe('commands (FR-2, FR-16)', () => {
    it('/pan status creates without a message and hands the command to the new conversation', async () => {
      renderWithProviders(<HomeComposer />);
      typeText('/pan status');
      pressEnter();

      await waitFor(() => expect(assignMock).toHaveBeenCalledWith('/conv/conv-e2e'));
      const body = JSON.parse(String(conversationPosts()[0]![1]!.body));
      expect(body).not.toHaveProperty('message');
      expect(localStorage.getItem('conv-draft:conv-e2e')).toBe('/pan status');
      expect(JSON.parse(sessionStorage.getItem('overdeck:pending-composer-command')!)).toMatchObject({ conversationName: 'conv-e2e', command: '/pan status' });
      expect(firstMessageKeys()).toEqual([]);
    });

    it('/pan fork posts nothing and explains why', () => {
      renderWithProviders(<HomeComposer />);
      typeText('/pan fork');
      pressEnter();

      expect(conversationPosts()).toHaveLength(0);
      expect(screen.getByRole('alert')).toHaveTextContent('/pan fork works only inside a conversation that is already open.');
      expect(editorState.text).toBe('/pan fork');
    });
  });

  describe('the project that Home shows (PAN-8034)', () => {
    const chip = () => screen.getByTestId('home-composer-project-slot').textContent;
    /** Home with one project shown, or with all of them. */
    function renderShowing(first?: string) {
      const base = vi.mocked(fetch).getMockImplementation()!;
      vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/registered-projects') return Response.json(['overdeck', 'krux', 'okf'].map((key) => ({ key, path: `/p/${key}` })));
        return base(input, init);
      });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
      const page = (shown?: string) => <QueryClientProvider client={client}><HomeComposer shownProject={shown} /></QueryClientProvider>;
      const view = render(page(first));
      return (shown?: string) => view.rerender(page(shown));
    }
    const pick = async (key: string) => {
      fireEvent.click(within(screen.getByTestId('home-composer-project-slot')).getAllByRole('button')[0]!);
      fireEvent.click(await screen.findByRole('menuitem', { name: new RegExp(`^${key}`) }));
    };

    it('starts the conversation there, and keeps the remembered project', async () => {
      localStorage.setItem('overdeck:talk-project', 'okf');
      const show = renderShowing('krux');
      await waitFor(() => expect(chip()).toContain('krux'));
      typeText('hello');
      pressEnter();
      await waitFor(() => expect(conversationPosts()).toHaveLength(1));
      expect(JSON.parse(String(conversationPosts()[0]![1]!.body)).projectKey).toBe('krux');
      await waitFor(() => expect(assignMock).toHaveBeenCalled());
      expect(localStorage.getItem('overdeck:talk-project')).toBe('okf');
      show();
      expect(chip()).toContain('okf');
    });

    it('gives way to a pick in the box until Home shows another project', async () => {
      const show = renderShowing('krux');
      await waitFor(() => expect(chip()).toContain('krux'));
      await pick('okf');
      expect(chip()).toContain('okf');
      show('overdeck');
      expect(chip()).toContain('overdeck');
    });

    it('takes the usual project when Home shows one that is not registered', async () => {
      renderShowing('gone');
      await waitFor(() => expect(chip()).toContain('overdeck'));
    });
  });

  // PAN-6034 WI-17: the skills list follows the project chip; picks become recents.
  describe('skills (FR-7, FR-12)', () => {
    it('scopes skills to the chosen project, or globally without one', async () => {
      renderWithProviders(<HomeComposer />);
      expect(editorState.props!.skillContext).toEqual({ global: true });
    });

    it('scopes skills to the project key', async () => {
      const base = vi.mocked(fetch).getMockImplementation()!;
      vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/registered-projects') return Response.json([{ key: 'overdeck', path: '/p/overdeck' }]);
        return base(input, init);
      });
      renderWithProviders(<HomeComposer />);
      await waitFor(() => expect(editorState.props!.skillContext).toEqual({ projectKey: 'overdeck' }));
    });

    it('remembers an inserted skill first in the recents', () => {
      localStorage.setItem('overdeck:home-recent-skills', JSON.stringify(['docx']));
      renderWithProviders(<HomeComposer />);
      act(() => editorState.props!.onSkillInserted!('bug-fix'));
      expect(JSON.parse(localStorage.getItem('overdeck:home-recent-skills')!)).toEqual(['bug-fix', 'docx']);
    });
  });

  // PAN-6034 WI-18: picked skills are rewritten for the route and named in the hint.
  describe('picked skills (FR-9, FR-10)', () => {
    function withCodex() {
      const base = vi.mocked(fetch).getMockImplementation()!;
      vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/prerequisites') {
          return Response.json({ platform: 'linux', allRequiredFound: true, checks: [{ id: 'codex', found: true }] });
        }
        return base(input, init);
      });
    }

    function pickBugFix() {
      act(() => editorState.props!.onSkillInserted!('bug-fix'));
      typeText('/bug-fix the login');
    }

    it('Ask Codex sends $bug-fix as a Codex conversation', async () => {
      withCodex();
      renderWithProviders(<HomeComposer />);
      fireEvent.click(await screen.findByRole('button', { name: 'Other ways to send' }));
      await screen.findByRole('menuitem', { name: /Ask Codex/ });
      pickBugFix();
      act(() => editorState.props!.onShiftCommandEnter!());

      await waitFor(() => expect(assignMock).toHaveBeenCalledWith('/conv/conv-e2e'));
      const body = JSON.parse(String(conversationPosts()[0]![1]!.body));
      expect(body.harness).toBe('codex');
      expect(body.message).toBe('$bug-fix the login');
    });

    it('Enter keeps /bug-fix for Claude Code', async () => {
      renderWithProviders(<HomeComposer />);
      pickBugFix();
      pressEnter();

      await waitFor(() => expect(assignMock).toHaveBeenCalledWith('/conv/conv-e2e'));
      expect(JSON.parse(String(conversationPosts()[0]![1]!.body)).message).toBe('/bug-fix the login');
    });

    it('names the skill in the hint line and the route subtitles', async () => {
      withCodex();
      renderWithProviders(<HomeComposer />);
      pickBugFix();
      expect(screen.getByTestId('home-composer-hint')).toHaveTextContent('and runs /bug-fix');
      fireEvent.click(await screen.findByRole('button', { name: 'Other ways to send' }));
      expect(await screen.findByRole('menuitem', { name: /Ask Codex/ })).toHaveTextContent('Sends /bug-fix as $bug-fix');
      expect(screen.getByRole('menuitem', { name: /Run in a terminal/ })).toHaveTextContent('Skills only run in a conversation');
    });
  });

  // PAN-6034 WI-20: Send mode on Home; "when the limit resets" schedules the first message.
  describe('send mode (FR-13, FR-14)', () => {
    const scheduledPosts = () => vi.mocked(fetch).mock.calls.filter(([url, init]) => String(url) === '/api/conversations/conv-e2e/scheduled-messages' && init?.method === 'POST');

    function chooseWhenLimitResets() {
      fireEvent.click(screen.getByRole('button', { name: /^Send:/ }));
      fireEvent.click(screen.getByRole('menuitemradio', { name: /when the limit resets/ }));
    }

    it('shows the Send mode button for Claude Code, enabled without a session', () => {
      renderWithProviders(<HomeComposer />);
      expect(screen.getByRole('button', { name: /^Send: normally/ })).toBeEnabled();
    });

    it('"normally" posts the create with the message as before', async () => {
      renderWithProviders(<HomeComposer />);
      typeText('now please');
      pressEnter();
      await waitFor(() => expect(assignMock).toHaveBeenCalledWith('/conv/conv-e2e'));
      expect(JSON.parse(String(conversationPosts()[0]![1]!.body)).message).toBe('now please');
      expect(scheduledPosts()).toHaveLength(0);
    });

    it('"when the limit resets" creates without a message, then schedules the text', async () => {
      renderWithProviders(<HomeComposer />);
      chooseWhenLimitResets();
      expect(screen.getByTestId('home-composer-hint')).toHaveTextContent('when the limit resets');
      typeText('later please');
      pressEnter();

      await waitFor(() => expect(assignMock).toHaveBeenCalledWith('/conv/conv-e2e'));
      const body = JSON.parse(String(conversationPosts()[0]![1]!.body));
      expect(body.deliverFirstMessage).toBe(false);
      expect(body).not.toHaveProperty('message');
      expect(JSON.parse(String(scheduledPosts()[0]![1]!.body))).toEqual({ message: 'later please' });
      expect(firstMessageKeys()).toEqual([]);
    });

    it('a failed schedule saves the text as the conversation draft and still navigates', async () => {
      const base = vi.mocked(fetch).getMockImplementation()!;
      vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/scheduled-messages')) return Response.json({ error: 'boom' }, { status: 500 });
        return base(input, init);
      });
      renderWithProviders(<HomeComposer />);
      chooseWhenLimitResets();
      typeText('later please');
      pressEnter();

      await waitFor(() => expect(assignMock).toHaveBeenCalledWith('/conv/conv-e2e'));
      expect(localStorage.getItem('conv-draft:conv-e2e')).toBe('later please');
    });
  });

  describe('toolbar row (PAN-6168)', () => {
    it('keeps the toolbar on one row from 570 px of card width', () => {
      renderWithProviders(<HomeComposer />);
      const toolbar = screen.getByTestId('home-composer-toolbar');
      expect(toolbar).toHaveClass('flex-wrap', '@[570px]/home-composer:flex-nowrap');
    });

    it('puts the mic and Send last, inside the actions group', () => {
      renderWithProviders(<HomeComposer />);
      const toolbar = screen.getByTestId('home-composer-toolbar');
      const actions = screen.getByTestId('home-composer-actions');
      expect(toolbar.lastElementChild).toBe(actions);
      expect(within(actions).getByRole('button', { name: 'Voice input' })).toBeInTheDocument();
      expect(within(actions).getByRole('button', { name: 'Start a conversation' })).toBeInTheDocument();
      expect(within(actions).getByRole('button', { name: 'Other ways to send' })).toBeInTheDocument();
    });

    it('renders Thinking and Send mode as collapsible chips', () => {
      renderWithProviders(<HomeComposer />);
      const effortButton = within(screen.getByTestId('home-composer-effort')).getByRole('button', { name: /Thinking: high/ });
      expect(effortButton.querySelector(`.${styles.pickerLabelCompact}`)).toHaveTextContent('Thinking: high');

      const sendModeButton = within(screen.getByTestId('home-composer-send-mode')).getByRole('button', { name: /Send: normally/ });
      expect(sendModeButton.querySelector(`.${styles.pickerLabelCompact}`)).toHaveTextContent('Send: normal');
    });

    it('marks the card as the home-composer container', () => {
      renderWithProviders(<HomeComposer />);
      const card = screen.getByTestId('home-composer-card');
      expect(styles.homeComposerCard).toBeTruthy();
      expect(card.classList.contains(styles.homeComposerCard)).toBe(true);
    });
  });
});

describe('HomeComposer on a default model that is no longer offered (PAN-8044)', () => {
  it('sends the successor of gpt-5.5 and says why', async () => {
    applyDefaultConversationModel('gpt-5.5');
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) =>
      String(input) === '/api/settings' ? Response.json({ models: { default_conversation_model: 'gpt-5.5' } }) : answer(input, init));
    renderWithProviders(<HomeComposer />);
    expect(await screen.findByTestId('retired-model-notice')).toHaveTextContent(/is no longer offered in Overdeck/);
    fireEvent.change(screen.getByTestId('home-composer-input'), { target: { value: 'hello' } });
    act(() => editorState.props!.onCommandKeyDown('Enter'));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
    const post = vi.mocked(fetch).mock.calls.find(([url, init]) => String(url) === '/api/conversations' && init?.method === 'POST');
    expect(JSON.parse(String(post![1]!.body)).model).toBe('gpt-6.2-sol');
  });
});

/** PAN-8267: the stored model of a gateway that answers slowly. */
it('keeps a stored gateway model from the first list to the late one', async () => {
  const MODEL = 'custom:acme/late';
  localStorage.setItem('conv-composer-model', MODEL);
  const others = globalThis.fetch;
  let answerWait!: (response: Response) => void;
  let isAnswered = false;
  const complete = { custom: [{ id: MODEL, name: 'Late row', baseName: 'Late row', costPer1MTokens: null }] };
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/settings/available-models?wait=gateways') return new Promise<Response>((resolve) => { answerWait = resolve; });
    if (url !== '/api/settings/available-models') return others(input, init);
    return Promise.resolve(isAnswered ? Response.json(complete) : Response.json({ anthropic: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6', costPer1MTokens: 15 }] }, { headers: { 'x-overdeck-gateways-pending': '1' } }));
  }));
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  renderWithProviders(<HomeComposer />);
  expect(await screen.findByRole('button', { name: new RegExp(MODEL) })).toBeInTheDocument();
  isAnswered = true;
  answerWait(Response.json(complete));
  expect(await screen.findByRole('button', { name: /Late row/ })).toBeInTheDocument();
  await settle();
  typeText('hello');
  pressEnter();
  await waitFor(() => expect(conversationPosts()).toHaveLength(1));
  expect(JSON.parse(String(conversationPosts()[0]![1]!.body))).toMatchObject({ model: MODEL });
});
