/**
 * PAN-8317: a sign-in to Claude, ChatGPT or Google that Overdeck runs without a terminal window. The
 * provider's own program opens the page; this reads how far it is, every 2 seconds while it runs.
 *
 * Only a person's click opens a page. "Continue with …" is such a click, and it counts for 10 minutes in the
 * memory of this tab: the page opens once the sign-in shows, but never after a reload or in a second tab.
 *
 * For the way `paste` the person brings a code from the page (PAN-8447). `sendCode` hands it over and keeps nothing.
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { SIGN_IN_PROGRAM_OF, type SignInAction, type SignInProgram, type SignInState, type SignInWindowState, type StartAccount } from '@overdeck/contracts';
import { accountNameOf } from '../components/home/simple/simpleAccount';
import { HOME_VIEW_FAILED } from './homeView';
import { popoutTerminal } from './popoutTerminal';
import { dashboardMutationJsonHeaders } from './wsTransport';

export const SIGN_IN_QUERY_KEY = ['sign-in'] as const;
const READ_EVERY_MS = 2_000;
const CHOICE_COUNTS_MS = 10 * 60_000;
const WINDOW_LIMIT_MS = 10 * 60_000;

export interface SignInTarget {
  program: SignInProgram;
  /** The one that waits for it. Without one it is the sign-in of Help. */
  conversation?: string | undefined;
}

let choice: (SignInTarget & { at: number }) | null = null;

/** Null: the question is open again. */
export function noteAccountChoice(account: StartAccount | null, conversation?: string): void {
  choice = account && { program: SIGN_IN_PROGRAM_OF[account], conversation, at: Date.now() };
}

/** True once for each choice. */
function takeChoice({ program, conversation }: SignInTarget): boolean {
  if (choice?.program !== program || choice.conversation !== conversation) return false;
  const counts = Date.now() - choice.at < CHOICE_COUNTS_MS;
  choice = null;
  return counts;
}

const addressOf = ({ program, conversation }: SignInTarget): string =>
  conversation === undefined ? `/api/sign-in/${program}` : `/api/conversations/${encodeURIComponent(conversation)}/sign-in`;

async function readSignIn(target: SignInTarget): Promise<SignInState> {
  const res = await fetch(addressOf(target));
  if (!res.ok) throw new Error(`The sign-in could not be read: ${res.status}`);
  return res.json();
}

/** A click that did not work, in contrast to a read. `words`: why, where the server has words for the person. */
class SignInRefused extends Error {
  constructor(status: number, readonly words: string | null) {
    super(`The sign-in did not answer: ${status}`);
  }
}

const wordsOf = (error: unknown): string => (error instanceof SignInRefused && error.words) || HOME_VIEW_FAILED;

const post = async (target: SignInTarget, body: { do: SignInAction; code?: string }): Promise<Response> =>
  fetch(addressOf(target), { method: 'POST', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify(body) });

async function postSignIn(target: SignInTarget, action: Exclude<SignInAction, 'code'>): Promise<SignInState & Partial<SignInWindowState>> {
  const res = await post(target, { do: action });
  if (!res.ok) {
    const { code, error } = (await res.json().catch(() => ({}))) as { code?: string; error?: string };
    throw new SignInRefused(res.status, code === 'trial' && error ? error : null);
  }
  return res.json();
}

/** `refused`: it has not the form of a code. `gone`: no program wants one any more. */
async function postCode(target: SignInTarget, code: string): Promise<SignInState | 'refused' | 'gone' | 'failed'> {
  try {
    const res = await post(target, { do: 'code', code });
    if (res.ok) return await res.json();
    if (res.status === 409) return 'gone';
    return ((await res.json()) as { code?: string }).code === 'not-a-code' ? 'refused' : 'failed';
  } catch {
    return 'failed';
  }
}

/** `start` is the first click: the page, or the window where there is no page to open. */
export type SignInStep = Exclude<SignInAction, 'code'> | 'start';

export interface SignIn {
  /** Undefined until the server answered. */
  state: SignInState | undefined;
  /** The first answer is on its way. */
  reading: boolean;
  /** A click is being carried out. */
  busy: boolean;
  /** What to say when the last click did not work. */
  failure: string | null;
  /** The page was opened again and nothing was clicked since. */
  openedAgain: boolean;
  /** A window that is no run was opened; until this time the sign-in may come from it. */
  windowUntil: number | null;
  act: (step: SignInStep) => void;
  /** Hands the code from the page to the program that waits for it. */
  sendCode: (code: string) => void;
  sending: boolean;
  /** The last text that was sent had not the form of a code. */
  codeRefused: boolean;
}

/** Null: there is nothing to sign in to. */
export function useSignIn(target: SignInTarget | null): SignIn {
  const queryClient = useQueryClient();
  const queryKey = [...SIGN_IN_QUERY_KEY, target?.program, target?.conversation];

  /** What became of the last code, and the page that it was for. Never the code. */
  const [sent, setSent] = useState<{ page: string | undefined; result: 'sending' | 'refused' | 'failed' } | null>(null);

  const query = useQuery({
    queryKey,
    enabled: target !== null,
    queryFn: async () => {
      const state = await readSignIn(target!);
      return takeChoice(target!) && state.way !== 'window' ? postSignIn(target!, 'open') : state;
    },
    refetchInterval: ({ state }) => (state.data?.run ? READ_EVERY_MS : false),
    // The page of the provider covers this one, and Overdeck answers without the internet.
    refetchIntervalInBackground: true,
    networkMode: 'always',
    retry: false,
  });

  const showState = async (state: SignInState) => {
    // A read that began before the click must not bring the old state back.
    await queryClient.cancelQueries({ queryKey });
    queryClient.setQueryData(queryKey, state);
  };

  const step = useMutation({
    // What became of a click says nothing about another account.
    mutationKey: queryKey,
    networkMode: 'always',
    mutationFn: async (wanted: SignInStep) => {
      const first = async () => ((query.data ?? await readSignIn(target!)).way === 'window' ? 'window' : 'open');
      return postSignIn(target!, wanted === 'start' ? await first() : wanted);
    },
    onSuccess: async ({ sessionName, ...state }) => {
      if (sessionName) popoutTerminal(sessionName, `Sign in to ${accountNameOf(target!.program)}`);
      await showState(state);
    },
  });

  const page = query.data?.run?.page?.address;
  /** No mutation: the mutation cache would keep the code. */
  const sendCode = async (code: string) => {
    setSent({ page, result: 'sending' });
    const answer = await postCode(target!, code);
    if (answer === 'gone') await queryClient.invalidateQueries({ queryKey });
    else if (typeof answer === 'object') await showState(answer);
    setSent(answer === 'refused' || answer === 'failed' ? { page, result: answer } : null);
  };
  // Another page is another sign-in, and the old answer says nothing about it.
  const result = sent && sent.page === page ? sent.result : null;

  return {
    state: query.data,
    reading: query.isPending && query.isFetching,
    busy: step.isPending,
    failure: step.isError ? wordsOf(step.error)
      : result === 'failed' ? HOME_VIEW_FAILED
      : step.isIdle && query.error instanceof SignInRefused ? wordsOf(query.error) : null,
    openedAgain: step.isSuccess && step.variables === 'again',
    windowUntil: step.data?.sessionName && !step.data.run ? step.submittedAt + WINDOW_LIMIT_MS : null,
    act: (wanted) => {
      setSent(null);
      step.mutate(wanted);
    },
    sendCode: (code) => void sendCode(code),
    sending: result === 'sending',
    codeRefused: result === 'refused',
  };
}
