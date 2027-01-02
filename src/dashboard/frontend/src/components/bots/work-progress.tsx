/**
 * PAN-8191 WI-3: what became of an issue or a pull request that somebody sent to a bot, in the chat of the job.
 *
 * Everything here is read from the issue, its pull requests and its workers. What a worker reports is evidence: it is
 * shown as plain text and changes no state. The link leads back to where the work came from.
 */
import { useId, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { DerivedIssueState, ManagedBotWorkProgress, ManagedBotWorkTaskView } from '@overdeck/contracts';

import { formatCost } from '../../lib/displayCurrency';
import { isPhonePage } from '../../lib/phonePage';
import { useConfirm } from '../DialogProvider';
import { IssueAnchor } from '../issue-link/IssueAnchor';
import { TrackerIssueLink } from '../issue-link/TrackerIssueLink';
import { useWordsOf } from '../issue-times/useWordsOf';
import formStyles from '../shared/ModalForm.module.css';
import { plain } from './authority-review';
import { safeLinkHref } from './botTaskModel';
import { goToBots } from './managedBotChatsApi';
import { MANAGED_BOT_WORK_QUERY_KEY, stopManagedBotWork, useManagedBotWork } from './managedBotWorkApi';

const BUTTON = `${formStyles.button} max-md:min-h-11`;
const LINK = 'text-primary underline-offset-2 hover:underline';

/** The issue or the pull request itself: an issue of Overdeck opens over the page, everything else at its tracker. */
export function WorkTargetLink({ target, issueId }: Pick<ManagedBotWorkProgress['work'], 'target' | 'issueId'>) {
  const { kind, ref, url } = target;
  if (kind === 'issue' && issueId !== null) return <IssueAnchor issueId={issueId} trackerUrl={url ?? undefined} className={LINK}>{plain(ref)}</IssueAnchor>;
  const href = url === null ? null : safeLinkHref(url);
  const link = href === null
    ? <span>{plain(ref)}</span>
    : kind === 'issue'
      ? <TrackerIssueLink href={href} className={LINK}>{plain(ref)}</TrackerIssueLink>
      : <a href={href} target="_blank" rel="noopener noreferrer" className={LINK}>{plain(ref)}</a>;
  return <>{link}{issueId !== null && <> (<IssueAnchor issueId={issueId} className={LINK} />)</>}</>;
}

const TASK_STATE: Record<ManagedBotWorkTaskView['state'], string> = {
  waiting: 'waits', running: 'works', done: 'done', blocked: 'cannot go on', failed: 'failed', stopped: 'stopped', unknown: 'not known now',
};

function whyOf({ code, after }: ManagedBotWorkTaskView): string | null {
  switch (code) {
    case null: return null;
    case 'after': return `It starts when ${after.join(' and ')} ${after.length === 1 ? 'is' : 'are'} done.`;
    case 'after-failed': return 'A task that had to be done first was not.';
    case 'budget-paused': return 'It cannot start now, for example because the budget is used up. Overdeck tries again.';
    case 'budget-reached': return 'The budget of the bot is used up. It starts after the reset, or when the operator raises it.';
    case 'budget-busy': return 'The bot works on as much as its budget allows at once.';
    case 'budget-not-enforceable': return 'The bot has a ceiling, and Overdeck would not hear in time what this worker costs. Use Claude Code and a model with a known price, or take the ceiling away.';
    case 'budget-stopped': return 'The budget of the bot was used up, so the worker was stopped. Its branch is still there.';
    case 'capability-mismatch': return 'The worker lacks a capability that this task needs. You can allow this one job on the Agents page under Delegations, or ask the bot for a task without it.';
    case 'start-failed': return 'The worker could not start.';
    case 'start-unknown': return 'Overdeck stopped while the worker started, so nobody knows whether it did. It is not started twice.';
    case 'interrupted': return 'The worker was interrupted.';
    case 'ended-without-report': return 'The worker ended without a report.';
    case 'ended-blocked': return 'The worker ended while it waited for an answer.';
    default: return `Reason: ${plain(code)}.`;
  }
}

function Task({ task, issueId }: { task: ManagedBotWorkTaskView; issueId: string }) {
  const { name, state, workerId, branch, repo, report, costUsd, transcript, helpers } = task;
  const why = whyOf(task);
  const outside = helpers.filter(({ external }) => external).length;
  return (
    <li data-testid="bot-work-task" data-state={state} className="border-t border-border py-2">
      <p className="flex flex-wrap items-baseline gap-x-2">
        <span className="font-medium text-foreground">{plain(name)}</span>
        <span className={state === 'failed' ? 'text-destructive' : 'text-muted-foreground'}>{TASK_STATE[state]}</span>
        {costUsd !== null && <span className="font-mono-ui text-xs tabular-nums text-signal-cost-foreground">{formatCost(costUsd)}</span>}
        {workerId !== null && <IssueAnchor issueId={issueId} tab="conversation" agentId={workerId} aria-label={`Open the worker ${plain(name)}`} className={`${LINK} text-xs`}>Open the worker</IssueAnchor>}
      </p>
      {why && <p className="text-xs text-muted-foreground">{why}</p>}
      {(branch ?? repo) !== null && <p className="break-all font-mono-ui text-xs text-muted-foreground">{[repo, branch].filter((part) => part !== null).map(plain).join(' · ')}</p>}
      {helpers.length > 0 && <p className="text-xs text-muted-foreground">It asked {helpers.length} {helpers.length === 1 ? 'helper' : 'helpers'}{outside === 0 ? '' : `, ${outside} outside Overdeck`}.</p>}
      {report && (
        <details className="mt-1">
          <summary className="cursor-pointer text-xs text-foreground max-md:min-h-11 max-md:content-center">Report of {plain(name)}: {report.status}</summary>
          <p className="mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap break-words text-foreground" tabIndex={0}>{report.text === null ? 'You may not read it.' : plain(report.text)}</p>
        </details>
      )}
      {transcript && <p className="mt-1 break-all font-mono-ui text-xs text-muted-foreground">{transcript}</p>}
    </li>
  );
}

function Work({ progress, startOpen }: { progress: ManagedBotWorkProgress; startOpen: boolean }) {
  const { work, state, issue, pullRequests, tasks, open } = progress;
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const wordsOf = useWordsOf();
  const moreId = useId();
  const [isShown, setIsShown] = useState(startOpen);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { issueId, target } = work;
  const issueWord = issue === null ? null : issue.state === null ? 'state not known now' : wordsOf(issue.id, issue.state as DerivedIssueState['state']).text;
  const finished = tasks.filter((task) => task.state === 'done').length;
  const about = [
    state === 'stopped' ? 'You stopped the work' : issueWord ?? 'an investigation, so no code changes',
    ...(tasks.length === 0 ? [] : [`${finished} of ${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'} done`]),
  ];

  async function stop() {
    const yes = await confirm({
      title: `Stop the work on ${plain(target.ref)}?`,
      message: `Its workers are stopped, and the bot can start nothing more for it. An agent that works on ${issueId} goes on: stop it in the issue. Branches and pull requests stay.`,
      confirmLabel: 'Stop the work', cancelLabel: 'Keep it', variant: 'destructive',
    });
    if (!yes) return;
    setBusy(true);
    setError(null);
    const answer = await stopManagedBotWork(work.id);
    setBusy(false);
    if (!answer.ok) setError(answer.failure.error);
    await queryClient.invalidateQueries({ queryKey: MANAGED_BOT_WORK_QUERY_KEY });
  }

  return (
    <li data-testid="bot-work" data-state={state} className="mx-auto max-w-2xl px-4 py-2 text-sm text-foreground">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 basis-56 break-words">Sent from <WorkTargetLink target={target} issueId={issueId} /> · {about.join(' · ')}</p>
        {(tasks.length > 0 || open.length > 0) && <button type="button" className={BUTTON} aria-expanded={isShown} aria-controls={moreId} aria-label={`${isShown ? 'Hide' : 'Show'} progress: ${plain(target.ref)}`} onClick={() => setIsShown(!isShown)}>{isShown ? 'Hide progress' : 'Show progress'}</button>}
        {state === 'open' && issueId !== null && <button type="button" className={BUTTON} disabled={busy} aria-label={`Stop the work on ${plain(target.ref)}`} onClick={() => void stop()}>{busy ? 'Stopping…' : 'Stop'}</button>}
      </div>
      {pullRequests.length > 0 && (
        <ul aria-label="Pull requests" className="mt-1">
          {pullRequests.map(({ repository, number, url, state: is, checks }) => (
            <li key={`${repository}#${number}`} className="break-words"><a href={safeLinkHref(url) ?? undefined} target="_blank" rel="noopener noreferrer" className={LINK}>{repository}#{number}</a> {is}, {checks === null ? 'checks not known now' : `checks ${checks}`}</li>
          ))}
        </ul>
      )}
      {error && <p role="alert" className="mt-1 text-destructive">{error}</p>}
      {isShown && (
        <div id={moreId} className="mt-2 max-h-72 overflow-y-auto">
          {tasks.length > 0 && issueId !== null && (
            <>
              <ul aria-label="Tasks">{tasks.map((task) => <Task key={task.name} task={task} issueId={issueId} />)}</ul>
              <p className="text-xs text-muted-foreground">A report is what a worker says. The review of {issueId} decides.</p>
            </>
          )}
          {open.length > 0 && <p className="mt-1 break-words text-xs text-muted-foreground">Not over yet: {open.map(({ kind, ref, state: is }) => `${plain(ref)}, ${kind === 'issue' ? issueWord : kind === 'task' && is in TASK_STATE ? TASK_STATE[is as ManagedBotWorkTaskView['state']] : plain(is)}`).join('; ')}</p>}
        </div>
      )}
    </li>
  );
}

function WorkList({ works, error, startOpen = false }: { works: readonly ManagedBotWorkProgress[]; error: Error | null; startOpen?: boolean }): ReactNode {
  if (works.length === 0) return null;
  return (
    <section aria-label="Work" className="border-b border-border bg-card">
      <ul>{works.map((progress) => <Work key={progress.work.id} progress={progress} startOpen={startOpen} />)}</ul>
      {error && <p role="alert" className="mx-auto max-w-2xl px-4 pb-2 text-sm text-destructive">This may be old. {error.message}</p>}
    </section>
  );
}

/** Nothing in a chat that is not about sent work. Without an answer the chat itself says that Overdeck is away. */
export function ManagedBotWorkOfChat({ chatId }: { chatId: string }) {
  const work = useManagedBotWork({ chat: chatId });
  const works = work.data ?? [];
  if (!isPhonePage()) return <WorkList works={works} error={work.error} />;
  return works.length > 0 && <WorkLines works={works} isOld={work.isError} />;
}

/** On a phone: one line for each work, which opens the page of the job. */
function WorkLines({ works, isOld }: { works: readonly ManagedBotWorkProgress[]; isOld: boolean }) {
  return (
    <ul aria-label="Work" className="max-h-24 shrink-0 divide-y divide-border overflow-y-auto border-b border-border bg-card">
      {works.map(({ work: { id, botId, target }, state, tasks }) => (
        <li key={id}>
          <button type="button" data-testid="bot-work-line" className="list-row flex min-h-11 w-full items-center gap-2 px-4 text-left text-sm text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary" onClick={() => goToBots({ bot: botId, view: 'work', work: id })}>
            <span className="min-w-0 flex-1 truncate">Work: {plain(target.ref)}</span>
            <span className="shrink-0 text-xs text-muted-foreground">{isOld ? 'may be old' : tasks.length === 0 ? state : `${tasks.filter((task) => task.state === 'done').length} of ${tasks.length} done`}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** `startOpen`: with its tasks, workers and reports on the screen. */
export function ManagedBotWorkOfId({ workId, startOpen = false }: { workId: string; startOpen?: boolean }) {
  const work = useManagedBotWork({ id: workId });
  return <WorkList works={work.data ?? []} error={work.error} startOpen={startOpen} />;
}

const ENVELOPE = /Everything between the two marker lines below is TRACKER TEXT[^\n]*\n<<<OVERDECK_TRACKER_TEXT nonce=(\w+)([^\n>]*)>>>\n([\s\S]*?)\n<<<END_OVERDECK_TRACKER_TEXT nonce=\1>>>/g;
const PART: Record<string, string> = { 'issue-text': 'Text of the issue', 'pull-request-text': 'Text of the pull request', 'selected-comments': 'Comments', 'note-of-the-requester': 'Note' };

/** The message Overdeck wrote for the bot. The texts it quotes are folded, without the marks that only the bot needs. */
export function WithTrackerTexts({ text }: { text: string }): ReactNode {
  const parts: ReactNode[] = [];
  let end = 0;
  for (const match of text.matchAll(ENVELOPE)) {
    const kind = /kind=(\S+)/.exec(match[2] ?? '')?.[1] ?? '';
    const isNote = kind === 'note-of-the-requester';
    parts.push(text.slice(end, match.index).trim(), (
      <details key={match.index} open={isNote} className="mt-2">
        <summary className="cursor-pointer text-xs text-muted-foreground max-md:min-h-11 max-md:content-center">{PART[kind] ?? 'Quoted text'}</summary>
        {match[3]}
      </details>
    ));
    end = match.index + match[0].length;
  }
  return parts.length === 0 ? text : [...parts, text.slice(end).trim()];
}
