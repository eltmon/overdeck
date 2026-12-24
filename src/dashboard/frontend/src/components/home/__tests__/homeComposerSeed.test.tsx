/** PAN-6033 WI-8 — a starter chip's text lands in the Home composer (checkpoint C-1, editor shape). */
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HomeComposer } from '../HomeComposer';
import { useHomeComposerSeed } from '../homeComposerSeed';
import { applyDefaultConversationModel } from '../../chat/defaultConversationModel';

// The prompt editor is stubbed as in HomeComposer.test.tsx (PAN-6032 D-10).
const { editorState } = vi.hoisted(() => ({
  editorState: {
    text: '',
    focus: vi.fn(),
    props: null as null | { onCommandKeyDown: (key: 'Enter' | 'SteerEnter') => void },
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
    const paragraph = { text: '', append: (node: { text: string }) => { paragraph.text = node.text; return paragraph; } };
    return paragraph;
  },
  $createTextNode: (text: string) => ({ text }),
  $getSelection: () => null,
  $isRangeSelection: () => false,
}));

vi.mock('../../chat/ComposerPromptEditor', () => ({
  ComposerPromptEditor: (props: {
    editorRef: { current: unknown };
    contentEditableTestId?: string;
    onCommandKeyDown: (key: 'Enter' | 'SteerEnter') => void;
  }) => {
    editorState.props = props;
    props.editorRef.current = {
      read: (callback: () => void) => callback(),
      update: (callback: () => void) => callback(),
      focus: editorState.focus,
    };
    return <div data-testid={props.contentEditableTestId}>{editorState.text}</div>;
  },
}));

vi.mock('../../chat/VoiceWidget', () => ({ VoiceWidget: () => null }));
vi.mock('../../../lib/selectors/agentsWorking', () => ({
  useAgentsWorking: () => ({ count: 0, byRole: {}, rows: [] }),
}));

const assignMock = vi.fn();

beforeEach(() => {
  editorState.text = '';
  editorState.props = null;
  editorState.focus.mockClear();
  localStorage.clear();
  sessionStorage.clear();
  useHomeComposerSeed.setState({ seed: null });
  applyDefaultConversationModel('claude-opus-4-6');
  Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, assign: assignMock } });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/registered-projects') return Response.json([]);
    if (url === '/api/prerequisites') return Response.json({ platform: 'linux', allRequiredFound: true, checks: [] });
    if (url === '/api/settings/available-models') return Response.json({});
    if (url === '/api/settings') return Response.json({ models: { default_conversation_model: 'claude-opus-4-6' } });
    if (url === '/api/settings/openrouter/models') return Response.json({ models: [], favorites: [] });
    if (url === '/api/issues/resource-allocated?scan=1&kept=1') return Response.json([]);
    if (url === '/api/conversations' && init?.method === 'POST') return Response.json({ name: 'conv-seed' });
    return Response.json({});
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useHomeComposerSeed', () => {
  it('request stores the text with a new nonce; clear resets it', () => {
    useHomeComposerSeed.getState().request('Find and fix a failing test');
    const first = useHomeComposerSeed.getState().seed;
    expect(first?.text).toBe('Find and fix a failing test');
    useHomeComposerSeed.getState().request('Find and fix a failing test');
    expect(useHomeComposerSeed.getState().seed?.nonce).toBe((first?.nonce ?? 0) + 1);
    useHomeComposerSeed.getState().clear();
    expect(useHomeComposerSeed.getState().seed).toBeNull();
  });

  it('puts the requested text in the mounted composer and sends it on Enter', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <HomeComposer mode="simple" />
      </QueryClientProvider>,
    );
    act(() => useHomeComposerSeed.getState().request('Find and fix a failing test'));
    await waitFor(() => expect(screen.getByTestId('home-composer-input')).toHaveTextContent('Find and fix a failing test'));
    expect(editorState.focus).toHaveBeenCalled();
    expect(useHomeComposerSeed.getState().seed).toBeNull();

    act(() => editorState.props?.onCommandKeyDown('Enter'));
    await waitFor(() => expect(assignMock).toHaveBeenCalledWith('/conv/conv-seed'));
    const call = vi.mocked(fetch).mock.calls.find(([url]) => String(url) === '/api/conversations')!;
    expect(JSON.parse(String(call[1]!.body)).message).toBe('Find and fix a failing test');
  });
});
