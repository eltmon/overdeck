/**
 * PAN-8186 WI-3: the managed bots of the Bots page, with "Create a bot" beside "Connect a bot".
 *
 * A managed bot is a profile Overdeck keeps for a bot on one of the operator's computers. The list
 * comes from `GET /api/managed-bots`, which also decides whether this viewer may change anything
 * (`mayManage`). Pause, resume, archive and restore change the managed bot only: no connected bot
 * and no sign-in is touched. A bot that moves between the active and archived rows would lose the
 * keyboard's place, so the focus goes to the section's heading.
 */
import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ManagedBotEntry } from '@overdeck/contracts';

import { useConfirm } from '../DialogProvider';
import { HARNESS_OPTIONS } from '../shared/ModelPicker';
import formStyles from '../shared/ModalForm.module.css';
import { BotAvatar } from './BotAvatar';
import { ManagedBotForm } from './ManagedBotForm';
import { goToBots, useAskedAgain } from './managedBotChatsApi';
import { loadBotDirectory, type ManagedBotAction, MANAGED_BOTS_QUERY_KEY, setManagedBotState } from './managedBotsApi';

export const AVAILABILITY: Record<ManagedBotEntry['availability'], string | null> = {
  available: null,
  connecting: 'connecting',
  unavailable: 'offline',
  'not-linked': 'no longer linked',
};

const CHOICE_CLASS = 'flex flex-col items-start rounded-lg border border-border bg-card px-4 py-3 text-left hover:border-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-60';

export const tasksText = (count: number): string => `${count} task${count === 1 ? '' : 's'}`;

/** The states a bot has in this list. Its items have a page of their own (`items-board.tsx`). */
type BotLineAction = Exclude<ManagedBotAction, 'items-off' | 'items-on'>;

function doneText(bot: ManagedBotEntry, action: BotLineAction): string {
  switch (action) {
    case 'pause': return bot.inFlight === 0 ? `${bot.name} is paused. It has no task in flight.` : `${bot.name} is paused. ${tasksText(bot.inFlight)} in flight, handed to it before the pause.`;
    case 'resume': return `${bot.name} can take work again.`;
    case 'archive': return `${bot.name} is archived. Its profile, handle and task history are kept.`;
    case 'restore': return bot.status === 'paused' ? `${bot.name} is restored. It is still paused.` : `${bot.name} is restored.`;
  }
}

function BotLine({ bot, mayManage, busy, onEdit, onAction }: {
  bot: ManagedBotEntry;
  mayManage: boolean;
  busy: boolean;
  onEdit: () => void;
  onAction: (action: BotLineAction) => void;
}) {
  const away = AVAILABILITY[bot.availability];
  const { harness, model, effort } = bot.runtime;
  const meta = [
    `${bot.hostLabel}${away === null ? '' : ` (${away})`}`,
    HARNESS_OPTIONS.find((option) => option.id === harness)?.label ?? harness,
    model,
    effort,
    bot.projects.length === 0 ? 'no projects' : bot.projects.join(', '),
    ...(bot.inFlight === 0 ? [] : [`${tasksText(bot.inFlight)} in flight`]),
  ];
  // Not `disabled` while a change runs: that would drop the keyboard focus.
  const button = (label: string, run: () => void, name?: string) => (
    <button type="button" className={formStyles.button} aria-label={name ?? `${label} ${bot.name}`} aria-disabled={busy} onClick={() => { if (!busy) run(); }}>
      {label}
    </button>
  );
  return (
    <li data-testid="managed-bot-row" data-status={bot.status} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border text-muted-foreground"><BotAvatar avatar={bot.avatar} /></span>
      <div className="min-w-0 flex-1 basis-64">
        <p className="flex flex-wrap items-center gap-x-2 text-sm">
          <span className="font-medium text-foreground">{bot.name}</span>
          <span className="text-muted-foreground">@{bot.handle}</span>
          {bot.status !== 'active' && (
            <span className={`inline-flex h-5 items-center rounded-md border px-1.5 text-xs font-medium ${bot.status === 'paused' ? 'badge-bg-warning badge-border-warning text-warning-foreground' : 'badge-bg-muted border-border text-muted-foreground'}`}>
              {bot.status === 'paused' ? 'Paused' : 'Archived'}
            </span>
          )}
        </p>
        {bot.purpose !== '' && <p className="truncate text-sm text-foreground">{bot.purpose}</p>}
        <p className="break-words text-xs text-muted-foreground">{meta.join(' · ')}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {mayManage && button('Open', () => goToBots({ bot: bot.id, view: 'home' }))}
        {mayManage && bot.status !== 'archived' && button('Chat with', () => goToBots({ bot: bot.id }))}
        {button('Memory and tools', () => goToBots({ bot: bot.id, view: 'memory' }), `Memory and tools of ${bot.name}`)}
        {mayManage && button('Budget and upkeep', () => goToBots({ bot: bot.id, view: 'upkeep' }), `Budget and upkeep of ${bot.name}`)}
        {mayManage && bot.status !== 'archived' && button('Job and imports', () => goToBots({ bot: bot.id, view: 'job' }), `Job and imports of ${bot.name}`)}
        {mayManage && bot.status !== 'archived' && button('People and other bots', () => goToBots({ bot: bot.id, view: 'people' }), `People and other bots of ${bot.name}`)}
        {mayManage && (bot.status === 'archived' ? button('Restore', () => onAction('restore')) : (
            <>
              {button('Edit', onEdit)}
              {bot.status === 'paused' ? button('Resume', () => onAction('resume')) : button('Pause', () => onAction('pause'))}
              {button('Archive', () => onAction('archive'))}
            </>
          ))}
      </div>
    </li>
  );
}

/** Pause, resume, archive and restore, with what came of it in words. `onMoved`: the bot went to the archived ones or came back. */
export function useManagedBotActions(onMoved: () => void = () => {}) {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<string | null>(null);

  async function act(bot: ManagedBotEntry, action: BotLineAction) {
    if (action === 'archive') {
      const inFlight = bot.inFlight === 0 ? '' : ` It still has ${tasksText(bot.inFlight)} in flight.`;
      const yes = await confirm({
        title: `Archive ${bot.name}?`,
        message: `It stops taking work.${inFlight} Overdeck keeps its profile, its handle and its task history, and you can restore it. Your connected bots do not change.`,
        confirmLabel: 'Archive',
      });
      if (!yes) return;
    }
    setBusy(bot.id);
    setError(null);
    setNotice('');
    const result = await setManagedBotState(bot, action);
    await queryClient.invalidateQueries({ queryKey: MANAGED_BOTS_QUERY_KEY });
    setBusy(null);
    if (!result.ok) {
      setError(`Could not ${action} ${bot.name}: ${result.failure.error}`);
      return;
    }
    setNotice(doneText(result.value, action));
    if (action === 'archive' || action === 'restore') onMoved();
  }

  return { busy, notice, error, act, setNotice, setError };
}

/** `onConnect` is null for a viewer who may not connect bots; a choice the viewer cannot use is not shown. `startOpen`: with the form for a new bot. */
export function CreateManagedBotIdentity({ onConnect, startOpen = false }: { onConnect: (() => void) | null; startOpen?: boolean }) {
  const queryClient = useQueryClient();
  const headingRef = useRef<HTMLHeadingElement>(null);
  // Always: a browser without a network still reaches an Overdeck on the same computer, and when it does not, the page must say so.
  const directory = useQuery({ queryKey: MANAGED_BOTS_QUERY_KEY, queryFn: loadBotDirectory, refetchInterval: 5000, retry: false, networkMode: 'always' });
  const [open, setOpen] = useState<{ bot: ManagedBotEntry | null; opened: number } | null>(startOpen ? { bot: null, opened: 0 } : null);
  const askedAgain = useAskedAgain(({ times }) => times);
  const [seen, setSeen] = useState(askedAgain);
  const [showArchived, setShowArchived] = useState(false);
  const { busy, notice, error, act, setNotice, setError } = useManagedBotActions(() => headingRef.current?.focus());

  const bots = (directory.data?.bots ?? []).filter((bot): bot is ManagedBotEntry => bot.kind === 'managed');
  const mayManage = directory.data?.mayManage === true;
  const archived = bots.filter((bot) => bot.status === 'archived');
  const current = bots.filter((bot) => bot.status !== 'archived');
  const shown = showArchived ? [...current, ...archived] : current;
  const refresh = () => queryClient.invalidateQueries({ queryKey: MANAGED_BOTS_QUERY_KEY });

  const openForm = (bot: ManagedBotEntry | null) => {
    setError(null);
    setNotice('');
    setOpen({ bot, opened: Date.now() });
  };
  if (seen !== askedAgain) {
    setSeen(askedAgain);
    // A form that is open keeps what was typed.
    if (startOpen && open === null) setOpen({ bot: null, opened: askedAgain });
  }
  const closeForm = () => {
    setOpen(null);
    headingRef.current?.focus();
  };

  return (
    <>
      <div className="mt-5 grid gap-3 sm:grid-cols-2">
        {(mayManage || !directory.data) && <button type="button" className={CHOICE_CLASS} disabled={!mayManage} aria-label="Create a bot" aria-describedby="create-bot-text" onClick={() => openForm(null)}>
          <span className="block text-sm font-medium text-foreground">Create a bot</span>
          <span id="create-bot-text" className="block text-sm text-muted-foreground">Overdeck keeps it for you, on a computer you choose.</span>
        </button>}
        {(mayManage || !directory.data) && <button type="button" className={CHOICE_CLASS} disabled={!mayManage} aria-label="Start from a ready-made job" aria-describedby="library-bot-text" onClick={() => goToBots({ view: 'library' })}>
          <span className="block text-sm font-medium text-foreground">Start from a ready-made job</span>
          <span id="library-bot-text" className="block text-sm text-muted-foreground">24 jobs and five Overdeck specialists. See the first result before you make the bot.</span>
        </button>}
        {(mayManage || !directory.data) && <button type="button" className={CHOICE_CLASS} disabled={!mayManage} aria-label="Take over a bot" aria-describedby="import-bot-text" onClick={() => goToBots({ view: 'import' })}>
          <span className="block text-sm font-medium text-foreground">Take over a bot</span>
          <span id="import-bot-text" className="block text-sm text-muted-foreground">From OpenClaw, Hermes, OpenBot, or Overdeck on another computer.</span>
        </button>}
        {onConnect && <button type="button" className={CHOICE_CLASS} aria-label="Connect a bot" aria-describedby="connect-bot-text" onClick={onConnect}>
          <span className="block text-sm font-medium text-foreground">Connect a bot</span>
          <span id="connect-bot-text" className="block text-sm text-muted-foreground">Give a bot you already use, such as ChatGPT or Grok, access to this machine.</span>
        </button>}
      </div>

      <section aria-labelledby="managed-bots-heading" className="mt-6" data-testid="managed-bots">
        <h2 id="managed-bots-heading" ref={headingRef} tabIndex={-1} className="text-base font-medium text-foreground">Your bots</h2>
        {open && mayManage && (
          <ManagedBotForm
            key={`${open.bot?.id ?? 'new'}-${open.opened}`}
            bot={open.bot}
            onClose={closeForm}
            onSaved={(bot) => {
              void refresh();
              setNotice(`${bot.name} is saved on ${bot.hostLabel}.`);
              closeForm();
            }}
            onReload={() => {
              const id = open.bot?.id;
              void refresh().then(() => {
                const fresh = queryClient.getQueryData<Awaited<ReturnType<typeof loadBotDirectory>>>(MANAGED_BOTS_QUERY_KEY)?.bots.find((bot) => bot.id === id);
                if (fresh?.kind === 'managed') openForm(fresh);
              });
            }}
          />
        )}
        <p role="status" className="mt-2 text-sm text-foreground empty:hidden">{notice}</p>
        {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
        {directory.isError && (
          <p role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-sm text-destructive">
            {directory.data ? 'This list may be old.' : 'Could not load your bots.'} {directory.error.message}
            <button type="button" className={formStyles.button} onClick={() => void directory.refetch()}>Try again</button>
          </p>
        )}
        {directory.isPending && <p className="mt-2 text-sm text-muted-foreground">Loading your bots…</p>}
        {directory.data && shown.length === 0 && (
          <p className="mt-2 text-sm text-muted-foreground">{archived.length === 0 ? 'No bots yet. Create one to give it a name, a purpose and a computer.' : 'No active bots.'}</p>
        )}
        {shown.length > 0 && (
          <ul aria-label="Your bots" className="mt-3 divide-y divide-border rounded-lg border border-border">
            {shown.map((bot) => (
              <BotLine key={bot.id} bot={bot} mayManage={mayManage} busy={busy === bot.id} onEdit={() => openForm(bot)} onAction={(action) => void act(bot, action)} />
            ))}
          </ul>
        )}
        {archived.length > 0 && (
          <button type="button" className={`${formStyles.button} mt-2`} aria-expanded={showArchived} onClick={() => setShowArchived(!showArchived)}>
            {showArchived ? 'Hide archived' : `Show archived (${archived.length})`}
          </button>
        )}
      </section>
    </>
  );
}
