/**
 * PAN-8185 WI-2: one failed check, from GitHub to the answer in the thread, with every service of managed bots that has a part in it.
 *
 * `incidentManagedBotDelivery` makes a world: the services as `main.ts` puts them together, on a database in a folder of the test. What
 * is not Overdeck is a stand-in: GitHub's deliveries, Slack, the agent of the issue, its workers and the words of the bot. Those keep
 * their state when the server of the world starts again (`restart`), as they would.
 *
 * The signature of GitHub is not part of it. `automation-events.test.ts` has that.
 */
import { join } from 'node:path';

import type { IntegrationInstallView, ManagedBotEffect, ManagedBotRuleAction, ManagedBotRuntime, ManagedBotWorkProgress } from '@overdeck/contracts';

import type { WorkerWork } from '../../../src/lib/agents/worker/facts.js';
import { localStateFrom } from '../../../src/lib/github-state/local-view.js';
import { setGitHubLocalState } from '../../../src/lib/github-state/local-state.js';
import { type GitHubStatePayload, type GitHubStateSink, reduceGitHubWebhook } from '../../../src/lib/github-state/reducers.js';
import { GitHubStateStore } from '../../../src/lib/github-state/store.js';
import type { PrRecord } from '../../../src/lib/github-state/types.js';
import { insertCostEventsTx } from '../../../src/lib/overdeck/cost-batch.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../src/lib/overdeck/infra.js';
import { confirmManagedBotBoundary, insertManagedBotGrant, startManagedBotJob } from '../../../src/lib/overdeck/managed-bot-authority-records.js';
import { getManagedBotRule, listManagedBotRuleRuns } from '../../../src/lib/overdeck/managed-bot-automation-records.js';
import { answerManagedBotChatMessages, bindManagedBotChat, claimManagedBotChatMessage, getManagedBotChat, getManagedBotChatMessage, listManagedBotChatMessages } from '../../../src/lib/overdeck/managed-bot-chat-records.js';
import { getManagedBotEffect } from '../../../src/lib/overdeck/managed-bot-effect-records.js';
import { getManagedBot, insertManagedBot, updateManagedBot } from '../../../src/lib/overdeck/managed-bot-records.js';
import { managedBotJobOfSession } from '../../../src/lib/overdeck/managed-bot-runner.js';
import type { DashboardCredential } from '../../../src/dashboard/server/routes/dashboard-auth.js';
import { makeAgentQuestionService } from '../../../src/dashboard/server/services/agent-questions.js';
import { emptyChatRecord } from '../../../src/dashboard/server/services/chat-threads.js';
import type { WorkAgentAction } from '../../../src/dashboard/server/services/delegation-agents.js';
import type { RelayMessage } from '../../../src/dashboard/server/services/delegation-conversations.js';
import { admissionManagedBotAuthority } from '../../../src/dashboard/server/services/managed-bots/authority-admission.js';
import { defaultManagedBotEffectsDeps, effectsManagedBotAuthority } from '../../../src/dashboard/server/services/managed-bots/authority-effects.js';
import { deliverManagedBotRuns } from '../../../src/dashboard/server/services/managed-bots/automation-delivery.js';
import { eventsManagedBotAutomation } from '../../../src/dashboard/server/services/managed-bots/automation-events.js';
import { rulesManagedBotAutomation } from '../../../src/dashboard/server/services/managed-bots/automation-rules.js';
import { runManagedBotAutomation } from '../../../src/dashboard/server/services/managed-bots/automation-runs.js';
import { commitmentsManagedBotItems, defaultManagedBotItemsDeps, type ManagedBotItemSources } from '../../../src/dashboard/server/services/managed-bots/items-commitments.js';
import { resumeManagedBotItems } from '../../../src/dashboard/server/services/managed-bots/items-resume.js';
import { managedBotCosts } from '../../../src/dashboard/server/services/managed-bots/upkeep-limits.js';
import { defaultManagedBotWorkSuperviseDeps, type ManagedBotSupervisedWorker, superviseManagedBotWork, withOpenWork } from '../../../src/dashboard/server/services/managed-bots/work-supervise.js';
import { defaultManagedBotWorkSources } from '../../../src/dashboard/server/services/managed-bots/work-targets.js';
import { _resetNeedsYouForTests, buildNeedsYou, managedBotNeedsYouRows, type NeedsYouAgent } from '../../../src/dashboard/server/services/needs-you-feed.js';
import { slackChatRooms, startSlackThreadRelay } from '../../../src/dashboard/server/services/slack-thread-relay.js';
import { slackRecordKey, SlackThreadStore } from '../../../src/dashboard/server/services/slack-threads.js';

const HERE = '11111111-1111-4111-8111-111111111111';
const REPOSITORY = 'acme/overdeck';
const MODEL = 'claude-sonnet-5-6';
const THREAD = { channel: 'C0DEV', threadTs: '1700000000.000100' } as const;
const THREAD_KEY = slackRecordKey('T1', THREAD.channel, THREAD.threadTs)!;

export const INCIDENT = {
  bot: `mb_${'c'.repeat(32)}`, issue: 'PAN-7', agent: 'agent-pan-7', pullRequest: `${REPOSITORY}#7`, thread: `${THREAD.channel}/${THREAD.threadTs}`,
  room: { kind: 'room', door: 'slack', key: THREAD_KEY },
} as const;
export const OWNER: DashboardCredential = { kind: 'root-session' };
/** Somebody who may ask the bot, and nothing else. */
export const ADA: DashboardCredential = { kind: 'member', tokenId: 't-ada', userId: 'ada', orgId: 'org', login: 'ada', scopes: [] };
export const ADAS_GRANT = 'mbg_ada';

interface IncidentWorker extends ManagedBotSupervisedWorker { readonly work: WorkerWork }
export interface IncidentSession { readonly name: string; readonly jobId: string; readonly chatId: string; readonly messageId: string; readonly bot: DashboardCredential }

/** What is outside of Overdeck, or only acts through it. */
export interface IncidentOutside {
  now: number;
  /** What the tracker says of the issue. */
  issue: string;
  /** What `pan start` would do for the issue now. `running`: an agent has it. */
  agent: WorkAgentAction;
  /** The agents of this computer, for the list of what waits for a person. */
  agents: NeedsYouAgent[];
  /** What was launched: `pan` commands, workers and stops. */
  readonly launched: string[];
  /** What the agent of the issue was told. */
  readonly told: string[];
  readonly posted: { readonly to: string; readonly text: string }[];
  readonly workers: Map<string, IncidentWorker>;
  /** The newest messages of the conversation that a person has in the same thread. */
  conversation: RelayMessage[];
}

export async function incidentManagedBotDelivery({ home }: { readonly home: string }) {
  const outside: IncidentOutside = {
    now: Date.parse('2027-03-11T15:00:00.000Z'), issue: 'working', agent: 'running', agents: [], launched: [], told: [], posted: [], workers: new Map(), conversation: [],
  };
  const now = (): number => outside.now;
  const selfId = async (): Promise<string> => HERE;
  let operations = 0;
  const op = (): string => `incident-${++operations}`;

  // ---- GitHub ----

  const pulls = new GitHubStateStore();
  const ignored = (): undefined => undefined;
  const sink: GitHubStateSink = { store: pulls, ciBranch: () => 'main', recordSuite: ignored, recordPush: ignored, wantMergeable: ignored, wantReviews: ignored, isOwnBot: () => false, issuesChanged: ignored };
  const local = (records: PrRecord[]) => ({
    value: records.map((record) => ({ ...record, checkRows: pulls.checkRows(record), checksRead: pulls.checksFreshness(REPOSITORY, record.headSha ?? '')?.complete ?? false })), confirmedAt: now(), restored: false,
  });
  const forgetGitHub = setGitHubLocalState(localStateFrom(
    (repository) => (repository === REPOSITORY ? { open: local(pulls.listOpenPrs(repository)), finished: local(pulls.listFinishedPrs(repository)), issuesChangedAt: null, defaultBranch: null } : null),
    { refresh: async () => undefined, hold: () => () => undefined, onChange: () => () => undefined, current: () => true },
  ));
  let minute = 0;
  let checks = 0;
  const eventTime = (): string => new Date(Date.parse('2027-03-11T14:00:00.000Z') + ++minute * 1_000).toISOString();
  const about = { repository: { full_name: REPOSITORY, id: 1 }, sender: { login: 'ada' } };
  const gitHub = {
    /** The pull request of the issue, as it is after `action`. */
    pullRequest: (action: 'opened' | 'synchronize' | 'closed', head: string) => ({
      event: 'pull_request',
      payload: {
        ...about, action,
        pull_request: {
          number: 7, title: 'Speed up the build', state: action === 'closed' ? 'closed' : 'open', merged: action === 'closed', merged_at: action === 'closed' ? eventTime() : null, updated_at: eventTime(),
          html_url: `https://github.com/${REPOSITORY}/pull/7`, head: { ref: 'feature/pan-7', sha: head, repo: { id: 1, full_name: REPOSITORY } }, base: { ref: 'main', repo: { id: 1, full_name: REPOSITORY } }, user: { login: 'ada' },
        },
      },
    }),
    /** The end of the checks of a commit. */
    checks: (conclusion: 'failure' | 'success', head: string) => {
      const [id, at] = [++checks, eventTime()];
      return {
        suite: { event: 'check_suite', payload: { ...about, action: 'completed', check_suite: { id, head_sha: head, head_branch: 'feature/pan-7', conclusion, updated_at: at, app: { name: 'CI' }, pull_requests: [{ number: 7 }] } } },
        run: { event: 'check_run', payload: { ...about, action: 'completed', check_run: { id, name: 'test', status: 'completed', conclusion, head_sha: head, started_at: at, completed_at: at, check_suite: { id, head_branch: 'feature/pan-7' } } } },
      };
    },
  };

  // ---- Slack ----

  const threads = new SlackThreadStore(() => join(home, 'slack.json'));
  const slack = {
    post: async (_team: string, message: { channel: string; threadTs: string } & ({ text: string } | { markdown: string })) => void outside.posted.push({ to: `${message.channel}/${message.threadTs}`, text: 'markdown' in message ? message.markdown : message.text }),
    postFiles: async () => undefined,
    channelName: async () => 'dev',
    hasPosted: async (_team: string, { words }: { words: string }) => outside.posted.some(({ text }) => text.includes(words)),
  };
  const install = { provider: 'slack', workspaceId: 'T1', workspaceName: 'Acme', environmentId: 'e', status: 'active', installedAt: 1, installer: { id: 'U1', name: 'You' }, allowlist: [] } as unknown as IntegrationInstallView;
  const ports = slackChatRooms({ now, store: threads, installs: { get: async () => install }, api: slack as never });
  const rooms = (door: string) => (door === 'slack' ? ports : null);

  // ---- Overdeck ----

  const sources: ManagedBotItemSources = { ...defaultManagedBotItemsDeps().sources, issueState: async () => outside.issue, worker: async (id) => (outside.workers.get(id)?.status === 'running' ? 'running' : 'ended') };

  /** One run of the server. */
  function serve(serverRun: string) {
    const admission = admissionManagedBotAuthority({ now, selfId, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
    const wake = (): undefined => undefined;
    const itemsDeps = { now, selfId, sources };
    const items = commitmentsManagedBotItems(admission, itemsDeps);
    const questions = makeAgentQuestionService({
      now, newId: () => op(), isAgent: () => true, asker: async () => ({ issueId: null, label: 'CI Doctor', ended: true }), resume: async () => null, deliver: async () => ({ ok: true, receipt: null }), landed: async () => false,
      routes: { forList: () => async () => ({ wakes: false, issueId: null, flywheel: false }), send: async () => null },
    });
    const resume = resumeManagedBotItems(admission, items, { ...itemsDeps, wakeChat: wake, answerQuestion: (credential, id, body) => questions.answer(credential, id, body), changed: wake });
    const supervision = superviseManagedBotWork(admission, {
      ...defaultManagedBotWorkSuperviseDeps(wake), now, selfId, issueState: async () => outside.issue, hold: () => null, isOurs: () => true, agentAction: async () => outside.agent,
      sources: { ...defaultManagedBotWorkSources(), issueText: async (id) => ({ title: `Title of ${id}`, body: 'Text', url: `https://github.com/${REPOSITORY}/issues/7` }) },
      async launch(args) { outside.launched.push(`pan ${args.join(' ')}`); return { completion: Promise.resolve() }; },
      runningAgent: async () => (outside.agent === 'running' ? INCIDENT.agent : null),
      messageAgent: async (_agent, message) => { outside.told.push(message); return { delivered: true, queuedToMail: false }; },
      workspace: async () => ({ repos: ['main'] }), repoKeys: () => ['main'], workerRuntime: async () => ({ harness: 'claude-code', model: MODEL }),
      async launchWorker({ name, work, confirm }) {
        const refused = await confirm().then(() => null, (error: Error & { code?: string }) => ({ status: 409, body: { code: error.code } }));
        if (refused) return refused;
        const id = `${INCIDENT.agent}-worker-${outside.workers.size + 1}`;
        outside.launched.push(`worker ${name}`);
        outside.workers.set(id, { report: null, status: 'running', branch: `feature/pan-7-worker-${outside.workers.size + 1}`, work });
        return { status: 200, body: { id } };
      },
      findWorker: async (_issue, { id, task }) => [...outside.workers].find(([, { work }]) => work.id === id && work.task === task)?.[0] ?? null,
      worker: async (id) => outside.workers.get(id)!,
      async stopWorker(id) { outside.launched.push(`stop ${id}`); outside.workers.set(id, { ...outside.workers.get(id)!, status: 'stopped' }); },
      resumeWorker: async () => false, helpers: async () => new Map(), transcript: async () => null,
    });
    const defaults = defaultManagedBotEffectsDeps(now);
    const effects = effectsManagedBotAuthority(admission, { ...defaults, serverRun, executors: { ...withOpenWork(defaults.executors, supervision), ...supervision.executors } });
    const rules = rulesManagedBotAutomation(admission, { now, selfId, sources, usdPerRun: () => null, timeZone: () => 'UTC', wake, stopMessage: async () => 'too-late', rooms });
    const runs = runManagedBotAutomation({ now, selfId, sources, wakeChat: wake, wakeDelivery: wake, rooms });
    const delivery = deliverManagedBotRuns({ now, rooms });
    const events = eventsManagedBotAutomation({ now, wake, isRepositoryOf: async (repository, _part, project) => project === 'overdeck' && repository === REPOSITORY });
    const relay = startSlackThreadRelay({
      store: threads, api: slack as never, isStarting: () => false, holdAnswer: () => false, enabled: async () => true, derivedState: () => null, now, log: () => undefined,
      activity: async () => ({ kind: 'read', isWorking: false, turnEnded: outside.conversation.length > 0, lastMessageId: 'm2' }), recentMessages: async () => outside.conversation,
    });
    return { admission, items, questions, resume, supervision, effects, rules, runs, delivery, events, relay };
  }

  let run = 1;
  let server = serve('server-1');
  const bodyOf = <T>({ body }: { body: unknown }): T => body as T;
  const checked = <R extends { status: number; body: unknown }>(answer: R): R => {
    if (answer.status >= 300) throw new Error(`${answer.status} ${JSON.stringify(answer.body)}`);
    return answer;
  };

  insertManagedBot({
    id: INCIDENT.bot, ownerId: `operator:${HERE}`, hostId: HERE, hostLabel: 'Desk', hostIsLocal: true, handle: 'ci-doctor', name: 'CI Doctor', purpose: '', avatar: 'shield',
    runtime: { harness: 'claude-code', model: MODEL, effort: 'high' }, projects: ['overdeck'], skills: [],
  }, { id: op(), fingerprint: 'ci-doctor' }, now());
  insertManagedBotGrant({ id: ADAS_GRANT, botId: INCIDENT.bot, principal: { kind: 'member', id: 'org/ada', label: 'ada' }, rights: ['view', 'request', 'reply', 'stop'], projects: null }, null, now());
  await threads.update(THREAD_KEY, () => ({ ...emptyChatRecord({ key: THREAD_KEY, installationId: 'T1', requester: 'U1' }, now()), ...THREAD }), now());

  const world = {
    outside, gitHub, threads,
    get server() { return server; },

    /** Everything that Overdeck does by itself, twice: the second time nothing may be left to do. */
    async tick(): Promise<void> {
      for (let nth = 0; nth < 2; nth++) {
        outside.now += 10_000;
        await server.runs.pass();
        await server.supervision.pass();
        await server.resume.pass();
        await server.delivery.pass();
        await server.relay.reconcileNow();
      }
    },
    /** The server ends and comes back. Only the database and the files are left of it. */
    async restart(): Promise<void> {
      server.relay.stop();
      closeOverdeckDatabase();
      server = serve(`server-${++run}`);
      await world.tick();
    },
    close(): void {
      server.relay.stop();
      forgetGitHub();
      closeOverdeckDatabase();
    },

    /** A delivery of GitHub, as it comes after its signature was checked. */
    async deliver({ event, payload }: { event: string; payload: object }): Promise<void> {
      reduceGitHubWebhook(event, payload as GitHubStatePayload, sink, now());
      await server.events.receiveGitHub(event, payload);
    },

    /** A rule for failed checks that the operator confirmed. */
    async rule({ who = OWNER, actions = ['items', 'workers.start'], destination = INCIDENT.room }: { who?: DashboardCredential; actions?: readonly ManagedBotRuleAction[]; destination?: object } = {}): Promise<string> {
      const { rule } = bodyOf<{ rule: { id: string } }>(checked(await server.rules.save(who, INCIDENT.bot, {
        name: 'Failed checks', trigger: { kind: 'event', source: 'github', events: ['check.failed'], actors: ['ada'], branches: ['feature/*'] }, task: 'Find out why the checks failed, and have it put right.',
        project: 'overdeck', destination, actions, operationId: op(),
      })));
      // The operator confirms what they read themselves.
      const { preview } = bodyOf<{ preview: { digest: string } }>(checked(await server.rules.read(OWNER, rule.id)));
      checked(await server.rules.change(OWNER, rule.id, { action: 'enable', digest: preview.digest, version: getManagedBotRule(rule.id)!.version, operationId: op() }));
      return rule.id;
    },
    runs: (ruleId: string) => listManagedBotRuleRuns(ruleId, 50),
    messages: (chatId: string) => listManagedBotChatMessages(chatId, 0, 50),

    /** A session of the bot takes the message of a run, for the person of the chat. Null when that person may not ask any more. */
    async session(ruleId: string, { as = OWNER }: { as?: DashboardCredential } = {}): Promise<IncidentSession | null> {
      const { chatId, messageId } = world.runs(ruleId)[0]!;
      const asked = await server.admission.request({ via: 'credential', credential: as }, INCIDENT.bot, { text: 'Take the run', project: 'overdeck', operationId: op() });
      if (asked.status >= 300) return null;
      const jobId = bodyOf<{ job: { id: string } }>(asked).job.id;
      const runner = { kind: 'conversation', id: `mbot-${jobId.slice(4)}` } as const;
      if (!startManagedBotJob(jobId, runner, now()).ok) return null;
      confirmManagedBotBoundary(runner);
      bindManagedBotChat(chatId!, { conversation: runner.id, jobId });
      claimManagedBotChatMessage(messageId!, { conversation: runner.id, baseline: null }, now());
      return { name: runner.id, jobId, chatId: chatId!, messageId: messageId!, bot: { kind: 'token', tokenId: 't', agentId: runner.id, agentKind: 'conversation', scopes: ['read:state', 'tell'] } as DashboardCredential };
    },
    /** The operator chooses another agent for the bot. */
    chooseAgent(runtime: ManagedBotRuntime): void {
      const { revision } = getManagedBot(INCIDENT.bot)!;
      updateManagedBot(INCIDENT.bot, revision, { runtime }, true, { id: op(), fingerprint: JSON.stringify(runtime) }, now());
    },

    /** The bot asks the broker for a step. */
    async propose({ bot }: IncidentSession, action: string, resource: string, args: object = {}, operationId = op()) {
      const { status, body } = await server.effects.propose(bot, { action, resource, args, operationId });
      const { effect, code } = body as { effect?: Pick<ManagedBotEffect, 'id' | 'status' | 'code'>; code?: string };
      return { status, id: effect?.id ?? null, state: effect?.status ?? null, code: effect?.code ?? code ?? null };
    },
    async decide(effectId: string, decision: 'approve' | 'deny', who: DashboardCredential = OWNER) {
      const { status, body } = await server.effects.decide(who, effectId, { decision, digest: getManagedBotEffect(effectId)!.digest });
      return { status, state: getManagedBotEffect(effectId)!.status, code: (body as { code?: string }).code ?? null };
    },
    /** What the bot says last in its turn, as the chat driver writes it down. */
    async answer({ jobId, chatId, messageId }: IncidentSession, text: string): Promise<number> {
      const { status } = await server.effects.proposeFor(jobId, { action: 'reply', resource: 'thread', args: { text }, operationId: op() });
      if (status === 200) answerManagedBotChatMessages(chatId, [getManagedBotChatMessage(messageId)!], text);
      return status;
    },

    async item({ bot }: IncidentSession, fields: object): Promise<string> {
      return bodyOf<{ item: { id: string } }>(checked(await server.items.create(bot, INCIDENT.bot, { title: 'The checks of the build fail', operationId: op(), ...fields }))).item.id;
    },
    async readItem(id: string) {
      return bodyOf<{ item: { state: string; version: number; evidence: string[]; wait: object | null; decision: { id: string } | null }; history: { action: string; text: string | null }[] }>(checked(await server.items.read(OWNER, id)));
    },
    async moveItem(who: DashboardCredential, id: string, action: string, fields: object = {}) {
      const { item } = await world.readItem(id);
      return server.resume.act(who, id, { action, operationId: op(), ...(action === 'answer' ? {} : { version: item.version }), ...fields });
    },
    async changeItem(who: DashboardCredential, id: string, fields: object) {
      const { item } = await world.readItem(id);
      return server.items.change(who, id, { version: item.version, operationId: op(), ...fields });
    },

    /** A worker ends with a report, and its model sends the bill. */
    workerReports(body: string, usd: number): void {
      const [id, worker] = [...outside.workers].at(-1)!;
      outside.workers.set(id, { ...worker, report: { seq: 1, at: new Date(now()).toISOString(), status: 'done', body } });
      insertCostEventsTx(getOverdeckDatabase(), [{
        ts: new Date(now()), issueId: INCIDENT.issue, agentId: id, sessionId: null, sessionType: null, provider: 'anthropic', model: MODEL, input: 10, output: 10, cacheRead: 0, cacheWrite: 0, cost: usd, requestId: op(), sourceFile: null, costBasis: null,
      }], { maxRows: 1, budgetMs: 1_000, now: () => 0 });
    },
    async work(chatId: string): Promise<ManagedBotWorkProgress[]> {
      return bodyOf<{ work: ManagedBotWorkProgress[] }>(checked(await server.supervision.list(OWNER, new URLSearchParams({ chat: chatId })))).work;
    },
    costs: () => managedBotCosts(now()),

    /** What waits for the operator: the steps of bots, and the agents with a question of their own. */
    async needsYou() {
      _resetNeedsYouForTests();
      const { agents } = await buildNeedsYou({ conversations: async () => [], agents: async () => outside.agents, now });
      return { bots: managedBotNeedsYouRows(now()).map(({ message, link }) => ({ message, link })), agents: agents.map(({ id }) => id) };
    },
    chat: getManagedBotChat,
  };
  return world;
}
export type IncidentWorld = Awaited<ReturnType<typeof incidentManagedBotDelivery>>;
