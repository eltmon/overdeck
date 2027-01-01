/** PAN-8315: the first screen, its box, and the way to the full Overdeck. The prompt editor is a textarea here. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HomeViewState } from '@overdeck/contracts';

import { applyDefaultConversationModel } from '../../../chat/defaultConversationModel';
import type { ComposerPromptEditorProps } from '../../../chat/ComposerPromptEditor';
import { HOME_VIEW_QUERY_KEY } from '../../../../lib/homeView';
import { resetFirstMessages } from '../../../../lib/firstMessage';
import { HomeComposer } from '../../HomeComposer';
import type { CodingAgentStatus } from '../../setUpReport';
import { SimpleHome } from '../SimpleHome';

const { editor } = vi.hoisted(() => ({ editor: { text: '', focus: vi.fn(), props: null as ComposerPromptEditorProps | null } }));

vi.mock('lexical', () => ({
  $getRoot: () => ({
    getTextContent: () => editor.text,
    clear: () => { editor.text = ''; },
    append: (paragraph: { text: string }) => { editor.text = paragraph.text; },
  }),
  $createParagraphNode: () => {
    const paragraph = { text: '', append: (node: { text: string }) => { paragraph.text = node.text; return paragraph; } };
    return paragraph;
  },
  $createTextNode: (text: string) => ({ text }),
  $getSelection: () => null,
  $isRangeSelection: () => false,
}));
vi.mock('../../../chat/ComposerPromptEditor', () => ({
  ComposerPromptEditor: (props: ComposerPromptEditorProps) => {
    editor.props = props;
    (props.editorRef as { current: unknown }).current = {
      read: (run: () => void) => run(), update: (run: () => void) => run(), focus: editor.focus,
    };
    return (
      <textarea
        aria-label={props.aria?.label}
        placeholder={props.placeholder}
        disabled={props.disabled}
        onChange={(event) => { editor.text = event.target.value; props.onChange?.(event.target.value); }}
      />
    );
  },
}));
vi.mock('../../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

const EVERYTHING: HomeViewState = { view: 'everything', choice: { view: 'everything', at: '2026-12-31T10:00:00.000Z' }, answered: false, offerSimple: false };
const assign = vi.fn();
let answers: Record<string, () => Response | Promise<Response>>;
let finePointer: boolean;

const box = () => screen.getByRole('textbox', { name: 'What would you like to make?' });
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });
const press = (key: 'Enter' | 'SteerEnter') => act(() => editor.props!.onCommandKeyDown(key));
const posts = () => vi.mocked(fetch).mock.calls
  .filter(([url]) => String(url) === '/api/conversations')
  .map(([, init]) => JSON.parse(String(init!.body)) as Record<string, unknown>);

function show(ui = <SimpleHome />): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  return client;
}

const report = (agents: Partial<CodingAgentStatus>[], defaultHarness: string | null) => () => Response.json({
  platform: 'linux', allRequiredFound: true, checks: [],
  codingAgents: { state: 'ready', defaultModel: null, defaultHarness, signInHarness: null, agents },
});

beforeEach(() => {
  editor.text = '';
  editor.focus.mockClear();
  assign.mockClear();
  localStorage.clear();
  window.history.replaceState(null, '');
  finePointer = true;
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: fine)' && finePointer, addEventListener() {}, removeEventListener() {} }));
  Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, assign } });
  applyDefaultConversationModel('claude-opus-5-6');
  answers = {
    '/api/prerequisites': () => Response.json({ platform: 'linux', allRequiredFound: true, checks: [] }),
    '/api/settings': () => Response.json({ models: { default_conversation_model: 'claude-opus-5-6' } }),
    '/api/disk-alert': () => Response.json({ level: 'ok' }),
    '/api/prereqs/installs': () => Response.json({ targets: {} }),
    '/api/registered-projects': () => Response.json([{ key: 'shop', name: 'shop', path: '/shop' }]),
    '/api/conversations': () => Response.json({ name: 'conv-1' }),
    '/api/conversations/pending-input': () => Response.json([]),
    '/api/home-view': () => Response.json(EVERYTHING),
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const answer = answers[String(input)];
    if (!answer) throw new Error(`Unexpected request: ${String(input)}`);
    return answer();
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetFirstMessages();
});

describe('SimpleHome', () => {
  it('shows one question, one box, three examples, one line and the way to everything', async () => {
    show();
    expect(await screen.findByText('You need a Claude account. We ask for it next.')).toBeVisible();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('What would you like to make?');
    expect(box()).toHaveAttribute('placeholder', 'Say it in your own words');
    expect(screen.getAllByRole('button').map((button) => button.textContent))
      .toEqual(['Show everything', 'Send', 'A small game', 'A web page', 'I need help']);
  });

  it.each([
    ['claude-code', 'claude', 'You are signed in with Claude.'],
    ['codex', 'codex', 'You are signed in with ChatGPT.'],
    ['antigravity', 'agy', 'You are signed in with Google.'],
    ['pi', 'pi', 'You are signed in.'],
  ])('names the account of %s', async (harness, prerequisiteId, line) => {
    answers['/api/prerequisites'] = report([{ harness, prerequisiteId, signIn: 'ok' }], harness);
    show();
    expect(await screen.findByText(line)).toBeVisible();
    expect(screen.queryByText(/account/)).toBeNull();
  });

  it('shows a question that waits, but not beside the answer to a call for help', async () => {
    answers['/api/conversations/pending-input'] = () => Response.json([{
      name: 'conv-1', pendingAskUserQuestion: { toolUseId: 't', questions: [{ question: 'Which color?', header: 'Color', options: [] }], askedAt: '2027-01-01T09:00:00.000Z' },
    }]);
    show();
    expect(await screen.findByRole('button', { name: '1 question waits for you' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'I need help' }));
    expect(screen.queryByRole('button', { name: '1 question waits for you' })).toBeNull();
  });

  it.each([
    ['codex', 'codex', 'You need a ChatGPT account. We ask for it next.'],
    ['pi', 'pi', 'You need an account. We ask for it next.'],
  ])('asks only for the account that %s needs', async (harness, prerequisiteId, line) => {
    answers['/api/prerequisites'] = report([{ harness, prerequisiteId, signIn: 'missing' }], harness);
    show();
    expect(await screen.findByText(line)).toBeVisible();
  });

  it('does not claim a sign-in that nobody could check, nor one of another program', async () => {
    answers['/api/prerequisites'] = report([
      { harness: 'claude-code', prerequisiteId: 'claude', signIn: 'unchecked' }, { harness: 'codex', prerequisiteId: 'codex', signIn: 'ok' },
    ], null);
    show();
    expect(await screen.findByText(/^You need a Claude/)).toBeVisible();
  });

  it('an example fills the box, takes the focus and sends nothing', async () => {
    show();
    editor.focus.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'A web page' }));
    await waitFor(() => expect(editor.text).toBe('A web page about my garden'));
    expect(editor.focus).toHaveBeenCalled();
    expect(posts()).toEqual([]);
  });

  it('stores the choice, and writes the answer where every reader of the view looks', async () => {
    const client = show();
    fireEvent.click(screen.getByRole('button', { name: 'Show everything' }));
    await waitFor(() => expect(client.getQueryData(HOME_VIEW_QUERY_KEY)).toEqual(EVERYTHING));
    const [, init] = vi.mocked(fetch).mock.calls.find(([url]) => String(url) === '/api/home-view')!;
    expect(init).toMatchObject({ method: 'PUT', body: '{"view":"everything"}' });
  });

  it('says when the choice could not be stored, and changes nothing', async () => {
    answers['/api/home-view'] = () => Response.json({ error: 'EACCES /home/x' }, { status: 500 });
    const client = show();
    fireEvent.click(screen.getByRole('button', { name: 'Show everything' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/^That did not work\. Try again\.$/);
    expect(client.getQueryData(HOME_VIEW_QUERY_KEY)).toBeUndefined();
  });
});

describe('the plain box', () => {
  it.each(['Enter', 'SteerEnter'] as const)('%s sends the text with the claim, the default model and no project', async (key) => {
    localStorage.setItem('overdeck:talk-project', 'shop');
    show();
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url) === '/api/registered-projects')).toBe(true));
    type('A small game');
    press(key);
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/conv/conv-1'));
    expect(posts()).toEqual([expect.objectContaining({ message: 'A small game', model: 'claude-opus-5-6', homeView: 'simple' })]);
    expect(posts()[0]).not.toHaveProperty('projectKey');
    expect(localStorage.getItem('overdeck:talk-project')).toBe('shop');
    expect(editor.text).toBe('');
  });

  it('Send with an empty box only shows where to write', () => {
    show();
    editor.focus.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(editor.focus).toHaveBeenCalled();
    expect(posts()).toEqual([]);
  });

  it('offers no commands, skills, files or Codex key', () => {
    show();
    expect(editor.props).toMatchObject({ slashCommandsEnabled: false, fileRootId: null });
    expect(editor.props!.skillContext).toBeUndefined();
    expect(editor.props!.onShiftCommandEnter).toBeUndefined();
  });

  it('keeps the text and hides the reason when the server refuses it', async () => {
    answers['/api/conversations'] = () => Response.json({ error: 'spawn claude ENOENT' }, { status: 500 });
    show();
    type('A small game');
    press('Enter');
    expect(await screen.findByRole('alert')).toHaveTextContent(/^Overdeck could not take your message\. It is still in the box\. Try again\.$/);
    expect(editor.text).toBe('A small game');
    expect(assign).not.toHaveBeenCalled();
  });

  it('asks for the model again when none was known yet, so the next Send goes out', async () => {
    let model: string | undefined;
    answers['/api/settings'] = () => Response.json({ models: { default_conversation_model: model } });
    applyDefaultConversationModel('');
    show();
    type('A small game');
    press('Enter');
    expect(await screen.findByRole('alert')).toHaveTextContent('Overdeck is still starting. Try again soon.');
    expect(posts()).toEqual([]);

    model = 'claude-opus-5-6';
    press('Enter');
    await act(async () => {});
    await waitFor(() => { press('Enter'); expect(posts()).toHaveLength(1); });
    expect(posts()[0]).toMatchObject({ model: 'claude-opus-5-6' });
  });

  it.each<[string, () => void]>([
    ['typed', () => { type('Can you help me set you up?'); press('Enter'); }],
    ['pressed', () => { fireEvent.click(screen.getByRole('button', { name: 'I need help' })); }],
  ])('answers a call for help that is %s, and comes back to an empty box', async (how, call) => {
    answers['/api/prerequisites'] = report([{ harness: 'claude-code', prerequisiteId: 'claude', installed: true, signIn: 'ok' }], null);
    show();
    call();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Yes. I am already doing it.');
    expect(screen.getByText(how === 'typed' ? 'Can you help me set you up?' : 'I need help')).toBeVisible();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(window.history.state).toMatchObject({ helpAsked: expect.any(String) });
    // happy-dom has no history to go back in; the browser spec presses the real button.
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {
      window.history.replaceState(null, '');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Say what you want to make' }));
    expect(back).toHaveBeenCalledTimes(1);
    back.mockRestore();
    expect(box()).toBeVisible();
    expect(editor.text).toBe('');
    expect(posts()).toEqual([]);
  });

  it('asks its question again after the full view, not the last answer', () => {
    const { unmount } = render(<QueryClientProvider client={new QueryClient()}><SimpleHome /></QueryClientProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'I need help' }));
    unmount();
    show();
    expect(box()).toBeVisible();
  });

  it('does not send what `onText` takes, and empties the box and its draft', async () => {
    const onText = vi.fn((text: string) => text === 'help');
    show(<HomeComposer plain={{ label: 'What would you like to make?', onText }} />);
    localStorage.setItem('conv-draft:home-composer', 'help');
    type('help');
    press('Enter');
    expect(editor.text).toBe('');
    expect(localStorage.getItem('conv-draft:home-composer')).toBeNull();
    expect(posts()).toEqual([]);
    type('A small game');
    press('Enter');
    await waitFor(() => expect(posts()).toHaveLength(1));
  });

  it('takes the focus at the start only with a fine pointer', () => {
    finePointer = false;
    show();
    expect(editor.focus).not.toHaveBeenCalled();
    finePointer = true;
    show();
    expect(editor.focus).toHaveBeenCalled();
  });
});
