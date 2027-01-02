/** PAN-8317 WI-4: the exact words and buttons of each state of a sign-in, for a saved message and for Help. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SignInProgram, SignInRun, SignInState } from '@overdeck/contracts';
import { HOME_VIEW_FAILED } from '../../../../lib/homeView';
import type { SignIn } from '../../../../lib/signIn';
import { SignInScreen } from '../SignInScreen';

const BANNED = /\bagent|repositor|project|\bgit\b|terminal|api key|command|claude code|codex|antigravity|\bagy\b/i;
const SAVED = 'Your idea is saved.';
const LATER = 'After that, you say what you want to make.';
const OTHER = 'Use another account';
const HINT = 'Did you close the page, or use the wrong account? Open the page again.';
const ONE_MOMENT = 'One moment. Overdeck is getting ready.';
const OFFLINE = 'There is no internet connection right now.';
const PAGE = { address: 'https://auth.openai.com/codex/device', code: 'ABCD-12345' };

/** The way `paste`: the real address is much longer than its host. */
const PASTE_PAGE = { address: `https://claude.ai/oauth/authorize?state=${'a'.repeat(300)}`, code: null };

const act = vi.fn();
const sendCode = vi.fn();
const other = vi.fn();
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

interface Case { way?: SignInState['way']; run?: Partial<SignInRun> | null; program?: SignInProgram; saved?: boolean; more?: Partial<SignIn> }

function show({ way = 'browser', run = null, program = 'claude', saved = true, more = {} }: Case) {
  const state: SignInState = { way, run: run && { state: 'open', offline: false, page: null, codeSent: false, ...run } };
  const signIn: SignIn = { state, reading: false, busy: false, failure: null, openedAgain: false, windowUntil: null, act, sendCode, sending: false, codeRefused: false, ...more };
  const { container } = render(<SignInScreen program={program} signIn={signIn} saved={saved} another={{ busy: false, failed: false, onClick: other }} />);
  // The address of OpenAI's own page has the name of its program in it.
  expect(container.textContent!.replace(PAGE.address, '')).not.toMatch(BANNED);
  return [...container.querySelectorAll('h1, p')].map((node) => node.textContent);
}
const buttons = () => screen.queryAllByRole('button').map((button) => button.textContent);

describe('SignInScreen', () => {
  it.each<[string, Case, string[], string[], string]>([
    ['before a run', {}, ['Now sign in to Claude', 'Your message goes out by itself when you are signed in.'], ['Sign in to Claude', OTHER], 'start'],
    ['a window before a run', { way: 'window', program: 'agy' }, ['Now sign in to Google', 'Your message goes out by itself when you are signed in.'], ['Sign in to Google', OTHER], 'start'],
    ['open', { run: {} },
      ['Finish signing in in your browser', `You sign in on Claude's own page. Overdeck never sees your password. ${SAVED}`, HINT], ['Open the page again', OTHER], 'again'],
    ['open, for ChatGPT', { run: {}, program: 'codex' },
      ['Finish signing in in your browser', `You sign in on ChatGPT's own page. Overdeck never sees your password. ${SAVED}`, HINT], ['Open the page again', OTHER], 'again'],
    ['open, without a message', { run: {}, program: 'agy', saved: false },
      ['Finish signing in in your browser', `You sign in on Google's own page. Overdeck never sees your password. ${LATER}`, HINT], ['Open the page again', OTHER], 'again'],
    ['opened again', { run: {}, more: { openedAgain: true } },
      ['Finish signing in in your browser', `You sign in on Claude's own page. Overdeck never sees your password. ${SAVED}`, 'The page is open again.'], ['Open the page again', OTHER], 'again'],
    ['open without a network', { run: { offline: true } },
      ['Finish signing in in your browser', `You sign in on Claude's own page. Overdeck never sees your password. ${SAVED}`, `${OFFLINE} When it is back, open the page again.`, HINT], ['Open the page again', OTHER], 'again'],
    ['a code', { way: 'code', program: 'codex', run: { page: PAGE } },
      ['Finish signing in in your browser', `You sign in on ChatGPT's own page. Overdeck never sees your password. ${SAVED}`, 'Open this page and type in this code:', PAGE.address, PAGE.code], ['Get a new code', OTHER], 'again'],
    ['a code without a network', { way: 'code', program: 'codex', run: { offline: true } },
      ['Finish signing in in your browser', `You sign in on ChatGPT's own page. Overdeck never sees your password. ${SAVED}`, ONE_MOMENT, `${OFFLINE} When it is back, get a new code.`], ['Get a new code', OTHER], 'again'],
    ['a question', { run: { state: 'asks', offline: true } },
      ['Claude needs an answer from you', `Answer in the window that opens. ${SAVED}`, OFFLINE], ['Open the window', OTHER], 'window'],
    ['failed', { run: { state: 'failed' } },
      ['This did not work, and it is not your fault', `${SAVED} Open the page again, and use the account that you want for Overdeck.`], ['Open the page again', OTHER], 'again'],
    ['failed without a message', { run: { state: 'failed', offline: true }, saved: false },
      ['This did not work, and it is not your fault', `Open the page again, and use the account that you want for Overdeck. ${LATER}`, `${OFFLINE} When it is back, open the page again.`], ['Open the page again', OTHER], 'again'],
    ['a failed code', { way: 'code', program: 'codex', run: { state: 'failed' } },
      ['This did not work, and it is not your fault', `${SAVED} Get a new code, and use the account that you want for Overdeck.`], ['Get a new code', OTHER], 'again'],
    ['a code from the page that is not wanted yet', { way: 'paste', run: {} },
      ['Finish signing in in your browser', `You sign in on Claude's own page. Overdeck never sees your password. ${SAVED}`, ONE_MOMENT], ['Get a new code', OTHER], 'again'],
    ['a code that is on its way', { way: 'paste', program: 'agy', run: { codeSent: true }, saved: false },
      ['Finish signing in in your browser', `You sign in on Google's own page. Overdeck never sees your password. ${LATER}`, ONE_MOMENT], ['Get a new code', OTHER], 'again'],
    ['a code that did not work', { way: 'paste', run: { state: 'failed', codeSent: true } },
      ['This code did not work', `${SAVED} Get a new code, and type it in here.`], ['Get a new code', OTHER], 'again'],
    ['a code that did not work, without a message', { way: 'paste', program: 'agy', run: { state: 'failed', codeSent: true }, saved: false },
      ['This code did not work', `Get a new code, and type it in here. ${LATER}`], ['Get a new code', OTHER], 'again'],
    ['an end before any code', { way: 'paste', run: { state: 'failed' } },
      ['This did not work, and it is not your fault', `${SAVED} Get a new code, and use the account that you want for Overdeck.`], ['Get a new code', OTHER], 'again'],
    ['a question after the code', { way: 'paste', run: { state: 'asks', codeSent: true } },
      ['Claude needs an answer from you', `Answer in the window that opens. ${SAVED}`], ['Open the window', OTHER], 'window'],
    ['timed out', { run: { state: 'timed-out' } },
      ['Nothing came back from your browser', `${SAVED} Overdeck stopped waiting after ten minutes.`], ['Open the page again', OTHER], 'again'],
    ['timed out without a message', { run: { state: 'timed-out' }, saved: false },
      ['Nothing came back from your browser', 'Overdeck stopped waiting after ten minutes.'], ['Open the page again', OTHER], 'again'],
  ])('%s', (_name, state, words, labels, does) => {
    expect(show(state)).toEqual(words);
    expect(buttons()).toEqual(labels);
    fireEvent.click(screen.getByRole('button', { name: labels[0]! }));
    expect(act.mock.calls).toEqual([[does]]);
    fireEvent.click(screen.getByRole('button', { name: OTHER }));
    expect(other).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Case]>([
    ['after the sign-in', { run: { state: 'ended' } }],
    ['while the first answer is on its way', { more: { state: undefined, reading: true } }],
    ['while the page opens', { more: { busy: true } }],
  ])('only asks for a moment %s', (_name, state) => {
    expect(show(state)).toEqual([ONE_MOMENT]);
    expect(buttons()).toEqual([]);
  });

  it('links to the page of the code in a new tab', () => {
    show({ way: 'code', program: 'codex', run: { page: PAGE } });
    expect(screen.getByRole('link', { name: PAGE.address })).toHaveAttribute('href', PAGE.address);
    expect(screen.getByRole('link')).toHaveAttribute('target', '_blank');
  });

  it('shows the link and the field for the code from the page', () => {
    expect(show({ way: 'paste', run: { page: PASTE_PAGE } })).toEqual([
      'Finish signing in in your browser', `You sign in on Claude's own page. Overdeck never sees your password. ${SAVED}`,
      'Open this page, sign in, and copy the code that it shows:', 'claude.ai',
    ]);
    expect(buttons()).toEqual(['Go on', 'Get a new code', OTHER]);
    const link = screen.getByRole('link', { name: 'claude.ai' });
    expect([link.getAttribute('href'), link.getAttribute('target'), link.getAttribute('rel')]).toEqual([PASTE_PAGE.address, '_blank', 'noreferrer']);
    fireEvent.click(screen.getByRole('button', { name: 'Get a new code' }));
    expect(act.mock.calls).toEqual([['again']]);
  });

  it('sends the code without the space around it, and empties the field', () => {
    show({ way: 'paste', run: { page: PASTE_PAGE } });
    const field = screen.getByRole('textbox', { name: 'Type in the code from the page' });
    const goOn = screen.getByRole('button', { name: 'Go on' });
    expect(goOn).toBeDisabled();
    fireEvent.change(field, { target: { value: '   ' } });
    expect(goOn).toBeDisabled();
    fireEvent.change(field, { target: { value: ' made-up#code ' } });
    fireEvent.click(goOn);
    expect(sendCode.mock.calls).toEqual([['made-up#code']]);
    expect(field).toHaveValue('');
    expect(act).not.toHaveBeenCalled();
  });

  it('asks the browser neither to remember the code nor to correct it', () => {
    show({ way: 'paste', run: { page: PASTE_PAGE } });
    const field = screen.getByRole('textbox');
    expect(Object.fromEntries(['name', 'autocomplete', 'autocapitalize', 'autocorrect', 'spellcheck'].map((name) => [name, field.getAttribute(name)])))
      .toEqual({ name: null, autocomplete: 'off', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false' });
  });

  it('says below the field that this is no code, and keeps the field', () => {
    show({ way: 'paste', run: { page: PASTE_PAGE }, more: { codeRefused: true } });
    expect(screen.getByRole('alert')).toHaveTextContent(/^This code did not work\.$/);
    expect(screen.getByRole('textbox')).toBeEnabled();
    expect(buttons()).toEqual(['Go on', 'Get a new code', OTHER]);
  });

  it('says plainly that a click did not work, and gives the new heading the focus', () => {
    show({ run: {}, more: { failure: HOME_VIEW_FAILED } });
    expect(screen.getByRole('alert')).toHaveTextContent(/^That did not work\. Try again\.$/);
    expect(screen.getByRole('heading')).toHaveFocus();
  });
});
