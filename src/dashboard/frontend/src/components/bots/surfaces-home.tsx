/**
 * PAN-8200 WI-2: the first page of a bot: what needs the operator, a quick start, what runs, what it costs, and its settings.
 *
 * A quick start needs no project and makes a side chat with its first message, as every chat is made. Its text stays as a draft until it is
 * sent, and is never sent by itself: not when the computer comes back, and not when the page is opened again.
 */
import { type FormEvent, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { MANAGED_BOT_REQUEST_MAX, type ManagedBotEntry } from '@overdeck/contracts';

import { useMoneyFormat } from '../../lib/displayCurrency';
import { isPhonePage } from '../../lib/phonePage';
import formStyles from '../shared/ModalForm.module.css';
import { touchable } from './bot-text';
import { setDrafts, without } from './chats-inbox';
import { useManagedBotActions } from './identity-create';
import { ManagedBotForm } from './ManagedBotForm';
import { goToBots, MANAGED_BOT_CHATS_QUERY_KEY, openManagedBotChat, sendManagedBotChatMessage } from './managedBotChatsApi';
import { MANAGED_BOTS_QUERY_KEY } from './managedBotsApi';
import { useBotDirectory, whyNotReady } from './managedBotSurfacesApi';
import { loadLimits, upkeepKey } from './managedBotUpkeepApi';
import { BLANK_DRAFT, useChatDrafts } from './surfaces-drafts';
import { HabitsOfBot } from './surfaces-habits';
import { DecisionCards, JobRows, useDecisionsOf, useHeadingFocus, useJobsOf } from './surfaces-work';

const BUTTON = `${formStyles.button} ${touchable}`;
const JOBS_SHOWN = 5;

function QuickStart({ bot, notReady }: { bot: ManagedBotEntry; notReady: string | null }) {
  const queryClient = useQueryClient();
  const key = `${bot.id}/launch`;
  const draft = useChatDrafts((state) => state.drafts[key]) ?? BLANK_DRAFT;
  const [isSending, setIsSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const patch = (change: Partial<typeof draft>) => {
    setError(null);
    const fresh = { ...BLANK_DRAFT, operationId: crypto.randomUUID() };
    setDrafts((all) => ({ ...all, [key]: { ...(all[key] ?? fresh), ...change } }));
  };

  async function start() {
    const from = window.location.search;
    // The same draft gives the same chat and the same message, so a second try after no answer starts nothing twice.
    const opened = await openManagedBotChat(bot.id, { kind: 'side', operationId: draft.operationId, project: draft.project === '' ? null : draft.project });
    if (!opened.ok) return setError(opened.failure.error);
    const sent = await sendManagedBotChatMessage(opened.value.id, draft.text);
    if (!sent.ok) return setError(sent.failure.error);
    setDrafts((all) => without(all, key));
    await queryClient.invalidateQueries({ queryKey: MANAGED_BOT_CHATS_QUERY_KEY });
    if (window.location.search === from) goToBots({ bot: bot.id, chat: opened.value.id });
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (isSending || notReady !== null) return;
    if (draft.text.trim() === '') return setError('Write what the bot should do first.');
    setIsSending(true);
    setError(null);
    void start().finally(() => setIsSending(false));
  }

  return (
    <form aria-label={`Start something with ${bot.name}`} className="mt-4 rounded-lg border border-border p-4" onSubmit={submit}>
      <label className="block text-sm font-medium text-foreground">Start something
        <textarea rows={3} maxLength={MANAGED_BOT_REQUEST_MAX} className={`${formStyles.textarea} mt-1 font-normal`} placeholder={`What should ${bot.name} do?`} readOnly={isSending} value={draft.text} onChange={(event) => patch({ text: event.target.value })} />
      </label>
      {bot.projects.length > 0 && (
        <label className="mt-2 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">Project
          <select className={`${formStyles.select} ${touchable} !w-auto max-w-full`} disabled={isSending} value={draft.project} onChange={(event) => patch({ project: event.target.value })}>
            <option value="">None</option>
            {bot.projects.map((project) => <option key={project} value={project}>{project}</option>)}
          </select>
        </label>
      )}
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
      {notReady && <p className="mt-2 text-sm text-muted-foreground">{notReady} Your text stays here, and nothing starts by itself.</p>}
      <button type="submit" className={`${formStyles.primaryButton} ${touchable} mt-3`} disabled={isSending || notReady !== null}>{isSending ? 'Starting…' : 'Start'}</button>
    </form>
  );
}

/** The day and the month in one line each. The amounts that are set aside or not known are on the page of the budget. */
function Spent({ bot }: { bot: ManagedBotEntry }) {
  const { formatCost } = useMoneyFormat();
  const { data } = useQuery({ queryKey: upkeepKey(bot.id, 'limits'), queryFn: () => loadLimits(bot.id), refetchInterval: 15_000, retry: false, networkMode: 'always' });
  if (!data) return null;
  const line = (name: string, { settledUsd, limitUsd }: typeof data.day) => `${name}: ${formatCost(settledUsd)}${limitUsd === null ? '' : ` of ${formatCost(limitUsd)}`}`;
  return (
    <section aria-labelledby="bot-spent-heading" className="mt-6">
      <h2 id="bot-spent-heading" className="text-base font-medium text-foreground">Spent</h2>
      <p className="mt-1 text-sm tabular-nums text-foreground">{line('Today', data.day)} · {line('This month', data.month)} · {data.running === 0 ? 'nothing runs now' : `${data.running} running now`}</p>
      {data.pause && <p className="mt-1 text-sm text-foreground">{data.pause.reason}</p>}
      <button type="button" className={`${BUTTON} mt-2`} onClick={() => goToBots({ bot: bot.id, view: 'upkeep' })}>Budget and usage</button>
    </section>
  );
}

function Manage({ bot, notReady }: { bot: ManagedBotEntry; notReady: string | null }) {
  const queryClient = useQueryClient();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const toHeading = () => headingRef.current?.focus({ preventScroll: true });
  const { busy, notice, error, act, setNotice } = useManagedBotActions(toHeading);
  // The form keeps the version somebody began to change.
  const [edited, setEdited] = useState<ManagedBotEntry | null>(null);
  const isArchived = bot.status === 'archived';
  const isAway = notReady !== null && (bot.status === 'active' || bot.availability !== 'available');
  const button = (label: string, run: () => void, isOff = false) => (
    <button type="button" className={BUTTON} aria-label={`${label} ${bot.name}`} disabled={isOff} aria-disabled={busy !== null} onClick={() => { if (busy === null) run(); }}>{label}</button>
  );
  const close = () => { setEdited(null); toHeading(); };
  return (
    <section aria-labelledby="bot-manage-heading" className="mt-8">
      <h2 id="bot-manage-heading" ref={headingRef} tabIndex={-1} className="text-base font-medium text-foreground">Profile and state</h2>
      <p className="mt-1 break-words text-sm text-muted-foreground">{bot.purpose === '' ? 'It has no purpose yet.' : bot.purpose}{bot.projects.length === 0 ? ' It works without projects.' : ` Projects: ${bot.projects.join(', ')}.`}</p>
      <p role="status" className="mt-2 text-sm text-foreground empty:hidden">{notice}</p>
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
      {edited && (
        <ManagedBotForm
          key={edited.revision} bot={edited} onClose={close}
          onSaved={(saved) => { void queryClient.invalidateQueries({ queryKey: MANAGED_BOTS_QUERY_KEY }); setNotice(`${saved.name} is saved on ${saved.hostLabel}.`); close(); }}
          onReload={() => void queryClient.refetchQueries({ queryKey: MANAGED_BOTS_QUERY_KEY }).then(() => setEdited(queryClient.getQueryData<{ bots: { id: string }[] }>(MANAGED_BOTS_QUERY_KEY)?.bots.find(({ id }) => id === bot.id) as ManagedBotEntry | undefined ?? null))}
        />
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        {isArchived ? button('Restore', () => void act(bot, 'restore'), isAway) : (
          <>
            {button('Edit', () => setEdited(bot), isAway)}
            {bot.status === 'paused' ? button('Resume', () => void act(bot, 'resume'), isAway) : button('Pause', () => void act(bot, 'pause'))}
            {button('Archive', () => void act(bot, 'archive'))}
            <button type="button" className={BUTTON} onClick={() => goToBots({ bot: bot.id, view: 'job' })}>Ready-made job and imports</button>
          </>
        )}
      </div>
      <p className="mt-2 text-xs text-muted-foreground">{isArchived ? 'Its profile, handle, chats and history are kept. Restore it to use it again.' : 'Archiving stops new work and keeps its profile, handle, chats and history.'}</p>
    </section>
  );
}

export function HomeManagedBotSurfaces({ botId }: { botId: string }) {
  const headingRef = useHeadingFocus();
  const directory = useBotDirectory();
  const bot = directory.data?.bots.find((entry): entry is ManagedBotEntry => entry.kind === 'managed' && entry.id === botId);
  const decisions = useDecisionsOf(botId);
  const { jobs } = useJobsOf(botId);
  const open = jobs.filter(({ isOver }) => !isOver);
  const mayManage = directory.data?.mayManage === true;
  const notReady = whyNotReady(bot, directory.isError);
  return (
    <main data-testid="bot-home" className="mx-auto w-full max-w-3xl px-6 py-6 max-md:px-4">
      <h1 ref={headingRef} tabIndex={-1} className="text-xl font-medium text-foreground">Home</h1>
      {!bot && <p className="mt-2 text-sm text-muted-foreground">{directory.isError ? 'Could not load the bot.' : 'Loading the bot…'}</p>}
      {decisions.length > 0 && (
        <section aria-labelledby="bot-needs-heading" className="mt-4">
          <h2 id="bot-needs-heading" className="text-base font-medium text-foreground">Needs you ({decisions.length})</h2>
          <DecisionCards decisions={decisions} label="Needs you" />
        </section>
      )}
      {bot && bot.status !== 'archived' && <QuickStart bot={bot} notReady={notReady} />}
      {open.length > 0 && (
        <section aria-labelledby="bot-open-heading" className="mt-6">
          <h2 id="bot-open-heading" className="text-base font-medium text-foreground">Open work</h2>
          <JobRows jobs={open.slice(0, JOBS_SHOWN)} label="Open work" />
          {open.length > JOBS_SHOWN && <button type="button" className={`${BUTTON} mt-2`} onClick={() => goToBots({ bot: botId, view: 'work' })}>All {open.length}</button>}
        </section>
      )}
      {bot && !mayManage && isPhonePage() && <p data-testid="bot-not-from-here" className="mt-6 text-sm text-muted-foreground">You can talk to {bot.name}, hand it work and decide from this phone. Its profile, its state and its budget are changed in the dashboard on the computer.</p>}
      {bot && mayManage && <Spent bot={bot} />}
      {bot && mayManage && <Manage bot={bot} notReady={notReady} />}
      {bot && mayManage && bot.status !== 'archived' && <HabitsOfBot botId={botId} botName={bot.name} />}
    </main>
  );
}
