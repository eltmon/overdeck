/**
 * PAN-8200 WI-2: the work of one bot, and one job with its chat, its workers, its evidence and what waits for a decision.
 *
 * Work that was sent to a bot and the item the bot keeps for it are two records. Here they are one job: the same issue, or the same chat when
 * the work has no issue. Nothing is decided in a list: each decision opens the step or the question it is about.
 */
import { useEffect, useRef } from 'react';
import type { ManagedBotChatView, ManagedBotItem, ManagedBotItemSummary, ManagedBotWorkProgress } from '@overdeck/contracts';
import { useQuery } from '@tanstack/react-query';

import formStyles from '../shared/ModalForm.module.css';
import { plain, touchable } from './bot-text';
import { ManagedBotItemOfId } from './items-board';
import { useManagedBotAuthority } from './managedBotAuthorityApi';
import { goToBots, loadManagedBotChats, MANAGED_BOT_CHATS_QUERY_KEY, type BotsTarget, useBotsAddress } from './managedBotChatsApi';
import { useManagedBotItems } from './managedBotItemsApi';
import { useManagedBotWork } from './managedBotWorkApi';
import { type BotDecision, decisionsOf, ITEM_WORDS, jobTarget } from './surfaces-find';
import { ManagedBotWorkOfId } from './work-progress';

const BUTTON = `${formStyles.button} ${touchable}`;
const PAGE = 'mx-auto w-full max-w-3xl px-6 py-6 max-md:px-4';

export interface BotJob {
  readonly key: string;
  readonly title: string;
  readonly about: string;
  readonly isOver: boolean;
  readonly target: BotsTarget;
  readonly work: ManagedBotWorkProgress | null;
  readonly item: ManagedBotItem | null;
  readonly chatId: string | null;
}

const belongsTo = ({ work }: ManagedBotWorkProgress, item: ManagedBotItem): boolean =>
  work.issueId !== null ? item.issue?.id === work.issueId : work.chatId !== null && item.issue === null && item.chat?.id === work.chatId;

const countOf = (count: number, one: string): string | null => (count === 0 ? null : `${count} ${one}${count === 1 ? '' : 's'}`);

function jobOf(botId: string, work: ManagedBotWorkProgress | null, item: ManagedBotItem | null): BotJob {
  const state = item ? ITEM_WORDS[item.state] : work?.state === 'open' ? 'at work' : work?.state ?? '';
  const pullRequests = work && work.pullRequests.length > 0 ? work.pullRequests.length : item?.pullRequest ? 1 : 0;
  return {
    key: work ? work.work.id : item!.id, work, item,
    title: plain(item?.title ?? work!.work.target.ref),
    about: [state, countOf(work?.tasks.length || item?.workers.length || 0, 'worker'), countOf(pullRequests, 'pull request')].filter(Boolean).join(' · '),
    // The item is the promise to the person, so it goes on when the issue is over.
    isOver: item ? item.state === 'done' || item.state === 'canceled' : work!.state !== 'open',
    target: jobTarget(botId, work ? { work: work.work.id } : { item: item!.id }),
    chatId: work?.work.chatId ?? item?.chat?.id ?? null,
  };
}

/** What is open first. Inside each part the order is that of the lists, which is the newest first for work. */
export function jobsOf(botId: string, works: readonly ManagedBotWorkProgress[], items: readonly (ManagedBotItem | ManagedBotItemSummary)[]): BotJob[] {
  const left = new Set(items.filter((item): item is ManagedBotItem => item.detail === 'full' && item.botId === botId));
  const jobs = works.filter(({ work }) => work.botId === botId).map((work) => {
    const item = [...left].find((candidate) => belongsTo(work, candidate)) ?? null;
    if (item) left.delete(item);
    return jobOf(botId, work, item);
  });
  return [...jobs, ...[...left].map((item) => jobOf(botId, null, item))].sort((a, b) => Number(a.isOver) - Number(b.isOver));
}

export function useJobsOf(botId: string) {
  const works = useManagedBotWork({ bot: botId });
  const items = useManagedBotItems();
  return { jobs: jobsOf(botId, works.data ?? [], items.data ?? []), isPending: works.isPending || items.isPending, error: works.error ?? items.error };
}

/** Everything that waits for this person at the bot. */
export function useDecisionsOf(botId: string): BotDecision[] {
  const waiting = useManagedBotAuthority().data?.waiting ?? [];
  return decisionsOf(waiting, useManagedBotItems().data ?? []).filter((decision) => decision.botId === botId);
}

export function DecisionCards({ decisions, label }: { decisions: readonly BotDecision[]; label: string }) {
  return (
    <ul aria-label={label} className="mt-2 divide-y divide-border rounded-lg border border-border">
      {decisions.map(({ id, text, target }) => (
        <li key={id} className="flex flex-wrap items-center gap-2 px-4 py-3">
          <span className="min-w-0 flex-1 basis-48 break-words text-sm text-foreground">{text}</span>
          <button type="button" className={BUTTON} aria-label={`Look and decide: ${text}`} onClick={() => goToBots(target)}>Look and decide</button>
        </li>
      ))}
    </ul>
  );
}

export function JobRows({ jobs, label }: { jobs: readonly BotJob[]; label: string }) {
  return (
    <ul aria-label={label} className="mt-2 divide-y divide-border rounded-lg border border-border">
      {jobs.map(({ key, title, about, target }) => (
        <li key={key}>
          <button type="button" data-job={key} className="list-row w-full min-w-0 px-4 py-3 text-left focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary" onClick={() => goToBots(target)}>
            <span className="block break-words text-sm text-foreground">{title}</span>
            <span className="block text-xs text-muted-foreground">{about}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Whoever comes from a row or a link has lost the button they used. */
export function useHeadingFocus() {
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (document.activeElement === null || document.activeElement === document.body) headingRef.current?.focus({ preventScroll: true }); }, []);
  return headingRef;
}

function Job({ botId, workId, itemId }: { botId: string; workId: string | null; itemId: string | null }) {
  const headingRef = useHeadingFocus();
  const list = useJobsOf(botId);
  // A link can name work that is older than the list.
  const one = useManagedBotWork(workId === null ? { bot: botId } : { id: workId });
  const chats = useQuery({ queryKey: MANAGED_BOT_CHATS_QUERY_KEY, queryFn: loadManagedBotChats, refetchInterval: 5000, retry: false, networkMode: 'always' });
  const waiting = useManagedBotAuthority().data?.waiting ?? [];
  const older = workId === null ? undefined : one.data?.find(({ work }) => work.id === workId && work.botId === botId);
  const job = list.jobs.find(({ work, item }) => (workId !== null ? work?.work.id === workId : item?.id === itemId)) ?? (older && jobOf(botId, older, null));
  const isLoading = list.isPending || (workId !== null && one.isPending);
  const problem = list.error ?? one.error;
  const chat: ManagedBotChatView | undefined = chats.data?.find(({ id }) => id === job?.chatId);
  const decisions = job ? decisionsOf(waiting.filter(({ chatId, effect }) => (chatId !== null && chatId === job.chatId) || effect.id === job.item?.decision?.id), job.item ? [job.item] : []) : [];
  return (
    <div data-testid="bot-job" className={PAGE}>
      <button type="button" className={BUTTON} onClick={() => goToBots({ bot: botId, view: 'work' })}>All work</button>
      <h1 ref={headingRef} tabIndex={-1} className="mt-4 break-words text-xl font-medium text-foreground">{job?.title ?? 'Job'}</h1>
      {job && <p className="mt-1 text-sm text-muted-foreground">{job.about}</p>}
      {job && problem && <p role="alert" className="mt-2 text-sm text-destructive">This may be old. {problem.message}</p>}
      {!job && (isLoading
        ? <p className="mt-2 text-sm text-muted-foreground">Loading the job…</p>
        : problem && !(workId !== null && one.isFetched && !list.error)
          ? <p role="alert" className="mt-2 text-sm text-destructive">Could not load the job. {problem.message}</p>
          : <p role="status" className="mt-2 text-sm text-foreground">That job is not here any more, or you may not see it.</p>)}
      {job && job.chatId !== null && (
        <button type="button" className={`${BUTTON} mt-3`} onClick={() => goToBots({ bot: botId, chat: job.chatId ?? undefined })}>Open the chat{chat ? ` “${plain(chat.title)}”` : ''}</button>
      )}
      {decisions.length > 0 && (
        <section aria-labelledby="bot-job-decisions" className="mt-6">
          <h2 id="bot-job-decisions" className="text-base font-medium text-foreground">Needs you</h2>
          <DecisionCards decisions={decisions} label="Needs you" />
        </section>
      )}
      {job?.work && <div className="mt-6 overflow-hidden rounded-lg border border-border"><ManagedBotWorkOfId workId={job.work.work.id} startOpen /></div>}
      {job?.item && <ManagedBotItemOfId itemId={job.item.id} />}
    </div>
  );
}

export function WorkManagedBotSurfaces({ botId }: { botId: string }) {
  const { work, item } = useBotsAddress();
  return work === null && item === null ? <AllWork botId={botId} /> : <Job key={`${work}/${item}`} botId={botId} workId={work} itemId={item} />;
}

function AllWork({ botId }: { botId: string }) {
  const headingRef = useHeadingFocus();
  const { jobs, isPending, error } = useJobsOf(botId);
  const open = jobs.filter(({ isOver }) => !isOver);
  const over = jobs.filter(({ isOver }) => isOver);
  return (
    <div data-testid="bot-work-list" className={PAGE}>
      <h1 ref={headingRef} tabIndex={-1} className="text-xl font-medium text-foreground">Work</h1>
      <p className="mt-1 text-sm text-muted-foreground">What was sent to the bot and what it promised to do.</p>
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{jobs.length > 0 ? 'This list may be old.' : 'Could not load the work.'} {error.message}</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className={BUTTON} onClick={() => goToBots({ send: '' })}>Send an issue or a pull request</button>
        <button type="button" className={BUTTON} onClick={() => goToBots({ view: 'items' })}>Items of all bots</button>
      </div>
      {isPending && jobs.length === 0 && <p className="mt-4 text-sm text-muted-foreground">Loading the work…</p>}
      {!isPending && !error && jobs.length === 0 && <p className="mt-4 text-sm text-muted-foreground">No work yet. Send it an issue, or ask it for something in a chat.</p>}
      {open.length > 0 && <><h2 className="mt-6 text-base font-medium text-foreground">Open ({open.length})</h2><JobRows jobs={open} label="Open" /></>}
      {over.length > 0 && <><h2 className="mt-6 text-base font-medium text-foreground">Over ({over.length})</h2><JobRows jobs={over} label="Over" /></>}
    </div>
  );
}
