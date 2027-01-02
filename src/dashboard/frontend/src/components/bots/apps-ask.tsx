/**
 * PAN-8197 WI-3: what the operator reads when a bot asks for an account, or one of its accounts needs a new sign-in. In the chat, on the page of the
 * approvals and on the page of its accounts.
 *
 * These cards come from the steps and the connections that Overdeck keeps, never from a message. What a bot or a person writes in a chat is
 * text there, whatever it looks like. No button here grants anything: each one leads to the page of the accounts, or says no.
 */
import { useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { ManagedBotAuthorityOverview, ManagedBotWaitingEffect } from '@overdeck/contracts';

import formStyles from '../shared/ModalForm.module.css';
import { plain, touchable } from './bot-text';
import { appWords, askedFor, useManagedBotApps } from './managedBotAppsApi';
import { type AuthorityAnswer, decideEffect, MANAGED_BOT_AUTHORITY_QUERY_KEY, NOT_SENT, useManagedBotAuthority, useMayDecide } from './managedBotAuthorityApi';
import { goToBots } from './managedBotChatsApi';

export const isAsk = ({ effect }: ManagedBotWaitingEffect): boolean => effect.action === 'app.connect';
/** The bot that asks, which is the one an account would be for. */
export const askTitle = ({ effect }: ManagedBotWaitingEffect): string => {
  const { kind, access } = askedFor(effect.resource);
  return plain(appWords(kind, access).title);
};

export function AskFacts({ entry }: { entry: ManagedBotWaitingEffect }) {
  const { kind, access } = askedFor(entry.effect.resource);
  const { host, scopes } = appWords(kind, access);
  const { why } = JSON.parse(entry.effect.args ?? '{}') as { why?: unknown };
  const fact = (name: string, value: ReactNode) => (
    <div className="contents">
      <dt className="text-muted-foreground">{name}</dt>
      <dd className="min-w-0 break-words text-foreground">{value}</dd>
    </div>
  );
  return (
    <dl className="mt-1 grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
      {fact('Goes to', host)}
      {scopes.length > 0 && fact('Access', <code className="font-mono text-xs">{scopes.join(' ')}</code>)}
      {fact('Project', entry.projectKey ?? 'None')}
      {/* The bot wrote it: a long one scrolls by itself, and never pushes the decision out of sight. */}
      {fact('Its reason', <q className="block max-h-[3.75rem] overflow-y-auto">{plain(typeof why === 'string' ? why : '')}</q>)}
    </dl>
  );
}

/**
 * Decides about a request, and then reads again what waits. When the last read is old or failed, such as after a pause without a network, the
 * steps are read first, and only a request that still waits as it was shown is decided.
 */
export function useAskDecision() {
  const queryClient = useQueryClient();
  const [isSending, setIsSending] = useState(false);
  const mayDecide = useMayDecide(useManagedBotAuthority({ load: false }));
  const readAgain = () => queryClient.refetchQueries({ queryKey: MANAGED_BOT_AUTHORITY_QUERY_KEY });
  async function decideNow({ effect }: ManagedBotWaitingEffect, decision: 'approve' | 'deny'): ReturnType<typeof decideEffect> {
    if (!mayDecide) {
      await readAgain();
      const read = queryClient.getQueryState<ManagedBotAuthorityOverview | null>(MANAGED_BOT_AUTHORITY_QUERY_KEY);
      if (read?.status !== 'success') return { ok: false, failure: { code: 'not-sent', error: NOT_SENT } };
      if (!read.data?.waiting.some(({ effect: { id, digest } }) => id === effect.id && digest === effect.digest)) return { ok: false, failure: { code: 'closed', error: 'This request is over, or it has changed. Nothing was decided.' } };
    }
    return decideEffect(effect, decision);
  }
  return {
    isSending,
    async decide(entry: ManagedBotWaitingEffect, decision: 'approve' | 'deny'): Promise<AuthorityAnswer<unknown>> {
      setIsSending(true);
      const answer = await decideNow(entry, decision);
      await readAgain();
      setIsSending(false);
      return answer;
    },
  };
}

const BUTTON = `${formStyles.button} ${touchable}`;
const ROW = 'mx-auto max-w-2xl px-4 py-2 text-sm text-foreground';

/** In the chat with a bot, for the operator alone. */
export function AppsInChat({ botId, chatId }: { botId: string; chatId: string }) {
  const asks = (useManagedBotAuthority().data?.waiting ?? []).filter((entry) => entry.chatId === chatId && isAsk(entry));
  const ended = (useManagedBotApps(botId, 30_000).data?.apps ?? []).filter(({ state }) => state === 'signed-out');
  const { isSending, decide } = useAskDecision();
  const [error, setError] = useState<string | null>(null);
  async function sayNo(entry: ManagedBotWaitingEffect) {
    if (isSending) return;
    setError(null);
    const answer = await decide(entry, 'deny');
    if (!answer.ok) setError(answer.failure.error);
  }
  const open = (bot: string) => goToBots({ bot, view: 'apps', chat: chatId });
  if (asks.length === 0 && ended.length === 0) return null;
  return (
    <ul aria-label="Accounts of this bot" className="max-h-72 overflow-y-auto border-t border-border max-md:max-h-48 max-md:shrink-0">
      {asks.map((entry) => (
        <li key={entry.effect.id} data-testid="bot-app-ask" className={ROW}>
          <p><span className="font-medium">{plain(entry.chain.at(-1)?.botName ?? 'The bot')}</span> asks for an account: {askTitle(entry)}</p>
          <AskFacts entry={entry} />
          {/* On a phone the list is short. The text of the request scrolls behind its buttons, which stay in sight. */}
          <div className="mt-2 flex flex-wrap gap-2 max-md:sticky max-md:bottom-0 max-md:bg-background max-md:py-1">
            <button type="button" className={`${formStyles.primaryButton} ${touchable}`} aria-label={`Set it up: ${askTitle(entry)}`} onClick={() => open(entry.effect.botId)}>Set it up</button>
            <button type="button" className={BUTTON} aria-label={`Say no to ${askTitle(entry)}`} aria-disabled={isSending} onClick={() => void sayNo(entry)}>No</button>
          </div>
        </li>
      ))}
      {ended.map(({ id, title, account, host }) => (
        <li key={id} data-testid="bot-app-ended" className={`${ROW} flex flex-wrap items-center gap-2`}>
          <span className="min-w-0 flex-1 basis-48 break-words">{plain(title)} needs a new sign-in{account ? `: ${plain(account)}` : ''}, at {host}. Its tools stand still.</span>
          <button type="button" className={BUTTON} aria-label={`Sign in again: ${plain(title)}`} onClick={() => open(botId)}>Sign in again</button>
        </li>
      ))}
      {error && <li role="alert" className={`${ROW} text-destructive`}>{error}</li>}
    </ul>
  );
}
