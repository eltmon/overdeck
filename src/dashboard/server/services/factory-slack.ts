/**
 * The Slack delegation handler (PAN-6601 WI-6, FR-1 to FR-4, FR-6).
 *
 * The connect Worker posts "Starting on <machine>." and seals the event to this machine. The intake
 * (`factory-intake.ts`) checks the person against the install's allowlist, claims the event and
 * calls this handler. `install(view)` grants `start`, `steer` and `answer` when the operator turned
 * on `integrations.slack.delegation`; otherwise the intake only records the request, and `recorded`
 * tells the thread so.
 *
 * - `start` is a mention or a direct message. One that names an issue starts it like
 *   `pan start <ID> --plan auto`, resumes it, or joins the agent that already runs. One that names
 *   none opens a conversation in the project it is about, and asks which project with buttons when
 *   it cannot tell. In a thread that already has work it is a reply instead.
 * - `steer` is a plain reply in the thread. It reaches the thread's agent, else its conversation.
 *   Without either it is dropped: people talk in old threads (D-16).
 * - `answer` is a click on a project button. Only the person who asked can choose.
 * - A click on a button of a question or a permission request, and any message in the thread of its
 *   direct message, go to `slack-asks.ts` (PAN-6602). Such a message never starts or steers work.
 *
 * Claim, answer, then work (D-2). The intake takes one event at a time, so `handle` writes
 * `starting` to the thread's record, returns `done`, and does the rest on one chain per thread. A
 * failed record write throws, so the event comes again, and nothing has run. The thread's key is in
 * the in-memory `starting` count before the record says so, and leaves it after the record is
 * cleared, so the relay (`slack-thread-relay.ts`) never reports a live start as interrupted. Two
 * threads that start one issue meet on a chain per issue, so it is launched once.
 *
 * The request text of an open project question waits in memory only (D-10). Logs carry one line per
 * outcome, `[slack-agent] <deliveryId> <outcome>`: never a text, a name or a token (NFR-4).
 */
import { randomUUID } from 'node:crypto';

import type { DelegationCommand, DerivedIssueState, IntegrationInstallView } from '@overdeck/contracts';

import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import type { NormalizedIntegrationsConfig } from '../../../lib/config-yaml/integrations.js';
import { listProjectsAsync, resolveProjectFromIssueSync } from '../../../lib/projects.js';
import {
  deliverOnce,
  DeliveryQueue,
  InflightStarts,
  launchIssueCommand,
  messageIssueAgent,
  runningAgentOf,
  workAgentAction,
  type LaunchedCommand,
  type MessageAgent,
  type WorkAgentAction,
} from './delegation-agents.js';
import { defaultCreateConversation, defaultMessageConversation, type DoorAnswer } from './delegation-conversations.js';
import { githubProjectLookups, type GitHubProjectLookups } from './factory-github.js';
import type { IntegrationHandler, IntegrationHandlerOutcome, IntegrationHandlerRegistry, IntegrationInstallOptions } from './integration-handlers.js';
import type { IntegrationInstalls } from './integration-installs.js';
import type { IntegrationTokens } from './integration-tokens.js';
import { getSharedIssueService } from './issue-service-singleton.js';
import { conversationLastMessageId } from './linear-conversation-activity.js';
import { matchProjectAnswer, type ProjectEntry } from './linear-project-choice.js';
import { createSlackAskSources } from './slack-ask-sources.js';
import { SlackAskStore } from './slack-ask-store.js';
import { SlackAskWatch } from './slack-ask-watch.js';
import { SlackAsks } from './slack-asks.js';
import {
  agentMessage,
  conversationPrompt,
  conversationReply,
  parseAskValue,
  parseProjectChoice,
  plainSlackText,
  projectButtons,
  readSlackRequest,
  SLACK_TEXT,
  type SlackStart,
} from './slack-request.js';
import { startSlackThreadRelay } from './slack-thread-relay.js';
import { slackRecordKey, SlackThreadStore, type SlackThreadRecord } from './slack-threads.js';
import { createSlackWebApi, isSlackTransient, type SlackThread, type SlackWebApi } from './slack-web-api.js';

/** The caller name a message to an agent carries. */
export const SLACK_CALLER = 'slack-reply';
/** D-10: how many requests wait in memory for their project. */
export const WAITING_REQUESTS_MAX = 100;

export interface SlackHandlerDeps {
  readonly store: Pick<SlackThreadStore, 'get' | 'update'>;
  readonly api: SlackWebApi;
  /** The answers to questions and permission requests in direct messages (PAN-6602). */
  readonly asks: Pick<SlackAsks, 'click' | 'reply' | 'idle'>;
  config(): Promise<NormalizedIntegrationsConfig['slack']>;
  listProjects(): Promise<readonly ProjectEntry[]>;
  resolveProject(issueId: string): { readonly projectKey: string; readonly projectPath: string } | null;
  readonly github: GitHubProjectLookups;
  derivedState(issueId: string): DerivedIssueState | null;
  workAgentAction(issueId: string): Promise<WorkAgentAction>;
  runningAgentOf(issueId: string): Promise<string | null>;
  launch(args: readonly string[], input: { readonly issueId: string; readonly cwd: string }): Promise<LaunchedCommand>;
  readonly messageAgent: MessageAgent;
  createConversation(body: { readonly message: string; readonly projectKey: string }): Promise<DoorAnswer>;
  messageConversation(name: string, message: string): Promise<DoorAnswer>;
  conversationLastMessageId(name: string): Promise<string | null>;
  now(): number;
  newId(): string;
  log(line: string): void;
}

export type SlackHandler = IntegrationHandler & {
  /** This process claimed work for the thread and has not finished starting it. */
  isStarting(key: string): boolean;
  /** Resolves once everything started so far has settled (tests). */
  idle(): Promise<void>;
};

/** One message or click from Slack and the thread it belongs to. */
interface Ask {
  readonly key: string;
  readonly installationId: string;
  readonly channel: string;
  readonly threadTs: string;
  /** The message's own time; it equals `threadTs` for the message that opened the thread. */
  readonly messageTs: string;
  readonly eventId: string;
  readonly deliveryId: string;
  readonly requester: string;
  readonly text: string;
}

const DONE: IntegrationHandlerOutcome = { kind: 'done' };

function askOf(command: DelegationCommand): Ask | null {
  if (command.replyTo.kind !== 'slack-thread') return null;
  const { channel, threadTs } = command.replyTo;
  const key = slackRecordKey(command.installationId, channel, threadTs);
  if (key === null) return null;
  return {
    key,
    installationId: command.installationId,
    channel,
    threadTs,
    // `msg:<channel>:<ts>` (PAN-6141 D-4).
    messageTs: command.event.id.split(':')[2] ?? threadTs,
    eventId: command.event.id,
    deliveryId: command.event.deliveryId,
    requester: command.actorId,
    text: 'text' in command ? (command.text ?? '') : '',
  };
}

/** The thread runs an issue, has a conversation, or is about to get one of them. */
function hasWork(record: SlackThreadRecord | null): boolean {
  return record !== null && (record.starting !== null || record.issue !== null || record.conversation !== null);
}

class SlackDelegation {
  private readonly inflight = new InflightStarts();
  /** One chain per thread, and one per issue. */
  private readonly threads = new DeliveryQueue();
  private readonly issues = new DeliveryQueue();
  /** How many claims of a thread are still being worked on. */
  private readonly starting = new Map<string, number>();
  /** The requests that wait for their project, by choice id, oldest first. */
  private readonly waiting = new Map<string, Ask>();
  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly deps: SlackHandlerDeps) {}

  isStarting(key: string): boolean {
    return this.starting.has(key);
  }

  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
    await this.deps.asks.idle();
  }

  // ---- what the intake calls; nothing here waits for Slack or an agent ----

  async start(ask: Ask, command: SlackStart): Promise<IntegrationHandlerOutcome> {
    const replied = await this.deps.asks.reply(ask);
    if (replied !== null) return this.done(ask, replied);
    const [config, projects, record] = await Promise.all([this.deps.config(), this.deps.listProjects(), this.deps.store.get(ask.key)]);
    const request = readSlackRequest(command, {
      projects,
      channelProjects: config.channelProjects,
      projectOf: (issueId) => this.deps.resolveProject(issueId),
      github: this.deps.github,
    });
    switch (request.kind) {
      case 'several_issues':
        return this.refuse(ask, SLACK_TEXT.severalIssues, 'several_issues');
      case 'unknown_link':
        return this.refuse(ask, SLACK_TEXT.unknownLink, 'unknown_link');
      case 'nothing':
        return hasWork(record) ? this.done(ask, 'dropped') : this.refuse(ask, SLACK_TEXT.help, 'help');
      case 'issue': {
        const { issueId } = request;
        if (record?.issue && record.issue.issueId !== issueId) return this.refuse(ask, SLACK_TEXT.oneIssue(record.issue.issueId), 'other_issue');
        await this.claim(ask, null, (startId) => this.startIssue(ask, issueId, startId));
        return this.done(ask, 'issue_claimed');
      }
      case 'project':
      case 'unresolved':
        break;
    }
    if (hasWork(record)) return this.queueReply(ask);
    const chosen = this.chosenInWords(ask, record, projects);
    if (chosen !== null) return this.choose(ask, chosen.choiceId, chosen.projectKey);
    if (request.kind === 'project') {
      await this.claim(ask, request.projectKey, (startId) => this.startConversation(ask, request.projectKey, startId));
      return this.done(ask, 'conversation_claimed');
    }
    if (projects.length === 0) return this.refuse(ask, SLACK_TEXT.noProjects, 'no_projects');
    return this.askForProject(ask, projects);
  }

  async steer(ask: Ask): Promise<IntegrationHandlerOutcome> {
    const replied = await this.deps.asks.reply(ask);
    if (replied !== null) return this.done(ask, replied);
    const record = await this.deps.store.get(ask.key);
    if (hasWork(record)) return this.queueReply(ask);
    if (record?.choice) {
      const chosen = this.chosenInWords(ask, record, await this.deps.listProjects());
      if (chosen !== null) return this.choose(ask, chosen.choiceId, chosen.projectKey);
    }
    return this.done(ask, 'dropped');
  }

  /** D-9: a clicked button. Its value comes from outside, so everything it says is checked. */
  async answer(ask: Ask): Promise<IntegrationHandlerOutcome> {
    const answered = parseAskValue(ask.text);
    if (answered !== null) return this.done(ask, await this.deps.asks.click(ask, answered));
    const clicked = parseProjectChoice(ask.text);
    if (clicked === null) return this.done(ask, 'other_button');
    const record = await this.deps.store.get(ask.key);
    if (record?.choice?.id !== clicked.choiceId) return this.tellClicker(ask, SLACK_TEXT.choiceClosed, 'choice_closed');
    if (record.requestedBy !== ask.requester) return this.tellClicker(ask, SLACK_TEXT.notYours, 'not_yours');
    const projects = await this.deps.listProjects();
    if (!projects.some((project) => project.key === clicked.projectKey)) return this.tellClicker(ask, SLACK_TEXT.choiceClosed, 'unknown_project');
    return this.choose(ask, clicked.choiceId, clicked.projectKey);
  }

  /** FR-6: the request was recorded and nothing runs. A reply gets no notice: it would repeat this one. */
  recorded(ask: Ask): void {
    this.refuse(ask, SLACK_TEXT.off, 'off');
  }

  // ---- the project question ----

  private async askForProject(ask: Ask, projects: readonly ProjectEntry[]): Promise<IntegrationHandlerOutcome> {
    const { deps } = this;
    const now = deps.now();
    const choice = { id: deps.newId(), at: now };
    const before = await deps.store.get(ask.key);
    await deps.store.update(ask.key, (current) => ({ ...(current ?? this.newRecord(ask, now)), requestedBy: ask.requester, projectKey: null, choice }), now);
    if (before?.choice) this.waiting.delete(before.choice.id);
    this.waiting.set(choice.id, ask);
    const [oldest] = this.waiting.keys();
    if (this.waiting.size > WAITING_REQUESTS_MAX && oldest !== undefined) this.waiting.delete(oldest);
    this.follow(this.post(ask, SLACK_TEXT.choose, projectButtons(choice.id, projects)));
    return this.done(ask, 'project_asked');
  }

  /** The person who asked wrote the project's key or name instead of clicking. */
  private chosenInWords(ask: Ask, record: SlackThreadRecord | null, projects: readonly ProjectEntry[]): { choiceId: string; projectKey: string } | null {
    if (!record?.choice || record.requestedBy !== ask.requester) return null;
    const match = matchProjectAnswer(plainSlackText(ask.text.replace(/^\s*<@[^<>]*>/, '')), projects);
    return match === null ? null : { choiceId: record.choice.id, projectKey: match.key };
  }

  private async choose(ask: Ask, choiceId: string, projectKey: string): Promise<IntegrationHandlerOutcome> {
    const { deps } = this;
    const asked = this.waiting.get(choiceId);
    if (asked === undefined) {
      await deps.store.update(ask.key, (current) => (current?.choice?.id === choiceId ? { ...current, choice: null } : null), deps.now());
      return this.refuse(ask, SLACK_TEXT.textLost, 'text_lost');
    }
    await this.claim(asked, projectKey, (startId) => this.startConversation(asked, projectKey, startId));
    this.waiting.delete(choiceId);
    return this.done(ask, 'project_chosen');
  }

  // ---- claims ----

  private newRecord(ask: Ask, now: number): SlackThreadRecord {
    return {
      key: ask.key,
      installationId: ask.installationId,
      channel: ask.channel,
      threadTs: ask.threadTs,
      requestedBy: ask.requester,
      projectKey: null,
      starting: null,
      choice: null,
      issue: null,
      conversation: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  /**
   * Writes `starting`, then queues `work` on the thread's chain. `work` clears the mark itself when it
   * writes what it started; whatever it leaves is cleared here. Throws when the record cannot be written.
   */
  private async claim(ask: Ask, projectKey: string | null, work: (startId: string) => Promise<void>): Promise<void> {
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
          ...(current ?? this.newRecord(ask, now)),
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

  private async change(ask: Ask, change: (current: SlackThreadRecord) => Partial<SlackThreadRecord> | null): Promise<void> {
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

  private async startIssue(ask: Ask, issueId: string, startId: string): Promise<void> {
    // An earlier message of this thread may have started another issue since the claim.
    const other = (await this.deps.store.get(ask.key))?.issue;
    if (other && other.issueId !== issueId) {
      this.log(ask, 'other_issue');
      return this.post(ask, SLACK_TEXT.oneIssue(other.issueId));
    }
    const thread = await this.readThread(ask);
    let runId: string | null = null;
    try {
      const run = await this.inTurn(issueId, () => this.joinOrLaunch(ask, issueId, startId));
      if (run === null) return;
      runId = run.runId;
      await run.completion;
    } catch {
      this.log(ask, 'start_failed');
      if (runId !== null) await this.change(ask, (current) => (current.issue?.runId === runId ? { issue: null } : null));
      return this.post(ask, SLACK_TEXT.startFailed(issueId));
    }
    const agentId = await this.deps.runningAgentOf(issueId).catch(() => null);
    await this.tellAgent(ask, issueId, agentId, thread);
  }

  /**
   * On the issue's chain: joins the running agent, or launches one, after the run is in the record.
   * `completion` settles when the launched command exits. Null when nothing may start; the thread
   * knows why then.
   */
  private async joinOrLaunch(ask: Ask, issueId: string, startId: string): Promise<{ readonly runId: string; readonly completion: Promise<void> } | null> {
    const { deps, inflight } = this;
    if (deps.derivedState(issueId)?.state === 'closed') {
      this.log(ask, 'issue_closed');
      await this.post(ask, SLACK_TEXT.closed(issueId));
      return null;
    }
    const running = inflight.get(issueId);
    const action = running ? 'running' : await deps.workAgentAction(issueId);
    if (action === 'blocked') {
      this.log(ask, 'agent_blocked');
      await this.post(ask, SLACK_TEXT.blocked(issueId));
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
      if (!hadRun) await this.post(ask, SLACK_TEXT.joined(issueId));
      return { runId, completion: running?.completion ?? Promise.resolve() };
    }
    const resume = action === 'resume';
    let completion: Promise<void>;
    try {
      ({ completion } = await deps.launch(resume ? ['resume', issueId] : ['start', issueId, '--plan', 'auto'], { issueId, cwd: project.projectPath }));
      this.log(ask, resume ? 'resumed' : 'started');
    } catch (error) {
      completion = Promise.reject(error);
    }
    inflight.track(issueId, completion);
    return { runId, completion };
  }

  private async startConversation(ask: Ask, projectKey: string, startId: string): Promise<void> {
    const { deps } = this;
    const thread = await this.readThread(ask);
    const sentAt = deps.now();
    let name: string | null = null;
    try {
      const answer = await deps.createConversation({ message: conversationPrompt({ text: ask.text, requester: ask.requester, thread }), projectKey });
      const body = answer.body as { readonly name?: unknown } | null;
      if (answer.status === 201 && typeof body?.name === 'string' && body.name !== '') name = body.name;
    } catch {
      name = null;
    }
    if (name === null) {
      this.log(ask, 'conversation_failed');
      return this.post(ask, SLACK_TEXT.conversationFailed);
    }
    const conversation = { name, startedBy: ask.requester, turn: { sentAt, baselineMessageId: null, attempts: 0 } };
    await this.change(ask, (current) => ({ conversation, starting: current.starting?.id === startId ? null : current.starting }));
    this.log(ask, 'conversation');
  }

  private queueReply(ask: Ask): IntegrationHandlerOutcome {
    this.queue(ask, async () => {
      // Read now: an earlier message of the thread may still have been starting work.
      const record = await this.deps.store.get(ask.key);
      if (record?.issue) return this.replyToAgent(ask, record.issue);
      if (record?.conversation) return this.replyToConversation(ask, record.conversation.name);
      this.log(ask, 'reply_dropped');
    });
    return this.done(ask, 'reply_queued');
  }

  private async replyToAgent(ask: Ask, run: NonNullable<SlackThreadRecord['issue']>): Promise<void> {
    // Another thread may be bringing the agent back right now.
    await this.inflight.get(run.issueId)?.settled;
    const agentId = await this.deps.runningAgentOf(run.issueId).catch(() => null);
    if (agentId !== null) return this.tellAgent(ask, run.issueId, agentId, null);
    this.log(ask, 'no_agent');
    if (run.postedKeys.includes('noAgent')) return;
    await this.post(ask, SLACK_TEXT.noAgent(run.issueId));
    await this.change(ask, ({ issue }) =>
      issue?.runId === run.runId && !issue.postedKeys.includes('noAgent') ? { issue: { ...issue, postedKeys: [...issue.postedKeys, 'noAgent'] } } : null,
    );
  }

  private async tellAgent(ask: Ask, issueId: string, agentId: string | null, thread: SlackThread | null): Promise<void> {
    const message = agentMessage(issueId, { text: ask.text, requester: ask.requester, thread });
    const result = agentId === null ? 'failed' : await deliverOnce(this.deps.messageAgent, agentId, message, { caller: SLACK_CALLER, dedupKey: `slack:${ask.eventId}` });
    this.log(ask, `message_${result}`);
    if (result !== 'sent') await this.post(ask, result === 'saved' ? SLACK_TEXT.saved : SLACK_TEXT.notDelivered);
  }

  private async replyToConversation(ask: Ask, name: string): Promise<void> {
    const { deps } = this;
    const baselineMessageId = await deps.conversationLastMessageId(name).catch(() => null);
    const sentAt = deps.now();
    let status = 0;
    try {
      ({ status } = await deps.messageConversation(name, conversationReply({ text: ask.text, requester: ask.requester, thread: null })));
    } catch {
      status = 0;
    }
    if (status >= 200 && status < 300) {
      this.log(ask, 'conversation_message_sent');
      const turn = { sentAt, baselineMessageId, attempts: 0 };
      return this.change(ask, ({ conversation }) => (conversation?.name === name ? { conversation: { ...conversation, turn } } : null));
    }
    if (status === 404 || status === 422) {
      this.log(ask, 'conversation_ended');
      await this.change(ask, (current) => (current.conversation?.name === name ? { conversation: null } : null));
      return this.post(ask, SLACK_TEXT.ended);
    }
    this.log(ask, 'conversation_message_failed');
    return this.post(ask, SLACK_TEXT.notDelivered);
  }

  /** D-11: the messages before this one, asked for once; null when there are none or Slack refuses. */
  private async readThread(ask: Ask): Promise<SlackThread | null> {
    if (ask.messageTs === ask.threadTs) return null;
    try {
      return await this.deps.api.readThread(ask.installationId, { channel: ask.channel, threadTs: ask.threadTs, before: ask.messageTs });
    } catch {
      this.log(ask, 'thread_not_read');
      await this.post(ask, SLACK_TEXT.threadNotRead);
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

  private queue(ask: Ask, work: () => Promise<void>): void {
    this.follow(this.threads.run(ask.key, () => work().catch(() => this.log(ask, 'work_failed'))));
  }

  /** Runs after the intake got its answer. `work` never rejects. */
  private follow(work: Promise<void>): void {
    this.pending.add(work);
    void work.finally(() => this.pending.delete(work));
  }

  /** One post, tried once; a failure is logged by kind. */
  private async post(ask: Ask, text: string, buttons?: ReturnType<typeof projectButtons>): Promise<void> {
    try {
      await this.deps.api.post(ask.installationId, { channel: ask.channel, threadTs: ask.threadTs, text, ...(buttons ? { buttons } : {}) });
    } catch (error) {
      this.log(ask, isSlackTransient(error) ? 'post_transient' : 'post_permanent');
    }
  }

  /** Only the person who clicked sees it. A direct message has nobody else, and takes a normal post. */
  private tellClicker(ask: Ask, text: string, outcome: string): IntegrationHandlerOutcome {
    if (ask.channel.startsWith('D')) return this.refuse(ask, text, outcome);
    const { installationId, channel, threadTs, requester: user } = ask;
    this.follow(
      this.deps.api.postEphemeral(installationId, { channel, threadTs, user, text }).catch((error: unknown) => {
        this.log(ask, isSlackTransient(error) ? 'post_transient' : 'post_permanent');
      }),
    );
    return this.done(ask, outcome);
  }

  /** Nothing starts, and the thread says why. */
  private refuse(ask: Ask, text: string, outcome: string): IntegrationHandlerOutcome {
    this.follow(this.post(ask, text));
    return this.done(ask, outcome);
  }

  private done(ask: Ask, outcome: string): IntegrationHandlerOutcome {
    this.log(ask, outcome);
    return DONE;
  }

  private log(ask: Ask, outcome: string): void {
    this.deps.log(`[slack-agent] ${ask.deliveryId} ${outcome}`);
  }
}

function defaultDeps(): Omit<SlackHandlerDeps, 'store' | 'api' | 'asks'> {
  return {
    config: async () => (await loadConfigNoMigration()).config.integrations.slack,
    listProjects: listProjectsAsync,
    resolveProject: (issueId) => resolveProjectFromIssueSync(issueId),
    github: githubProjectLookups,
    derivedState: (issueId) => getSharedIssueService().getDerivedState(issueId),
    workAgentAction,
    runningAgentOf,
    launch: launchIssueCommand,
    messageAgent: messageIssueAgent,
    createConversation: defaultCreateConversation,
    messageConversation: defaultMessageConversation,
    conversationLastMessageId,
    now: Date.now,
    newId: randomUUID,
    log: (line) => console.info(line),
  };
}

export function createSlackHandler(overrides: Partial<SlackHandlerDeps> & Pick<SlackHandlerDeps, 'store' | 'api' | 'asks'>): SlackHandler {
  const deps: SlackHandlerDeps = { ...defaultDeps(), ...overrides };
  const slack = new SlackDelegation(deps);
  return {
    provider: 'slack',
    async install(_view: IntegrationInstallView): Promise<IntegrationInstallOptions> {
      const { delegation } = await deps.config();
      return { capabilities: delegation ? { start: true, steer: true, answer: true } : {}, project: null };
    },
    async handle({ command }): Promise<IntegrationHandlerOutcome> {
      const ask = askOf(command);
      if (ask === null) return { kind: 'failed', reason: 'no_thread' };
      switch (command.action) {
        case 'start':
          return slack.start(ask, command);
        case 'steer':
          return slack.steer(ask);
        case 'answer':
          return slack.answer(ask);
        default:
          return { kind: 'failed', reason: 'unsupported_action' };
      }
    },
    recorded({ command }): void {
      const ask = command.action === 'start' ? askOf(command) : null;
      if (ask !== null) slack.recorded(ask);
    },
    isStarting: (key) => slack.isStarting(key),
    idle: () => slack.idle(),
  };
}

/**
 * Registers the handler and starts the relay over one record store and one Slack client. Returns
 * the function that undoes both.
 */
export function startSlackDelegation({ tokens, handlers, installs }: {
  readonly tokens: Pick<IntegrationTokens, 'withToken'>;
  readonly handlers: IntegrationHandlerRegistry;
  readonly installs: Pick<IntegrationInstalls, 'get'>;
}): () => void {
  const store = new SlackThreadStore();
  const api = createSlackWebApi({ tokens });
  const shared = { store: new SlackAskStore(), api, installs, sources: createSlackAskSources(), now: Date.now, log: (line: string) => console.info(line) };
  const asks = new SlackAsks(shared);
  const handler = createSlackHandler({ store, api, asks });
  const unregister = handlers.register(handler);
  const relay = startSlackThreadRelay({ store, api, isStarting: handler.isStarting, asks: new SlackAskWatch({ ...shared, asks, newId: randomUUID }) });
  return () => {
    unregister();
    relay.stop();
  };
}
