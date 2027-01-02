/** PAN-8315, PAN-8320: the first screen, its box, the list of what was made, and the way to the full Overdeck. The prompt editor is a textarea here. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationStartWait, HomeViewState, MadeThing, MadeThings, StartAccountReport, WaitingStart } from '@overdeck/contracts';

import { applyDefaultConversationModel } from '../../../chat/defaultConversationModel';
import type { ComposerPromptEditorProps } from '../../../chat/ComposerPromptEditor';
import { HOME_VIEW_QUERY_KEY } from '../../../../lib/homeView';
import { WAITING_START_QUERY_KEY } from '../../../../lib/waitingStart';
import { useLoopPopupHold } from '../../../../lib/loop/loopPopupHold';
import { resetFirstMessages } from '../../../../lib/firstMessage';
import { HomeComposer } from '../../HomeComposer';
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
const ASK: ConversationStartWait = { state: 'needs-you', line: 'Which account do you have?', action: { kind: 'account' } };
const WAITING: WaitingStart = { name: 'conv-1', text: 'A small game', wait: ASK, account: 'claude', canChangeAccount: true };
const assign = vi.fn();
let answers: Record<string, () => Response | Promise<Response>>;
let finePointer: boolean;

const box = () => screen.getByRole('textbox', { name: 'What would you like to make?' });
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });
const press = (key: 'Enter' | 'SteerEnter') => act(() => editor.props!.onCommandKeyDown(key));
const posts = () => vi.mocked(fetch).mock.calls
  .filter(([url]) => String(url) === '/api/conversations')
  .map(([, init]) => JSON.parse(String(init!.body)) as Record<string, unknown>);

const NOTHING: MadeThings = { things: [], here: true };

/** `known`: the list is there at once, so the page does not wait for it. */
function show(ui = <SimpleHome />, known: MadeThings | null = NOTHING): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  if (known) client.setQueryData(['made-things'], known);
  render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  return client;
}

const report = (startAccount: Partial<StartAccountReport> | null = {}, signIn = 'missing') => () => Response.json({
  platform: 'linux', allRequiredFound: true, checks: [],
  codingAgents: { state: 'ready', defaultModel: null, defaultHarness: null, signInHarness: null, agents: [{ harness: 'claude-code', prerequisiteId: 'claude', installed: true, signIn }] },
  startAccount: startAccount && { account: null, signedIn: false, asks: true, offered: ['claude', 'chatgpt', 'google'], ...startAccount },
});

beforeEach(() => {
  editor.text = '';
  editor.focus.mockClear();
  assign.mockClear();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '');
  finePointer = true;
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: fine)' && finePointer, addEventListener() {}, removeEventListener() {} }));
  Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, assign } });
  applyDefaultConversationModel('claude-opus-5-6');
  answers = {
    '/api/prerequisites': report(),
    '/api/settings': () => Response.json({ models: { default_conversation_model: 'claude-opus-5-6' } }),
    '/api/disk-alert': () => Response.json({ level: 'ok' }),
    '/api/prereqs/installs': () => Response.json({ targets: {} }),
    '/api/registered-projects': () => Response.json([{ key: 'shop', name: 'shop', path: '/shop' }]),
    '/api/conversations': () => Response.json({ name: 'conv-1' }),
    '/api/conversations/pending-input': () => Response.json([]),
    '/api/home-view': () => Response.json(EVERYTHING),
    '/api/waiting-start': () => Response.json({ waiting: null }),
    '/api/things': () => Response.json(NOTHING),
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
    expect(await screen.findByText('You need a Claude, ChatGPT or Google account. We ask for it next.')).toBeVisible();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('What would you like to make?');
    expect(box()).toHaveAttribute('placeholder', 'Say it in your own words');
    expect(screen.getAllByRole('button').map((button) => button.textContent))
      .toEqual(['Show everything', 'Send', 'A small game', 'A web page', 'I need help']);
  });

  it('names the account that the message goes to', async () => {
    answers['/api/prerequisites'] = report({ account: 'chatgpt', signedIn: true, asks: false });
    show();
    expect(await screen.findByText('You are signed in with ChatGPT.')).toBeVisible();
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

describe('once something was made', () => {
  const GAME: MadeThing = {
    conversation: 'conv-9', name: 'Space game', kind: 'game', startedAt: new Date().toISOString(),
    hasPage: true, working: false, needsTerminal: false, picture: null, pictureComes: false,
  };
  const MADE: MadeThings = { things: [GAME], here: true };
  const heading = () => screen.queryByRole('heading', { level: 1 })?.textContent;
  /** The list, when the test lets it come. */
  const held = () => {
    let reply!: (response: Response) => void;
    answers['/api/things'] = () => new Promise<Response>((resolve) => { reply = resolve; });
    return (response: Response) => act(async () => { reply(response); });
  };

  it('welcomes the person, with the same box, the list and where it is kept', async () => {
    answers['/api/things'] = () => Response.json(MADE);
    show(<SimpleHome />, null);
    expect(await screen.findByRole('heading', { level: 1, name: 'Welcome back.' })).toBeVisible();
    expect(box()).toHaveAttribute('placeholder', 'What would you like to make?');
    expect(screen.getByRole('link', { name: 'Space game Made today Play' })).toHaveAttribute('href', '/conv/conv-9');
    expect(screen.getByText('Kept on this computer')).toBeVisible();
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Show everything', 'Send']);
    expect(screen.queryByText(/account/)).toBeNull();
  });

  it.each([['something', MADE, 'Welcome back.'], ['nothing', NOTHING, 'What would you like to make?']])(
    'shows no heading before it knows that %s was made', async (_what, list, title) => {
      const answer = held();
      show(<SimpleHome />, null);
      await act(async () => {});
      expect(heading()).toBeUndefined();
      expect(screen.queryByRole('textbox')).toBeNull();
      // No window of a question either: a tile may show it.
      expect(useLoopPopupHold.getState().all).toBe(true);
      await answer(Response.json(list));
      await waitFor(() => expect(heading()).toBe(title));
      expect(useLoopPopupHold.getState().all).toBe(false);
    });

  it('asks the question of the first day when the list cannot be read', async () => {
    answers['/api/things'] = () => Response.json({ error: 'EACCES' }, { status: 500 });
    show(<SimpleHome />, null);
    await waitFor(() => expect(heading()).toBe('What would you like to make?'));
    expect(screen.queryByText(/EACCES/)).toBeNull();
  });

  it('waits 3 seconds at most, and a list that comes then keeps the box and its text', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const answer = held();
      show(<SimpleHome />, null);
      await act(() => vi.advanceTimersByTimeAsync(2_500));
      expect(heading()).toBeUndefined();
      await act(() => vi.advanceTimersByTimeAsync(600));
      expect(heading()).toBe('What would you like to make?');
      const before = box();
      type('A quiz');
      editor.focus.mockClear();
      await answer(Response.json(MADE));
      await waitFor(() => expect(heading()).toBe('Welcome back.'));
      expect(box()).toBe(before);
      expect(box()).toHaveValue('A quiz');
      expect(editor.focus).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('still answers a call for help, and shows a message that waits instead of the list', async () => {
    answers['/api/things'] = () => Response.json(MADE);
    show(<SimpleHome />, MADE);
    type('help');
    press('Enter');
    expect(heading()).toBe('Yes. I am already doing it.');
    expect(screen.queryByText('Made so far')).toBeNull();
    cleanup();
    window.history.replaceState(null, '');
    answers['/api/waiting-start'] = () => Response.json({ waiting: WAITING });
    show(<SimpleHome />, MADE);
    expect(await screen.findByRole('heading', { name: 'Which account do you have?' })).toBeVisible();
    expect(screen.queryByText('Made so far')).toBeNull();
  });

  it('counts only the questions that no tile shows', async () => {
    answers['/api/things'] = () => Response.json(MADE);
    answers['/api/conversations/pending-input'] = () => Response.json(['conv-9', 'conv-other'].map((name) => ({
      name, pendingAskUserQuestion: { toolUseId: `t-${name}`, questions: [{ question: 'Which color?', header: 'Color', options: [] }], askedAt: '2027-01-01T09:00:00.000Z' },
    })));
    show(<SimpleHome />, MADE);
    expect(await screen.findByRole('link', { name: 'Space game It has a question for you Answer' })).toBeVisible();
    expect(screen.getByRole('button', { name: '1 question waits for you' })).toBeVisible();
  });
});

describe('a message that waits', () => {
  const question = () => screen.findByRole('heading', { name: 'Which account do you have?' });
  const reads = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === '/api/waiting-start').length;
  const send = () => {
    answers['/api/conversations'] = () => Response.json({ name: 'conv-1', startWait: ASK }, { status: 201 });
    type('A small game');
    press('Enter');
  };

  it('stays on Home after Send, with the sentence above the question', async () => {
    show();
    answers['/api/waiting-start'] = () => Response.json({ waiting: WAITING });
    send();
    expect(await question()).toBeVisible();
    expect(screen.getByText('A small game')).toBeVisible();
    expect(screen.getByText('Your message is saved')).toBeVisible();
    await waitFor(() => expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Show everything', 'Continue with ClaudeNeeds a paid plan', 'Continue with ChatGPTThe account you use for ChatGPT',
      'Continue with GoogleMay also work without paying. 18 or older, not in every country', 'I have none of these',
    ]));
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(assign).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('overdeck:waiting-start')).toBe('conv-1');
    expect(posts()).toHaveLength(1);
  });

  it('opens the conversation when a fresh answer says that the message has gone out', async () => {
    answers['/api/waiting-start'] = () => Response.json({ waiting: WAITING });
    const client = show();
    await question();
    answers['/api/waiting-start'] = () => Response.json({ waiting: null });
    act(() => { client.setQueryData(WAITING_START_QUERY_KEY, { waiting: null }); });
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/conv/conv-1'));
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(sessionStorage.getItem('overdeck:waiting-start')).toBeNull();
  });

  it('does not leave for an answer from before the Send', async () => {
    answers['/api/waiting-start'] = () => Response.json({ waiting: WAITING });
    const client = show();
    await question();
    const before = reads();
    act(() => { client.setQueryData(WAITING_START_QUERY_KEY, { waiting: null }); });
    await waitFor(() => expect(reads()).toBe(before + 1));
    await waitFor(() => expect(client.getQueryData(WAITING_START_QUERY_KEY)).toEqual({ waiting: WAITING }));
    expect(await question()).toBeVisible();
    expect(assign).not.toHaveBeenCalled();
  });

  it('shows neither the box nor a state after a reload until the server has answered', async () => {
    let reply = (_response: Response) => {};
    answers['/api/waiting-start'] = () => new Promise<Response>((resolve) => { reply = resolve; });
    sessionStorage.setItem('overdeck:waiting-start', 'conv-1');
    show();
    await screen.findByRole('button', { name: 'Show everything' });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText('Your message is saved')).toBeNull();
    answers['/api/waiting-start'] = () => Response.json({ waiting: null });
    reply(Response.json({ waiting: null }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/conv/conv-1'));
  });

  it('shows the box at once when nothing was sent, before the server has answered', () => {
    answers['/api/waiting-start'] = () => new Promise<Response>(() => {});
    show();
    expect(box()).toBeVisible();
  });

  it('shows the message of another window', async () => {
    answers['/api/waiting-start'] = () => Response.json({ waiting: WAITING });
    show();
    expect(await question()).toBeVisible();
  });

  it('"Show everything" opens the conversation, after the view was stored', async () => {
    answers['/api/waiting-start'] = () => Response.json({ waiting: WAITING });
    answers['/api/home-view'] = () => Response.json({}, { status: 500 });
    show();
    await question();
    fireEvent.click(screen.getByRole('button', { name: 'Show everything' }));
    await screen.findByRole('alert');
    expect(assign).not.toHaveBeenCalled();
    answers['/api/home-view'] = () => Response.json(EVERYTHING);
    fireEvent.click(screen.getByRole('button', { name: 'Show everything' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/conv/conv-1'));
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
    answers['/api/prerequisites'] = report({ account: 'claude', signedIn: true, asks: false }, 'ok');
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
    show();
    fireEvent.click(screen.getByRole('button', { name: 'I need help' }));
    cleanup();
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
