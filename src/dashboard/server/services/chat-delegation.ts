/**
 * What every chat provider's delegation handler does (PAN-6601 WI-6, shared since PAN-7718 WI-1).
 *
 * An adapter (`factory-slack.ts`) decodes the command, reads the request in the message and calls one
 * method here per message or click. Everything about the provider is behind `ChatPort`: how a record
 * names its thread, how a post is made, and the texts. Nothing here knows a provider.
 *
 * - `start`: a message that names an issue starts it like `pan start <ID> --plan auto`, resumes it, or
 *   joins the agent that already runs. One that names none opens a conversation in the project it is
 *   about, and asks which project with buttons when nothing tells. In a thread that already has work
 *   it is a reply instead.
 * - `steer`: a plain reply in the thread. It reaches the thread's agent, else its conversation.
 *   Without either it is dropped: people talk in old threads.
 * - `answer`: a click on a project button. Only the person who asked can choose.
 * - `stop`: ends the work of its own record and of no other, where the provider offers it (`ChatPort.stop`).
 *   The agent of an issue is killed only from the thread that started it last, because the kill ends
 *   every agent of the issue; any other thread stops following it.
 * - `recorded`: the opt-in is off, and the thread is told that nothing runs.
 *
 * PAN-8000: when the owner's message starts work, the thread hears so. Nothing waits for that post.
 *
 * In a place that is tied to a conversation (`chat-ties.ts`, PAN-7880) what names no issue and no project
 * goes to that conversation. The thread's record gets no work from it. No earlier message of the thread goes along.
 * A quoted message does, as background: the owner chose it, or saw it on the card (PAN-8023 D-2). One that cannot be
 * passed on is told to the agent or conversation, and to the thread; a tied place hears it with the answer.
 *
 * PAN-8194: a message for a named bot goes to that bot and to nothing else. Which one it is for, and whether its writer may ask it,
 * is decided in `managed-bots/routes-thread.ts`; the approval gate comes before it as before everything else.
 *
 * PAN-7881: what somebody other than the owner wrote reaches this module only through the approval gate.
 * `written` says what a message would do, for the owner's card, and `approved` does it with the text, the
 * project and the thread that the owner saw. Both decide with `plan`, as `start` and `steer` do, so the
 * card and the work cannot differ. Nobody but the owner is ever asked for a project.
 *
 * PAN-8485: a message that is not dropped gets 👀, and 👍 when its work begins (`chat-reactions.ts`). Nothing waits for them.
 *
 * PAN-8192: a message that passed is also handed to the rules of the managed bots (`chat-rule-events.ts`), beside what it does here.
 *
 * The files of a message (PAN-7891) are loaded on the thread's chain, just before it goes to the conversation
 * or the agent, and forgotten when that work is over. The thread hears which ones did not go along.
 *
 * Claim, answer, then work. The intake takes one event at a time, so a method writes `starting` to the
 * thread's record, returns `done`, and does the rest on one chain per thread. A failed record write
 * throws, so the event comes again, and nothing has run. The thread's key is in the in-memory
 * `starting` count before the record says so, and leaves it after the record is cleared, so the relay
 * (`chat-thread-relay.ts`) never reports a live start as interrupted. Two threads that start one issue
 * meet on a chain per issue, so it is launched once.
 *
 * The request text of an open project question waits in memory only. Logs carry one line per outcome,
 * `[<log tag>] <deliveryId> <outcome>`: never a text, a name or a token.
 */
import { createHash, randomUUID } from 'node:crypto';

import { type DerivedIssueState, MANAGED_BOT_CHAT_MAX_FILES, type MessageTarget } from '@overdeck/contracts';

import { missingHomeForOutside } from '../../../lib/issue-home.js';
import type { ChatPlaceRef, offerPlace } from '../../../lib/overdeck/chat-place-records.js';
import { resolveTiedConversation } from '../../../lib/overdeck/conversation-successor.js';
import { listProjectsAsync, resolveProjectFromIssueSync } from '../../../lib/projects.js';
import type { ManagedBotIncomingEvent } from './managed-bots/automation-event-port.js';
import { changedSinceCard, currentManagedBotRoutes, type ManagedBotRouteMatch, type ManagedBotRoutePort, type ManagedBotRouteRefusal, targetOfManagedBot } from './managed-bots/routes-port.js';
import type { RunResult } from './approval-gate.js';
import { approvedWriter } from './approved-writer.js';
import { type ChatAsk, type ChatPort, type ChatStopTexts, type ChatWritten, reactionTarget, textSign } from './chat-delegation-port.js';
import { type ChatReactions, chatReactions, type StartSign } from './chat-reactions.js';
import { noteChatForRules, tellManagedBotRules } from './chat-rule-events.js';
import { afterDoor, chatFileDoors, noteFiles, type ChatFileDoors } from './chat-file-delivery.js';
import { allLeft, chatFileKey, chatFileRefs, chatFiles, firstFiles, NO_CHAT_FILES, type ChatFiles, type ChatFileSet } from './chat-files.js';
import {
  agentMessage,
  botRequest,
  asksNothing,
  conversationPrompt,
  conversationReply,
  isQuoteAlone,
  leftOutLine,
  parseProjectChoice,
  projectButtons,
  type ChatButton,
  type ChatPromptInput,
  type ChatRequest,
  type ChatThreadMessages,
} from './chat-request.js';
import { tieText, type TieLine } from './chat-tie-text.js';
import type { ChatTie, ChatTies } from './chat-ties.js';
import { hasWork, type ChatConversationTurn, type ChatThreadRecord, type ChatThreadStore } from './chat-threads.js';
import {
  deliverOnce,
  DeliveryQueue,
  InflightStarts,
  launchIssueCommand,
  messageIssueAgent,
  reportStartFailure,
  runningAgentOf,
  workAgentAction,
  type LaunchedCommand,
  type MessageAgent,
  type WorkAgentAction,
} from './delegation-agents.js';
import { defaultCreateConversation, defaultMessageConversation, type DoorAnswer } from './delegation-conversations.js';
import type { IntegrationHandlerOutcome } from './integration-handlers.js';
import { getSharedIssueService } from './issue-service-singleton.js';
import { conversationLastMessageId } from './linear-conversation-activity.js';
import { matchProjectAnswer, type ProjectEntry } from './linear-project-choice.js';

export type { ChatAsk, ChatPort, ChatStopTexts } from './chat-delegation-port.js';

/** How many requests wait in memory for their project. */
export const WAITING_REQUESTS_MAX = 100;

/** What a message does now. Reading it changes nothing. */
type ChatPlan =
  /** Only this text is posted. */
  | { readonly kind: 'text'; readonly text: string; readonly outcome: string }
  | { readonly kind: 'drop' }
  | { readonly kind: 'issue'; readonly issueId: string }
  | { readonly kind: 'reply'; readonly record: ChatThreadRecord }
  | { readonly kind: 'chosen'; readonly choiceId: string; readonly projectKey: string }
  /** To the conversation that the place is tied to. */
  | { readonly kind: 'tie'; readonly conversation: string }
  | { readonly kind: 'conversation'; readonly projectKey: string }
  /** To a named bot (PAN-8194). */
  | ManagedBotRouteMatch
  | { readonly kind: 'ask' };

export interface ChatDelegationDeps<R extends ChatThreadRecord> {
  readonly store: Pick<ChatThreadStore<R>, 'get' | 'update'>;
  /** Absent: no place is tied to a conversation. */
  readonly ties?: Pick<ChatTies, 'at' | 'enqueue' | 'drop' | 'mentioned'>;
  /** Absent: a new place is not offered to the owner (PAN-7895). `everybodyAllowed` never rejects; a place where it is true needs no notice (PAN-8220). */
  readonly places?: { readonly offer: typeof offerPlace; readonly everybodyAllowed?: (place: ChatPlaceRef) => Promise<boolean> };
  /** The named bots of the connected chats (PAN-8194). Null: this server has none, and no message is for one. */
  bots?(): Pick<ManagedBotRoutePort, 'resolve' | 'accept' | 'deliver' | 'stop'> | null;
  /** The conversation that the one of a tie means now; the same name when there is none. */
  tiedConversation(name: string): string;
  listProjects(): Promise<readonly ProjectEntry[]>;
  resolveProject(issueId: string): { readonly projectKey: string; readonly projectPath: string } | null;
  /** PAN-7807: how to choose a project for an issue without a home, else null. */
  missingHome(issueId: string): string | null;
  derivedState(issueId: string): DerivedIssueState | null;
  workAgentAction(issueId: string): Promise<WorkAgentAction>;
  runningAgentOf(issueId: string): Promise<string | null>;
  launch(args: readonly string[], input: { readonly issueId: string; readonly cwd: string }): Promise<LaunchedCommand>;
  /** PAN-7877: the server log and the issue's Activity tab, never the thread. */
  reportStartFailure(issueId: string, error: unknown): void;
  readonly messageAgent: MessageAgent;
  /** Whether the agent's screen shows a permission prompt. Rejects when the screen cannot be read. */
  agentWaitsForPermission(agentId: string): Promise<boolean>;
  readonly reactions: Pick<ChatReactions, 'seen' | 'startsWhen' | 'startFailed'>;
  readonly files: Pick<ChatFiles, 'load' | 'read' | 'forget'>;
  readonly fileDoors: ChatFileDoors;
  createConversation(body: { readonly message: string; readonly projectKey: string; readonly draftId?: string; readonly attachments?: readonly string[] }): Promise<DoorAnswer>;
  messageConversation(name: string, message: string): Promise<DoorAnswer>;
  conversationLastMessageId(name: string): Promise<string | null>;
  /** PAN-8192: tells the rules of the managed bots. Rejects when that could not be stored; absent: no rule hears of a chat. */
  noteEvent?(event: ManagedBotIncomingEvent): Promise<void>;
  now(): number;
  newId(): string;
  log(line: string): void;
}

/** The machine's own agents, conversations and projects. */
export function defaultChatDeps(): Omit<ChatDelegationDeps<ChatThreadRecord>, 'store'> {
  return {
    listProjects: listProjectsAsync,
    resolveProject: (issueId) => resolveProjectFromIssueSync(issueId),
    missingHome: (issueId) => missingHomeForOutside(issueId)?.message ?? null,
    derivedState: (issueId) => getSharedIssueService().getDerivedState(issueId),
    tiedConversation(name) {
      const tied = resolveTiedConversation(name);
      return tied.kind === 'ok' ? tied.conversation.name : name;
    },
    workAgentAction,
    runningAgentOf,
    launch: launchIssueCommand,
    reportStartFailure,
    messageAgent: messageIssueAgent,
    agentWaitsForPermission: async (agentId) =>
      (await (await import('../../../lib/overdeck/session-permission-guard.js')).readAgentPermissionPrompt(agentId)) !== null,
    reactions: chatReactions,
    files: chatFiles,
    fileDoors: chatFileDoors(),
    createConversation: defaultCreateConversation,
    messageConversation: defaultMessageConversation,
    conversationLastMessageId,
    noteEvent: tellManagedBotRules,
    bots: currentManagedBotRoutes,
    now: Date.now,
    newId: randomUUID,
    log: (line) => console.info(line),
  };
}

const DONE: IntegrationHandlerOutcome = { kind: 'done' };
const ISSUE_CLOSED = 'issue_closed';

/**
 * The entries whose messages the next answer may answer, so it can wait for the owner too. An open turn's own
 * stay with it: the answer to a later message, also one of the owner, may hold the answer to an earlier one.
 */
function entriesOf({ passed }: ChatAsk, open: ChatConversationTurn | null): { readonly entryIds?: readonly string[] } {
  const entryIds = [...(open?.entryIds ?? []), ...(passed?.entryId === undefined ? [] : [passed.entryId])];
  return entryIds.length === 0 ? {} : { entryIds };
}

export class ChatDelegation<A extends ChatAsk, R extends ChatThreadRecord> {
  private readonly inflight = new InflightStarts();
  /** One chain per thread, and one per issue. */
  private readonly threads = new DeliveryQueue();
  private readonly issues = new DeliveryQueue();
  /** How many claims of a thread are still being worked on. */
  private readonly starting = new Map<string, number>();
  /** The requests that wait for their project, by choice id, oldest first. */
  private readonly waiting = new Map<string, A>();
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly port: ChatPort<A, R>,
    private readonly deps: ChatDelegationDeps<R>,
  ) {}

  isStarting(key: string): boolean {
    return this.starting.has(key);
  }

  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  // ---- what the adapter calls; nothing here waits for the provider or an agent ----

  /** A message that may start work. `request` is what the adapter read in it. */
  async start(ask: A, request: ChatRequest, projects: readonly ProjectEntry[]): Promise<IntegrationHandlerOutcome> {
    return this.carryOut(ask, await this.plan(ask, request, projects), projects);
  }

  /** A reply in the thread, which never starts work. */
  async steer(ask: A): Promise<IntegrationHandlerOutcome> {
    const projects = await this.deps.listProjects();
    return this.carryOut(ask, await this.plan(ask, null, projects), projects);
  }

  /** Overdeck has the message. */
  received(ask: A): void {
    this.deps.reactions.seen(reactionTarget(this.port.provider, ask));
  }

  /** The work on the message has begun when this shows. */
  private beginsWith(ask: A, sign: StartSign | null): void {
    if (sign !== null) this.deps.reactions.startsWhen(reactionTarget(this.port.provider, ask), sign);
  }

  /** `request` is null for a reply in the thread. */
  private async plan(ask: A, request: ChatRequest | null, projects: readonly ProjectEntry[]): Promise<ChatPlan> {
    const { texts } = this.port;
    const record = await this.deps.store.get(ask.key);
    const tie = await this.tieOf(ask);
    const bot = await this.botOf(ask, request, record, tie !== null, projects);
    if (bot !== null) return bot.kind === 'bot' ? bot : { kind: 'text', text: bot.text, outcome: `bot_${bot.code.replace('-', '_')}` };
    switch (request?.kind) {
      case 'several_issues':
        return { kind: 'text', text: texts.severalIssues, outcome: 'several_issues' };
      case 'unknown_link':
        return { kind: 'text', text: texts.unknownLink, outcome: 'unknown_link' };
      case 'no_home':
        return { kind: 'text', text: request.message, outcome: 'no_home' };
      case 'nothing': {
        // One that could be loaded would have made it a request.
        const line = this.leftOut(ask, allLeft(chatFileRefs(ask), this.withoutFiles(ask) ? 'not_approved' : 'not_loaded'));
        if (line !== null) return { kind: 'text', text: line, outcome: 'files_left_out' };
        return tie !== null || hasWork(record) ? { kind: 'drop' } : { kind: 'text', text: texts.help, outcome: 'help' };
      }
      case 'issue': {
        const { issueId } = request;
        if (record?.issue && record.issue.issueId !== issueId) return { kind: 'text', text: texts.oneIssue(record.issue.issueId), outcome: 'other_issue' };
        if (this.deps.derivedState(issueId)?.state === 'closed') return { kind: 'text', text: texts.closed(issueId), outcome: ISSUE_CLOSED };
        return { kind: 'issue', issueId };
      }
      default:
        break;
    }
    if (record !== null && hasWork(record)) return { kind: 'reply', record };
    const chosen = this.chosenInWords(ask, record, projects);
    if (chosen !== null) return { kind: 'chosen', ...chosen };
    if (request === null) return { kind: 'drop' };
    // A project that the message names comes first, but not the default one of the place.
    if (tie !== null && (request.kind !== 'project' || request.fromPlace)) return { kind: 'tie', conversation: this.deps.tiedConversation(tie.conversation) };
    if (request.kind === 'project') return { kind: 'conversation', projectKey: request.projectKey };
    const approvedProject = ask.approved?.projectKey ?? ask.approved?.target.projectKey ?? null;
    if (approvedProject !== null && projects.some(({ key }) => key === approvedProject)) return { kind: 'conversation', projectKey: approvedProject };
    return projects.length === 0 ? { kind: 'text', text: texts.noProjects, outcome: 'no_projects' } : { kind: 'ask' };
  }

  private async carryOut(ask: A, plan: ChatPlan, projects: readonly ProjectEntry[]): Promise<IntegrationHandlerOutcome> {
    if (plan.kind === 'drop') return this.done(ask, 'dropped');
    this.received(ask);
    if (plan.kind === 'text') return this.notice(ask, plan.text, plan.outcome);
    if (plan.kind === 'bot' && plan.isStop) return this.notice(ask, (await this.deps.bots!()!.stop(plan)) ? this.port.texts.botStopped(plan.botName) : this.port.texts.botIdle(plan.botName), 'bot_stop');
    // For example `no-model`: no model would have read it, and something changed since. The event comes again.
    if (ask.passed?.by !== 'owner' && ask.passed?.by !== 'approval') throw new Error('this message has to wait for the owner');
    await noteChatForRules(this.deps, this.port.provider, ask, plan);
    switch (plan.kind) {
      case 'issue':
        await this.claim(ask, null, (startId) => this.startIssue(ask, plan.issueId, startId));
        return this.done(ask, 'issue_claimed');
      case 'reply':
        return this.queueReply(ask);
      case 'chosen':
        return this.choose(ask, plan.choiceId, plan.projectKey);
      case 'conversation':
        await this.claim(ask, plan.projectKey, (startId) => this.startConversation(ask, plan.projectKey, startId));
        return this.done(ask, 'conversation_claimed');
      case 'bot':
        return this.passToBot(ask, plan);
      case 'tie':
        return (await this.passToTie(ask)) === 'full' ? this.tieNotice(ask, 'full') : this.done(ask, 'passed_to_tie');
      case 'ask':
        return this.askForProject(ask, projects);
    }
  }

  /**
   * PAN-7895: offers the place of the owner's mention to them once. Await it before the message gets a record of its
   * own, or every place looks `known`. One private line says where to allow people. It never rejects, and does not wait for `label`; undefined there means no offer.
   */
  async firstMention(ask: A, { known, label }: { known(): Promise<boolean>; label(): Promise<string | null | undefined> }): Promise<void> {
    const { places } = this.deps;
    const at = this.port.placeOf(ask);
    if (places === undefined || at === null || ask.passed?.by !== 'owner') return;
    const { provider, installationId, place } = at;
    const failed = () => this.log(ask, 'place_not_offered');
    const offer = async (settled: boolean) => {
      const done = settled || (await places.everybodyAllowed?.(at)) === true;
      const name = done ? null : await label(); // Nobody sees the name of a place that is done.
      if (name === undefined || !places.offer({ provider, installationId, place, label: name, done, now: this.deps.now() }) || done) return;
      this.tellPerson(ask, this.port.texts.allowPeople(this.port.name.place), 'allow_people');
    };
    try {
      const done = (await known()) || (await this.isTied(ask));
      // In turn: a second mention looks known, and must not come first while the first one waits for the name.
      this.follow(this.threads.run(`place|${installationId}|${place}`, () => offer(done).catch(failed)));
    } catch {
      failed();
    }
  }

  // ---- the approval gate ----

  /** What the message of somebody else would do. `request` is null for a reply in the thread. */
  async written(ask: A, request: ChatRequest | null, projects: readonly ProjectEntry[]): Promise<ChatWritten> {
    const plan = await this.plan(ask, request, projects);
    const target = (known: Partial<MessageTarget>): MessageTarget => ({ issueId: null, conversation: null, projectKey: null, projects: [], ...known });
    const context = { withThread: (await this.tieOf(ask)) === null };
    const projectOf = (issueId: string): string | null => this.deps.resolveProject(issueId)?.projectKey ?? null;
    switch (plan.kind) {
      case 'text':
      case 'drop':
        return { noModel: true, target: target({}), withThread: false };
      case 'issue':
        return { noModel: false, target: target({ issueId: plan.issueId, projectKey: projectOf(plan.issueId) }), ...context };
      case 'reply': {
        const { issue, conversation, projectKey } = plan.record;
        const reached = issue !== null ? { issueId: issue.issueId, projectKey: projectOf(issue.issueId) } : { conversation: conversation?.name ?? null, projectKey };
        return { noModel: false, target: target(reached), ...context, withThread: false };
      }
      case 'chosen':
      case 'conversation':
        return { noModel: false, target: target({ projectKey: plan.projectKey }), ...context };
      case 'bot':
        return { noModel: plan.isStop, target: target(targetOfManagedBot(plan)), ...context };
      case 'tie':
        return { noModel: false, target: target({ conversation: plan.conversation }), ...context };
      case 'ask': {
        const choices = projects.map(({ key, config }) => ({ key, name: config.name || key })).sort((a, b) => (a.key < b.key ? -1 : 1));
        return { noModel: false, target: target({ projects: choices }), ...context };
      }
    }
  }

  /** Does what the approved message asks for now. What only a text would answer goes back to the owner. */
  async approved(ask: A, request: ChatRequest | null, projects: readonly ProjectEntry[]): Promise<RunResult> {
    const plan = await this.plan(ask, request, projects);
    if (plan.kind === 'text') return plan.outcome === ISSUE_CLOSED ? { ok: true, nothingStarted: plan.text } : { ok: false, reason: plan.text };
    const changed = changedSinceCard(ask.approved?.target, plan.kind === 'bot' ? plan : null);
    if (changed !== null) return { ok: false, reason: changed };
    if (plan.kind === 'drop') return { ok: false, reason: 'Nothing works in this thread now, and a reply starts nothing.' };
    if (plan.kind === 'ask') {
      const isLost = (ask.approved?.target.conversation ?? null) !== null;
      return { ok: false, reason: `${isLost ? 'The conversation on the card does not get messages from here any more, and the' : 'The'} message names no project.` };
    }
    if (plan.kind === 'tie') {
      const { place } = this.port.name;
      const shown = ask.approved?.target.conversation ?? null;
      if (shown === null || this.deps.tiedConversation(shown) !== plan.conversation) {
        return { ok: false, reason: `This ${place} is connected to another conversation now. Decline the message, and ask its writer to send it again.` };
      }
      return (await this.passToTie(ask)) === 'queued' ? { ok: true } : { ok: false, reason: `Too many messages of this ${place} wait for the conversation. Approve it again when some are answered.` };
    }
    await this.carryOut(ask, plan, projects);
    return { ok: true };
  }

  /** One text of the gate in the thread. Each text is its own post. */
  tellWriter(ask: A, text: string): Promise<void> {
    const what = `${ask.eventId}:gate:${createHash('sha256').update(text).digest('hex').slice(0, 16)}`;
    return this.port.post(ask, { what, text });
  }

  /** The earlier messages, as the owner is to see them. */
  thread(ask: A): Promise<ChatThreadMessages | null> {
    return this.port.earlierMessages(ask);
  }

  /** A clicked project button. Its value comes from outside, so everything it says is checked. */
  async answer(ask: A): Promise<IntegrationHandlerOutcome> {
    const { texts } = this.port;
    const clicked = parseProjectChoice(ask.text);
    if (clicked === null) return this.done(ask, 'other_button');
    // PAN-7881 D-7: only the owner chooses a project, also on a card from before the gate.
    if (ask.passed?.by !== 'owner') return this.tellPerson(ask, texts.choiceClosed, 'choice_closed');
    const record = await this.deps.store.get(ask.key);
    if (record?.choice?.id !== clicked.choiceId) return this.tellPerson(ask, texts.choiceClosed, 'choice_closed');
    if (record.requestedBy !== ask.requester) return this.tellPerson(ask, texts.notYours, 'not_yours');
    const projects = await this.deps.listProjects();
    if (!projects.some((project) => project.key === clicked.projectKey)) return this.tellPerson(ask, texts.choiceClosed, 'unknown_project');
    return this.choose(ask, clicked.choiceId, clicked.projectKey);
  }

  /** Ends the work of the record. An open project question is closed at once; the rest waits for its turn. */
  async stop(ask: A): Promise<IntegrationHandlerOutcome> {
    const { stop } = this.port;
    if (stop === undefined) return { kind: 'failed', reason: 'unsupported_action' };
    this.received(ask);
    const record = await this.deps.store.get(ask.key);
    const choice = record?.choice ?? null;
    const at = this.port.placeOf(ask);
    if (at !== null && !hasWork(record) && (await this.isTied(ask))) {
      const dropped = (await this.deps.ties?.drop(at, at.thread, ask.requester)) ?? 0;
      if (dropped > 0 || choice === null) return this.tieNotice(ask, dropped > 0 ? 'dropped' : 'nothingToDrop');
    }
    if (choice !== null && !hasWork(record)) {
      await this.change(ask, (current) => (current.choice?.id === choice.id ? { choice: null } : null));
      this.waiting.delete(choice.id);
      return this.notice(ask, stop.texts.cancelled, 'question_cancelled');
    }
    this.queue(ask, () => this.stopWork(ask, stop));
    return this.done(ask, 'stop_queued');
  }

  /** The request was recorded and nothing runs. */
  recorded(ask: A): void {
    this.notice(ask, this.port.texts.off, 'off');
  }

  // ---- places that are tied to a conversation ----

  /** The tie that counts for the message. An approved one goes into a tied conversation only when its card named one. */
  private async tieOf(ask: A): Promise<ChatTie | null> {
    if (ask.approved?.target.conversation === null) return null;
    const at = this.port.placeOf(ask);
    return at === null ? null : ((await this.deps.ties?.at(at)) ?? null);
  }

  private async isTied(ask: A): Promise<boolean> {
    return (await this.tieOf(ask)) !== null;
  }

  /** Hands the message to the tied conversation, which stores it before this resolves. Throws when the tie has just ended. */
  private async passToTie(ask: A): Promise<'queued' | 'full'> {
    const at = this.port.placeOf(ask);
    const { eventId, requester, text, asked, quote, files = 0, fileRefs, passed } = ask;
    if (at === null || this.deps.ties === undefined || passed === null) throw new Error('the place is not connected');
    const refs = chatFileRefs(ask);
    // The runner loads the files, when the conversation can take the message.
    const given = refs.length === 0 ? {} : this.withoutFiles(ask) ? { left: allLeft(refs, 'not_approved').left } : { fileRefs };
    const said = { thread: at.thread, eventId, requester, name: ask.approved?.writer.name ?? null, text, ...(asked === undefined ? {} : { asked }), ...(quote === undefined ? {} : { quote }), files, ...given, passed };
    const result = await this.deps.ties.enqueue(at, said);
    if (result === 'untied') throw new Error('the place was disconnected just now');
    return result;
  }

  private tieNotice(ask: A, line: TieLine): IntegrationHandlerOutcome {
    return this.notice(ask, tieText(line, this.port.name.place), `tie_${line.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)}`);
  }

  // ---- named bots (PAN-8194) ----

  /** The bot the message is for, or why it reaches none; null when it goes where it went before. */
  private async botOf(ask: A, request: ChatRequest | null, record: R | null, isTied: boolean, projects: readonly ProjectEntry[]): Promise<ManagedBotRouteMatch | ManagedBotRouteRefusal | null> {
    const bots = this.deps.bots?.() ?? null;
    if (bots === null) return null;
    const isWork = hasWork(record) || this.chosenInWords(ask, record, projects) !== null;
    const isNamed = isTied || (request !== null && request.kind !== 'unresolved' && !(request.kind === 'project' && request.fromPlace));
    return bots.resolve({
      ...this.port.routeOf(ask),
      sender: { provider: this.port.provider as ManagedBotRouteMatch['message']['sender']['provider'], installationId: ask.installationId, id: ask.requester, label: ask.approved?.writer.name ?? ask.requester },
      hasFiles: (ask.files ?? 0) > 0 && !this.withoutFiles(ask), isReply: request === null, otherwise: isWork ? 'work' : isNamed ? 'named' : null,
    });
  }

  /** Stores the message for the bot before the event is done. Its thread and its files follow on the thread's chain. */
  private async passToBot(ask: A, match: ManagedBotRouteMatch): Promise<IntegrationHandlerOutcome> {
    const { deps } = this;
    const bots = deps.bots!()!;
    const now = deps.now();
    // The answer is posted over this record (`chat-rooms.ts`).
    await deps.store.update(ask.key, (current) => current ?? this.port.newRecord(ask, now), now);
    const text = botRequest(this.port.name, { ...this.inputOf(ask, null, NO_CHAT_FILES), threadLost: true });
    const { turnId, replayed, needsThread } = await bots.accept(match, { eventId: ask.eventId, entryId: ask.passed?.entryId ?? null, roomKey: ask.key, title: this.port.plainText(ask), text });
    this.beginsWith(ask, { kind: 'turn', turnId });
    this.queue(ask, async () => {
      const set = firstFiles(await this.filesOf(ask), MANAGED_BOT_CHAT_MAX_FILES);
      const files = await Promise.all(set.kept.map(async ({ n, name, type }) => ({ name, type, bytes: await deps.files.read(this.fileKey(ask), n) })));
      const thread = needsThread ? await this.readThread(ask) : null;
      const failed = await bots.deliver(turnId, botRequest(this.port.name, this.inputOf(ask, thread, set)), files.flatMap(({ bytes, ...file }) => (bytes === null ? [] : [{ ...file, bytes }])));
      if (failed !== null) return this.tell(ask, 'bot_not_asked', failed);
      this.log(ask, 'bot_asked');
      if (!replayed) this.saysWorkBegan(ask, this.port.texts.botWorks(match.botName));
      return this.tellLeftOut(ask, set);
    });
    return this.done(ask, 'bot_claimed');
  }

  private inputOf(ask: A, thread: ChatThreadMessages | null, { kept }: ChatFileSet): ChatPromptInput {
    const writer = ask.approved === undefined ? null : approvedWriter(this.port.name.label, ask.approved.writer);
    return { text: ask.text, requester: ask.requester, thread, quote: ask.quote, writer, files: kept.map(({ name }) => name) };
  }

  /** The thread hears it when there is a quote that cannot be passed on. */
  private promptInput(ask: A, thread: ChatThreadMessages | null, set: ChatFileSet): ChatPromptInput {
    if (ask.quote?.text === null) this.tieNotice(ask, 'quote');
    return this.inputOf(ask, thread, set);
  }

  // ---- the files of the message ----

  private fileKey({ installationId, eventId }: A): string {
    return chatFileKey(this.port.provider, installationId, eventId);
  }

  /** The owner's yes was for the text alone. */
  private withoutFiles({ approved }: A): boolean {
    return approved !== undefined && !approved.withFiles;
  }

  private async filesOf(ask: A): Promise<ChatFileSet> {
    const refs = chatFileRefs(ask);
    const { port } = this;
    if (refs.length === 0) return NO_CHAT_FILES;
    if (this.withoutFiles(ask)) return allLeft(refs, 'not_approved');
    return this.deps.files.load(this.fileKey(ask), refs, async (ref) => (await port.loadFile?.(ask, ref)) ?? { why: 'not_loaded' });
  }

  /** What the thread hears about the files that did not go along; null when all of them did. */
  private leftOut(ask: A, { left }: ChatFileSet): string | null {
    return (ask.files ?? 0) > 0 && chatFileRefs(ask).length === 0 ? this.port.texts.filesNotNamed : leftOutLine(left);
  }

  private async tellLeftOut(ask: A, set: ChatFileSet): Promise<void> {
    const line = this.leftOut(ask, set);
    if (line !== null) await this.tell(ask, 'files_left_out', line);
    const entryId = ask.passed?.entryId;
    if (entryId !== undefined && chatFileRefs(ask).length > 0 && !noteFiles(entryId, set)) this.log(ask, 'files_not_noted');
  }

  /** The message has files, none of them goes along, and it is not a quote alone, which still asks. */
  private lacksFiles({ files = 0, text, quote }: A, { kept }: ChatFileSet): boolean {
    return files > 0 && kept.length === 0 && !isQuoteAlone(text, quote?.text);
  }

  /** Every way through a thread's chain ends here, so no file outlives the work of its message. */
  private async forgetFiles(ask: A): Promise<void> {
    if (chatFileRefs(ask).length > 0) await this.deps.files.forget(this.fileKey(ask));
  }

  // ---- the project question ----

  private async askForProject(ask: A, projects: readonly ProjectEntry[]): Promise<IntegrationHandlerOutcome> {
    const { deps } = this;
    const now = deps.now();
    const choice = { id: deps.newId(), at: now };
    const before = await deps.store.get(ask.key);
    await deps.store.update(ask.key, (current) => ({ ...(current ?? this.port.newRecord(ask, now)), requestedBy: ask.requester, projectKey: null, choice }), now);
    if (before?.choice) this.waiting.delete(before.choice.id);
    this.waiting.set(choice.id, ask);
    const [oldest] = this.waiting.keys();
    if (this.waiting.size > WAITING_REQUESTS_MAX && oldest !== undefined) this.waiting.delete(oldest);
    this.follow(this.post(ask, 'project_asked', this.port.texts.choose, projectButtons(choice.id, projects, this.port.buttonsMax)));
    return this.done(ask, 'project_asked');
  }

  /** The person who asked wrote the project's key or name instead of clicking. */
  private chosenInWords(ask: A, record: R | null, projects: readonly ProjectEntry[]): { choiceId: string; projectKey: string } | null {
    if (!record?.choice || record.requestedBy !== ask.requester) return null;
    const match = matchProjectAnswer(this.port.plainText(ask), projects);
    return match === null ? null : { choiceId: record.choice.id, projectKey: match.key };
  }

  private async choose(ask: A, choiceId: string, projectKey: string): Promise<IntegrationHandlerOutcome> {
    const { deps } = this;
    const asked = this.waiting.get(choiceId);
    if (asked === undefined) {
      await deps.store.update(ask.key, (current) => (current?.choice?.id === choiceId ? { ...current, choice: null } : null), deps.now());
      return this.notice(ask, this.port.texts.textLost, 'text_lost');
    }
    await this.claim(asked, projectKey, (startId) => this.startConversation(asked, projectKey, startId));
    this.waiting.delete(choiceId);
    return this.done(ask, 'project_chosen');
  }

  // ---- claims ----

  /**
   * Writes `starting`, then queues `work` on the thread's chain. `work` clears the mark itself when it
   * writes what it started; whatever it leaves is cleared here. Throws when the record cannot be written.
   */
  private async claim(ask: A, projectKey: string | null, work: (startId: string) => Promise<void>): Promise<void> {
    const { deps, starting } = this;
    const { key } = ask;
    const now = deps.now();
    const startId = deps.newId();
    const release = (): void => {
      const left = (starting.get(key) ?? 1) - 1;
      if (left > 0) starting.set(key, left);
      else starting.delete(key);
    };
    starting.set(key, (starting.get(key) ?? 0) + 1);
    try {
      await deps.store.update(
        key,
        (current) => ({
          ...(current ?? this.port.newRecord(ask, now)),
          requestedBy: ask.requester,
          projectKey: projectKey ?? current?.projectKey ?? null,
          starting: { id: startId, at: now },
          choice: null,
        }),
        now,
      );
    } catch (error) {
      release();
      throw error;
    }
    this.queue(ask, async () => {
      try {
        await work(startId);
      } finally {
        await this.change(ask, (current) => (current.starting?.id === startId ? { starting: null } : null)).finally(release);
      }
    });
  }

  private async change(ask: A, change: (current: R) => Partial<ChatThreadRecord> | null): Promise<void> {
    await this.deps.store.update(
      ask.key,
      (current) => {
        const changed = current === null ? null : change(current);
        return current === null || changed === null ? null : { ...current, ...changed };
      },
      this.deps.now(),
    );
  }

  // ---- work on the thread's chain ----

  private async startIssue(ask: A, issueId: string, startId: string): Promise<void> {
    // An earlier message of this thread may have started another issue since the claim.
    const other = (await this.deps.store.get(ask.key))?.issue;
    if (other && other.issueId !== issueId) {
      return this.tell(ask, 'other_issue', this.port.texts.oneIssue(other.issueId));
    }
    const thread = await this.readThread(ask);
    let runId: string | null = null;
    let started = false;
    try {
      const run = await this.inTurn(issueId, () => this.joinOrLaunch(ask, issueId, startId));
      if (run === null) return;
      ({ runId, started } = run);
      await run.completion;
    } catch (error) {
      this.log(ask, 'start_failed');
      this.deps.reactions.startFailed(reactionTarget(this.port.provider, ask));
      // With a run, the launch has reported it. Without one, nothing was launched and nothing has.
      if (runId === null) this.deps.reportStartFailure(issueId, error);
      if (runId !== null) await this.change(ask, (current) => (current.issue?.runId === runId ? { issue: null } : null));
      return this.post(ask, 'start_failed', this.port.texts.startFailed(issueId));
    }
    const agentId = await this.deps.runningAgentOf(issueId).catch(() => null);
    await this.tellAgent(ask, issueId, agentId, thread, started);
  }

  /**
   * On the issue's chain: joins the running agent, or launches one, after the run is in the record.
   * `completion` settles when the launched command exits and its agent can take a message. `started`:
   * this message launched it, or joined a launch in flight. Null when nothing may start; the thread
   * knows why then.
   */
  private async joinOrLaunch(ask: A, issueId: string, startId: string): Promise<{ readonly runId: string; readonly completion: Promise<void>; readonly started: boolean } | null> {
    const { deps, inflight } = this;
    if (deps.derivedState(issueId)?.state === 'closed') {
      await this.tell(ask, 'issue_closed', this.port.texts.closed(issueId));
      return null;
    }
    const running = inflight.get(issueId);
    const action = running ? 'running' : await deps.workAgentAction(issueId);
    if (action === 'blocked') {
      await this.tell(ask, 'agent_blocked', this.port.texts.blocked(issueId));
      return null;
    }
    const project = deps.resolveProject(issueId);
    if (project === null) throw new Error('the project is gone');

    const startedBy = action === 'running' ? null : { user: ask.requester, at: deps.now() };
    let runId = deps.newId();
    let hadRun = false;
    await this.change(ask, (current) => {
      // The same run goes on after a resume, so its pull request is not posted again.
      const issue = current.issue?.issueId === issueId ? current.issue : null;
      hadRun = issue !== null;
      runId = issue?.runId ?? runId;
      return {
        // D-3 of PAN-6602: a thread that only joins an agent did not start it.
        issue: issue === null ? { issueId, runId, startedBy, lastState: null, postedKeys: [] } : { ...issue, startedBy: startedBy ?? issue.startedBy },
        projectKey: project.projectKey,
        starting: current.starting?.id === startId ? null : current.starting,
      };
    });
    if (action === 'running') {
      this.log(ask, 'attached');
      if (running !== undefined) this.beginsWith(ask, { kind: 'agent', issueId });
      if (!hadRun) await this.post(ask, 'attached', this.port.texts.joined(issueId));
      return { runId, completion: running?.completion ?? Promise.resolve(), started: running !== undefined };
    }
    const resume = action === 'resume';
    let completion: Promise<void>;
    try {
      ({ completion } = await deps.launch(resume ? ['resume', issueId] : ['start', issueId, '--plan', 'auto'], { issueId, cwd: project.projectPath }));
      this.log(ask, resume ? 'resumed' : 'started');
      this.saysWorkBegan(ask, this.port.texts.worksOn(issueId));
    } catch (error) {
      completion = Promise.reject(error);
    }
    inflight.track(issueId, completion);
    this.beginsWith(ask, { kind: 'agent', issueId });
    return { runId, completion, started: true };
  }

  private async startConversation(ask: A, projectKey: string, startId: string): Promise<void> {
    const { deps } = this;
    const copies = await deps.fileDoors.toNewConversation(deps.files, this.fileKey(ask), await this.filesOf(ask));
    // Without the file there is nothing to work on, and a word of thanks does not change that.
    if (this.lacksFiles(ask, copies.set) && asksNothing(ask.text)) return this.tellLeftOut(ask, copies.set);
    const thread = await this.readThread(ask);
    const message = conversationPrompt(this.port.name, this.promptInput(ask, thread, copies.set));
    const sentAt = deps.now();
    let name: string | null = null;
    let passed = copies.set;
    try {
      const answer = await deps.createConversation({ message, projectKey, ...copies.draft });
      const body = answer.body as { readonly name?: unknown } | null;
      if (answer.status === 201 && typeof body?.name === 'string' && body.name !== '') name = body.name;
      passed = afterDoor(copies.set, body);
    } catch {
      name = null;
    }
    if (name === null) {
      await copies.undo();
      return this.tell(ask, 'conversation_failed', this.port.texts.conversationFailed);
    }
    this.beginsWith(ask, textSign('conversation', name, message));
    const conversation = { name, startedBy: ask.requester, turn: { sentAt, baselineMessageId: null, attempts: 0, ...entriesOf(ask, null) } };
    await this.change(ask, (current) => ({ conversation, starting: current.starting?.id === startId ? null : current.starting }));
    this.log(ask, 'conversation');
    this.saysWorkBegan(ask, this.port.texts.works);
    await this.tellLeftOut(ask, passed);
  }

  private queueReply(ask: A): IntegrationHandlerOutcome {
    this.queue(ask, async () => {
      // Read now: an earlier message of the thread may still have been starting work.
      const record = await this.deps.store.get(ask.key);
      if (record?.issue) return this.replyToAgent(ask, record.issue);
      if (record?.conversation) return this.replyToConversation(ask, record.conversation.name);
      // The work ended while the message waited. Where "stop" can do that, the person is told.
      if (this.port.stop) return this.tell(ask, 'reply_dropped', this.port.texts.notDelivered);
      this.log(ask, 'reply_dropped');
    });
    return this.done(ask, 'reply_queued');
  }

  private async replyToAgent(ask: A, run: NonNullable<ChatThreadRecord['issue']>): Promise<void> {
    // Another thread may be bringing the agent back right now.
    await this.inflight.get(run.issueId)?.settled;
    const agentId = await this.deps.runningAgentOf(run.issueId).catch(() => null);
    if (agentId !== null) return this.tellAgent(ask, run.issueId, agentId, null, false);
    this.log(ask, 'no_agent');
    if (run.postedKeys.includes('noAgent')) return;
    await this.post(ask, 'no_agent', this.port.texts.noAgent(run.issueId));
    await this.change(ask, ({ issue }) =>
      issue?.runId === run.runId && !issue.postedKeys.includes('noAgent') ? { issue: { ...issue, postedKeys: [...issue.postedKeys, 'noAgent'] } } : null,
    );
  }

  private async tellAgent(ask: A, issueId: string, agentId: string | null, thread: ChatThreadMessages | null, started: boolean): Promise<void> {
    const { deps } = this;
    const { texts } = this.port;
    const missed = (): Promise<void> =>
      started ? this.tell(ask, 'message_missed_start', texts.startedWithoutMessage(issueId)) : this.tell(ask, 'message_failed', texts.notDelivered);
    if (agentId === null) return missed();
    const copies = await deps.fileDoors.toAgent(deps.files, this.fileKey(ask), await this.filesOf(ask), agentId);
    if (this.lacksFiles(ask, copies.set) && ask.text.trim() === '') return this.tellLeftOut(ask, copies.set);
    const message = agentMessage(this.port.name, issueId, this.promptInput(ask, thread, copies.set)) + copies.below;
    const result = await deliverOnce(deps.messageAgent, agentId, message, { caller: this.port.caller, dedupKey: `${this.port.dedupPrefix}:${ask.eventId}` });
    if (result === 'sent' || result === 'saved') {
      if (result === 'sent') {
        this.log(ask, 'message_sent');
        this.beginsWith(ask, textSign('agent', agentId, message));
      } else await this.tell(ask, 'message_saved', texts.saved);
      return this.tellLeftOut(ask, copies.set);
    }
    await copies.undo();
    if (await deps.agentWaitsForPermission(agentId).catch(() => false)) {
      return this.tell(ask, 'message_waits_permission', texts.agentWaits(issueId));
    }
    return missed();
  }

  private async replyToConversation(ask: A, name: string): Promise<void> {
    const { deps } = this;
    const copies = await deps.fileDoors.toConversation(deps.files, this.fileKey(ask), await this.filesOf(ask), name);
    if (this.lacksFiles(ask, copies.set) && ask.text.trim() === '') return this.tellLeftOut(ask, copies.set);
    const baselineMessageId = await deps.conversationLastMessageId(name).catch(() => null);
    const message = conversationReply(this.port.name, this.promptInput(ask, null, copies.set)) + copies.below;
    const sentAt = deps.now();
    let status = 0;
    let body: unknown = null;
    try {
      ({ status, body } = await deps.messageConversation(name, message));
    } catch {
      status = 0;
    }
    if (status >= 200 && status < 300) {
      this.log(ask, 'conversation_message_sent');
      this.beginsWith(ask, textSign('conversation', name, message));
      await this.change(ask, ({ conversation }) =>
        conversation?.name === name ? { conversation: { ...conversation, turn: { sentAt, baselineMessageId, attempts: 0, ...entriesOf(ask, conversation.turn) } } } : null,
      );
      return this.tellLeftOut(ask, afterDoor(copies.set, body));
    }
    await copies.undo();
    if (status === 404 || status === 422) {
      this.log(ask, 'conversation_ended');
      await this.change(ask, (current) => (current.conversation?.name === name ? { conversation: null } : null));
      return this.post(ask, 'conversation_ended', this.port.texts.ended);
    }
    if ((body as { readonly code?: unknown } | null)?.code === 'permission-pending') {
      return this.tell(ask, 'conversation_waits_permission', this.port.texts.conversationWaits);
    }
    return this.tell(ask, 'conversation_message_failed', this.port.texts.notDelivered);
  }

  /** On the thread's chain, so behind a start of this thread. Each thing that ran gets one text. */
  private async stopWork(ask: A, stop: NonNullable<ChatPort<A, R>['stop']>): Promise<void> {
    const record = await this.deps.store.get(ask.key);
    const issue = record?.issue ?? null;
    const conversation = record?.conversation ?? null;
    // A run without an agent stays in the record, so its pull request is still posted.
    const ran = issue !== null && (await this.inTurn(issue.issueId, () => this.stopIssue(ask, issue, stop)));
    if (conversation !== null) return this.stopConversation(ask, conversation.name, stop);
    if (!ran) await this.tell(ask, 'nothing_runs', stop.texts.nothingRuns);
  }

  /** On the issue's chain, so no other thread starts it meanwhile. False when no agent runs. */
  private async stopIssue(ask: A, { issueId, runId, startedBy }: NonNullable<ChatThreadRecord['issue']>, stop: NonNullable<ChatPort<A, R>['stop']>): Promise<boolean> {
    const { deps } = this;
    // A kill during `pan start` finds no agent, and the start then brings one up.
    await this.inflight.get(issueId)?.settled;
    const agentRuns = await deps.runningAgentOf(issueId).then((agentId) => agentId !== null, () => true);
    if (!agentRuns) return false;
    const forget = (): Promise<void> => this.change(ask, ({ issue }) => (issue?.runId === runId ? { issue: null } : null));
    const startedLater = (at: number, { issue }: R): boolean => (issue?.startedBy?.at ?? 0) > at;
    if (startedBy === null || (await stop.runsOf(issueId)).some((other) => startedLater(startedBy.at, other))) {
      await forget();
      await this.tell(ask, 'issue_unfollowed', stop.texts.unfollowed(issueId));
      return true;
    }
    if (await this.kill(issueId)) {
      await forget();
      await this.tell(ask, 'issue_stopped', stop.texts.stopped(issueId));
    } else {
      await this.tell(ask, 'issue_not_stopped', stop.texts.notStopped(issueId));
    }
    return true;
  }

  /** `pan kill` also exits 0 when a kill failed, so only a missing agent counts. */
  private async kill(issueId: string): Promise<boolean> {
    const { deps } = this;
    const project = deps.resolveProject(issueId);
    if (project === null) return false;
    try {
      const { completion } = await deps.launch(['kill', issueId], { issueId, cwd: project.projectPath });
      await completion;
      return (await deps.runningAgentOf(issueId)) === null;
    } catch {
      return false;
    }
  }

  private async stopConversation(ask: A, name: string, stop: NonNullable<ChatPort<A, R>['stop']>): Promise<void> {
    const status = await stop.conversation(name).then((answer) => answer.status, () => 0);
    if ((status < 200 || status >= 300) && status !== 404) return this.tell(ask, 'conversation_not_stopped', stop.texts.conversationNotStopped);
    await this.change(ask, (current) => (current.conversation?.name === name ? { conversation: null } : null));
    return this.tell(ask, 'conversation_stopped', stop.texts.conversationStopped);
  }

  /** The messages before this one, asked for once; null when there are none, the provider refuses, or the place is tied. */
  private async readThread(ask: A): Promise<ChatThreadMessages | null> {
    if (await this.isTied(ask)) return null;
    // What came into the thread while the message waited is not what the owner saw.
    if (ask.approved !== undefined) return ask.approved.context.thread;
    try {
      return await this.port.earlierMessages(ask);
    } catch {
      await this.tell(ask, 'thread_not_read', this.port.texts.threadNotRead);
      return null;
    }
  }

  // ---- plumbing ----

  /** Runs `work` after the issue's earlier starts and passes its result or its error on. */
  private async inTurn<T>(issueId: string, work: () => Promise<T>): Promise<T> {
    let settled: { readonly value: T } | { readonly error: unknown } | null = null;
    await this.issues.run(issueId, async () => {
      settled = await work().then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
    });
    const result = settled as { readonly value: T } | { readonly error: unknown } | null;
    if (result !== null && 'value' in result) return result.value;
    throw result?.error;
  }

  private queue(ask: A, work: () => Promise<void>): void {
    this.follow(this.threads.run(ask.key, async () => {
      await work().catch(() => this.log(ask, 'work_failed'));
      await this.forgetFiles(ask).catch(() => this.log(ask, 'files_not_deleted'));
    }));
  }

  /** Runs after the intake got its answer. `work` never rejects. */
  private follow(work: Promise<void>): void {
    this.pending.add(work);
    void work.finally(() => this.pending.delete(work));
  }

  /** One post; a failure is logged by kind. The event and the outcome name it, so a repeated one has the same `what`. */
  private async post(ask: A, outcome: string, text: string, buttons?: readonly ChatButton[]): Promise<void> {
    await this.sent(ask, this.port.post(ask, { what: `${ask.eventId}:${outcome}`, text, ...(buttons ? { buttons } : {}) }));
  }

  /** Logs the outcome and tells the thread. */
  private tell(ask: A, outcome: string, text: string): Promise<void> {
    this.log(ask, outcome);
    return this.post(ask, outcome, text);
  }

  /** Says that the owner's message started work. An approved message has its own line. */
  private saysWorkBegan(ask: A, text: string): void {
    if (ask.passed?.by === 'owner') this.follow(this.post(ask, 'works_on_it', text));
  }

  /** Only the person who clicked sees it. */
  tellPerson(ask: A, text: string, outcome: string): IntegrationHandlerOutcome {
    this.follow(this.sent(ask, this.port.tellPerson(ask, { what: `${ask.eventId}:${outcome}`, text })));
    return this.done(ask, outcome);
  }

  private sent(ask: A, post: Promise<void>): Promise<void> {
    return post.catch((error: unknown) => this.log(ask, this.port.isTransient(error) ? 'post_transient' : 'post_permanent'));
  }

  /** The event is handled, and the thread is told so; nobody waits for the post. */
  notice(ask: A, text: string, outcome: string): IntegrationHandlerOutcome {
    this.follow(this.post(ask, outcome, text));
    return this.done(ask, outcome);
  }

  /** The event is handled; `outcome` is a fixed code for the log. */
  done(ask: A, outcome: string): IntegrationHandlerOutcome {
    this.log(ask, outcome);
    return DONE;
  }

  private log(ask: A, outcome: string): void {
    this.deps.log(`[${this.port.logTag}] ${ask.deliveryId} ${outcome}`);
  }
}
