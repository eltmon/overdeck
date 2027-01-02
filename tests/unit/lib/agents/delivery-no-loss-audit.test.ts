/**
 * Delivery no-loss audit (PAN-3846, W7).
 *
 * Deletion gate for the four delivery-recovery patrols (W6): this fixture
 * enumerates every message-delivery call site and every delivery-recovery
 * affordance the pre-Phase-1 surface provided, and proves each has a home in
 * the confirmed-turn surface. It must pass BEFORE the patrol deletions land.
 *
 * 1. Call-site inventory: every `messageAgent(` / `deliverAgentMessage(` /
 *    `resumeAgent(` line under src/lib/cloister, src/cli, src/dashboard/server
 *    (tests excluded), snapshotted below. The test re-scans the tree at run
 *    time (fs, no shell) and fails on any call site not in the snapshot, so
 *    the list stays current — a new delivery path cannot slip in unaudited.
 *    `DOORS` beside it is the list of every place that hands text to a
 *    conversation or starts an agent, with who can reach it (PAN-7892).
 *    `COMMENT_READERS` is the list of every line that reads or writes comments
 *    of a tracker, with what becomes of their text (PAN-7937).
 * 2. Scenario fixtures: the confirmed-turn outcomes every caller relies on.
 * 3. Parked-issue fixture: a confirmed delivery clears the
 *    feedback_delivery_needs_you escalation the retired patrol used to clear.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

const SRC_ROOT = resolve(__dirname, '../../../../src');
const SCAN_ROOTS = ['lib/cloister', 'cli', 'dashboard/server'];
const CALL_SITE_RE = /messageAgent\(|deliverAgentMessage\(|resumeAgent\(/;

/** Snapshot produced with:
 * grep -rn "messageAgent(\|deliverAgentMessage(\|resumeAgent(" src/lib/cloister src/cli src/dashboard/server --include=*.ts | grep -v __tests__
 * normalized to `path|trimmed line`. Regenerated after the PAN-3917 cut. */
const KNOWN_CALL_SITES = new Set([
  'cli/commands/recover.ts|const result = await resumeAgent(agentId, undefined, {',
  'cli/commands/resume.ts|const result = await resumeAgent(id, undefined, { allowHost: options.host === true, compact: options.compact === true });',
  'cli/commands/tell.ts|const outcome = await messageAgent(agentId, message, \'pan-tell\', {',
  'cli/commands/unpause.ts|const result = await resumeAgent(agentId);',
  'dashboard/server/pending-feedback.ts|* dies after writing feedback and before messageAgent() completes, startup',
  'dashboard/server/routes/agents/lifecycle-restart.ts|console.log(`[agents/resume] ${id} dispatching resumeAgent() with opts=${JSON.stringify(resumeOpts)}`);',
  'dashboard/server/routes/agents/lifecycle-restart.ts|const result = yield* Effect.promise(() => origin.run(() => resumeAgent(id, message, resumeOpts)));',
  'dashboard/server/routes/agents/lifecycle-stop.ts|.then(({ resumeAgent }) => resumeAgent(id))',
  // PAN-4292: a dashboard steer passes { steer: true }. PAN-7868: a leading /<skill> goes out in the
  // harness's own form; when that cannot be decided, the message goes out as typed.
  'dashboard/server/routes/agents/messaging.ts|const outcome = await messageAgent(id, await inAgentSkillForm(id, message), label, { ...(options.steer ? { steer: true } : {}), sender: options.from.sender });',
  'dashboard/server/routes/agents/messaging.ts|const outcome = yield* Effect.promise(() => messageAgent(id, pokeMsg, \'internal\', { sender: from.caller.sender }));',
  // PAN-3960: a live planner's user message goes through the backend-aware
  // delivery door (it was a raw tmux sendKeys, which cannot reach a Herdr pane).
  'dashboard/server/routes/misc/planning.ts|const delivery = await deliverAgentMessage(sessionName, message, \'planning user message\');',
  // PAN-4383: the answer route delivers a transcript AskUserQuestion answer and,
  // for a `pan ask` decision, an operator-decision answer (appended to the
  // journal only when this delivery returns ok).
  'dashboard/server/routes/agents/permissions.ts|const result = await deliverAgentMessage(id, message, \'operator-decision-answer\');',
  // PAN-5111: keeps the result so the push history notes the answer only after a confirmed delivery.
  'dashboard/server/routes/agents/permissions.ts|const delivery = await deliverAgentMessage(id, message, \'ask-user-question-answer\');',
  'dashboard/server/routes/linear-mcp-auth.ts|yield* Effect.promise(() => messageAgent(',
  'dashboard/server/routes/specialists/legacy-routes.ts|await messageAgent(workAgentId, rebaseMsg);',
  'dashboard/server/routes/workspaces.ts|await messageAgent(agentId, message);',
  'dashboard/server/routes/workspaces/merge-strike.ts|assertDelivered(agentId, await messageAgent(agentId, rebaseMsg));',
  'dashboard/server/services/agent-spawner.ts|await messageAgent(agentId, msg);',
  // PAN-7201: the operator's answer to an agent's question; a failed delivery opens the question again.
  'dashboard/server/services/agent-questions.ts|const result = await deliverAgentMessage(asker.id, message, \'agent-question-answer\', undefined, { sender: senderFromEnv({}) });',
  // PAN-8361: the answer to an agent that has ended wakes it; only `delivered` counts, else the answer goes to the issue or the Flywheel.
  'dashboard/server/services/agent-question-route.ts|const outcome = await messageAgent(id, message, \'agent-question-answer\', { sender: senderFromEnv({}), dedupKey });',
  // PAN-8361: the running Flywheel gets it too; alone, a failed delivery opens the question again.
  'dashboard/server/services/agent-question-route.ts|const result = await deliverAgentMessage(FLYWHEEL_CONVERSATION_SESSION, message, \'agent-question-answer\', undefined, { sender: senderFromEnv({}) });',
  // PAN-7797: the result of a sign-in that the agent does not wait for; a failed delivery is logged, and sign_in_wait still answers it.
  'dashboard/server/services/sign-ins.ts|await messageAgent(request.agentId, text, \'sign-in\', { dedupKey: request.id });',
  // PAN-6363: bot task report/expiry delivered to the sending agent; any outcome but delivered is held and retried.
  'dashboard/server/services/bot-tasks.ts|const outcome = await deps.messageAgent(task.senderId, message, BOT_TASK_REPORT_CALLER);',
  // PAN-5342: Resume all on the shutdown offer resumes each agent the drain
  // stopped; a refused or failed resume stays listed as failed in the offer.
  // PAN-5803: agents offered after a backend or unclean restart resume with cause system.
  'dashboard/server/services/backend-restart-recovery.ts|resumeAgent: async (agentId, message, opts) => (await import(\'../../../lib/agents/resume.js\')).resumeAgent(agentId, message, opts),',
  'dashboard/server/services/backend-restart-recovery.ts|const result = await deps.resumeAgent(agentId, undefined, { resumeCause: current.cause === \'shutdown\' ? \'operator\' : \'system\' });',
  // PAN-6352: the account-switch move resumes a stopped stranded agent with no message (FR-9).
  'dashboard/server/services/claude-account-sessions.ts|resumeAgent: async (agentId) => (await import(\'../../../lib/agents/resume.js\')).resumeAgent(agentId),',
  'dashboard/server/services/claude-account-sessions.ts|const resumed = await deps.resumeAgent(row.key);',
  // PAN-5856: the continue message after the usage-limit menu is answered; success only
  // when delivered, and only a refusal before typing is retried (never a possible duplicate).
  // PAN-7651: the same call continues an agent whose connection to Claude broke, once for each break and keyed by it.
  'dashboard/server/services/usage-limit-hold.ts|const outcome = await messageAgent(agentId, text, caller, ...(dedupKey === undefined ? [] : [{ dedupKey }]));',
  // PAN-7866: one checkpoint request per deadline; a failed delivery is stored on the reservation and tried three times.
  'lib/cloister/budget-checkpoint.ts|deliverAgentMessage(agentId, message, \'deacon-lite:requestBudgetCheckpoints\'));',
  // PAN-3965: the generic CI-failure message reads the delivery outcome; a CI
  // test-gate failure goes through the verification door (verification-escalation).
  'lib/cloister/ci-failure-feedback.ts|const outcome = await messageAgent(agentId, message, \'internal\', {});',
  // PAN-5354: deacon-lite resumes a crashed work agent once its gates pass; a
  // refused or failed resume raises one Needs-you item and is not retried.
  'lib/cloister/crashed-work-resume.ts|resumeAgent: async (agentId) => (await import(\'../agents/resume.js\')).resumeAgent(agentId, undefined, { resumeCause: \'system\' }),',
  'lib/cloister/crashed-work-resume.ts|result = await deps.resumeAgent(agent.id);',
  'lib/cloister/deacon-api-recovery.ts|await deliverAgentMessage(pane.agentId, CONTINUE_MSG, \'deacon-lite:checkApiErrorAgents\');',
  // PAN-6963: checkStuckWorkAgents moved out of deacon-lite.ts; its nudge is advisory and hourly.
  'lib/cloister/stuck-work-nudge.ts|await deliverAgentMessage(agent.id, message, \'deacon-lite:checkStuckWorkAgents\');',
  // PAN-7335: one advisory reminder to a reviewer that stopped without a verdict; it is journaled first, and a failed send is logged.
  'lib/cloister/reviewer-reminder.ts|send: (agentId, message) => deliverAgentMessage(agentId, message, \'deacon-lite:remindReviewersWithoutVerdict\'),',
  // PAN-5667: the Flywheel watchdog nudges a stalled loop with /pan-flywheel. A
  // failed delivery is logged to the activity feed and deacon.log, and the same
  // stall is nudged again 20 minutes later.
  'lib/cloister/flywheel-watchdog.ts|const delivery = await deliverAgentMessage(FLYWHEEL_CONVERSATION_SESSION, FLYWHEEL_SKILL_COMMAND, CALLER);',
  // PAN-6956: the startable-item watch tells a ticking Flywheel loop about an
  // order-book item it left unstarted for 30 minutes. A failed delivery is
  // logged to deacon.log and not retried; the next tick's miss raises a
  // needs-you row instead.
  'lib/cloister/closed-issue-stop.ts|const delivery = await deliverAgentMessage(session, message, \'closed-issue-reaper\');',
  'lib/cloister/flywheel-startable-watch.ts|const delivery = await deliverAgentMessage(FLYWHEEL_CONVERSATION_SESSION, message, CALLER);',
  // PAN-7274: the Flywheel hears about feedback that reached nobody before the
  // operator does. A failed delivery is logged and not retried: the operator's
  // needs-you row follows 10 minutes later either way.
  'lib/cloister/undelivered-feedback-patrol.ts|const delivery = await deliverAgentMessage(FLYWHEEL_CONVERSATION_SESSION, message, CALLER);',
  'lib/cloister/deacon-swarm-completion.ts|await messageAgent(',
  'lib/cloister/deacon-swarm.ts|sendStallEvent: (agentId, message) => messageAgent(agentId, message, \'deacon:swarm-stall\'),',
  // PAN-7272: tells the author of a merge that main is red; undelivered, the merge is still named in the Needs you entry.
  "dashboard/server/services/red-main.ts|return (await (await messaging).messageAgent(session, message, 'red-main')).delivered;",
  // PAN-7222: tells the live conversation in a worktree why its pull request gets no review; undelivered, it is a PR comment and a Needs you.
  "lib/cloister/follow-up-pr.ts|if ((await messageAgent(session, text, 'pr-adoption')).delivered) return conversation.name;",
  'lib/cloister/feedback-target.ts|const result = await resumeAgent(agentId);',
  'lib/cloister/preemption.ts|const result = await resumeAgent(agent.id);',
  'lib/cloister/preemption.ts|const result = await resumeAgent(agentId);',
  'lib/cloister/review-agent.ts|const resumeResult = await resumeAgent(reviewAgentId, prompt);',
  // #4134: synthesis recovery resumes a confirmed-dead review parent with the
  // synthesis prompt; a refused resume is returned as a failed recovery.
  'lib/cloister/review-synthesis-recovery.ts|const resumed = await resumeAgent(parentId, prompt);',
  'lib/cloister/review-convoy.ts|await messageAgent(params.synthesisAgentId, `REVIEWER_FAILED ${subRole} ${result.error ?? result.message}`);',
  'lib/cloister/review-convoy.ts|const resumeResult = await resumeAgent(reviewerAgent, prompt);',
  'lib/cloister/review-verdict-feedback.ts|deliveryOutcome = await messageAgent(',
  'lib/cloister/review-verdict-feedback.ts|deliveryOutcome = await messageAgent(target.agentId, message, \'review-verdict\', {',
  // PAN-7580: `deliverRepair` also carries the question about a workflow file (merge-refusal-repair.ts); there an
  // unaccepted delivery journals merge.refusal-escalated, which raises Needs-you.
  'lib/cloister/conflict-repair.ts|return await messageAgent(agentId, prompt, source, { owesRework: true, feedbackRedelivery: true, dedupKey });',
  'lib/cloister/conflict-repair.ts|return messageAgent(agentId, prompt, source, { owesRework: true, feedbackRedelivery: true });',
  // PAN-4773: CodeRabbit findings are keyed per review, with conflict repair's unkeyed fallback;
  // approved feedback owes no rework and never raises Needs-you (PAN-6464).
  'lib/cloister/coderabbit-feedback.ts|return await messageAgent(agentId, message, SOURCE, { owesRework: stage === \'rework\', feedbackRedelivery: true, dedupKey });',
  'lib/cloister/coderabbit-feedback.ts|return messageAgent(agentId, message, SOURCE, { owesRework: stage === \'rework\', feedbackRedelivery: true });',
  // PAN-4451: blocker wake is keyed per declaration, with conflict repair's unkeyed fallback;
  // an unaccepted delivery raises Needs-you and journals blocked.woken 'unreachable'.
  'lib/cloister/blocker-wake.ts|return await messageAgent(agentId, prompt, SOURCE, { owesRework: true, feedbackRedelivery: true, dedupKey });',
  'lib/cloister/blocker-wake.ts|return messageAgent(agentId, prompt, SOURCE, { owesRework: true, feedbackRedelivery: true });',
  'lib/cloister/service-reactive.ts|await (await import(\'../agents/messaging.js\')).messageAgent(',
  'lib/cloister/specialists-feedback.ts|await messageAgent(agentSession, msg, \'specialist-feedback\');',
  'lib/cloister/swarm-foreman.ts|await deps.messageAgent(agentId, options.prompt ?? `Continue managing ${issue} as its swarm foreman. Run pan swarm status ${issue} --json before acting.`, \'pan-swarm\');',
  // PAN-4030: UAT feedback is keyed per failing anchor, with review's unkeyed fallback for ACP/Channels.
  'lib/cloister/uat-failure-feedback.ts|return await messageAgent(agentId, message, \'internal\', dedupKey ? { ...baseOpts, dedupKey } : baseOpts);',
  'lib/cloister/uat-failure-feedback.ts|return messageAgent(agentId, message, \'internal\', baseOpts);',
  // PAN-3965: verification feedback delivery moved to verification-escalation, shared with the CI test gate.
  'lib/cloister/verification-escalation.ts|outcome = await messageAgent(target.agentId, message + staysLocalNote(issueId), \'internal\', { owesRework: true, feedbackRedelivery: true });',
  // PAN-3705 follow-up: verification PASS is told to the work agent (no rework owed, no needs-you).
  'lib/cloister/verification-runner.ts|const outcome = await messageAgent(target.agentId, message, \'internal\');',
  // PAN-4943: PR watch notifications, agentKind 'agent' (D-7). A failed delivery is logged, not retried.
  'dashboard/server/services/pull-request-watch-notifier.ts|const outcome = await messageAgent(agentId, text, \'pr-watch\', { dedupKey });',
  // PAN-6149, PAN-6507: a tracker reply or mention reaches the running agent once, keyed
  // <provider>:<event id>, with review's unkeyed fallback; for Linear the follower posts "Sent", "saved in the dashboard" or the delivery error.
  'dashboard/server/services/delegation-agents.ts|outcome = await messageAgent(agentId, message, caller, { dedupKey });',
  'dashboard/server/services/delegation-agents.ts|outcome = await messageAgent(agentId, message, caller, {});',
  'dashboard/server/services/delegation-agents.ts|(await import(\'../../../lib/agents/messaging.js\')).messageAgent(agentId, message, caller, opts.dedupKey === undefined ? {} : { dedupKey: opts.dedupKey });',
  // PAN-8191: a worker that was lost without a report gets its own session back, once. Not told means that the task has failed, and the bot hears of it.
  'dashboard/server/services/managed-bots/work-supervise.ts|const { success, error } = await resumeAgent(id, message, { resumeCause: \'system\' });',
  // PAN-7865: an acceptance follow-up is recorded before delivery, with conflict repair's unkeyed fallback; the
  // outcome is stored beside the record and shown at the failed check, and an unknown one is never retried by an agent.
  'lib/cloister/acceptance-follow-up.ts|outcome = await d.messageAgent(target, message, CALLER, { sender, dedupKey: `acceptance-follow-up:${projectKey}:${issueId}:${number}` });',
  'lib/cloister/acceptance-follow-up.ts|outcome = await d.messageAgent(target, message, CALLER, { sender });',
]);

/**
 * PAN-7892: every place that hands text to a conversation or starts an agent, and who can reach it.
 *
 * - `owner`: only the owner of this machine, in the dashboard or the CLI.
 * - `system`: Overdeck itself, with a text of its own.
 * - `gated`: other people too, and their words wait at the approval gate first.
 * - `not-held`: other people too, and it does not wait on purpose. A webhook runs what its owner set up (PAN-7881 D-6).
 *   The report of a bot task is one that the owner's agent asked for, and it says that somebody else wrote it (PAN-7886).
 *   A chat with a managed bot takes the words of a person whom the operator let ask it. The bot can only read its folder
 *   and answer, and every other step waits for the operator (PAN-8188, docs/managed-bots/authority.md).
 * - `open: <issue>`: other people, machines or apps too, and nothing waits yet. The issue closes it.
 *
 * A machine or app of somebody else meets the fence of the request gate before every route (PAN-7886, `foreign-peer-fence.ts`).
 *
 * For a new line, follow its callers. If a guest, a member, a machine or an app can reach it, it is open.
 */
const DOORS = new Map<string, string>([
  ['cli/commands/worker.ts|startWorker: (options) => startWorker(options),', 'owner'],
  ['cli/commands/worker.ts|startWorker: (options: StartWorkerOptions) => Promise<StartedWorker | WaitingWorker>;', 'owner'],
  ['cli/commands/worker.ts|started = await deps.startWorker({', 'owner'],
  ['dashboard/server/routes/agents/spawn.ts|const start = spawnIssueAgentForRoute({ body, internalRequest });', 'owner'],
  ['dashboard/server/routes/conversations-retrospective.ts|handleConversationCreate(createBody, {', 'owner'],
  ['lib/council/run.ts|const started = await (deps.startWorker ?? startRegisteredWorker)(', 'owner'],
  ['lib/council/run.ts|import { startWorker as startRegisteredWorker } from \'../agents/worker/start.js\';', 'owner'],
  ['lib/council/run.ts|startWorker?: typeof startRegisteredWorker;', 'owner'],
  ['lib/overdeck/conversation-compact-send.ts|await handleConversationMessage(name, { message: text }, { resolveSessionFile, generateAiTitle: async () => {}, origin: \'typed\' }),', 'owner'],
  ['dashboard/server/routes/self-workers.ts|const { id, queue }: { id: string; queue?: DelegationQueueTicket } = await (deps.startChromeHelper ?? startWorker)({ ...parsed.value, parentId, chrome: true, delegationId, recheck: { grant } });', 'system'],
  ['dashboard/server/services/pull-request-watch-notifier.ts|const response = await handleConversationMessage(', 'system'],
  ['dashboard/server/services/usage-limit-hold.ts|await handleConversationMessage(name, { message: text }, { resolveSessionFile, generateAiTitle: async () => {} }),', 'system'],
  ['lib/cloister/merged-docker-cleanup-worker.ts|if (nextEligibleEntry()) startWorker();', 'system'],
  ['lib/cloister/merged-docker-cleanup-worker.ts|startWorker();', 'system'],
  ['lib/planning/plan-critic-dispatch.ts|const started = await (deps.startWorker ?? startRegisteredWorker)(', 'system'],
  ['lib/planning/plan-critic-dispatch.ts|import { startWorker as startRegisteredWorker, type StartWorkerDeps } from \'../agents/worker/start.js\';', 'system'],
  ['lib/planning/plan-critic-dispatch.ts|startWorker?: typeof startRegisteredWorker;', 'system'],
  ['dashboard/server/services/chat-delegation.ts|launch: launchIssueCommand,', 'gated'],
  ['dashboard/server/services/chat-tie-doors.ts|const [{ handleConversationMessage }, { resolveSessionFile }, { handleConversationResume }, { decodeDoorResponse }] = await Promise.all([', 'gated'],
  ['dashboard/server/services/chat-tie-doors.ts|const { handleConversationMessage, resolveSessionFile, decodeDoorResponse } = await writeDoors();', 'gated'],
  ['dashboard/server/services/chat-tie-doors.ts|return decodeDoorResponse(await handleConversationMessage(name, { message }, { resolveSessionFile, generateAiTitle: async () => {}, origin: \'typed\' }));', 'gated'],
  ['dashboard/server/services/chat-tie-doors.ts|return { handleConversationMessage, resolveSessionFile, handleConversationResume, decodeDoorResponse };', 'gated'],
  ['dashboard/server/services/delegation-agents.ts|(await import(\'../../../lib/agents/messaging.js\')).messageAgent(agentId, message, caller, opts.dedupKey === undefined ? {} : { dedupKey: opts.dedupKey });', 'gated'],
  ['dashboard/server/services/delegation-agents.ts|outcome = await messageAgent(agentId, message, caller, { dedupKey });', 'gated'],
  ['dashboard/server/services/delegation-agents.ts|outcome = await messageAgent(agentId, message, caller, {});', 'gated'],
  ['dashboard/server/services/delegation-conversations.ts|await handleConversationCreate(', 'gated'],
  ['dashboard/server/services/delegation-conversations.ts|const [{ handleConversationCreate }, { decodeDoorResponse }, { generateAiTitle }, { conversationReadDependencies }] = await Promise.all([', 'gated'],
  ['dashboard/server/services/delegation-conversations.ts|const [{ handleConversationMessage }, { decodeDoorResponse }] = await Promise.all([', 'gated'],
  ['dashboard/server/services/delegation-conversations.ts|if (answersToolUseId === undefined) return decodeDoorResponse(await handleConversationMessage(name, { message }));', 'gated'],
  ['dashboard/server/services/delegation-conversations.ts|return decodeDoorResponse(await handleConversationMessage(name, { message, answersToolUseId }, { resolveSessionFile, generateAiTitle: async () => {} }));', 'gated'],
  ['dashboard/server/services/factory-github.ts|launch: launchIssueCommand,', 'gated'],
  ['dashboard/server/services/factory-jira.ts|launch: launchIssueCommand,', 'gated'],
  ['dashboard/server/services/factory-linearStart.ts|launch: launchIssueCommand,', 'gated'],
  ['dashboard/server/services/rally-delegation-service.ts|launch: launchIssueCommand,', 'gated'],
  // PAN-8191: the operator reads each start and every brief, and approves it in person.
  ['dashboard/server/services/managed-bots/work-supervise.ts|return launchIssueCommand(args, { issueId, cwd: project.projectPath });', 'gated'],
  ['dashboard/server/services/managed-bots/work-launch.ts|start?: typeof startWorker;', 'gated'],
  ['dashboard/server/services/managed-bots/work-launch.ts|const start = (options: StartWorkerOptions) => (deps.start ?? startWorker)({', 'gated'],
  ['dashboard/server/routes/trigger-hooks.ts|await handleConversationMessage(conversationName, { message }, {', 'not-held'],
  ['dashboard/server/routes/trigger-hooks.ts|startConversation: async (body) => readJsonResponse(await handleConversationCreate(body, { generateAiTitle: generateTitle })),', 'not-held'],
  ['dashboard/server/services/managed-bots/chats-resume.ts|const [{ resolveSessionFile, decodeDoorResponse }, { handleConversationMessage }] = await Promise.all([doors(), import(\'../../../../lib/overdeck/conversation-message.js\')]);', 'not-held'],
  ['dashboard/server/services/managed-bots/chats-resume.ts|return decodeDoorResponse(await handleConversationMessage(name, { message, ...(steer ? { deliverAs: \'steer\' } : {}) }, { resolveSessionFile, generateAiTitle: async () => {} }));', 'not-held'],
  ['dashboard/server/routes/team-member.ts|spawn(input: { body: { issueId: string }; internalRequest: false; startedBy: string }): ReturnType<typeof spawnIssueAgentForRoute>;', 'owner'],
  // PAN-7885: only the operator comes here; these routes need `admin`, which no machine token and no app has.
  ['dashboard/server/routes/team-member.ts|spawn: (input) => spawnIssueAgentForRoute(input),', 'owner'],
  ['dashboard/server/routes/team-door-layer.ts|type StartServices = Effect.Services<ReturnType<typeof spawnIssueAgentForRoute>>;', 'gated'],
  ['dashboard/server/routes/team-door-layer.ts|start: async (issueId, startedBy) => decodeDoorResponse(await run(spawnIssueAgentForRoute({ body: { issueId }, internalRequest: false, startedBy }))),', 'gated'],
  // PAN-7886: what the owner approved of a machine or app of somebody else.
  ['dashboard/server/routes/peer-door-layer.ts|type StartServices = Effect.Services<ReturnType<typeof spawnIssueAgentForRoute>>;', 'gated'],
  ['dashboard/server/routes/peer-door-layer.ts|return decodeDoorResponse(await run(handleFleetIssueStart(target ?? \'\', body, callerHere(credential), { ...defaultFleetWorkerDeps(), spawn: spawnIssueAgentForRoute })));', 'gated'],
  ['dashboard/server/routes/peer-door-layer.ts|return decodeDoorResponse(await handleConversationCreate(body, {', 'gated'],
  ['dashboard/server/routes/peer-door-layer.ts|case \'/api/workers\': return startWorkerFromBody(body, startWorker, tokenActor(credential), {}, grantOf(credential));', 'gated'],
  ['dashboard/server/sharing/submit-queue.ts|deliver: async (text) => decodeDoorResponse(await handleConversationMessage(conversationName, { message: text }, {', 'gated'],
  ['dashboard/server/routes/conversations.ts|return yield* Effect.promise(async () => handleConversationCreate(body, {', 'gated'],
  ['dashboard/server/routes/fleet-work.ts|const [{ handleConversationCreate }, { generateAiTitle }, { conversationReadDependencies }] = await Promise.all([', 'gated'],
  ['dashboard/server/routes/fleet-work.ts|return readJsonResponse(await handleConversationCreate(body, {', 'gated'],
  ['dashboard/server/routes/fleet-work.ts|return yield* handleFleetIssueStart(params[\'id\'] ?? \'\', body, caller, { ...defaultFleetWorkerDeps(), spawn: spawnIssueAgentForRoute });', 'gated'],
  ['dashboard/server/routes/fleet-work.ts|startLocal: (options) => startWorker(options),', 'gated'],
  // PAN-8208: the same door (POST /api/fleet/workers) with required capabilities. A linked machine has no grant for a role, so it gets a refusal.
  ['dashboard/server/routes/workers.ts|const { id, queue }: { id: string; queue?: DelegationQueueTicket } = await (deps.start ?? startWorker)({ ...worker, parentId: parentId as string | null, delegationId, confirm, policy, recheck });', 'gated'],
  ['dashboard/server/routes/machines-work-lanes.ts|launch: (spec, context) => launchOwnedLane(spec, context),', 'gated'],
  ['dashboard/server/routes/machines-work.ts|create: async (body) => readJsonResponse(await handleConversationCreate(body, {', 'gated'],
  ['dashboard/server/routes/machines-work.ts|spawn: spawnIssueAgentForRoute,', 'gated'],
  ['dashboard/server/routes/machines-work.ts|start: startWorker,', 'gated'],
  ['dashboard/server/routes/workers.ts|const result = external ? await handleA2aWorkerPost(credential, body as Record<string, unknown>) : await startWorkerFromBody(body, startWorker, tokenActor(credential), {}, grantOf(credential));', 'gated'],
  ['dashboard/server/routes/workers.ts|start: (options: StartWorkerOptions) => Promise<{ id: string; cwd: string | null; branch: string | null; queue?: DelegationQueueTicket }> = startWorker,', 'gated'],
  // PAN-8212: a job that waited for its target, from any door above. Its turn checks the caller's access again and approves nothing.
  ['lib/fleet/queue-drain.ts|else await startWorker({ ...request as QueuedWorkerRequest, ...again }, { ...deps.worker, turnOf: workerId });', 'gated'],
  ['dashboard/server/services/bot-tasks.ts|const outcome = await deps.messageAgent(task.senderId, message, BOT_TASK_REPORT_CALLER);', 'not-held'],
  ['dashboard/server/services/conversation-message-door.ts|handleConversationMessage(name, body, {', 'gated'],
  ['dashboard/server/services/conversation-schedule-service.ts|message: (name, body) => handleConversationMessage(name, body, { resolveSessionFile, generateAiTitle: async () => {} }),', 'open: PAN-8494'],
  ['lib/mcp/tools-write.ts|export const WRITE_TOOLS: readonly OverdeckTool[] = [sendMessage, startConversation, startWorker, startIssue, stopConversation, resumeConversation, interruptConversation, archiveConversation, unarchiveConversation, addSkills];', 'gated'],
  ['lib/overdeck/scheduled-message-delivery.ts|return decodeDoorResponse(await handleConversationMessage(name, { message: text }, {', 'open: PAN-8494'],
  ['dashboard/server/routes/agents/messaging.ts|const outcome = await messageAgent(id, await inAgentSkillForm(id, message), label, { ...(options.steer ? { steer: true } : {}), sender: options.from.sender });', 'gated'],
  ['dashboard/server/routes/agents/messaging.ts|const outcome = yield* Effect.promise(() => messageAgent(id, pokeMsg, \'internal\', { sender: from.caller.sender }));', 'gated'],
  ['dashboard/server/routes/agents/permissions.ts|const delivery = await deliverAgentMessage(id, message, \'ask-user-question-answer\');', 'gated'],
  ['dashboard/server/routes/agents/permissions.ts|const result = await deliverAgentMessage(id, message, \'operator-decision-answer\');', 'gated'],
]);

const DOOR_WORD = /^(owner|system|gated|not-held|open: PAN-8494)$/;
const DOOR_ROOTS = ['lib', 'cli', 'dashboard/server'];
const DOOR_NAMES = new Set([
  'handleConversationMessage', 'handleConversationCreate', 'spawnIssueAgentForRoute', 'startWorker', 'launchIssueCommand', 'launchOwnedLane',
]);
const DELIVERY_NAMES = new Set(['messageAgent', 'deliverAgentMessage', 'resumeAgent']);
/** Their calls of the first list carry words of other people, so they are doors too. */
const DELIVERS_FOR_OTHERS = new Set([
  'dashboard/server/services/delegation-agents.ts',
  'dashboard/server/services/bot-tasks.ts',
  'dashboard/server/routes/agents/messaging.ts',
  'dashboard/server/routes/agents/permissions.ts',
]);

/**
 * The lines of one file that use a door, as `path|trimmed line`. The bare name counts, because a door is also passed
 * on (`launch: launchIssueCommand`). Comments, definitions and plain imports do not count; an import under another name
 * does, because the calls no longer show the door.
 */
function doorLines(path: string, source: string): string[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const lines = source.split('\n');
  const found = new Set<string>();
  const add = (node: ts.Node): void => {
    found.add(`${path}|${lines[file.getLineAndCharacterOfPosition(node.getStart(file)).line]!.trim()}`);
  };
  const isDefinition = (name: ts.Identifier): boolean =>
    (ts.isFunctionDeclaration(name.parent) || ts.isVariableDeclaration(name.parent)) && name.parent.name === name;
  const visit = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
      if (node.propertyName !== undefined && DOOR_NAMES.has(node.propertyName.text)) add(node);
      return;
    }
    if (ts.isIdentifier(node) && DOOR_NAMES.has(node.text) && !isDefinition(node)) add(node);
    if (DELIVERS_FOR_OTHERS.has(path) && ts.isCallExpression(node)) {
      const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
      if (ts.isIdentifier(callee) && DELIVERY_NAMES.has(callee.text)) add(callee);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return [...found];
}

/**
 * PAN-7937: every line that asks a tracker for comments, or names its address of them, and what becomes of their text.
 *
 * - `held-back`: a model gets it, through `commentsForPrompt` or `holdBack` of `src/lib/tracker/foreign-comments.ts`.
 * - `adapter`: a client that hands the comments to its callers, which are in this list.
 * - `pull-request`: comments of a pull request. Only a request for a named bot reaches the approval gate from there (PAN-8194).
 * - `person`: only a person sees it.
 * - `no-text`: writes a comment, compares one or only names the address. No model gets the text of a comment.
 *
 * For a new line, follow the text. When a model can get it, send it through `commentsForPrompt`.
 */
const COMMENT_READERS = new Map<string, string>([
  ['lib/cloister/github-discussion.ts|+ `... on Issue{title state body author{__typename login} comments(last:100){totalCount nodes{${COMMENT}}}} `', 'held-back'],
  ['lib/cloister/work-agent-prompt.ts|Effect.runPromise(tracker.getComments(issueId), { signal }).catch((err: unknown) => {', 'held-back'],
  ['lib/overdeck/planning-sessions.ts|const comments = yield* tracker.getComments(id).pipe(Effect.catch(() => Effect.succeed([])));', 'held-back'],
  ['lib/overdeck/planning-sessions.ts|const ghComments = yield* github.getComments(owner, repo, number, 50).pipe(', 'held-back'],
  ['lib/planning/issue-request.ts|[\'issue\', \'view\', String(located.number), \'--repo\', `${located.owner}/${located.repo}`, \'--json\', \'title,body,comments\'],', 'held-back'],
  ['lib/planning/issue-request.ts|Effect.runPromise(client.getComments(issueId)).catch((error: unknown) => {', 'held-back'],
  ['dashboard/server/routes/command-deck.ts|\'--json\', \'comments\',', 'held-back'],
  ['dashboard/server/routes/command-deck.ts|const comments = yield* linear.getComments(issue.id).pipe(Effect.catchCause(() => Effect.succeed([])));', 'held-back'],
  ['lib/tracker/github.ts|this.octokit.issues.listComments({', 'adapter'],
  ['lib/tracker/jira.ts|const page = yield* self.api.api<{ comments?: JiraRawComment[] }>(\'GET\', `/issue/${key}/comment?orderBy=created&maxResults=100`);', 'adapter'],
  ['lib/tracker/linear.ts|const comments = await issue.comments();', 'adapter'],
  ['dashboard/server/services/github-client.ts|`https://api.github.com/repos/${owner}/${repo}/issues/${number}/comments?per_page=${perPage}`,', 'adapter'],
  ['dashboard/server/services/github-client.ts|getComments: (...args) => getGitHubClient().getComments(...args),', 'adapter'],
  ['dashboard/server/services/linear-client.ts|const commentsConn = await issue.comments();', 'adapter'],
  ['dashboard/server/services/linear-client.ts|getComments: (...args) => getLinearClient().getComments(...args),', 'adapter'],
  ['lib/cloister/author-replies.ts|deps.gh([\'api\', \'--paginate\', \'--slurp\', `repos/${pr.repo}/issues/${pr.number}/comments?per_page=100&since=${encodeURIComponent(since)}`], commentLines),', 'pull-request'],
  ['lib/cloister/coderabbit-feedback.ts|: `   \\`gh api repos/${event.repo}/pulls/${event.prNumber}/comments/<thread id>/replies -f body="<reason>"\\``;', 'pull-request'],
  ['lib/cloister/coderabbit-ingestion.ts|[\'api\', `repos/${owner}/${repo}/pulls/${prNumber}/comments?per_page=100`],', 'pull-request'],
  ['lib/cloister/coderabbit-ingestion.ts|\'api\', \'--paginate\', \'--slurp\', `repos/${repo}/pulls/${prNumber}/comments?per_page=100`,', 'pull-request'],
  ['lib/cloister/coderabbit-ingestion.ts|\'api\', \'--paginate\', \'--slurp\', `repos/${repo}/pulls/${prNumber}/comments?per_page=100`, #2', 'pull-request'],
  ['lib/cloister/coderabbit-ingestion.ts|\'api\', \'--paginate\', \'--slurp\', `repos/${repo}/pulls/${prNumber}/comments?per_page=100`, #3', 'pull-request'],
  ['lib/cloister/github-discussion.ts|+ `... on PullRequest{title state body isCrossRepository author{__typename login} comments(last:100){totalCount nodes{${COMMENT}}} `', 'pull-request'],
  ['lib/cloister/github-discussion.ts|+ `reviewThreads(last:100){totalCount nodes{isResolved path line comments(last:50){totalCount nodes{${COMMENT}}}}}}}}}`;', 'pull-request'],
  ['lib/cloister/pull-request-batch.ts|+ \' comments(last:100){totalCount nodes{id body createdAt authorAssociation author{__typename login}}}\'', 'pull-request'],
  ['dashboard/server/routes/command-deck.ts|\'--json\', \'comments\', #2', 'pull-request'],
  ['lib/overdeck/discussions.ts|const comments = await Effect.runPromise(createJiraTrackerForIssue(issueId).getComments(issueId));', 'person'],
  ['lib/overdeck/discussions.ts|[\'api\', `repos/${owner}/${repo}/issues/${number}/comments?per_page=100`],', 'person'],
  ['lib/overdeck/discussions.ts|[\'api\', `repos/${prOwner}/${prRepo}/issues/${prNumber}/comments?per_page=100`],', 'person'],
  ['lib/overdeck/discussions.ts|[\'api\', `repos/${prOwner}/${prRepo}/pulls/${prNumber}/comments?per_page=100`],', 'person'],
  ['cli/commands/reopen.ts|const commentsData = await fullIssue.comments();', 'person'],
  ['dashboard/server/routes/issues.ts|const comments = await Effect.runPromise(linear.getComments(uuid));', 'person'],
  ['lib/cloister/review-verdict-feedback.ts|[\'api\', `repos/${parsed.owner}/${parsed.repo}/issues/${parsed.number}/comments`, \'--field\', `body=${body}`],', 'no-text'],
  ['lib/github-issue-comments.ts|githubApi<{ id: number }>(`${repoPath(owner, repo)}/issues/${number}/comments`, withBody(\'POST\', body)),', 'no-text'],
  ['lib/github-issue-comments.ts|githubApi(`${repoPath(owner, repo)}/issues/comments/${commentId}`, withBody(\'PATCH\', body)),', 'no-text'],
  ['lib/github-issue-comments.ts|const comment = await readNow<{ body?: string | null }>(\'comment read\', `${repoPath(owner, repo)}/issues/comments/${commentId}`);', 'no-text'],
  ['lib/github-issue-comments.ts|`${repoPath(owner, repo)}/issues/${number}/comments`,', 'no-text'],
  ['lib/github-issue-comments.ts|await call(\'comment delete\', \'mirror\', () => githubApi(`${repoPath(owner, repo)}/issues/comments/${commentId}`, { method: \'DELETE\' }));', 'no-text'],
  ['lib/github-issue-comments.ts|await call(\'review comment delete\', \'mirror\', () => githubApi(`${repoPath(owner, repo)}/pulls/comments/${commentId}`, { method: \'DELETE\' }));', 'no-text'],
  // PAN-8194: the gate compares it with what a bot was asked, and the owner sees a change before they approve.
  ['lib/github-issue-comments.ts|const path = { body: `issues/${number}`, comment: `issues/comments/${id}`, review: `pulls/${number}/reviews/${id}`, \'review-comment\': `pulls/comments/${id}` }[kind];', 'no-text'],
  ['lib/github-issue-comments.ts|githubApi<{ id: number }>(`${repoPath(owner, repo)}/pulls/${number}/comments/${discussion}/replies`, withBody(\'POST\', body)),', 'no-text'],
  // PAN-8090: compares commits and pull request texts with the ticket. The refusal names the place, never the text.
  ['lib/projects/ticket-text.ts|[\'issue\', \'view\', String(found.number), \'--repo\', `${found.owner}/${found.repo}`, \'--json\', \'title,body,comments\'],', 'no-text'],
  ['lib/launcher-git-guard-private-tickets.ts|\'        */pulls/*|*/issues/*|*/comments/*|*/contents/*|*/git/*)\',', 'no-text'],
  ['lib/launcher-gh-review-reads.ts|\'        */comments/*|*/reviews/*|*/timeline/*|*/discussions/*) _overdeck_gh_refuse_text ;;\',', 'no-text'],
  ['lib/lifecycle/close-out-write.ts|const { data } = await ask(\'query($id:ID!){node(id:$id){...on Issue{state labels(first:100){nodes{id}} comments(last:100){nodes{body}}}}}\', { id: write.issueNodeId });', 'no-text'],
  ['lib/tracker/jira-request.ts|call(\'GET\', `/issue/${KEY}/comment`, { orderBy: /^-?created$/, maxResults: PAGE }),', 'no-text'],
  ['lib/tracker/jira-request.ts|call(\'GET\', `/issue/${KEY}/comment/\\\\d{1,20}`),', 'no-text'],
  ['lib/tracker/jira-request.ts|call(\'POST\', `/issue/${KEY}/comment`),', 'no-text'],
  ['lib/tracker/jira-request.ts|call(\'PUT\', `/issue/${KEY}/comment/\\\\d{1,20}`, { notifyUsers: /^false$/ }),', 'no-text'],
  ['lib/tracker/jira.ts|const created = yield* self.api.api<JiraRawComment>(\'POST\', `/issue/${key}/comment`, { body: self.fromMarkdown(body, deployment) });', 'no-text'],
  ['lib/tracker/jira.ts|const raw = yield* self.api.api<JiraRawComment>(\'GET\', `/issue/${key}/comment/${comment}`);', 'no-text'],
  ['lib/tracker/jira.ts|yield* self.api.api<unknown>(\'PUT\', `/issue/${key}/comment/${comment}${query}`, { body: self.fromMarkdown(markdown, deployment) });', 'no-text'],
  ['lib/tracker/jira.ts|const page = yield* self.api.api<{ comments?: JiraRawComment[] }>(\'GET\', `/issue/${key}/comment?orderBy=-created&maxResults=100`);', 'no-text'],
  ['dashboard/server/routes/specialists/legacy-routes.ts|[\'api\', `repos/${owner}/${repo}/issues/${prNumber}/comments`, \'--field\', `body=${commentBody}`],', 'no-text'],
  ['dashboard/server/services/github-client.ts|`https://api.github.com/repos/${owner}/${repo}/issues/${number}/comments`,', 'no-text'],
  // PAN-8194: looks for a mark in what a bot posted, and answers yes or no.
  ['lib/github-issue-comments.ts|const path = { issue: `issues/${number}/comments${since}`, discussion: `pulls/${number}/comments${since}`, review: `pulls/${number}/reviews` }[where];', 'no-text'],
  // PAN-8485: puts a reaction on an issue or a comment, and reads nothing of it.
  ['lib/github-issue-comments.ts|const path = { issue: `issues/${id}`, comment: `issues/comments/${id}`, \'review-comment\': `pulls/comments/${id}` }[kind];', 'no-text'],
]);

const READER_WORD = /^(held-back|adapter|pull-request|person|no-text)$/;
const READER_CALLS = new Set(['getComments', 'comments', 'listComments']);
const COMMENT_ADDRESS = /\/comments?\b|\bcomments\((first|last)\b/;

/** The lines of one file that ask for comments of a tracker, as `path|trimmed line`. The same line again gets ` #2`. */
function commentReaderLines(path: string, source: string): string[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const found = new Set<number>();
  const add = (node: ts.Node): void => { found.add(file.getLineAndCharacterOfPosition(node.getStart(file)).line); };
  const isJsonField = (node: ts.StringLiteralLike): boolean => {
    if (!ts.isArrayLiteralExpression(node.parent)) return false;
    const before = node.parent.elements[node.parent.elements.indexOf(node) - 1];
    return before !== undefined && ts.isStringLiteralLike(before) && before.text === '--json' && node.text.split(',').includes('comments');
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
      if (ts.isIdentifier(callee) && READER_CALLS.has(callee.text)) add(callee);
    }
    if (ts.isStringLiteralLike(node) && (COMMENT_ADDRESS.test(node.text) || isJsonField(node))) add(node);
    if ((ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) && COMMENT_ADDRESS.test(node.text)) add(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  const lines = source.split('\n');
  const times = new Map<string, number>();
  return [...found].map((line) => {
    const key = `${path}|${lines[line]!.trim()}`;
    const nth = (times.get(key) ?? 0) + 1;
    times.set(key, nth);
    return nth === 1 ? key : `${key} #${nth}`;
  });
}

function* walkTs(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '__tests__') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      yield* walkTs(full);
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.d.ts')) {
      yield full;
    }
  }
}

describe('delivery call-site inventory (W7 no-loss audit)', () => {
  it('finds no message-delivery call site missing from the audited list', () => {
    const unknown: string[] = [];
    for (const root of SCAN_ROOTS) {
      for (const file of walkTs(join(SRC_ROOT, root))) {
        const rel = relative(SRC_ROOT, file);
        const lines = readFileSync(file, 'utf-8').split('\n');
        for (const line of lines) {
          if (!CALL_SITE_RE.test(line)) continue;
          const key = `${rel}|${line.trim()}`;
          if (!KNOWN_CALL_SITES.has(key)) unknown.push(key);
        }
      }
    }
    expect(unknown).toEqual([]);
  });
});

describe('who can reach a conversation or an agent (PAN-7892)', () => {
  it('finds no door missing from the list', () => {
    const missing: string[] = [];
    for (const root of DOOR_ROOTS) {
      for (const file of walkTs(join(SRC_ROOT, root))) {
        const path = relative(SRC_ROOT, file);
        const source = readFileSync(file, 'utf-8');
        // Parsing is slow, and few files name a door.
        if (!DELIVERS_FOR_OTHERS.has(path) && ![...DOOR_NAMES].some((name) => source.includes(name))) continue;
        missing.push(...doorLines(path, source).filter((line) => !DOORS.has(line)));
      }
    }
    expect(missing).toEqual([]);
  });

  it('finds a call, a function that is passed on and an alias', () => {
    const source = `
/**
 * Calls startWorker(options).
 */
import { startWorker } from './start.js';
import {
  launchIssueCommand,
  handleConversationMessage as send,
} from './doors.js';
export { launchOwnedLane } from './lanes.js';
// startWorker(options) starts one.
export async function handleConversationCreate(body: unknown): Promise<void> {}
export const spawnIssueAgentForRoute = (input: unknown) => input;
const url = 'https://overdeck.ai'; await startWorker({ url });
const deps = { launch: launchIssueCommand };
const { handleConversationCreate: create } = await import('./runtime.js');
await messageAgent('agent-1', 'text');
`;
    const found = [
      'handleConversationMessage as send,',
      "const url = 'https://overdeck.ai'; await startWorker({ url });",
      'const deps = { launch: launchIssueCommand };',
      "const { handleConversationCreate: create } = await import('./runtime.js');",
    ];
    expect(doorLines('lib/new.ts', source)).toEqual(found.map((line) => `lib/new.ts|${line}`));
    const [messaging] = DELIVERS_FOR_OTHERS;
    expect(doorLines(messaging!, source)).toContain(`${messaging}|await messageAgent('agent-1', 'text');`);
  });

  it('gives every door one of the words above', () => {
    expect([...DOORS].filter(([, word]) => !DOOR_WORD.test(word))).toEqual([]);
  });
});

describe('who reads comments of a tracker (PAN-7937)', () => {
  it('finds no reader missing from the list, and no listed line that is gone', () => {
    const found: string[] = [];
    for (const root of DOOR_ROOTS) {
      for (const file of walkTs(join(SRC_ROOT, root))) {
        const source = readFileSync(file, 'utf-8');
        // Parsing is slow, and few files name comments in one of these ways.
        if (/getComments|listComments|\.comments\(|\/comment|comments\((first|last)|--json/.test(source)) found.push(...commentReaderLines(relative(SRC_ROOT, file), source));
      }
    }
    expect({
      missing: found.filter((line) => !COMMENT_READERS.has(line)),
      gone: [...COMMENT_READERS.keys()].filter((line) => !found.includes(line)),
    }).toEqual({ missing: [], gone: [] });
  });

  it('finds a call, an address, a query and a field of gh', () => {
    const source = `
// tracker.getComments(id) reads /comments.
import { getComments } from './client.js';
const all = await tracker.getComments(id);
const own = await issue.comments();
const rest = ['api', \`repos/\${repo}/issues/\${number}/comments?per_page=100\`];
const query = 'issue{comments(last:100){nodes{body}}}';
const view = ['issue', 'view', '--json', 'title,comments'];
const kind = ['comments', 'title'];
const amount = issue.comments.length;
const all = await tracker.getComments(id);
`;
    const found = [
      'const all = await tracker.getComments(id);',
      'const own = await issue.comments();',
      "const rest = ['api', `repos/${repo}/issues/${number}/comments?per_page=100`];",
      "const query = 'issue{comments(last:100){nodes{body}}}';",
      "const view = ['issue', 'view', '--json', 'title,comments'];",
      'const all = await tracker.getComments(id); #2',
    ];
    expect(commentReaderLines('lib/new.ts', source)).toEqual(found.map((line) => `lib/new.ts|${line}`));
  });

  it('gives every reader one of the five words', () => {
    expect([...COMMENT_READERS].filter(([, word]) => !READER_WORD.test(word))).toEqual([]);
  });
});

const mocks = vi.hoisted(() => ({
  getAgentState: vi.fn(),
  getAgentRuntimeStateSync: vi.fn(),
  deliverAgentMessage: vi.fn(),
  sessionExists: vi.fn(),
  listPaneValues: vi.fn(),
  waitForAgentIdle: vi.fn(),
  getCodexAppServerStatus: vi.fn(),
  appendOperatorInterventionEvent: vi.fn(),
  logAgentLifecycle: vi.fn(),
  resumeAgent: vi.fn(),
  getLatestSessionId: vi.fn(),
  captureTranscriptUserRecordSnapshot: vi.fn(),
  probeTranscriptSince: vi.fn(),
  captureSidechainOffsets: vi.fn(),
  probeSidechainsSince: vi.fn(),
  hasAgentRuntimeInSubtree: vi.fn(),
  surfaceIssueFeedbackNeedsYou: vi.fn(),
  resolveIssueFeedbackTarget: vi.fn(),
  writeFeedbackFile: vi.fn(),
  resolveProjectFromIssueSync: vi.fn(),
  findVerdictReport: vi.fn(),
  getReviewStatusSync: vi.fn(() => null),
  // Dispatch slot for messageAgent: scenario fixtures route to the real
  // implementation; the caller-escalation fixtures substitute a failure.
  messageAgentDispatch: vi.fn(),
  realMessageAgent: undefined as undefined | ((...args: unknown[]) => Promise<unknown>),
}));

// PAN-4268: the selector check reads a real pane; these fixtures have none.
// PAN-6360: the account-move seam reads real files; nothing in these scenarios is stranded.
vi.mock('../../../../src/lib/claude-account-use.js', () => ({
  ensureOnCurrentClaudeAccount: async () => ({ outcome: 'not-stranded' }),
}));

vi.mock('../../../../src/lib/agents/input-target.js', () => ({
  ensureMainInputTarget: vi.fn(async () => ({ ok: true, check: 'no-selector' })),
}));

vi.mock('../../../../src/lib/agents/messaging.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/agents/messaging.js')>();
  mocks.realMessageAgent = actual.messageAgent as (...args: unknown[]) => Promise<unknown>;
  return {
    ...actual,
    messageAgent: (...args: unknown[]) => mocks.messageAgentDispatch(...args),
  };
});

vi.mock('../../../../src/lib/agents/agent-state.js', () => ({
  getAgentDir: (agentId: string) => `/tmp/${agentId}`,
  getAgentResumeGateBlockReason: (state: { paused?: boolean; troubled?: boolean; stoppedByUser?: boolean }) => {
    if (state.paused) return { reason: 'agent is paused' };
    if (state.troubled) return { reason: 'agent is troubled' };
    if (state.stoppedByUser) return { reason: 'agent was stopped by the user' };
    return undefined;
  },
  // Mirrors the real PAN-2668 policy: a completed handoff that owes rework
  // clears the stoppedByUser gate for pipeline feedback.
  decideResumeGate: (
    block: { reason?: string } | undefined,
    _source?: string,
    context?: { hasCompletedHandoff?: boolean; owesRework?: boolean },
  ) => {
    if (!block) return { decision: 'proceed', clearStoppedByUser: false };
    if (context?.hasCompletedHandoff && context?.owesRework) {
      return { decision: 'proceed', clearStoppedByUser: true };
    }
    return { decision: 'block', reason: block.reason, clearStoppedByUser: false };
  },
  getAgentState: mocks.getAgentState,
  markAgentRunning: vi.fn(),
  saveAgentStateSync: vi.fn(),
}));

vi.mock('../../../../src/lib/agents/runtime-state.js', () => ({
  getAgentRuntimeStateSync: mocks.getAgentRuntimeStateSync,
}));

vi.mock('../../../../src/lib/agents/identity.js', () => ({
  clearReadySignal: vi.fn(),
  normalizeAgentId: (agentId: string) => agentId,
  waitForAgentIdle: mocks.waitForAgentIdle,
}));

vi.mock('../../../../src/lib/agents/delivery.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/agents/delivery.js')>();
  return {
    ...actual,
    deliverAgentMessage: mocks.deliverAgentMessage,
    deliverMessageWithTranscriptConfirmation: (args: Record<string, unknown>) =>
      actual.deliverMessageWithTranscriptConfirmation({
        ...args,
        deliver: mocks.deliverAgentMessage,
      } as Parameters<typeof actual.deliverMessageWithTranscriptConfirmation>[0]),
    resilientDeliveryMethod: (method: unknown) => method,
  };
});

vi.mock('../../../../src/lib/transcript-landing.js', () => ({
  captureTranscriptUserRecordSnapshot: mocks.captureTranscriptUserRecordSnapshot,
  probeTranscriptSince: mocks.probeTranscriptSince,
  captureSidechainOffsets: mocks.captureSidechainOffsets,
  probeSidechainsSince: mocks.probeSidechainsSince,
}));

vi.mock('../../../../src/lib/tmux.js', () => ({
  createSession: vi.fn(),
  killSession: vi.fn(),
  listPaneValues: mocks.listPaneValues,
  sessionExists: mocks.sessionExists,
}));

// PAN-3849: the liveness oracle's process probe lives here now; the fixture's
// hasAgentRuntimeInSubtree flag drives it (true → pid 4242, false → missing).
vi.mock('../../../../src/lib/agents/runtime-pid-probe.js', () => ({
  findAgentRuntimePidInSubtree: async (...args: unknown[]) => ((await mocks.hasAgentRuntimeInSubtree(...args)) ? 4242 : null),
  findAgentRuntimePidInSubtreeSync: () => null,
}));

vi.mock('../../../../src/lib/agents/runtime-command.js', () => ({
  claudeSystemPromptFiles: vi.fn(),
  getCodexLauncherFields: vi.fn(),
  getOhmypiLauncherFields: vi.fn(),
  getRoleRuntimeBaseCommand: vi.fn(),
  hasAgentRuntimeInSubtree: mocks.hasAgentRuntimeInSubtree,
  getCodexAppServerStatus: mocks.getCodexAppServerStatus,
  waitForPromptReady: vi.fn(),
}));

vi.mock('../../../../src/lib/agents/activity.js', () => ({
  getLatestSessionId: mocks.getLatestSessionId,
}));

vi.mock('../../../../src/lib/agents/supervisor-channels.js', () => ({
  buildResumeMessageForAgent: vi.fn(),
  markKickoffRedelivered: vi.fn(),
  prepareSupervisorForRelaunch: vi.fn(),
}));

vi.mock('../../../../src/lib/operator-interventions.js', () => ({
  appendOperatorInterventionEvent: mocks.appendOperatorInterventionEvent,
}));

vi.mock('../../../../src/lib/activity-logger.js', () => ({
  emitActivityEntry: vi.fn(),
}));

vi.mock('../../../../src/lib/persistent-logger.js', () => ({
  logAgentLifecycle: mocks.logAgentLifecycle,
}));

vi.mock('../../../../src/lib/review-status.js', () => ({
  clearFeedbackDeliveryStuck: vi.fn(),
  getReviewStatusSync: mocks.getReviewStatusSync,

  // PAN-3903: the pipeline read door's bulk read; falls back to the cache map.
  getReviewStatusesSync: () => ({}),
}));


vi.mock('../../../../src/lib/providers.js', () => ({
  clearCredentialFileAuth: vi.fn(),
  getProviderForModel: vi.fn(),
  setupCredentialFileAuth: vi.fn(),
}));

vi.mock('../../../../src/lib/launcher-generator.js', () => ({
  generateLauncherScript: vi.fn(),
}));

vi.mock('../../../../src/lib/child-env.js', () => ({
  BLANKED_PROVIDER_ENV: {},
}));

vi.mock('../../../../src/lib/session-rotation.js', () => ({
  ALLOW_SESSION_ROTATION_ON_RESUME: false,
}));

vi.mock('../../../../src/lib/agents.js', () => ({
  assertWorkspaceStackHealthyForSpawn: vi.fn(),
  resumeAgent: mocks.resumeAgent,
}));

vi.mock('../../../../src/lib/agents/provider-env.js', () => ({
  getProviderEnvForModel: vi.fn(),
  getProviderExportsForModel: vi.fn(),
}));

vi.mock('../../../../src/lib/projects.js', () => ({
  resolveProjectFromIssueSync: mocks.resolveProjectFromIssueSync,
}));

vi.mock('../../../../src/lib/cloister/feedback-target.js', () => ({
  resolveIssueFeedbackTarget: mocks.resolveIssueFeedbackTarget,
  surfaceIssueFeedbackNeedsYou: mocks.surfaceIssueFeedbackNeedsYou,
}));

vi.mock('../../../../src/lib/cloister/feedback-writer.js', () => ({
  writeFeedbackFile: mocks.writeFeedbackFile,
}));

vi.mock('../../../../src/lib/cloister/review-verdict-report.js', () => ({
  findVerdictReport: mocks.findVerdictReport,
}));

import { Effect } from 'effect';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { messageAgent } from '../../../../src/lib/agents/messaging.js';

describe('W7 scenario fixtures: confirmed-turn delivery outcomes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.messageAgentDispatch.mockImplementation((...args: unknown[]) => mocks.realMessageAgent!(...args));
    mocks.getAgentRuntimeStateSync.mockReturnValue({ state: 'idle', lastActivity: new Date().toISOString() });
    mocks.sessionExists.mockReturnValue(Effect.succeed(true));
    mocks.listPaneValues.mockResolvedValue(['4242\t0']);
    mocks.waitForAgentIdle.mockResolvedValue(true);
    mocks.deliverAgentMessage.mockResolvedValue({ ok: true });
    mocks.resumeAgent.mockResolvedValue({ success: true, messageDelivered: true });
    mocks.getLatestSessionId.mockImplementation((agentId, options) =>
      options?.getAgentState?.(agentId)?.sessionId);
    mocks.captureTranscriptUserRecordSnapshot.mockResolvedValue({
      sessionFile: '/tmp/session.jsonl',
      userRecordCount: 0,
      fileSize: 0,
      readOffset: 0,
    });
    mocks.probeTranscriptSince.mockResolvedValue({ matchedUserRecord: false, realAssistantTurnCount: 0 });
    mocks.captureSidechainOffsets.mockResolvedValue(new Map());
    mocks.probeSidechainsSince.mockResolvedValue(null);
    mocks.getCodexAppServerStatus.mockRejectedValue(new Error('no app-server'));
    mocks.hasAgentRuntimeInSubtree.mockResolvedValue(true);
  });

  afterEach(() => {
    rmSync('/tmp/agent-pan-3679', { recursive: true, force: true });
    rmSync('/tmp/agent-pan-3846', { recursive: true, force: true });
  });

  describe('(a) idle Claude Code session whose transcript grows', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      mocks.getAgentState.mockReturnValue({
        id: 'agent-pan-3846',
        issueId: 'PAN-3846',
        status: 'running',
        workspace: '/repo',
        harness: 'claude-code',
        sessionId: 'session-3846',
      });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('delivers with the turn confirmed', async () => {
      // Transcript grows: the probe sees the message as a new turn. (The
      // second-poll retry granularity is covered by message-agent.test.ts,
      // which exercises the same primitive in its own harness.)
      mocks.probeTranscriptSince.mockResolvedValue({ matchedUserRecord: true, realAssistantTurnCount: 0 });

      const promise = messageAgent('agent-pan-3846', 'review feedback', 'internal');
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(promise).resolves.toEqual({
        delivered: true,
        queuedToMail: true,
        confirmed: true,
        inputTarget: 'main',
      });
    });
  });

  describe('(b) session whose transcript never grows', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      mocks.getAgentState.mockReturnValue({
        id: 'agent-pan-3846',
        issueId: 'PAN-3846',
        status: 'running',
        workspace: '/repo',
        harness: 'claude-code',
        sessionId: 'session-3846',
      });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('returns delivered:false so the caller escalates', async () => {
      const promise = messageAgent('agent-pan-3846', 'review feedback', 'internal');
      await vi.advanceTimersByTimeAsync(70_000);
      const outcome = await promise;
      expect(outcome.delivered).toBe(false);
      expect(outcome.confirmed).toBe(false);
      expect(outcome.reason).toContain('no turn appeared');
    });
  });

  it('(c) dead pane never reports delivered', async () => {
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-3846',
      issueId: 'PAN-3846',
      status: 'running',
      workspace: '/repo',
      harness: 'claude-code',
      sessionId: 'session-3846',
    });
    mocks.listPaneValues.mockResolvedValue(['4242']);
    mocks.hasAgentRuntimeInSubtree.mockResolvedValue(false);
    mocks.resumeAgent.mockResolvedValue({ success: false, error: 'session not found' });

    const outcome = await messageAgent('agent-pan-3846', 'review feedback', 'internal')
      .then(
        (o) => ({ kind: 'outcome' as const, delivered: o.delivered }),
        (err: unknown) => ({ kind: 'threw' as const, message: err instanceof Error ? err.message : String(err) }),
      );

    if (outcome.kind === 'outcome') {
      expect(outcome.delivered).toBe(false);
    } else {
      expect(outcome.message).toContain('session is dead and resume failed');
    }
  });

  it('(d) stoppedByUser with a completion marker and owesRework clears the gate and resumes (PAN-2668)', async () => {
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-3846',
      issueId: 'PAN-3846',
      status: 'stopped',
      stoppedByUser: true,
      workspace: '/repo',
      harness: 'claude-code',
    });
    mkdirSync('/tmp/agent-pan-3846', { recursive: true });
    writeFileSync('/tmp/agent-pan-3846/completed', new Date().toISOString());

    const outcome = await messageAgent('agent-pan-3846', 'review feedback', 'internal', { owesRework: true });

    expect(mocks.resumeAgent).toHaveBeenCalledWith('agent-pan-3846', 'review feedback');
    expect(outcome.delivered).toBe(true);
    expect(existsSync('/tmp/agent-pan-3846/completed')).toBe(true);
  });

  it('(e) paused agent is not delivered, with the pause reason', async () => {
    mocks.getAgentState.mockReturnValue({
      id: 'agent-pan-3846',
      issueId: 'PAN-3846',
      status: 'stopped',
      workspace: '/repo',
      paused: true,
    });

    await expect(messageAgent('agent-pan-3846', 'review feedback', 'internal')).resolves.toEqual({
      delivered: false,
      queuedToMail: true,
      savedForResume: true,
      reason: 'agent is paused',
    });
    expect(mocks.resumeAgent).not.toHaveBeenCalled();
  });

  describe('parked-issue fixture: a confirmed feedback redelivery is the exit (W7 step 3)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      // PAN-3917: the feedback_delivery_needs_you escalation lived on the
      // deleted review_status row, so there is no flag left to clear. What the
      // eight parked issues (PAN-3679, 3677, 3685, 3689, 3690, 3740, 3810,
      // 3814) needed is what survives: the redelivery itself is confirmed.
      mocks.getAgentState.mockReturnValue({
        id: 'agent-pan-3679',
        issueId: 'PAN-3679',
        status: 'running',
        workspace: '/repo',
        harness: 'claude-code',
        sessionId: 'session-3679',
      });
      mocks.probeTranscriptSince.mockResolvedValue({ matchedUserRecord: true, realAssistantTurnCount: 0 });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('confirms the turn for a feedback redelivery', async () => {
      const promise = messageAgent('agent-pan-3679', 'review feedback', 'internal', { owesRework: true, feedbackRedelivery: true });
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(promise).resolves.toEqual({
        delivered: true,
        queuedToMail: true,
        confirmed: true,
        inputTarget: 'main',
      });
    });
  });
});

describe('W7 caller escalation fixtures (scenario b callers)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveProjectFromIssueSync.mockReturnValue(undefined);
    mocks.resolveIssueFeedbackTarget.mockResolvedValue({ agentId: 'agent-pan-3846' });
    mocks.surfaceIssueFeedbackNeedsYou.mockResolvedValue(undefined);
    mocks.writeFeedbackFile.mockResolvedValue({ success: true, filePath: '/tmp/feedback.md' });
  });

  it('uat-failure-feedback surfaces a needs-you when delivery is not confirmed', async () => {
    mocks.messageAgentDispatch.mockResolvedValue({
      delivered: false,
      queuedToMail: true,
      confirmed: false,
      reason: 'message was injected but no turn appeared in transcript session-1 within the confirmation window (2 attempts)',
    });
    const { relayUatFailureFeedback } = await import('../../../../src/lib/cloister/uat-failure-feedback.js');

    const result = await relayUatFailureFeedback({
      issueId: 'PAN-3846',
      uatNotes: 'login flow broken',
      workspacePath: '/tmp/ws',
    });

    expect(result.agentMessageSent).toBe(false);
    expect(result.needsYouSurfaced).toBe(true);
    expect(mocks.surfaceIssueFeedbackNeedsYou).toHaveBeenCalledWith(
      'PAN-3846',
      expect.stringContaining('Feedback delivery to agent-pan-3846 failed'),
      expect.objectContaining({ specialist: 'uat-agent' }),
    );
  });

  it('review-verdict-feedback surfaces a needs-you when delivery is not confirmed', async () => {
    mocks.messageAgentDispatch.mockResolvedValue({
      delivered: false,
      queuedToMail: true,
      confirmed: false,
      reason: 'message was injected but no turn appeared in transcript session-1 within the confirmation window (2 attempts)',
    });
    mocks.findVerdictReport.mockResolvedValue(null);
    const { deliverReviewVerdictFeedback } = await import('../../../../src/lib/cloister/review-verdict-feedback.js');

    const result = await deliverReviewVerdictFeedback({
      issueId: 'PAN-3846',
      verdict: 'blocked',
      notes: 'two findings',
      workspacePath: '/tmp/ws',
    });

    expect(result.agentMessageSent).toBe(false);
    expect(mocks.surfaceIssueFeedbackNeedsYou).toHaveBeenCalledWith(
      'PAN-3846',
      expect.stringContaining('Feedback delivery to agent-pan-3846 failed'),
      expect.objectContaining({ specialist: 'review-agent' }),
    );
  });
});
