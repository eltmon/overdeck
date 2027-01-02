/**
 * The Linear delegation handler (PAN-6147 WI-6 to WI-8, FR-1, FR-2, FR-4, FR-5).
 *
 * PAN-6146's intake decodes each Linear Agent Session event and calls this handler for `run`
 * effects only. `install(view)` grants `start`, `stop` and `steer` when the operator turned on
 * `integrations.linear.delegation` in the global config (D-15, D-16); otherwise every Linear
 * command stays a recorded `dashboard` request, as PAN-6146 shipped (FR-3).
 *
 * `start` (a `created` session):
 * 1. The identifier must parse as `LETTERS-NUMBER`.
 * 2. The delegate check (D-5): Linear must name Overdeck's app user as the issue's delegate. A
 *    mention (not delegated) goes to the reply module (`factory-linearReply.ts`, PAN-6149): its
 *    comment reaches the running agent or a project conversation answers it; it starts no work.
 * 3. A mapped team (some project claims the prefix) must resolve to the Linear tracker (D-11), then
 *    starts like `pan start <ID> --plan auto`, resumes like `pan resume <ID>`, or joins an agent
 *    that is already running (D-19). An unmapped team gets a `select` question listing the
 *    projects that can take Linear issues (D-6, D-9, D-12). A ticket whose team several projects
 *    share and that has no home yet gets the same question about those projects (PAN-7807).
 *
 * `steer` (a reply in the session): while the session waits for its project question, a reply that
 * names an eligible project binds the team key to it and starts the issue there (D-6, D-10, D-13);
 * for a ticket without a home it makes the project the ticket's home instead.
 * Any other reply goes to the reply module (PAN-6149): it answers the agent's mirrored question,
 * steers the running agent, continues a mention conversation, or is handled as a mention.
 *
 * A delegated `start` whose comment mentions Overdeck while the agent already runs also passes the
 * comment to that agent as a message (PAN-6149 D-18).
 *
 * `stop`: in a mention conversation's session, Stop stops that conversation (PAN-6149 D-12). A
 * session of the issue's active run stops that run like `pan kill <ID>` (workspace and
 * branch kept), and when the kill exits 0 the run and every session in it become `stopped`. A stop
 * from any other session stops nothing, so a late stop cannot touch a later run (D-8). A stop while
 * the project question is open cancels it. A stop that arrives while a `pan start` or `pan resume`
 * this handler launched is still running waits for it to exit before it kills, because a kill that
 * runs first finds no agent, exits 0, and the start then brings the agent up (`LinearInflightStarts`).
 *
 * PAN-7881: what somebody other than the owner wrote waits at the approval gate, except a stop. `writtenInLinear`
 * says what a command would do and changes nothing; `approveInLinear` does it with the text, the context and the
 * project that the owner saw. Only the owner is ever asked for a project.
 *
 * PAN-7937: Linear's context of a mention holds the comments of other people too. `contextToShow` leaves it out while
 * the gate has one of them.
 *
 * PAN-8194: before all that, a comment, a reply or a label that names a managed bot goes to that bot (`managed-bots/routes-tracker.ts`),
 * and so do later replies and a stop in the same session. It starts no agent and changes no run.
 *
 * Processes start only through `launchPanCommandDetached` (D-1). `handle` awaits the spawn, never
 * the command's completion (D-3): a follower posts the outcome later. `handle` returns `retry` only
 * while every side effect so far is an idempotent upsert of the same session record (D-4).
 *
 * Logs carry one line per command, `[linear-agent] <deliveryId> <outcome>`: never an identifier,
 * a title, a name, reply text, a token or Linear's error text (D-17).
 */
import type { DelegationCommand, DelegationEffect, IntegrationInstallView, MessageTarget } from '@overdeck/contracts';

import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import { IssueHomeRefusedError, missingHomeForOutside, setIssueHome, type MissingIssueHome } from '../../../lib/issue-home.js';
import { parseIssueId } from '../../../lib/issue-id.js';
import { listProjectsAsync, resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { isIssueOurs } from '../../../lib/projects/responsible.js';
import { foreignWordsOn } from '../../../lib/overdeck/foreign-message-records.js';
import { HELD_COMMENT_LINE, trackerCommentRef } from '../../../lib/tracker/foreign-comments.js';
import { resolveTrackerType } from '../../../lib/tracker-utils.js';
import { type ApprovedMessage, NO_MODEL, type Passed, type RunResult, type WrittenMessage } from './approval-gate.js';
import {
  answerQuestionAsOperator,
  InflightStarts,
  launchIssueCommand,
  messageIssueAgent,
  pendingQuestionsOf,
  runningAgentOf,
  workAgentAction,
  type LaunchedCommand,
  type WorkAgentAction,
} from './delegation-agents.js';
import { defaultCreateConversation, defaultMessageConversation, defaultStopConversation, type DoorAnswer } from './delegation-conversations.js';
import type {
  IntegrationHandler,
  IntegrationHandlerContext,
  IntegrationHandlerOutcome,
  IntegrationInstallOptions,
} from './integration-handlers.js';
import type { IntegrationTokens } from './integration-tokens.js';
import { getSharedIssueService } from './issue-service-singleton.js';
import { createLinearAgentApi, isTransient, type LinearAgentApi, passing } from './linear-agent-api.js';
import {
  LINEAR_RETRY_AFTER_SECONDS,
  LinearCommandRun,
  NO_ISSUE_ERROR,
  trackerMismatchError,
  UNPARSEABLE_ERROR,
  type ResolvedLinearProject,
} from './linear-command-run.js';
import {
  bindIssuePrefix,
  eligibleProjects,
  matchProjectAnswer,
  projectOptions,
  rankProjects,
  repositoryCandidates,
  type BindResult,
  type ProjectEntry,
} from './linear-project-choice.js';
import {
  CONVERSATION_STOPPED_RESPONSE,
  replyLinear,
  scheduleDelegatedMention,
  type LinearReplyDeps,
} from './factory-linearReply.js';
import { changedSinceCard, currentManagedBotTracker, type LinearBotRequest, type ManagedBotRouteMatch, type ManagedBotRouteRefusal, type ManagedBotTrackerPort, targetOfManagedBot } from './managed-bots/routes-port.js';
import { LinearMirrorLedger } from './linear-mirror-ledger.js';
import type { LinearSessionRecord, LinearSessionStore } from './linear-sessions.js';

/** D-19: these moved to the leaf module; re-exported so existing imports keep working. */
export { isTransient, LINEAR_RETRY_AFTER_SECONDS, LinearCommandRun, NO_ISSUE_ERROR, trackerMismatchError, UNPARSEABLE_ERROR };
export type { ResolvedLinearProject };
/** PAN-6507 D-19: these moved to the provider-neutral module; re-exported under their Linear names. */
export { InflightStarts as LinearInflightStarts };
export type { LaunchedCommand, WorkAgentAction };

type Run = LinearCommandRun<LinearStartDeps>;

export const startingThought = (id: string, projectName: string): string => `Starting ${id} in ${projectName}.`;
export const resumingThought = (id: string, projectName: string): string => `Resuming ${id} in ${projectName}.`;
export const alreadyRunningThought = (id: string, projectName: string): string => `${id} is already running in ${projectName}.`;
export const agentBlockedError = (id: string): string =>
  `Overdeck did not start ${id}: its agent cannot be started or resumed from Linear. Open the Overdeck dashboard on this machine.`;
export const projectQuestion = (teamKey: string, id: string): string =>
  `Team ${teamKey} has no Overdeck project yet. Pick the project to run ${id} in. Overdeck remembers this choice for team ${teamKey}. You can also reply with a project key.`;
export const homeQuestion = (teamKey: string, id: string): string =>
  `Several Overdeck projects share team ${teamKey}, and ${id} has no home project yet. Pick the project to run ${id} in. You can also reply with a project key.`;
export const homeRefusedBody = (id: string, key: string): string =>
  `${key} cannot become the home project of ${id} now: another project has work on it, or Overdeck could not check that. Pick another project, or choose the home in the Overdeck dashboard on this machine.`;
export const noEligibleProjectError = (id: string): string =>
  `No Overdeck project on this machine can take Linear issues, so ${id} did not start. Register a project that tracks issues in Linear, then delegate the issue again.`;
export const startFailedError = (id: string): string =>
  `Overdeck could not start ${id}. Open the Overdeck dashboard on this machine for details, then delegate the issue again.`;
export const stoppedResponse = (id: string): string => `Stopped ${id}. The workspace and branch are kept.`;
export const NOTHING_TO_STOP_RESPONSE = 'Nothing is running for this session, so nothing was stopped.';
export const CANCELLED_RESPONSE = 'Cancelled. Nothing was started.';
export const stopFailedError = (id: string): string => `Overdeck could not stop ${id}. Stop it from the Overdeck dashboard.`;
export const closedResponse = (id: string): string => `Nothing started: ${id} is closed.`;
/** What the owner reads for a delegation without a comment. */
export const delegatedText = (id: string): string => `Delegated ${id} to Overdeck.`;
export const NOT_RECOGNIZED_BODY = 'That reply did not name a project Overdeck can use. Pick one of the options, or reply with a project key.';

export interface LinearStartDeps extends LinearReplyDeps {
  readonly sessions: Pick<LinearSessionStore, 'get' | 'upsert' | 'startInRun' | 'runOf' | 'stopRun' | 'setPendingTurn'>;
  /** PAN-6149 D-12: stops a mention conversation (`handleConversationStop`). */
  stopConversation(name: string): Promise<DoorAnswer>;
  /** D-19; the default maps `getWorkAgentLifecycleState`. */
  workAgentAction(issueId: string): Promise<WorkAgentAction>;
  api(tokens: IntegrationTokens): LinearAgentApi;
  delegationEnabled(): Promise<boolean>;
  listProjects(): Promise<readonly ProjectEntry[]>;
  resolveProject(identifier: string): ResolvedLinearProject | null;
  trackerOf(identifier: string): string;
  bindPrefix(projectKey: string, prefix: string): Promise<BindResult>;
  /** PAN-7807: makes the project the home of the ticket; throws `IssueHomeRefusedError`. */
  setHome(issueId: string, projectKey: string): Promise<void>;
  launch(args: readonly string[], input: { readonly issueId: string; readonly cwd: string }): Promise<LaunchedCommand>;
  /** PAN-8194: the named bots. Null: this server has none. */
  bots?(): Pick<ManagedBotTrackerPort, 'linearBot' | 'askLinear' | 'stopLinear'> | null;
  /** PAN-7881: an approval starts nothing for an issue that was closed meanwhile. */
  isClosed(issueId: string): boolean;
  now(): number;
  log?(line: string): void;
  /** Receives each completion follower, so a caller (or a test) can wait for it. */
  follow?(work: Promise<void>): void;
  /** The starts and resumes this handler launched that have not exited yet (a stop waits for them). */
  readonly inflight?: InflightStarts;
}

function sessionIdOf(command: DelegationCommand): string | null {
  if (command.sessionId) return command.sessionId;
  return command.replyTo.kind === 'linear-agent-session' ? command.replyTo.sessionId : null;
}

/** Nothing works in a session with one of these states, so a bot that was asked there goes on with it. */
const ENDED: readonly LinearSessionRecord['state'][] = ['stopped', 'refused', 'failed'];

/** What a command is to the named bots, or null when it is about no issue. `labels` are those of a delegated issue. */
function botRequestOf(command: DelegationCommand, sessionId: string, record: LinearSessionRecord | null, labels: readonly string[], writer: string | null): LinearBotRequest | null {
  const parsed = parseIssueId(command.subject?.ref ?? record?.issueId ?? '');
  if (parsed === null || parsed.format !== 'standard') return null;
  return {
    installationId: command.installationId, person: { id: command.actorId, name: writer }, issueId: parsed.raw.toUpperCase(), teamKey: parsed.prefix, sessionId,
    text: command.action === 'stop' ? 'stop' : command.action === 'start' || command.action === 'steer' ? command.text?.trim() ?? '' : '', labels, hasWork: record !== null && !ENDED.includes(record.state),
  };
}

/** Gives a command to the named bot it is for. Null: it is for none. */
async function passToBot(run: Run, record: LinearSessionRecord | null, labels: readonly string[] = [], context: string | null = null): Promise<IntegrationHandlerOutcome | null> {
  const { command, approved, passed } = run;
  const bots = run.deps.bots?.() ?? null;
  const request = bots && botRequestOf(command, run.sessionId, record, labels, approved?.writer.name ?? null);
  const match = request && await bots.linearBot(request);
  const changed = approved === undefined ? null : changedSinceCard(approved.target, match?.kind === 'bot' ? match : null);
  if (changed !== null) {
    run.held = match?.kind === 'refused' ? match.text : changed;
    return run.failed('other_bot');
  }
  if (!bots || !request || !match) return null;
  if (match.kind === 'refused') {
    await run.postBestEffort({ type: 'response', body: match.text });
    return run.done(`bot_${match.code.replace('-', '_')}`);
  }
  if (match.isStop) {
    await run.postBestEffort({ type: 'response', body: await bots.stopLinear(match) });
    return run.done('bot_stop');
  }
  run.needsModel();
  const said = await bots.askLinear(match, { ...request, eventId: command.event.id, entryId: passed.entryId ?? null, context, url: command.subject?.url ?? null });
  run.handedOn = true;
  await run.postBestEffort(said.ephemeral ? passing(said.body) : { type: 'thought', body: said.body });
  return run.done('bot_asked');
}

/** The target contract the campaign map named: one command in, one handler outcome out. */
export async function delegateLinear(
  effect: Extract<DelegationEffect, { kind: 'run' }>,
  context: IntegrationHandlerContext,
  deps: LinearStartDeps,
  passed: Passed,
): Promise<IntegrationHandlerOutcome> {
  const command = effect.command;
  const sessionId = sessionIdOf(command);
  if (context.tokens === null || sessionId === null) {
    const reason = context.tokens === null ? 'no_token_client' : 'no_session';
    (deps.log ?? console.info)(`[linear-agent] ${command.event.deliveryId} ${reason}`);
    return { kind: 'failed', reason };
  }
  return carryOut(new LinearCommandRun<LinearStartDeps>(command, sessionId, deps.api(context.tokens), deps, passed));
}

async function carryOut(run: Run): Promise<IntegrationHandlerOutcome> {
  const { command } = run;
  // PAN-7850: the dashboard that is responsible for the issue answers it.
  if (command.subject !== null && !isIssueOurs(command.subject.ref)) return run.done('elsewhere');
  switch (command.action) {
    case 'start':
      return handleStart(run);
    case 'steer':
      return handleSteer(run, command.text);
    case 'stop':
      return handleStop(run);
    default:
      return run.failed('unsupported_action');
  }
}

/** What the message of somebody else would do, for the owner's card. Follows `handleStart` and `handleReply` and changes nothing. */
async function writtenInLinear(command: DelegationCommand, context: IntegrationHandlerContext, deps: LinearStartDeps): Promise<WrittenMessage> {
  const sessionId = sessionIdOf(command);
  if (context.tokens === null || sessionId === null || (command.action !== 'start' && command.action !== 'steer')) return NO_MODEL;
  if (command.subject !== null && !isIssueOurs(command.subject.ref)) return NO_MODEL;
  const record = await deps.sessions.get(sessionId);
  const parsed = parseIssueId(command.subject?.ref ?? record?.issueId ?? '');
  if (parsed === null || parsed.format !== 'standard') return NO_MODEL;
  const id = parsed.raw.toUpperCase();
  const text = command.text?.trim() ?? '';
  const waits = (target: Partial<MessageTarget> | null, shown = text, quoted: string | null = null): WrittenMessage =>
    target === null || shown === ''
      ? NO_MODEL
      : {
          target: { issueId: null, conversation: null, projectKey: null, projects: [], ...target },
          place: { key: parsed.prefix, label: `Team ${parsed.prefix}, ${id}` },
          threadKey: `${command.installationId}|${sessionId}`,
          text: shown,
          context: async () => ({ quoted }),
        };
  /** The named bot that it is for; null when it is for none, and a refusal is a fixed text. */
  const botTarget = async (labels: readonly string[] = []): Promise<{ readonly found: ManagedBotRouteMatch | ManagedBotRouteRefusal; readonly target: Partial<MessageTarget> | null } | null> => {
    const request = botRequestOf(command, sessionId, record, labels, null);
    const found = request && await deps.bots?.()?.linearBot(request) || null;
    return found && { found, target: found.kind === 'refused' || found.isStop ? null : targetOfManagedBot(found) };
  };
  const project = deps.resolveProject(id);
  const projectKey = project?.projectKey ?? null;
  const noHome = deps.missingHome(id);
  const choice = async (): Promise<Partial<MessageTarget> | null> => {
    const eligible = choosable(await deps.listProjects(), noHome);
    return eligible.length === 0 ? null : { issueId: id, projects: eligible.map(({ key, config }) => ({ key, name: config.name || key })) };
  };
  /** The running agent, else what a mention starts; null when only a fixed text answers it. */
  const mention = async (): Promise<Partial<MessageTarget> | null> => {
    if ((await deps.runningAgentOf(id)) !== null) return { issueId: id, projectKey };
    return noHome !== null || project === null || deps.trackerOf(id) !== 'linear' ? null : { projectKey };
  };

  if (command.action === 'start') {
    let delegation: Awaited<ReturnType<LinearAgentApi['issueDelegation']>>;
    try {
      delegation = await deps.api(context.tokens).issueDelegation(command.installationId, id);
    } catch (error) {
      if (isTransient(error)) throw error;
      return NO_MODEL;
    }
    const bot = await botTarget(delegation?.delegatedToApp ? delegation.labels : []);
    if (bot !== null) return waits(bot.target, text === '' ? delegatedText(id) : text, command.context ?? null);
    if (delegation === null || !delegation.delegatedToApp) return waits(await mention(), text, command.context ?? null);
    const shown = text === '' ? delegatedText(id) : text;
    if (noHome !== null || project === null) return waits(await choice(), shown);
    return waits(deps.trackerOf(id) === 'linear' ? { issueId: id, projectKey } : null, shown);
  }
  const bot = await botTarget();
  if (bot !== null) return waits(bot.target);
  if (record === null) return waits(await mention());
  if (record.installationId !== command.installationId || record.issueId !== id) return NO_MODEL;
  if (record.state === 'awaiting-project') {
    const eligible = choosable(await deps.listProjects(), noHome);
    const match = matchProjectAnswer(text, eligible);
    return waits(match === null ? await choice() : { issueId: id, projectKey: match.key });
  }
  if (record.state === 'conversation' && record.conversationName !== undefined) return waits({ conversation: record.conversationName, projectKey: record.projectKey });
  const issueRun = record.state === 'started' && record.runId !== null ? await deps.sessions.runOf(id) : null;
  const inRun = issueRun !== null && issueRun.state === 'active' && issueRun.runId === record.runId;
  if (inRun || record.state === 'mention') return waits((await deps.runningAgentOf(id)) === null ? null : { issueId: id, projectKey });
  return waits(await mention());
}

/** Hands an approved message on. What the handler answers instead of working is held back for the gate (`postBestEffort`). */
async function approveInLinear(command: DelegationCommand, as: ApprovedMessage, passed: Passed, context: IntegrationHandlerContext, deps: LinearStartDeps): Promise<RunResult> {
  const sessionId = sessionIdOf(command);
  if (context.tokens === null || sessionId === null) return { ok: false, reason: 'Linear is not connected to this Overdeck now.' };
  let approved = command;
  if (command.action === 'start') {
    const { text: _text, context: _context, ...rest } = command;
    const isDelegation = command.subject !== null && as.text === delegatedText(command.subject.ref.toUpperCase());
    approved = { ...rest, ...(isDelegation ? {} : { text: as.text }), ...(as.context.quoted === null ? {} : { context: as.context.quoted }) };
  } else if (command.action === 'steer') {
    approved = { ...command, text: as.text };
  }
  const run = new LinearCommandRun<LinearStartDeps>(approved, sessionId, deps.api(context.tokens), deps, passed, as);
  const outcome = await carryOut(run);
  if (run.handedOn) return { ok: true };
  if (outcome.kind === 'retry') return { ok: false, reason: 'Linear or Overdeck\'s own files did not answer. Try again.' };
  if (outcome.kind === 'done' && run.held !== null) return { ok: true, nothingStarted: run.held };
  return { ok: false, reason: run.held ?? 'Linear refused the request, or another Overdeck answers for this issue now.' };
}

/** The message as Linear has it now. A delegation without a comment is gone when the issue is no longer delegated. */
async function currentInLinear(command: DelegationCommand, context: IntegrationHandlerContext, deps: LinearStartDeps): Promise<'same' | 'gone' | 'unknown' | { readonly text: string }> {
  const sessionId = sessionIdOf(command);
  if (context.tokens === null || sessionId === null) return 'unknown';
  const api = deps.api(context.tokens);
  const { installationId, subject, event } = command;
  if (command.action === 'start' && !command.text?.trim()) {
    if (subject === null) return 'unknown';
    return (await api.issueDelegation(installationId, subject.ref))?.delegatedToApp === true ? 'same' : 'gone';
  }
  const text = await api.readPrompt(installationId, command.action === 'start' ? { sessionId } : { activityId: event.id.slice('prompted:'.length) });
  return text === null ? 'gone' : { text: text.trim() };
}

/**
 * Linear's context is one text with every comment of the issue in it, so one comment cannot be taken out of it
 * (PAN-7937). It is left out when the gate took a comment of the issue, or the owner changed the words of this one.
 */
function contextToShow(run: Run, id: string, context: string | null): string | null {
  if (context === null) return null;
  const words = foreignWordsOn(id, run.passed.entryId ?? null);
  if (words === 'none') return context;
  return words === 'held' ? HELD_COMMENT_LINE : null;
}

async function handleStart(run: Run): Promise<IntegrationHandlerOutcome> {
  const subject = run.command.subject;
  if (subject === null) {
    await run.postBestEffort({ type: 'error', body: NO_ISSUE_ERROR });
    return run.failed('no_issue');
  }
  const parsed = parseIssueId(subject.ref);
  if (parsed === null || parsed.format !== 'standard') {
    await run.postBestEffort({ type: 'error', body: UNPARSEABLE_ERROR });
    return run.failed('unparseable_identifier');
  }
  const id = parsed.raw.toUpperCase();
  const teamKey = parsed.prefix;

  let delegation: Awaited<ReturnType<LinearAgentApi['issueDelegation']>>;
  try {
    delegation = await run.api.issueDelegation(run.command.installationId, id);
  } catch (error) {
    return isTransient(error) ? run.retry() : run.failed('linear_refused');
  }
  const context = run.command.action === 'start' ? contextToShow(run, id, run.command.context ?? null) : null;
  const byBot = await passToBot(run, await run.deps.sessions.get(run.sessionId), delegation?.delegatedToApp ? delegation.labels : [], context);
  if (byBot !== null) return byBot;
  if (delegation === null || !delegation.delegatedToApp) {
    // PAN-6149 D-2: a mention, not a delegation.
    const text = run.command.action === 'start' ? (run.command.text ?? '') : '';
    return replyLinear({ kind: 'mention', id, teamKey, text, context }, run);
  }

  const noHome = run.deps.missingHome(id);
  if (noHome === null) {
    const project = run.deps.resolveProject(id);
    if (project !== null) return startMapped(run, id, teamKey, project, 'started');
  }

  const eligible = choosable(await run.deps.listProjects(), noHome);
  if (eligible.length === 0) {
    await run.record({ issueId: id, teamKey, projectKey: null, state: 'refused' });
    await run.postBestEffort({ type: 'error', body: noEligibleProjectError(id) });
    return run.failed('no_eligible_project');
  }
  run.needsModel();
  if (run.approved !== undefined) return takeProject(run, id, teamKey, run.approved.projectKey, eligible);
  const candidates = repositoryCandidates(eligible);
  let suggestions: Awaited<ReturnType<LinearAgentApi['suggestRepositories']>> = [];
  if (candidates.length > 0) {
    try {
      suggestions = await run.api.suggestRepositories(run.command.installationId, {
        issueUuid: delegation.issueUuid,
        sessionId: run.sessionId,
        candidates,
      });
    } catch {
      run.log('suggestions_unavailable');
    }
  }
  await run.record({ issueId: id, teamKey, projectKey: null, state: 'awaiting-project' });
  const posted = await run.post({ type: 'elicitation', body: noHome === null ? projectQuestion(teamKey, id) : homeQuestion(teamKey, id), options: projectOptions(rankProjects(eligible, suggestions)) });
  if (posted === 'transient') return run.retry();
  if (posted === 'permanent') return run.failed('linear_refused');
  return run.done('awaiting_project');
}

/** The projects a person may pick: those that share the ticket's prefix, else those that can take Linear issues. */
function choosable(projects: readonly ProjectEntry[], noHome: MissingIssueHome | null): ProjectEntry[] {
  return noHome === null ? eligibleProjects(projects) : projects.filter(({ key }) => noHome.sharers.some((sharer) => sharer.key === key));
}

/** WI-7: the answer to the project question; any other reply goes to the reply module (PAN-6149). */
async function handleSteer(run: Run, text: string): Promise<IntegrationHandlerOutcome> {
  const record = await run.deps.sessions.get(run.sessionId);
  const byBot = await passToBot(run, record);
  if (byBot !== null) return byBot;
  if (record === null || record.state !== 'awaiting-project') return replyLinear({ kind: 'reply', text, record }, run);
  const noHome = run.deps.missingHome(record.issueId);
  const eligible = choosable(await run.deps.listProjects(), noHome);
  run.needsModel();
  const picked = run.approved?.projectKey ?? matchProjectAnswer(text, eligible)?.key ?? null;
  return takeProject(run, record.issueId, record.teamKey, picked, eligible);
}

/** Runs the issue in the picked project from now on, and starts it there. */
async function takeProject(run: Run, issueId: string, teamKey: string, picked: string | null, eligible: readonly ProjectEntry[]): Promise<IntegrationHandlerOutcome> {
  if (picked === null || !eligible.some(({ key }) => key === picked)) return askAgain(run, eligible);
  if (run.deps.missingHome(issueId) !== null) return chooseHome(run, issueId, teamKey, picked, eligible);
  let bound: BindResult;
  try {
    bound = await run.deps.bindPrefix(picked, teamKey);
  } catch {
    // The locked writer changes projects.yaml in one rename, so nothing happened yet.
    return run.retry();
  }
  // `claimed`: some project took the prefix meanwhile; the issue starts wherever it now resolves.
  if (!bound.ok && bound.reason !== 'claimed') return askAgain(run, eligible);
  const project = run.deps.resolveProject(issueId);
  if (project === null) return askAgain(run, eligible);
  return startMapped(run, issueId, teamKey, project, 'choice_started');
}

/** PAN-7807: makes the picked project the ticket's home and starts it there. */
async function chooseHome(run: Run, issueId: string, teamKey: string, key: string, eligible: readonly ProjectEntry[]): Promise<IntegrationHandlerOutcome> {
  try {
    await run.deps.setHome(issueId, key);
  } catch (error) {
    if (!(error instanceof IssueHomeRefusedError)) return run.retry();
    // The error names paths of this machine, so it stays here.
    return askAgain(run, eligible, homeRefusedBody(issueId, key));
  }
  const project = run.deps.resolveProject(issueId);
  if (project === null) return askAgain(run, eligible);
  return startMapped(run, issueId, teamKey, project, 'choice_started');
}

/** WI-8: stop the session's run, if it is the issue's active run (D-8). */
async function handleStop(run: Run): Promise<IntegrationHandlerOutcome> {
  const record = await run.deps.sessions.get(run.sessionId);
  const byBot = await passToBot(run, record);
  if (byBot !== null) return byBot;
  if (record?.state === 'conversation' && record.conversationName !== undefined) return stopConversation(run, record.issueId, record.teamKey, record.projectKey, record.conversationName);
  if (record?.state === 'awaiting-project') {
    await run.record({ issueId: record.issueId, teamKey: record.teamKey, projectKey: record.projectKey, state: 'stopped' });
    await run.postBestEffort({ type: 'response', body: CANCELLED_RESPONSE });
    return run.done('stop_cancelled');
  }
  const issueRun = record === null ? null : await run.deps.sessions.runOf(record.issueId);
  if (record === null || record.state !== 'started' || record.runId === null || issueRun?.state !== 'active' || issueRun.runId !== record.runId) {
    await run.postBestEffort({ type: 'response', body: NOTHING_TO_STOP_RESPONSE });
    return run.done('stop_nothing');
  }
  const id = record.issueId;
  // Captured now: the follower stops this run, never one opened while the kill ran.
  const runId = record.runId;
  const cwd = run.deps.resolveProject(id)?.projectPath ?? process.cwd();
  const startExited = run.deps.inflight?.claimForStop(id) ?? null;
  if (startExited !== null) {
    // D-3 (amended): `handle` still never waits. The follower waits for the in-flight start to
    // exit, then kills, so the agent it brings up is the one the kill stops.
    follow(
      run,
      startExited.then(async () => {
        let launched: LaunchedCommand;
        try {
          launched = await run.deps.launch(['kill', id], { issueId: id, cwd });
        } catch {
          await run.postBestEffort({ type: 'error', body: stopFailedError(id) });
          run.log('launch_failed');
          return;
        }
        await followKill(run, id, runId, launched);
      }),
    );
    return run.done('stop_waiting');
  }
  let launched: LaunchedCommand;
  try {
    launched = await run.deps.launch(['kill', id], { issueId: id, cwd });
  } catch {
    await run.postBestEffort({ type: 'error', body: stopFailedError(id) });
    return run.failed('launch_failed');
  }
  follow(run, followKill(run, id, runId, launched));
  return run.done('stop_launched');
}

/** D-3: a kill that exits 0 stops the run and confirms; a non-zero exit leaves the run active. */
function followKill(run: Run, id: string, runId: string, launched: LaunchedCommand): Promise<void> {
  return launched.completion.then(
    async () => {
      await run.deps.sessions.stopRun(id, runId, run.deps.now());
      await run.postBestEffort({ type: 'response', body: stoppedResponse(id) });
    },
    async () => {
      await run.postBestEffort({ type: 'error', body: stopFailedError(id) });
      run.log('launch_failed');
    },
  );
}

/** PAN-6149 D-12: Stop in a mention conversation's session stops that conversation. */
async function stopConversation(run: Run, id: string, teamKey: string, projectKey: string | null, name: string): Promise<IntegrationHandlerOutcome> {
  let answer: DoorAnswer;
  try {
    answer = await run.deps.stopConversation(name);
  } catch {
    answer = { status: 500, body: {} };
  }
  if (answer.status >= 300 && answer.status !== 404) {
    await run.postBestEffort({ type: 'error', body: stopFailedError(id) });
    return run.failed('conversation_stop_failed');
  }
  // record() rebuilds the record from its fields, so the stopped session keeps no pending turn.
  await run.record({ issueId: id, teamKey, projectKey, state: 'stopped' });
  await run.postBestEffort({ type: 'response', body: CONVERSATION_STOPPED_RESPONSE });
  return run.done('conversation_stopped');
}

/** Re-posts the project question with the not-recognized body; options in key order (no new suggestion query). */
async function askAgain(run: Run, eligible: readonly ProjectEntry[], body = NOT_RECOGNIZED_BODY): Promise<IntegrationHandlerOutcome> {
  if (run.approved !== undefined) {
    // The owner picks it on the card, and nobody is asked in Linear.
    await run.postBestEffort({ type: 'error', body });
    return run.failed('choice_unrecognized');
  }
  const posted = await run.post({ type: 'elicitation', body, options: projectOptions(rankProjects(eligible, [])) });
  if (posted === 'transient') return run.retry();
  if (posted === 'permanent') return run.failed('linear_refused');
  return run.done('choice_unrecognized');
}

/** WI-6 steps 6-7: the tracker check, then start, resume or attach (D-11, D-19, D-8). */
async function startMapped(
  run: Run,
  id: string,
  teamKey: string,
  project: ResolvedLinearProject,
  startedOutcome: string,
): Promise<IntegrationHandlerOutcome> {
  const tracker = run.deps.trackerOf(id);
  if (tracker !== 'linear') {
    await run.record({ issueId: id, teamKey, projectKey: project.projectKey, state: 'refused' });
    await run.postBestEffort({ type: 'error', body: trackerMismatchError(teamKey, project.projectName, tracker, id) });
    return run.failed('tracker_mismatch');
  }
  run.needsModel();
  if (run.approved !== undefined && run.deps.isClosed(id)) {
    await run.postBestEffort({ type: 'response', body: closedResponse(id) });
    return run.done('issue_closed');
  }
  const action = await run.deps.workAgentAction(id);
  if (action === 'blocked') {
    await run.record({ issueId: id, teamKey, projectKey: project.projectKey, state: 'refused' });
    await run.postBestEffort({ type: 'error', body: agentBlockedError(id) });
    return run.failed('agent_blocked');
  }
  const now = run.deps.now();
  const existing = await run.deps.sessions.get(run.sessionId);
  await run.deps.sessions.startInRun(
    {
      sessionId: run.sessionId,
      installationId: run.command.installationId,
      issueId: id,
      teamKey,
      projectKey: project.projectKey,
      createdAt: existing?.createdAt ?? now,
    },
    now,
    run.passed.by === 'owner',
  );
  if (action === 'running') {
    run.handedOn = true;
    await run.postBestEffort(passing(alreadyRunningThought(id, project.projectName)));
    // PAN-6149 D-18: a comment that mentions Overdeck reaches the agent that already runs.
    const text = run.command.action === 'start' ? run.command.text : undefined;
    if (text !== undefined) {
      const agentId = await run.deps.runningAgentOf(id).catch(() => null);
      if (agentId !== null) scheduleDelegatedMention(run, id, agentId, text);
    }
    return run.done('attached');
  }
  const resume = action === 'resume';
  await run.postBestEffort(passing(resume ? resumingThought(id, project.projectName) : startingThought(id, project.projectName)));
  let launched: LaunchedCommand;
  try {
    launched = await run.deps.launch(resume ? ['resume', id] : ['start', id, '--plan', 'auto'], { issueId: id, cwd: project.projectPath });
  } catch {
    await run.record({ issueId: id, teamKey, projectKey: project.projectKey, state: 'failed' });
    await run.postBestEffort({ type: 'error', body: startFailedError(id) });
    return run.failed('launch_failed');
  }
  run.handedOn = true;
  const inflight = run.deps.inflight?.track(id, launched.completion);
  follow(
    run,
    launched.completion.then(
      async () => {
        // PAN-7881: the agent gets the comment that the owner read, or changed, on the card.
        const text = run.approved !== undefined && run.command.action === 'start' ? run.command.text : undefined;
        const agentId = text === undefined ? null : await run.deps.runningAgentOf(id).catch(() => null);
        if (text !== undefined && agentId !== null) scheduleDelegatedMention(run, id, agentId, text);
      },
      async () => {
        // A stop from Linear that waits for this start sends the session's one final result (FR-2).
        if (inflight?.stopping) return;
        // A stop can also end the start command; it already sent the result, so a failed start
        // reports only while this run is still active.
        const current = await run.deps.sessions.get(run.sessionId);
        const issueRun = await run.deps.sessions.runOf(id);
        if (current?.state !== 'started' || current.runId === null || issueRun?.state !== 'active' || issueRun.runId !== current.runId) return;
        await run.record({ issueId: id, teamKey, projectKey: project.projectKey, state: 'failed' });
        await run.postBestEffort({ type: 'error', body: startFailedError(id) });
        run.log('launch_failed');
      },
    ),
  );
  return run.done(resume ? 'resumed' : startedOutcome);
}

/** D-3: a follower never throws into the intake; its failure is logged by kind only. */
function follow(run: Run, work: Promise<void>): void {
  const guarded = work.catch(() => run.log('follower_failed'));
  run.deps.follow?.(guarded);
}

async function defaultConversationLastMessageId(name: string): Promise<string | null> {
  return (await import('./linear-conversation-activity.js')).conversationLastMessageId(name);
}

function defaultDeps(sessions: LinearStartDeps['sessions'], ledger: LinearMirrorLedger): LinearStartDeps {
  return {
    sessions,
    runningAgentOf,
    pendingQuestions: pendingQuestionsOf,
    mirroredKeys: async (sessionId) => (await ledger.get(sessionId))?.keys ?? [],
    answerQuestion: answerQuestionAsOperator,
    messageAgent: messageIssueAgent,
    createConversation: defaultCreateConversation,
    messageConversation: defaultMessageConversation,
    stopConversation: defaultStopConversation,
    conversationLastMessageId: defaultConversationLastMessageId,
    workAgentAction,
    api: (tokens) => createLinearAgentApi({ tokens }),
    delegationEnabled: async () => (await loadConfigNoMigration()).config.integrations.linear.delegation,
    listProjects: listProjectsAsync,
    resolveProject: (identifier) => {
      const resolved = resolveProjectFromIssueSync(identifier);
      return resolved === null ? null : { projectKey: resolved.projectKey, projectName: resolved.projectName, projectPath: resolved.projectPath };
    },
    trackerOf: resolveTrackerType,
    missingHome: missingHomeForOutside,
    bindPrefix: bindIssuePrefix,
    setHome: setIssueHome,
    launch: launchIssueCommand,
    bots: currentManagedBotTracker,
    isClosed: (issueId) => getSharedIssueService().getDerivedState(issueId)?.state === 'closed',
    now: () => Date.now(),
  };
}

export type LinearHandler = IntegrationHandler & {
  /** Resolves once every completion follower started so far has settled. */
  idle(): Promise<void>;
};

export function createLinearHandler(
  overrides: Partial<LinearStartDeps> & Pick<LinearStartDeps, 'sessions'> & { readonly ledger?: LinearMirrorLedger },
): LinearHandler {
  const pending = new Set<Promise<void>>();
  // D-14: the mirror's own ledger, so a reply sees the question keys the mirror wrote.
  const { ledger = new LinearMirrorLedger(), ...rest } = overrides;
  const deps: LinearStartDeps = {
    ...defaultDeps(overrides.sessions, ledger),
    inflight: new InflightStarts(),
    ...rest,
    follow: (work) => {
      pending.add(work);
      void work.finally(() => pending.delete(work));
      overrides.follow?.(work);
    },
  };
  return {
    provider: 'linear',
    async install(_view: IntegrationInstallView): Promise<IntegrationInstallOptions> {
      if (!(await deps.delegationEnabled())) return { capabilities: {}, project: null };
      return { capabilities: { start: true, stop: true, steer: true }, project: null };
    },
    handle: (effect, context, passed) => delegateLinear(effect, context, deps, passed),
    door: {
      written: (command, context) => writtenInLinear(command, context, deps),
      async tell(command, body, { tokens }) {
        const sessionId = sessionIdOf(command);
        if (tokens !== null && sessionId !== null) await deps.api(tokens).postActivity(command.installationId, sessionId, { type: 'thought', body });
      },
      comments: ({ subject, commentIds = [] }) => commentIds.map((id) => trackerCommentRef('linear', subject?.ref ?? '', id)),
      current: (command, context) => currentInLinear(command, context, deps),
      approved: (command, as, passed, context) => approveInLinear(command, as, passed, context, deps),
      async postAnswer(command, body, { tokens }) {
        const sessionId = sessionIdOf(command);
        if (tokens === null || sessionId === null) throw new Error('Linear is not connected to this Overdeck now.');
        await deps.api(tokens).postActivity(command.installationId, sessionId, { type: 'response', body });
      },
    },
    async idle() {
      while (pending.size > 0) await Promise.all([...pending]);
    },
  };
}
