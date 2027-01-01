/**
 * PAN-8190 WI-3: what the managed bots promised to do, at `/bots?view=items`, by state, and what of it needs the operator on
 * the phone (`MobileNeedsYou.tsx`).
 *
 * - An item that waits says for what, why, and until when. What is not over comes from its own records, never from the item.
 * - A question and an approval look different and are answered in different places. A question has the one card every "Needs
 *   you" surface has, so one answer takes it away everywhere. An approval is only linked: it is given under "Requests and
 *   approvals", with everything it covers on the screen.
 * - Writing to the bot, a comment, another assignee and a cancellation change the item and nothing it links to.
 *
 * Titles, reasons and evidence come from bots and are shown as text (`plain`).
 */
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { create } from 'zustand';
import {
  MANAGED_BOT_ITEM_TEXT_MAX,
  type IssueState,
  type ManagedBotEntry,
  type ManagedBotItem,
  type ManagedBotItemDependency,
  type ManagedBotItemEvent,
  type ManagedBotItemState,
  type ManagedBotItemSummary,
} from '@overdeck/contracts';

import { useNow } from '../../hooks/useNow';
import { useAgentQuestionFeed } from '../../lib/agentQuestions';
import { formatRelativeTime } from '../../lib/formatRelativeTime';
import { isPhonePage } from '../../lib/phonePage';
import { useConfirm } from '../DialogProvider';
import { IssueAnchor } from '../issue-link/IssueAnchor';
import { useWordsOf, type WordsOf } from '../issue-times/useWordsOf';
import { AgentQuestionAnswer } from '../needsYou/AgentQuestionCard';
import formStyles from '../shared/ModalForm.module.css';
import { plain } from './authority-review';
import { OutsideLinks } from './BotTaskList';
import { touchable } from './chats-thread';
import { goToBots, useBotsAddress } from './managedBotChatsApi';
import { useWhyNotReady } from './managedBotSurfacesApi';
import { useKept } from './surfaces-back';
import { changeManagedBotItem, MANAGED_BOT_ITEMS_QUERY_KEY, moveManagedBotItem, useManagedBotItem, useManagedBotItems } from './managedBotItemsApi';
import { loadBotDirectory, MANAGED_BOTS_QUERY_KEY, type ManagedBotAnswer, setManagedBotState } from './managedBotsApi';

const BUTTON = `${formStyles.button} ${touchable}`;
const PRIMARY = `${formStyles.primaryButton} ${touchable}`;
const BADGE = 'inline-flex h-5 shrink-0 items-center rounded-md border px-1.5 text-xs font-medium';

/** The states of an item, which are not those of an issue, in the order on the page: first what a person has to do something about. */
const SECTIONS: readonly (readonly [state: ManagedBotItemState, title: string])[] = [
  ['needs-you', 'Needs you'], ['working', 'Working'], ['waiting', 'Waiting'], ['planned', 'Planned'], ['done', 'Done'], ['canceled', 'Canceled'],
];
const stateName = (state: ManagedBotItemState, isOperator: boolean): string =>
  state === 'needs-you' && !isOperator ? 'Needs the operator' : SECTIONS.find(([which]) => which === state)?.[1] ?? state;

const DEPENDENCY: Record<ManagedBotItemDependency['kind'], string> = { issue: 'Issue', 'pull-request': 'Pull request', worker: 'Worker', question: 'Question', consent: 'Approval' };

const UNDELIVERED: Record<string, string> = {
  'no-access': 'because the person it is for may not ask this bot on this project now',
  'bot-unavailable': 'because the bot is paused or archived',
  'chat-closed': 'because the chat about it is closed',
  'too-many-waiting': 'because too many messages wait in its chat',
};

const ACTIONS: Record<string, string> = {
  create: 'added it', edit: 'changed it', comment: 'commented', link: 'linked something', share: 'let somebody read the summary', unshare: 'stopped sharing the summary',
  start: 'started it', wait: 'waits', wake: 'woke it', ask: 'asked for a decision', answer: 'answered', reply: 'wrote to the bot', assign: 'handed it over',
  done: 'marked it done', 'done-anyway': 'marked it done although something was not over', cancel: 'canceled it',
};

const when = (iso: string): string => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const isOver = ({ state }: ManagedBotItem): boolean => state === 'done' || state === 'canceled';
const pullRequestName = ({ repository, number }: NonNullable<ManagedBotItem['pullRequest']>): string => `${repository}#${number}`;

function waitText({ wait, issue, pullRequest }: ManagedBotItem): string | null {
  if (!wait) return null;
  const { on } = wait;
  const what = on.kind === 'issue' ? `Waits for the issue ${issue?.id}`
    : on.kind === 'pull-request' && pullRequest ? `Waits for the pull request ${pullRequestName(pullRequest)} at commit ${pullRequest.head.slice(0, 7)}`
      : on.kind === 'worker' ? `Waits for the worker ${plain(on.ref)}`
        : on.kind === 'time' ? 'Waits for a time' : 'Waits for something Overdeck cannot see';
  const until = on.kind === 'time' ? `It goes on at ${when(wait.checkAt)}.` : `Overdeck wakes the bot at ${when(wait.checkAt)} at the latest.`;
  return `${what}: ${plain(wait.reason)}. ${until}`;
}

/** Everything of an item a person may look for. */
export function searchTextOf(item: ManagedBotItem | ManagedBotItemSummary, isOperator: boolean): string {
  const state = stateName(item.state, isOperator);
  if (item.detail === 'summary') return [item.botName, state, item.summary].join('\n').toLowerCase();
  return [
    item.title, item.botName, item.owner.label, item.projectKey, state, item.urgent ? 'urgent' : null, item.issue?.id, item.chat?.title,
    item.assignee.kind === 'bot' ? item.assignee.name : 'operator', item.pullRequest && pullRequestName(item.pullRequest), item.wait?.reason,
    item.decision?.kind === 'question' ? item.decision.title : item.decision?.action, ...item.evidence, ...item.workers.map(({ ref }) => ref),
  ].filter(Boolean).join('\n').toLowerCase();
}

/** Urgent ones first, then what is due first, then what changed last. */
const byUrgency = (a: ManagedBotItem, b: ManagedBotItem): number =>
  Number(b.urgent) - Number(a.urgent) || (a.dueAt ?? '9').localeCompare(b.dueAt ?? '9') || b.updatedAt.localeCompare(a.updatedAt);

function Decision({ item }: { item: ManagedBotItem }) {
  const { questions } = useAgentQuestionFeed();
  const { decision } = item;
  if (!decision) return null;
  if (decision.kind === 'consent') {
    return (
      <div data-testid="bot-item-consent" className="mt-2">
        <p className="text-sm text-foreground"><span className="font-medium">Approval:</span> {item.botName} wants to do {plain(decision.action)}, by {when(decision.expiresAt)}.</p>
        {decision.yours
          ? <>
              <p className="text-xs text-muted-foreground">This lets the bot do one exact step. An answer or a comment here does not allow it.</p>
              {!isPhonePage() && <button type="button" className={`${BUTTON} mt-2`} aria-label={`Look at ${plain(decision.action)} and decide`} onClick={() => goToBots({ view: 'approvals', step: decision.id })}>Look and decide</button>}
              {isPhonePage() && <p className="mt-1 text-xs text-muted-foreground">Decide it on the desktop, under Bots.</p>}
            </>
          : <p className="text-xs text-muted-foreground">Only the operator can allow it.</p>}
      </div>
    );
  }
  const question = questions.find(({ id }) => id === decision.id);
  return (
    <div data-testid="bot-item-question" className="mt-2">
      <p className="text-sm text-foreground"><span className="font-medium">Question:</span> {plain(decision.title)}</p>
      {!decision.yours
        ? <p className="text-xs text-muted-foreground">It waits for an answer of the operator.</p>
        // The card repeats the context. Without it the question was answered a moment ago, or is on its way here.
        : question ? <div className="mt-1"><AgentQuestionAnswer question={question} /></div> : <p className="whitespace-pre-line text-xs text-muted-foreground">{plain(decision.context)}</p>}
    </div>
  );
}

function historyText({ action, by, text }: ManagedBotItemEvent): string {
  return `${plain(by)} ${ACTIONS[action] ?? plain(action)}${text === null ? '' : `: ${plain(text)}`}`;
}

function History({ item }: { item: ManagedBotItem }) {
  const detail = useManagedBotItem(item.id);
  return (
    <>
      <h4 className="mt-3 text-sm font-medium text-foreground">Comments and history</h4>
      {detail.isPending && <p className="text-sm text-muted-foreground">Loading…</p>}
      {/* The page raises the alert when Overdeck does not answer; the rows would repeat it. */}
      {detail.isError && (detail.data ? <p className="text-xs text-muted-foreground">This history may be old.</p> : <p role="alert" className="text-sm text-destructive">Could not load it. {detail.error.message}</p>)}
      <ol aria-label={`History of ${plain(item.title)}`} className="mt-1 space-y-1 text-sm">
        {detail.data?.history.map((event) => (
          <li key={event.seq} className="sm:flex sm:gap-3">
            <time dateTime={event.at} className="block shrink-0 text-xs leading-5 text-muted-foreground">{when(event.at)}</time>
            <span className="min-w-0 whitespace-pre-wrap break-words text-foreground">{historyText(event)}</span>
          </li>
        ))}
      </ol>
    </>
  );
}

type FormKind = 'write' | 'assign' | 'done';
/** Makes the change, unless another one is still on its way. */
type Run = (change: () => Promise<ManagedBotAnswer<unknown>>, done: string) => Promise<boolean>;

/** A form somebody has open, with what they wrote. */
interface Draft {
  kind: FormKind;
  text: string;
  /** The id of a bot, or `OPERATOR`. */
  to: string;
}
const OPERATOR = 'operator';

/** By item. What somebody writes outlives the page, as the drafts of a chat do. */
export const useItemDrafts = create<{ drafts: Readonly<Record<string, Draft | null>> }>(() => ({ drafts: {} }));
const NO_IDS: readonly string[] = [];

/** Who else can have the item. */
const targetsOf = ({ assignee }: ManagedBotItem, bots: readonly ManagedBotEntry[], isOperator: boolean) => [
  ...bots.filter((bot) => bot.status === 'active' && !(assignee.kind === 'bot' && assignee.id === bot.id)).map((bot) => ({ value: bot.id, name: bot.name })),
  ...(assignee.kind === 'operator' ? [] : [{ value: OPERATOR, name: isOperator ? 'You' : 'The operator' }]),
];

interface FormProps {
  draft: Draft;
  item: ManagedBotItem;
  bots: readonly ManagedBotEntry[];
  isOperator: boolean;
  onRun: Run;
  onDraft: (draft: Draft) => void;
  onClose: () => void;
}

function ItemForm({ draft, item, bots, isOperator, onRun, onDraft, onClose }: FormProps) {
  const { kind, text, to } = draft;
  const [missing, setMissing] = useState<string | null>(null);
  const { id, version, assignee } = item;
  const targets = targetsOf(item, bots, isOperator);
  const isGone = kind === 'assign' && !targets.some(({ value }) => value === to);
  const form = useRef<HTMLFormElement>(null);
  // Also when the item moved to another list and the form was made again there, but never out of another field.
  useEffect(() => {
    if (document.activeElement?.matches('input, textarea, select')) return;
    const field = form.current?.querySelector<HTMLTextAreaElement | HTMLSelectElement>('select, textarea');
    field?.focus();
    if (field instanceof HTMLTextAreaElement) field.setSelectionRange(field.value.length, field.value.length);
  }, []);
  const hintId = useId();
  const said = text.trim();
  const name = plain(item.title);

  const run = async (change: () => Promise<ManagedBotAnswer<unknown>>, done: string) => {
    if (await onRun(change, done)) onClose();
  };
  /** A field that has to be filled in says so instead of a button that does nothing. */
  const withText = (change: () => Promise<ManagedBotAnswer<unknown>>, done: string) => (said === '' ? setMissing('Write something first.') : void run(change, done));
  const reply = () => withText(() => moveManagedBotItem(id, { action: 'reply', text: said }), `${assignee.kind === 'bot' ? assignee.name : 'The bot'} gets it now.`);
  const comment = () => withText(() => changeManagedBotItem(id, { action: 'comment', text: said }), 'Your comment is added. The bot was not told.');
  const submit = () => {
    if (kind === 'write') return assignee.kind === 'bot' ? reply() : comment();
    if (kind === 'done') return withText(() => moveManagedBotItem(id, { action: 'done', version, override: said }), `“${name}” is done.`);
    const target = targets.find(({ value }) => value === to);
    if (!target) return setMissing('Choose who gets the item.');
    const done = to === OPERATOR ? `${isOperator ? 'You have' : 'The operator has'} it now.` : `${target.name} has it now, with its links and comments.`;
    void run(() => moveManagedBotItem(id, { action: 'assign', version, to: to === OPERATOR ? { kind: 'operator' } : { kind: 'bot', id: to }, ...(said === '' ? {} : { reason: said }) }), done);
  };
  const label = { write: 'Text', assign: 'What they should know (optional)', done: 'Why is it done although something is not over?' }[kind];
  const title = { write: `Write about ${name}`, assign: `Hand over ${name}`, done: `Mark ${name} done` }[kind];
  const hint = {
    write: assignee.kind === 'bot' ? `${assignee.name} reads what you send and goes on with it. A comment only stays here.` : 'Nobody but the people who see this item reads it.',
    assign: 'The links, the evidence and the comments stay. It gives a bot no permission it did not have.',
    done: 'Your reason is kept in the history. Nothing the item links to is changed.',
  }[kind];

  return (
    <form
      ref={form}
      aria-label={title}
      aria-describedby={hintId}
      className="mt-2 space-y-2 rounded-lg border border-border p-3"
      onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}
      onSubmit={(event) => { event.preventDefault(); submit(); }}
    >
      {kind === 'assign' && (
        <label className="block text-sm text-foreground">To
          <select className={`${formStyles.select} ${touchable} mt-1`} value={isGone ? '' : to} aria-invalid={isGone || undefined} onChange={(event) => { setMissing(null); onDraft({ ...draft, to: event.target.value }); }}>
            {isGone && <option value="" disabled>Choose again: who you chose cannot have it now</option>}
            {targets.map(({ value, name: target }) => <option key={value} value={value}>{target}</option>)}
          </select>
        </label>
      )}
      <label className="block text-sm text-foreground">{label}
        <textarea
          rows={3}
          maxLength={MANAGED_BOT_ITEM_TEXT_MAX}
          aria-invalid={(missing !== null && kind !== 'assign') || undefined}
          className={`${formStyles.textarea} mt-1`}
          value={text}
          onChange={(event) => { setMissing(null); onDraft({ ...draft, text: event.target.value }); }}
        />
      </label>
      {missing && <p role="alert" className="text-sm text-destructive">{missing}</p>}
      <p id={hintId} className="text-xs text-muted-foreground">{hint}</p>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={PRIMARY}>{kind === 'write' ? (assignee.kind === 'bot' ? `Send to ${assignee.name}` : 'Add as a comment') : kind === 'assign' ? 'Hand over' : 'Mark done'}</button>
        {kind === 'write' && assignee.kind === 'bot' && <button type="button" className={BUTTON} onClick={comment}>Add as a comment</button>}
        <button type="button" className={BUTTON} onClick={onClose}>Close</button>
      </div>
    </form>
  );
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="contents">
      <dt className="text-muted-foreground">{name}</dt>
      <dd className="min-w-0 break-words text-foreground">{children}</dd>
    </div>
  );
}

interface RowProps {
  item: ManagedBotItem;
  bots: readonly ManagedBotEntry[];
  isOperator: boolean;
  wordsOf: WordsOf;
  now: Date;
  onRun: Run;
  /** Kept by the list: a row that moves to another state is made again there, and stays open. */
  isOpen: boolean;
  onToggle: () => void;
  /** Kept there too, so that nothing somebody writes is lost with the move. */
  draft: Draft | null;
  onDraft: (draft: Draft | null) => void;
}

function ItemRow({ item, bots, isOperator, wordsOf, now, onRun, isOpen, onToggle, draft, onDraft }: RowProps) {
  const confirm = useConfirm();
  const more = useRef<HTMLButtonElement>(null);
  const moreId = useId();
  const { id, version, assignee, pullRequest, issue, chat, decision } = item;
  const issueWord = (linked: NonNullable<ManagedBotItem['issue']>): string => wordsOf(linked.id, linked.state as IssueState).text;
  const name = plain(item.title);
  const over = isOver(item);
  const waits = over ? null : waitText(item);
  const isLate = !over && item.dueAt !== null && Date.parse(item.dueAt) < now.getTime();
  // The question and the approval are on the screen already.
  const live = over ? [] : item.dependencies.filter(({ kind }) => decision === null || (kind !== 'question' && kind !== 'consent'));
  const has = assignee.kind === 'bot' ? `${assignee.name} has it` : isOperator ? 'You have it' : 'The operator has it';
  const button = (label: string, run: () => void, isOff = false) => <button type="button" className={BUTTON} disabled={isOff} aria-label={`${label}: ${name}`} onClick={run}>{label}</button>;
  const notReady = useWhyNotReady(assignee.kind === 'bot' ? assignee.id : '');
  const canGoOn = assignee.kind === 'bot' && decision === null && item.state !== 'working';

  const show = (kind: FormKind) => onDraft({ kind, text: '', to: targetsOf(item, bots, isOperator)[0]?.value ?? '' });

  function finish() {
    if (item.dependencies.length > 0) return show('done');
    void onRun(() => moveManagedBotItem(id, { action: 'done', version }), `“${name}” is done.`);
  }

  async function cancel() {
    const stays = pullRequest?.state === 'open' ? ` ${pullRequestName(pullRequest)} stays open.` : '';
    const yes = await confirm({
      title: `Cancel “${name}”?`,
      message: `${assignee.kind === 'bot' ? `${assignee.name} is told to stop.` : 'The item is over.'}${stays} An approval that waits still has to be decided. You cannot open the item again.`,
      confirmLabel: 'Cancel the item', cancelLabel: 'Keep it', variant: 'destructive',
    });
    if (yes) await onRun(() => moveManagedBotItem(id, { action: 'cancel', version }), `“${name}” is canceled.${stays}`);
  }

  return (
    <li data-testid="bot-item" data-item={id} data-state={item.state} className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="min-w-0 break-words text-sm font-medium text-foreground">{name}</h3>
        {item.urgent && !over && <span className={`${BADGE} badge-bg-warning badge-border-warning text-warning-foreground`}>Urgent</span>}
        {item.dueAt !== null && !over && <span className={`${BADGE} ${isLate ? 'badge-bg-destructive badge-border-destructive text-destructive' : 'badge-bg-muted border-border text-muted-foreground'}`}>{isLate ? 'Was due' : 'Due'} {when(item.dueAt)}</span>}
      </div>
      <p className="break-words text-xs text-muted-foreground">
        {[has, `for ${item.mine ? 'you' : plain(item.owner.label)}`, item.projectKey, `changed ${formatRelativeTime(item.updatedAt, now)}`].filter(Boolean).join(' · ')}
      </p>
      {waits && <p data-testid="bot-item-wait" className="mt-1 whitespace-pre-line break-words text-sm text-foreground">{waits}</p>}
      {!over && <Decision item={item} />}
      {live.length > 0 && <p data-testid="bot-item-dependencies" className="mt-1 break-words text-xs text-muted-foreground">Not over yet: {live.map(({ kind, ref, state }) => `${DEPENDENCY[kind]} ${plain(ref)}, ${kind === 'issue' && issue && issue.state !== null ? issueWord(issue) : plain(state)}`).join('; ')}</p>}
      {item.undelivered && <p className="mt-1 text-xs text-foreground">The bot has not been told the latest yet, {UNDELIVERED[item.undelivered] ?? `(${plain(item.undelivered)})`}. Overdeck tries again.</p>}
      <button ref={more} type="button" className={`${BUTTON} mt-2`} aria-expanded={isOpen} aria-controls={moreId} aria-label={`Details of ${name}`} onClick={() => { onToggle(); onDraft(null); }}>{isOpen ? 'Less' : 'More'}</button>
      {isOpen && (
        <div id={moreId} className="mt-2">
          <dl className="grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
            {issue && <Fact name="Issue">{isPhonePage() ? issue.id : <IssueAnchor issueId={issue.id} className="text-primary underline-offset-2 hover:underline" />} {issue.state === null ? 'state not known now' : issueWord(issue)}</Fact>}
            {pullRequest && (
              <Fact name="Pull request">
                <a href={pullRequest.url} target="_blank" rel="noreferrer noopener" className="text-primary underline-offset-2 hover:underline">{pullRequestName(pullRequest)}</a>{' '}
                {pullRequest.state ?? 'state not known now'}, commit {pullRequest.head.slice(0, 7)}{pullRequest.superseded ? '. It has another commit now, so its checks say nothing about this one.' : pullRequest.checks ? `, checks ${pullRequest.checks}` : ''}
              </Fact>
            )}
            {item.workers.length > 0 && <Fact name="Workers">{item.workers.map(({ ref, status }, index) => (
              <span key={ref}>{index > 0 && ', '}{issue && !isPhonePage() && !ref.startsWith('mbj_') ? <IssueAnchor issueId={issue.id} tab="conversation" agentId={ref} aria-label={`Open the worker ${plain(ref)}`} className="text-primary underline-offset-2 hover:underline">{plain(ref)}</IssueAnchor> : plain(ref)} ({status === 'unknown' ? 'not known now' : status})</span>
            ))}</Fact>}
            {chat && <Fact name="Chat">{isPhonePage() ? plain(chat.title) : <button type="button" className={BUTTON} aria-label={`Open the chat ${plain(chat.title)}`} onClick={() => goToBots({ bot: item.botId, chat: chat.id })}>{plain(chat.title)}</button>}</Fact>}
            {item.evidence.length > 0 && <Fact name="Evidence"><OutsideLinks label="Evidence" links={item.evidence.map(plain)} /></Fact>}
            <Fact name="Added">{when(item.createdAt)}, to the items of {item.botName}</Fact>
          </dl>
          {!over && (
            <div className="mt-3 flex flex-wrap gap-2">
              {button('Write', () => show('write'))}
              {button('Hand over', () => show('assign'))}
              {canGoOn && button('Go on now', () => void onRun(() => moveManagedBotItem(id, { action: 'start', version }), `${assignee.name} goes on with it now.`), notReady !== null)}
              {(isOperator || item.dependencies.length === 0) && button('Mark done', finish)}
              {button('Cancel item', () => void cancel())}
            </div>
          )}
          {!over && canGoOn && notReady && <p className="mt-1 text-xs text-muted-foreground">{notReady} It can go on after that.</p>}
          {draft && !over && <ItemForm key={draft.kind} draft={draft} item={item} bots={bots} isOperator={isOperator} onRun={onRun} onDraft={onDraft} onClose={() => { onDraft(null); more.current?.focus(); }} />}
          <History item={item} />
        </div>
      )}
    </li>
  );
}

/** The items, what a person did to one last, and how to do it. `named`: the one the address names, which is open. */
function useItems(named: string | null = null) {
  const queryClient = useQueryClient();
  const items = useManagedBotItems();
  const directory = useQuery({ queryKey: MANAGED_BOTS_QUERY_KEY, queryFn: loadBotDirectory, refetchInterval: 5000, retry: false, networkMode: 'always' });
  const [notice, setNotice] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [openIds, setOpenIds] = useKept('items/open', NO_IDS);
  const drafts = useItemDrafts((state) => state.drafts);
  const [shownFor, setShownFor] = useState<string | null>(null);
  if (named !== shownFor) {
    setShownFor(named);
    if (named !== null) setOpenIds((ids) => [...ids, named]);
  }
  const headingRef = useRef<HTMLHeadingElement>(null);
  const isBusy = useRef(false);
  const wordsOf = useWordsOf();

  // A question that was answered anywhere moves its item on.
  const open = useAgentQuestionFeed().questions.map(({ id, status }) => `${id} ${status}`).join();
  const seen = useRef(open);
  useEffect(() => {
    if (seen.current === open) return;
    seen.current = open;
    void queryClient.invalidateQueries({ queryKey: MANAGED_BOT_ITEMS_QUERY_KEY });
  }, [open, queryClient]);

  const run: Run = async (change, done) => {
    isBusy.current = true;
    setError(null);
    setNotice('');
    const answer = await change();
    // Also after a refusal: often somebody else was first.
    await queryClient.invalidateQueries({ queryKey: MANAGED_BOT_ITEMS_QUERY_KEY });
    isBusy.current = false;
    if (answer.ok) setNotice(done);
    else setError(answer.failure.error);
    // The row that held the keyboard has often moved to another list.
    requestAnimationFrame(() => {
      if (document.activeElement === null || document.activeElement === document.body) headingRef.current?.focus();
    });
    return answer.ok;
  };
  return {
    items, notice, wordsOf,
    /** What the list keeps for a row. */
    kept: (id: string) => {
      const draft = drafts[id] ?? null;
      // A text that is not sent yet is never behind a closed row.
      const isOpen = openIds.includes(id) || draft !== null;
      return {
        isOpen, draft,
        onToggle: () => setOpenIds((ids) => (isOpen ? ids.filter((other) => other !== id) : [...ids, id])),
        onDraft: (next: Draft | null) => useItemDrafts.setState((state) => ({ drafts: { ...state.drafts, [id]: next } })),
      };
    },
    error, headingRef, setNotice, setError,
    run: ((change, done) => (isBusy.current ? Promise.resolve(false) : run(change, done))) as Run,
    bots: (directory.data?.bots ?? []).filter((bot): bot is ManagedBotEntry => bot.kind === 'managed'),
    isOperator: directory.data?.mayManage === true,
  };
}

function Notices({ items, notice, error }: { items: ReturnType<typeof useManagedBotItems>; notice: string; error: string | null }) {
  // The row that was changed can be far down the page, so this stays at the edge of the screen.
  return (
    <div data-testid="bot-items-notices" className="sticky top-0 z-10 bg-background">
      <p role="status" className="py-2 text-sm text-foreground empty:hidden">{notice}</p>
      {error && <p role="alert" className="py-2 text-sm text-destructive">{error}</p>}
      {items.isError && (
        <p role="alert" className="py-2 flex flex-wrap items-center gap-2 text-sm text-destructive">
          {items.data ? 'These items may be old.' : 'Could not load the items.'} {items.error.message}
          <button type="button" className={BUTTON} onClick={() => void items.refetch()}>Try again</button>
        </p>
      )}
    </div>
  );
}

export function BoardManagedBotItems() {
  const queryClient = useQueryClient();
  const { item: named } = useBotsAddress();
  const { items, notice, error, headingRef, setNotice, setError, run, bots, isOperator, wordsOf, kept } = useItems(named);
  const now = useNow();
  const [search, setSearch] = useKept('items/search', '');
  const [lookedFor, setLookedFor] = useState(named);
  if (lookedFor !== named) {
    setLookedFor(named);
    setSearch('');
  }

  // The button that led here is gone with its page. An item the address names takes the keyboard as soon as it is there.
  const isLoaded = items.data !== undefined;
  useEffect(() => {
    const row = named === null ? null : document.querySelector<HTMLElement>(`[data-item="${CSS.escape(named)}"] button[aria-expanded]`);
    row?.closest('li')?.scrollIntoView?.({ block: 'nearest' });
    (row ?? headingRef.current)?.focus({ preventScroll: row !== null });
  }, [headingRef, named, isLoaded]);
  const isNamedGone = named !== null && isLoaded && !items.data.some(({ id }) => id === named);

  const words = search.trim().toLowerCase();
  const shown = (items.data ?? []).filter((item) => searchTextOf(item, isOperator).includes(words));
  const full = shown.filter((item): item is ManagedBotItem => item.detail === 'full').sort(byUrgency);
  const summaries = shown.filter((item): item is ManagedBotItemSummary => item.detail === 'summary');

  async function track(bot: ManagedBotEntry, on: boolean) {
    setError(null);
    setNotice('');
    const answer = await setManagedBotState(bot, on ? 'items-on' : 'items-off');
    await queryClient.invalidateQueries({ queryKey: MANAGED_BOTS_QUERY_KEY });
    if (!answer.ok) setError(answer.failure.error);
    else setNotice(on ? `${bot.name} adds items again.` : `${bot.name} adds no new items. Its chats and its approvals stay as they are.`);
  }

  return (
    <main data-testid="bot-items" className="mx-auto w-full max-w-3xl px-6 py-8 max-md:px-4">
      <button type="button" className={BUTTON} onClick={() => goToBots({})}>Back to Bots</button>
      <h1 ref={headingRef} tabIndex={-1} className="mt-4 text-xl font-medium text-foreground">Items</h1>
      <p className="mt-1 text-sm text-muted-foreground">What your bots promised to do. An item gives a bot no permission.</p>
      <Notices items={items} notice={notice} error={error} />
      {items.isPending && <p className="mt-4 text-sm text-muted-foreground">Loading the items…</p>}
      {isNamedGone && <p role="status" className="mt-4 text-sm text-foreground">That item is not here any more, or you may not see it.</p>}
      {items.data && items.data.length > 0 && (
        <input type="search" aria-label="Search items" placeholder="Search titles, bots, people, issues and reasons" className={`${formStyles.input} ${touchable} mt-4`} value={search} onChange={(event) => setSearch(event.target.value)} />
      )}
      {items.data && shown.length === 0 && (
        <p className="mt-4 text-sm text-muted-foreground">{words === '' ? 'No items yet. A bot adds one when it promises something that takes longer than one answer.' : 'No item matches.'}</p>
      )}
      {SECTIONS.map(([which]) => {
        const list = full.filter((item) => item.state === which);
        if (list.length === 0) return null;
        const title = stateName(which, isOperator);
        return (
          <section key={which} aria-label={title} className="mt-6">
            <h2 className="text-base font-medium text-foreground">{title} ({list.length})</h2>
            <ul className="mt-2 divide-y divide-border rounded-lg border border-border">
              {list.map((item) => <ItemRow key={item.id} item={item} bots={bots} isOperator={isOperator} wordsOf={wordsOf} now={now} onRun={run} {...kept(item.id)} />)}
            </ul>
          </section>
        );
      })}
      {summaries.length > 0 && (
        <section aria-label="Shared with you" className="mt-6">
          <h2 className="text-base font-medium text-foreground">Shared with you ({summaries.length})</h2>
          <ul className="mt-2 divide-y divide-border rounded-lg border border-border">
            {summaries.map((item) => (
              <li key={item.id} className="px-4 py-3">
                <p className="whitespace-pre-line break-words text-sm text-foreground">{plain(item.summary)}</p>
                <p className="text-xs text-muted-foreground">{item.botName} · {stateName(item.state, isOperator)} · changed {formatRelativeTime(item.updatedAt, now)}</p>
              </li>
            ))}
          </ul>
        </section>
      )}
      {isOperator && bots.some(({ status }) => status !== 'archived') && (
        <fieldset className="mt-8">
          <legend className="text-base font-medium text-foreground">Which bots add items</legend>
          <p className="mt-1 text-sm text-muted-foreground">Switched off, a bot adds no new items. The items here, its chats and what needs your approval stay as they are.</p>
          {bots.filter(({ status }) => status !== 'archived').map((bot) => (
            <label key={bot.id} className={`mt-2 flex items-center gap-2 text-sm text-foreground ${touchable}`}>
              <input type="checkbox" checked={!bot.itemsOff} onChange={(event) => void track(bot, event.target.checked)} />
              {bot.name}
            </label>
          ))}
        </fieldset>
      )}
    </main>
  );
}

/** On the Bots page: how many there are, and the way to them. */
export function ManagedBotItemsEntry() {
  const items = useManagedBotItems();
  const open = (items.data ?? []).filter(({ state }) => state !== 'done' && state !== 'canceled');
  const waiting = open.filter(({ state }) => state === 'needs-you').length;
  return (
    <section aria-labelledby="bot-items-heading" className="mt-6">
      <h2 id="bot-items-heading" className="text-base font-medium text-foreground">Items</h2>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="min-w-0 flex-1 basis-64 text-sm text-muted-foreground">
          What your bots promised to do.{items.data ? ` ${open.length === 0 ? 'None is open.' : `${open.length} open${waiting === 0 ? '' : `, ${waiting} waiting for a decision`}.`}` : ''}
        </p>
        <button type="button" className={BUTTON} onClick={() => goToBots({ view: 'items' })}>Show items</button>
      </div>
    </section>
  );
}

/** One item with all it links to, on the page of its job (PAN-8200). Nothing when this person may only read its summary. */
export function ManagedBotItemOfId({ itemId }: { itemId: string }) {
  const { items, notice, error, headingRef, run, bots, isOperator, wordsOf, kept } = useItems(itemId);
  const now = useNow();
  const item = items.data?.find((entry): entry is ManagedBotItem => entry.detail === 'full' && entry.id === itemId);
  if (!item) return null;
  return (
    <section aria-labelledby="bot-job-item" className="mt-6">
      <h2 id="bot-job-item" ref={headingRef} tabIndex={-1} className="text-base font-medium text-foreground">{stateName(item.state, isOperator)}</h2>
      <Notices items={items} notice={notice} error={error} />
      <ul aria-label="Item" className="mt-2 rounded-lg border border-border"><ItemRow item={item} bots={bots} isOperator={isOperator} wordsOf={wordsOf} now={now} onRun={run} {...kept(item.id)} /></ul>
    </section>
  );
}

/** What a bot handed to the operator, inside its row of "Needs you" on the phone. A question has a row of its own there. */
export function HandedManagedBotItems({ botId }: { botId: string }) {
  const { items, notice, error, headingRef, run, bots, isOperator, wordsOf, kept } = useItems();
  const now = useNow();
  const handed = (items.data ?? []).filter((item): item is ManagedBotItem => item.detail === 'full' && item.botId === botId && item.assignee.kind === 'operator' && !isOver(item) && item.decision === null);
  return (
    <div>
      <h3 ref={headingRef} tabIndex={-1} className="sr-only">Items</h3>
      <Notices items={items} notice={notice} error={error} />
      {items.isPending && <p className="mt-1 text-xs text-muted-foreground">Loading the items…</p>}
      <ul className="-mx-4 divide-y divide-border">
        {handed.sort(byUrgency).map((item) => <ItemRow key={item.id} item={item} bots={bots} isOperator={isOperator} wordsOf={wordsOf} now={now} onRun={run} {...kept(item.id)} />)}
      </ul>
    </div>
  );
}
