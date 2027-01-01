/**
 * PAN-8193: `/bots?bot=<id>&view=upkeep`, "Budget and upkeep" of a managed bot, for the operator. See docs/managed-bots/upkeep.md.
 *
 * Each section loads for itself, so one that fails does not hide the others. What a change did is said in one line that stays in view.
 */
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import formStyles from '../shared/ModalForm.module.css';
import { touchable } from './chats-thread';
import { goToBots } from './managedBotChatsApi';
import { loadBotDirectory, MANAGED_BOTS_QUERY_KEY } from './managedBotsApi';
import { loadLimits, loadLook, loadTidy, upkeepKey, type UpkeepRun } from './managedBotUpkeepApi';
import { UpkeepBudget } from './upkeep-budget';
import { UpkeepLook } from './upkeep-look';
import { TidyManagedBotUpkeep } from './upkeep-tidy';

const BUTTON = `${formStyles.button} ${touchable}`;

export function ManagedBotUpkeepPage({ botId }: { botId: string }) {
  const queryClient = useQueryClient();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<string | null>(null);
  const live = { refetchInterval: 5000, retry: false, networkMode: 'always' } as const;
  const directory = useQuery({ queryKey: MANAGED_BOTS_QUERY_KEY, queryFn: loadBotDirectory, retry: false, networkMode: 'always' });
  const limits = useQuery({ queryKey: upkeepKey(botId, 'limits'), queryFn: () => loadLimits(botId), ...live });
  const look = useQuery({ queryKey: upkeepKey(botId, 'look'), queryFn: () => loadLook(botId), ...live });
  const tidy = useQuery({ queryKey: upkeepKey(botId, 'tidy'), queryFn: () => loadTidy(botId), ...live, enabled: limits.data?.mayChange === true });
  const botName = directory.data?.bots.find((bot) => bot.kind === 'managed' && bot.id === botId)?.name ?? 'This bot';
  const problem = limits.error ?? look.error ?? tidy.error;

  // Whoever comes from another page has lost the button they used.
  useEffect(() => { headingRef.current?.focus(); }, []);

  // The button or the form that held the keyboard is often gone after a change. Its section gets it then, and the page stays where it is.
  const heldRef = useRef<{ element: Element; section: Element | null } | null>(null);
  const keepFocus = () => {
    if (heldRef.current === null || heldRef.current.element.isConnected) return;
    const { section } = heldRef.current;
    heldRef.current = null;
    if (document.activeElement === null || document.activeElement === document.body) (section?.querySelector('h2') ?? headingRef.current)?.focus({ preventScroll: true });
  };
  useEffect(keepFocus);

  const onRun: UpkeepRun = async (change, done, { isForm = false } = {}) => {
    const element = document.activeElement;
    heldRef.current = element && { element, section: element.closest('section') };
    setNotice('');
    setError(null);
    const answer = await change();
    // Also after a refusal: it often says that the page is old.
    await queryClient.invalidateQueries({ queryKey: upkeepKey(botId) });
    if (answer.ok) setNotice(done);
    else if (!isForm) setError(answer.failure.error);
    requestAnimationFrame(keepFocus);
    return answer;
  };

  return (
    <main data-testid="bot-upkeep" className="mx-auto w-full max-w-3xl px-6 py-8 max-md:px-4">
      <button type="button" className={BUTTON} onClick={() => goToBots({})}>Back to Bots</button>
      <h1 ref={headingRef} tabIndex={-1} className="mt-4 break-words text-xl font-medium text-foreground">{botName}: budget and upkeep</h1>
      <div className="sticky top-0 z-10 bg-background">
        <p role="status" className="py-2 text-sm text-foreground empty:hidden">{notice}</p>
        {error && <p role="alert" className="py-2 text-sm text-destructive">{error}</p>}
        {problem && (
          <p role="alert" className="flex flex-wrap items-center gap-2 py-2 text-sm text-destructive">
            {limits.data && look.data && (tidy.data || !tidy.error) ? 'This page may be old.' : 'Could not load all of this page.'} {problem.message}
            <button type="button" className={BUTTON} onClick={() => void queryClient.invalidateQueries({ queryKey: upkeepKey(botId) })}>Try again</button>
          </p>
        )}
      </div>
      {limits.isPending && <p className="mt-4 text-sm text-muted-foreground">Loading the budget…</p>}
      {limits.data && <UpkeepBudget botId={botId} limits={limits.data} onRun={onRun} />}
      {look.isPending && <p className="mt-6 text-sm text-muted-foreground">Loading the suggestions…</p>}
      {look.data && <UpkeepLook botId={botId} look={look.data} onRun={onRun} />}
      {tidy.isLoading && <p className="mt-6 text-sm text-muted-foreground">Loading the memory…</p>}
      {tidy.data && <TidyManagedBotUpkeep botId={botId} tidy={tidy.data} onRun={onRun} />}
    </main>
  );
}
